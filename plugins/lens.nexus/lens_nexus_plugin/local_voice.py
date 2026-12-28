"""Zero-config on-demand local speech-to-text supervisor for desktop Lens.

When a user taps the desktop composer mic and the default managed voice route
(``http://127.0.0.1:8131/v1`` -> ``~/.local/state/egregore-lens/model-hub/voice.sock``)
has no external supervisor listening, this module starts a loopback-only,
same-user (``0600``) Unix-socket STT worker on demand using an already-installed
local Whisper runtime (``whisper-cli`` + GGML model + ``ffmpeg``, or
``faster-whisper`` if installed).

Security & resource invariants:
- Never modifies or replaces a live external supervisor already listening on
  ``voice.sock`` or ``127.0.0.1:8131``.
- Never downloads models or prints/logs credentials.
- Bounds upload size (16 MiB), decoded audio duration (120s via ffmpeg ``-t``),
  concurrency (semaphore 1), subprocess timeouts, and output length (65,536 chars).
- Runs ``whisper-cli`` per recording so resident RAM returns to 0 between dictations.
"""
from __future__ import annotations

import array
import asyncio
import atexit
from dataclasses import dataclass
import logging
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable
import wave

from aiohttp import BodyPartReader, web
import httpx

logger = logging.getLogger(__name__)

MAX_UPLOAD_BYTES = 16 * 1024 * 1024
MAX_TRANSCRIPT_CHARS = 65_536
MAX_AUDIO_SECONDS = 120
PREVIEW_WINDOW_SECONDS = 10
PREVIEW_SILENCE_RMS_THRESHOLD = 80.0
FFMPEG_TIMEOUT_SEC = 20
WHISPER_TIMEOUT_SEC = 60
WHISPER_PREVIEW_TIMEOUT_SEC = 10

_BLANK_AUDIO_RE = re.compile(
    r"^\s*(?:\[\s*BLANK_AUDIO\s*\]|\(\s*blank audio\s*\)|\[\s*SILENCE\s*\])\s*$",
    re.IGNORECASE,
)

_MODEL_PREFERENCE = (
    "ggml-small.en.bin",
    "ggml-base.en.bin",
    "ggml-small.bin",
    "ggml-base.bin",
    "ggml-large-v3-turbo.bin",
    "ggml-medium.en.bin",
    "ggml-medium.bin",
    "ggml-tiny.en.bin",
    "ggml-tiny.bin",
)

TranscribeFn = Callable[[bytes, str, str | None], str]
PreviewTranscribeFn = Callable[[bytes, str, str | None, threading.Event | None], str]


@dataclass(frozen=True)
class LocalSttRuntime:
    kind: str  # "whisper-cli" | "faster-whisper"
    binary_path: Path | None = None
    model_path: Path | None = None
    ffmpeg_path: Path | None = None


def voice_socket_path() -> Path:
    override = (os.environ.get("LENS_LOCAL_VOICE_SOCKET") or "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".local/state/egregore-lens/model-hub/voice.sock"


def _find_whisper_cli() -> Path | None:
    env_bin = (os.environ.get("LENS_WHISPER_CLI") or "").strip()
    candidates: list[Path] = []
    if env_bin:
        candidates.append(Path(env_bin).expanduser())
    which_bin = shutil.which("whisper-cli")
    if which_bin:
        candidates.append(Path(which_bin))
    home = Path.home()
    candidates.extend([
        home / ".local/bin/whisper-cli",
        home / ".cache/hyperframes/whisper/whisper.cpp/build/bin/whisper-cli",
        Path("/usr/local/bin/whisper-cli"),
        Path("/usr/bin/whisper-cli"),
    ])
    for cand in candidates:
        try:
            if cand.is_file() and os.access(cand, os.X_OK):
                return cand
        except OSError:
            continue
    return None


def _find_ffmpeg() -> Path | None:
    env_bin = (os.environ.get("LENS_FFMPEG_BIN") or "").strip()
    if env_bin:
        cand = Path(env_bin).expanduser()
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
        return None
    found = shutil.which("ffmpeg")
    return Path(found) if found else None


def _find_ggml_model() -> Path | None:
    env_model = (os.environ.get("LENS_WHISPER_MODEL_PATH") or "").strip()
    if env_model:
        cand = Path(env_model).expanduser()
        if cand.is_file() and cand.stat().st_size > 0:
            return cand
        return None
    home = Path.home()
    dirs = [
        home / ".local/share/egregore-lens/models/whisper",
        home / ".cache/hyperframes/whisper/models",
        home / ".cache/whisper",
    ]
    found_by_name: dict[str, Path] = {}
    fallback_bins: list[Path] = []
    for d in dirs:
        if not d.is_dir():
            continue
        try:
            entries = sorted(d.iterdir())
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            if not name.endswith(".bin") or name.endswith(".tmp"):
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            # Ignore partial/truncated downloads (< 10 MiB) unless configured explicitly via env.
            if not stat.S_ISREG(st.st_mode) or st.st_size < 10 * 1024 * 1024:
                continue
            found_by_name.setdefault(name, entry)
            fallback_bins.append(entry)
    for pref in _MODEL_PREFERENCE:
        if pref in found_by_name:
            return found_by_name[pref]
    return fallback_bins[0] if fallback_bins else None


def _faster_whisper_available() -> bool:
    try:
        import av  # noqa: F401
        import faster_whisper  # noqa: F401
        import numpy  # noqa: F401
        return True
    except Exception:
        return False


def discover_local_stt_runtime() -> tuple[LocalSttRuntime | None, str | None]:
    """Return ``(runtime, None)`` if a local STT runtime is ready, else ``(None, reason)``."""
    cli = _find_whisper_cli()
    model = _find_ggml_model()
    ffmpeg = _find_ffmpeg()
    if cli and model and ffmpeg:
        return LocalSttRuntime(
            kind="whisper-cli",
            binary_path=cli,
            model_path=model,
            ffmpeg_path=ffmpeg,
        ), None
    if _faster_whisper_available():
        return LocalSttRuntime(kind="faster-whisper"), None

    missing: list[str] = []
    if not cli:
        missing.append("whisper-cli")
    if not model:
        missing.append("a Whisper GGML model (.bin)")
    if not ffmpeg:
        missing.append("ffmpeg")
    detail = ", ".join(missing)
    return None, (
        f"Voice unavailable: local speech service is not running and {detail} "
        "was not found — install whisper-cli + a model or configure a custom endpoint in Voice settings."
    )


def _clean_transcript(raw_text: str) -> str:
    lines: list[str] = []
    for line in str(raw_text or "").splitlines():
        stripped = line.strip()
        if not stripped or _BLANK_AUDIO_RE.match(stripped):
            continue
        lines.append(stripped)
    return " ".join(lines).strip()


def _pcm_rms(pcm_bytes: bytes) -> float:
    if len(pcm_bytes) < 2:
        return 0.0
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    samples = array.array("h")
    samples.frombytes(pcm_bytes[:usable])
    if not samples:
        return 0.0
    mean_sq = sum(s * s for s in samples) / len(samples)
    return math.sqrt(mean_sq)


def _run_cancellable(
    cmd: list[str],
    *,
    timeout_sec: float,
    cancel_event: threading.Event | None,
) -> tuple[int, str]:
    if cancel_event is not None and cancel_event.is_set():
        return -1, ""
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.monotonic() + timeout_sec
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                proc.terminate()
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=1.0)
                return -1, ""
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                proc.wait(timeout=1.0)
                raise subprocess.TimeoutExpired(cmd, timeout_sec)
            try:
                stdout, _stderr = proc.communicate(timeout=min(0.05, remaining))
                return proc.returncode, stdout
            except subprocess.TimeoutExpired:
                continue
    finally:
        if proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=1.0)
            except Exception:
                pass


def _transcribe_whisper_cli(
    runtime: LocalSttRuntime,
    audio_bytes: bytes,
    filename: str,
    initial_prompt: str | None,
    *,
    preview: bool = False,
    cancel_event: threading.Event | None = None,
) -> str:
    assert runtime.binary_path is not None
    assert runtime.model_path is not None
    assert runtime.ffmpeg_path is not None

    if cancel_event is not None and cancel_event.is_set():
        return ""

    suffix = Path(filename or "voice.webm").suffix.lower()
    if suffix not in (".webm", ".ogg", ".mp4", ".wav", ".flac", ".mp3"):
        suffix = ".webm"

    with tempfile.TemporaryDirectory(prefix="lens-voice-") as tmp_dir:
        os.chmod(tmp_dir, 0o700)
        src_path = Path(tmp_dir) / f"input{suffix}"
        wav_path = Path(tmp_dir) / "converted.wav"
        src_path.write_bytes(audio_bytes)

        ff_cmd = [
            str(runtime.ffmpeg_path),
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(src_path),
            "-t",
            str(MAX_AUDIO_SECONDS),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            str(wav_path),
        ]
        ff_code, _ = _run_cancellable(
            ff_cmd,
            timeout_sec=FFMPEG_TIMEOUT_SEC,
            cancel_event=cancel_event,
        )
        if cancel_event is not None and cancel_event.is_set():
            return ""
        if ff_code != 0 or not wav_path.is_file() or wav_path.stat().st_size <= 44:
            if preview:
                return ""
            raise RuntimeError("Audio conversion failed.")

        target_wav = wav_path
        if preview:
            try:
                with wave.open(str(wav_path), "rb") as reader:
                    rate = reader.getframerate() or 16000
                    nframes = reader.getnframes()
                    params = reader.getparams()
                    max_frames = PREVIEW_WINDOW_SECONDS * rate
                    if nframes > max_frames:
                        reader.setpos(nframes - max_frames)
                        pcm = reader.readframes(max_frames)
                        preview_wav = Path(tmp_dir) / "preview.wav"
                        with wave.open(str(preview_wav), "wb") as writer:
                            writer.setparams(params._replace(nframes=max_frames))
                            writer.writeframes(pcm)
                        target_wav = preview_wav
                    else:
                        pcm = reader.readframes(nframes)
            except (OSError, wave.Error):
                return ""
            if _pcm_rms(pcm) < PREVIEW_SILENCE_RMS_THRESHOLD:
                return ""

        max_threads = 8 if preview else 4
        threads = str(max(1, min(max_threads, os.cpu_count() or 2)))
        w_cmd = [
            str(runtime.binary_path),
            "-m",
            str(runtime.model_path),
            "-f",
            str(target_wav),
            "-t",
            threads,
            "-nt",
            "-np",
            "-sns",
        ]
        if preview:
            # Fast bounded greedy decoding for rolling live previews;
            # final pass runs full accuracy settings without these caps.
            w_cmd.extend(["-bs", "1", "-bo", "1", "-nf", "-mc", "0", "-ac", "512"])
        clean_prompt = " ".join(str(initial_prompt or "").split()).strip()[:512]
        if clean_prompt:
            w_cmd.extend(["--prompt", clean_prompt])

        w_code, stdout = _run_cancellable(
            w_cmd,
            timeout_sec=WHISPER_PREVIEW_TIMEOUT_SEC if preview else WHISPER_TIMEOUT_SEC,
            cancel_event=cancel_event,
        )
        if cancel_event is not None and cancel_event.is_set():
            return ""
        if w_code != 0:
            if preview:
                return ""
            raise RuntimeError("Local Whisper transcription failed.")
        return _clean_transcript(stdout)


def _transcribe_faster_whisper(
    audio_bytes: bytes,
    filename: str,
    initial_prompt: str | None,
) -> str:
    import io
    from pathlib import Path as _Path
    import sys

    voice_dir = str(_Path(__file__).resolve().parents[1] / "voice-server")
    if voice_dir not in sys.path:
        sys.path.insert(0, voice_dir)
    from providers import whisper as fw_whisper

    buf = io.BytesIO(audio_bytes)
    hints = {"initial_prompt": initial_prompt} if initial_prompt and initial_prompt.strip() else {}
    return _clean_transcript(fw_whisper(buf, "base", **hints))


def _make_transcribe_fn(runtime: LocalSttRuntime) -> TranscribeFn:
    if runtime.kind == "whisper-cli":
        return lambda data, fname, prompt: _transcribe_whisper_cli(runtime, data, fname, prompt)
    return _transcribe_faster_whisper


def _make_preview_fn(runtime: LocalSttRuntime) -> PreviewTranscribeFn:
    if runtime.kind == "whisper-cli":
        return lambda data, fname, prompt, cancel: _transcribe_whisper_cli(
            runtime, data, fname, prompt, preview=True, cancel_event=cancel,
        )
    return lambda data, fname, prompt, _cancel: _transcribe_faster_whisper(data, fname, prompt)


def _create_local_stt_app(
    transcribe_fn: TranscribeFn,
    preview_fn: PreviewTranscribeFn | None = None,
) -> web.Application:
    slot = asyncio.Semaphore(1)
    active_preview_cancel: list[threading.Event] = []
    final_active = False

    async def ready(_request: web.Request) -> web.Response:
        return web.Response(status=204)

    async def transcriptions(request: web.Request) -> web.Response:
        nonlocal final_active
        if request.content_type != "multipart/form-data":
            return web.json_response({"error": {"message": "Expected multipart upload."}}, status=400)

        audio = bytearray()
        filename = "voice.webm"
        model_name = ""
        prompt: str | None = None
        mode = "final"
        try:
            reader = await request.multipart()
            async for part in reader:
                if not isinstance(part, BodyPartReader):
                    continue
                if part.name == "file":
                    if part.filename:
                        filename = part.filename
                    while chunk := await part.read_chunk():
                        if len(audio) + len(chunk) > MAX_UPLOAD_BYTES:
                            return web.json_response(
                                {"error": {"message": "Audio upload too large."}},
                                status=413,
                            )
                        audio.extend(chunk)
                elif part.name == "model":
                    model_name = (await part.text()).strip()
                elif part.name == "prompt":
                    prompt = (await part.text())[:1024]
                elif part.name == "mode":
                    mode = (await part.text()).strip().lower() or "final"
        except Exception:
            return web.json_response({"error": {"message": "Malformed multipart upload."}}, status=400)

        if not audio or not model_name:
            return web.json_response({"error": {"message": "Expected file and model."}}, status=400)

        if mode == "preview":
            if preview_fn is None or slot.locked() or final_active:
                return web.json_response({"text": ""})
            async with slot:
                if final_active:
                    return web.json_response({"text": ""})
                cancel = threading.Event()
                active_preview_cancel.append(cancel)
                try:
                    text = await asyncio.to_thread(preview_fn, bytes(audio), filename, prompt, cancel)
                except asyncio.CancelledError:
                    cancel.set()
                    raise
                except Exception:
                    return web.json_response({"text": ""})
                finally:
                    cancel.set()
                    if cancel in active_preview_cancel:
                        active_preview_cancel.remove(cancel)
                if len(text) > MAX_TRANSCRIPT_CHARS:
                    text = text[:MAX_TRANSCRIPT_CHARS]
                return web.json_response({"text": text})

        if final_active:
            return web.json_response({"error": {"message": "Voice worker busy."}}, status=429)
        final_active = True
        try:
            # Preempt any in-flight preview subprocess immediately so final transcription never waits.
            for cancel in list(active_preview_cancel):
                cancel.set()
            async with slot:
                try:
                    text = await asyncio.to_thread(transcribe_fn, bytes(audio), filename, prompt)
                except Exception as exc:
                    logger.warning("[voice.local_stt.failed] %s", exc)
                    return web.json_response({"error": {"message": "Local transcription failed."}}, status=500)
                if len(text) > MAX_TRANSCRIPT_CHARS:
                    text = text[:MAX_TRANSCRIPT_CHARS]
                return web.json_response({"text": text})
        finally:
            final_active = False

    async def speech(_request: web.Request) -> web.Response:
        return web.json_response(
            {"error": {"message": "Speech synthesis is not configured on the local STT worker."}},
            status=503,
        )

    app = web.Application(client_max_size=MAX_UPLOAD_BYTES, handler_args={"auto_decompress": False})
    app.router.add_post("/v1/ready", ready)
    app.router.add_post("/v1/audio/transcriptions", transcriptions)
    app.router.add_post("/v1/audio/speech", speech)
    return app


async def _socket_is_ready(path: Path) -> bool:
    if not path.exists():
        return False
    try:
        from lens_nexus.outbound_guard import open_httpx_client

        transport = httpx.AsyncHTTPTransport(uds=str(path))
        async with open_httpx_client(
            base_url="http://localhost/v1",
            transport=transport,
            timeout=1.5,
            trust_env=False,
        ) as client:
            resp = await client.post("ready")
            return resp.status_code in (202, 204)
    except Exception:
        return False


class LocalVoiceSupervisor:
    """Manages an optional on-demand loopback Unix-socket STT worker."""

    def __init__(
        self,
        *,
        socket_path: Path | None = None,
        transcribe_fn: TranscribeFn | None = None,
        preview_fn: PreviewTranscribeFn | None = None,
        runtime_discoverer: Callable[[], tuple[LocalSttRuntime | None, str | None]] = discover_local_stt_runtime,
    ) -> None:
        self._socket_path = socket_path
        self._injected_transcribe = transcribe_fn
        self._injected_preview = preview_fn
        self._discover = runtime_discoverer
        self._lock = asyncio.Lock()
        self._runner: web.AppRunner | None = None
        self._owns_socket = False
        self._bound_path: Path | None = None
        self._atexit_registered = False

    def socket_path(self) -> Path:
        return self._socket_path if self._socket_path is not None else voice_socket_path()

    def is_running(self) -> bool:
        return self._runner is not None and self.socket_path().exists()

    def _cleanup_sync(self) -> None:
        if self._owns_socket and self._bound_path is not None:
            try:
                self._bound_path.unlink(missing_ok=True)
            except OSError:
                pass
            self._owns_socket = False

    async def ensure_started(self) -> tuple[bool, str | None]:
        """Ensure a local voice supervisor is listening on ``voice.sock``.

        Returns ``(True, None)`` when ready, or ``(False, diagnostic_message)``.
        """
        if os.environ.get("LENS_LOCAL_VOICE_AUTOSTART") == "0":
            return False, (
                "Voice unavailable: local speech service is not running "
                "(auto-start disabled) — start the voice worker or check Voice settings."
            )

        async with self._lock:
            path = self.socket_path()
            if self._runner is not None:
                if await _socket_is_ready(path):
                    return True, None
                try:
                    await self._runner.cleanup()
                except Exception:
                    pass
                self._runner = None
                self._cleanup_sync()
            if await _socket_is_ready(path):
                # Respect an existing live external supervisor (e.g. Colab tunnel).
                return True, None

            if self._injected_transcribe is not None:
                transcribe_fn = self._injected_transcribe
                preview_fn = self._injected_preview
            else:
                runtime, missing_reason = self._discover()
                if runtime is None:
                    return False, missing_reason or (
                        "Voice unavailable: local speech service is not running — check Voice settings."
                    )
                transcribe_fn = _make_transcribe_fn(runtime)
                preview_fn = _make_preview_fn(runtime)

            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                try:
                    os.chmod(path.parent, 0o700)
                except OSError:
                    pass
                try:
                    lst = os.lstat(path)
                except FileNotFoundError:
                    lst = None
                if lst is not None:
                    if not stat.S_ISSOCK(lst.st_mode):
                        return False, (
                            "Voice unavailable: local speech socket path is occupied by a non-socket file — "
                            "remove it or check Voice settings."
                        )
                    # Remove stale, non-listening socket before binding.
                    path.unlink(missing_ok=True)
                app = _create_local_stt_app(transcribe_fn, preview_fn=preview_fn)
                runner = web.AppRunner(app, access_log=None)
                await runner.setup()
                site = web.UnixSite(runner, str(path))
                await site.start()
                try:
                    os.chmod(path, 0o600)
                except OSError:
                    pass
                self._runner = runner
                self._bound_path = path
                self._owns_socket = True
                if not self._atexit_registered:
                    atexit.register(self._cleanup_sync)
                    self._atexit_registered = True
                logger.info("[voice.local_stt.started] local STT worker listening on %s", path)
                return True, None
            except Exception as exc:
                logger.warning("[voice.local_stt.start_failed] %s", exc)
                return False, (
                    "Voice unavailable: local speech service could not start — "
                    "check Voice settings or restart Lens."
                )

    async def stop(self) -> None:
        async with self._lock:
            runner = self._runner
            self._runner = None
            if runner is not None:
                try:
                    await runner.cleanup()
                except Exception:
                    pass
            self._cleanup_sync()
