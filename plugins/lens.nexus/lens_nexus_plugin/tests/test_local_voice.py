"""Tests for T-1742: zero-config local desktop STT supervisor and actionable errors."""
from __future__ import annotations

import asyncio
import base64
import io
import os
import stat
from types import SimpleNamespace
import wave

from aiohttp import web
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.local_voice import (
    LocalVoiceSupervisor,
    PREVIEW_SILENCE_RMS_THRESHOLD,
    _clean_transcript,
    _pcm_rms,
    _transcribe_whisper_cli,
    discover_local_stt_runtime,
)
from lens_nexus_plugin.model_hub import Dictation, ModelHub, Route, Upload, describe
from lens_nexus_plugin.voice_commands import Choose, Model, VoiceCommands


class Store(dict):
    set = dict.__setitem__


@pytest.mark.loopback
def test_zero_config_local_stt_autostart_and_e2e_dictation(tmp_path):
    received: list[tuple[bytes, str, str | None]] = []

    def fake_transcribe(audio: bytes, filename: str, prompt: str | None) -> str:
        received.append((audio, filename, prompt))
        return "desktop dictation works"

    sock = tmp_path / "model-hub" / "voice.sock"
    supervisor = LocalVoiceSupervisor(socket_path=sock, transcribe_fn=fake_transcribe)

    async def run():
        try:
            host = SimpleNamespace(storage=Store())
            voice = VoiceCommands(host, local_supervisor=supervisor)
            hub = ModelHub(voice, local_supervisor=supervisor)
            registry = await hub.model_registry()
            stt = next(m for m in registry.models if m.type == "speech-to-text")
            tts = next(m for m in registry.models if m.type == "text-to-speech")
            assert stt.enabled is True
            assert stt.disabledReason is None

            stt_route = Route(name=stt.name, type=stt.type, revision=stt.revision)
            ready = await hub.model_ready(stt_route)
            assert ready.warming is False
            assert supervisor.is_running()
            assert sock.exists()
            assert stat.S_IMODE(os.lstat(sock).st_mode) == 0o600
            assert stat.S_IMODE(os.lstat(sock.parent).st_mode) == 0o700

            stream = await hub.model_listen(
                Dictation(
                    name=stt.name,
                    type=stt.type,
                    revision=stt.revision,
                    before="hello",
                    recent="T-1742",
                )
            )
            await hub.model_upload(
                Upload(
                    stream=stream.stream,
                    index=0,
                    mimeType="audio/webm",
                    audioBase64=base64.b64encode(b"fake-audio-bytes").decode("ascii"),
                )
            )
            await hub.model_finish(stream)
            result = await hub.model_pull(stream)
            assert result.done is True
            assert result.failed is False
            assert result.text == "desktop dictation works"
            assert len(received) == 1
            assert received[0][0] == b"fake-audio-bytes"
            assert received[0][2] and "T-1742" in received[0][2]

            # TTS must not falsely report ready on the STT-only local supervisor.
            tts_route = Route(name=tts.name, type=tts.type, revision=tts.revision)
            with pytest.raises(PluginCommandError, match="local text-to-speech service is not running"):
                await hub.model_ready(tts_route)
        finally:
            await supervisor.stop()

    asyncio.run(run())
    assert not sock.exists()


@pytest.mark.loopback
def test_respects_existing_external_voice_socket(tmp_path):
    sock = tmp_path / "voice.sock"

    async def external_ready(_req):
        return web.Response(status=204)

    async def external_transcribe(_req):
        return web.json_response({"text": "from external worker"})

    def must_not_run(*_args):
        raise AssertionError("built-in local STT worker must not hijack an active external socket")

    async def run():
        app = web.Application()
        app.router.add_post("/v1/ready", external_ready)
        app.router.add_post("/v1/audio/transcriptions", external_transcribe)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.UnixSite(runner, str(sock))
        await site.start()
        supervisor = LocalVoiceSupervisor(socket_path=sock, transcribe_fn=must_not_run)
        try:
            voice = VoiceCommands(SimpleNamespace(storage=Store()), local_supervisor=supervisor)
            hub = ModelHub(voice, local_supervisor=supervisor)
            stt = (await hub.model_registry()).models[0]
            route = Route(name=stt.name, type=stt.type, revision=stt.revision)
            assert (await hub.model_ready(route)).warming is False
            assert not supervisor.is_running()

            stream = await hub.model_listen(Dictation(name=stt.name, type=stt.type, revision=stt.revision))
            await hub.model_upload(
                Upload(
                    stream=stream.stream,
                    index=0,
                    mimeType="audio/webm",
                    audioBase64=base64.b64encode(b"external-audio").decode("ascii"),
                )
            )
            await hub.model_finish(stream)
            reply = await hub.model_pull(stream)
            assert reply.text == "from external worker"
        finally:
            await supervisor.stop()
            await runner.cleanup()

    asyncio.run(run())


def test_refuses_non_socket_file_at_socket_path(tmp_path):
    non_socket = tmp_path / "voice.sock"
    non_socket.write_text("keep-me", encoding="utf-8")
    supervisor = LocalVoiceSupervisor(socket_path=non_socket, transcribe_fn=lambda *_: "ok")

    started, reason = asyncio.run(supervisor.ensure_started())
    assert started is False
    assert reason and "non-socket file" in reason
    assert non_socket.read_text(encoding="utf-8") == "keep-me"


def test_specific_diagnostics_never_leak_secrets(tmp_path, monkeypatch):
    # 1. API-key model reports disabledReason and specific error without leaking keyRef.
    keyed = Model(
        type="speech-to-text",
        name="whisper-cloud",
        endpoint="https://api.example.com/v1",
        keyRef="secret://super-private-key-name",
    )
    entry = describe(keyed)
    assert entry.enabled is False
    assert entry.disabledReason == "api_key_unsupported"

    async def run():
        storage = Store(speechModels=[keyed.model_dump()])
        voice = VoiceCommands(SimpleNamespace(storage=storage))
        hub = ModelHub(voice)
        with pytest.raises(PluginCommandError, match="API key") as exc_key:
            await voice.voice_binding(Choose(type="speech-to-text"))
        assert "super-private-key-name" not in str(exc_key.value)

        with pytest.raises(PluginCommandError, match="API key") as exc_hub:
            await hub.model_ready(Route(name=entry.name, type=entry.type, revision=entry.revision))
        assert "super-private-key-name" not in str(exc_hub.value)

        # 2. Explicitly disabled / empty models list names the missing enabled model.
        empty_voice = VoiceCommands(SimpleNamespace(storage=Store(speechModels=[])))
        with pytest.raises(PluginCommandError, match="no speech-to-text model is enabled"):
            await empty_voice.voice_binding(Choose(type="speech-to-text"))

        # 3. Missing local runtime names missing components explicitly.
        sup_missing = LocalVoiceSupervisor(
            socket_path=tmp_path / "missing.sock",
            runtime_discoverer=lambda: (
                None,
                "Voice unavailable: local speech service is not running and whisper-cli, a Whisper GGML model (.bin) was not found — install whisper-cli + a model or configure a custom endpoint in Voice settings.",
            ),
        )
        hub_missing = ModelHub(VoiceCommands(SimpleNamespace(storage=Store()), local_supervisor=sup_missing), local_supervisor=sup_missing)
        default_stt = (await hub_missing.model_registry()).models[0]
        with pytest.raises(PluginCommandError, match="whisper-cli"):
            await hub_missing.model_ready(
                Route(name=default_stt.name, type=default_stt.type, revision=default_stt.revision)
            )

        # 4. Auto-start disabled names the reason cleanly.
        monkeypatch.setenv("LENS_LOCAL_VOICE_AUTOSTART", "0")
        sup_off = LocalVoiceSupervisor(socket_path=tmp_path / "off.sock")
        ok, why = await sup_off.ensure_started()
        assert ok is False
        assert why and "auto-start disabled" in why

    asyncio.run(run())


def test_transcript_cleaning_and_whisper_cli_smoke(tmp_path, monkeypatch):
    assert _clean_transcript("  [BLANK_AUDIO]\n") == ""
    assert _clean_transcript("  hello   \n  world \n [BLANK_AUDIO] ") == "hello world"

    # Discovery ignores partial .tmp and tiny files when no env override is set.
    monkeypatch.delenv("LENS_WHISPER_CLI", raising=False)
    monkeypatch.delenv("LENS_WHISPER_MODEL_PATH", raising=False)
    monkeypatch.delenv("LENS_FFMPEG_BIN", raising=False)
    fake_home = tmp_path / "home"
    models_dir = fake_home / ".cache/hyperframes/whisper/models"
    models_dir.mkdir(parents=True)
    (models_dir / "ggml-base.en.bin.tmp").write_bytes(b"0" * 1024)
    (models_dir / "ggml-tiny.en.bin").write_bytes(b"0" * 1024)
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setattr("lens_nexus_plugin.local_voice._faster_whisper_available", lambda: False)
    monkeypatch.setattr("lens_nexus_plugin.local_voice._find_whisper_cli", lambda: None)
    runtime, reason = discover_local_stt_runtime()
    assert runtime is None
    assert reason and "whisper-cli" in reason and "Whisper GGML model" in reason


def test_real_whisper_cli_smoke_if_installed():
    runtime, _reason = discover_local_stt_runtime()
    if runtime is None or runtime.kind != "whisper-cli":
        pytest.skip("whisper-cli + GGML model + ffmpeg not installed in this environment")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setparams((1, 2, 16000, 0, "NONE", ""))
        w.writeframes(b"\x00\x00" * 8000)  # 0.5s of silence
    text = _transcribe_whisper_cli(runtime, buf.getvalue(), "smoke.wav", "Egregore Lens")
    assert isinstance(text, str)
    # Preview mode skips pure silence without spawning whisper-cli or hallucinating text.
    assert _transcribe_whisper_cli(runtime, buf.getvalue(), "smoke.wav", "Egregore Lens", preview=True) == ""


@pytest.mark.loopback
def test_streaming_preview_updates_and_preempts_for_accurate_final(tmp_path):
    import threading
    import time

    preview_calls: list[bytes] = []
    final_calls: list[bytes] = []
    preview_cancelled = threading.Event()
    preview_started = threading.Event()

    def fake_preview(audio: bytes, _filename: str, _prompt: str | None, cancel: threading.Event | None) -> str:
        preview_calls.append(audio)
        if len(preview_calls) == 1:
            return "hello"
        if len(preview_calls) == 2:
            return "hello world"
        # Third preview simulates a slow in-flight chunk when user taps Stop;
        # final pass must preempt it immediately instead of blocking.
        preview_started.set()
        if cancel is not None and cancel.wait(timeout=5.0):
            preview_cancelled.set()
            return ""
        return "should have been cancelled"

    def fake_final(audio: bytes, _filename: str, _prompt: str | None) -> str:
        final_calls.append(audio)
        return "Hello world, final accurate pass."

    sock = tmp_path / "model-hub" / "voice.sock"
    supervisor = LocalVoiceSupervisor(
        socket_path=sock,
        transcribe_fn=fake_final,
        preview_fn=fake_preview,
    )

    async def run():
        try:
            host = SimpleNamespace(storage=Store())
            voice = VoiceCommands(host, local_supervisor=supervisor)
            hub = ModelHub(voice, local_supervisor=supervisor)
            stt = next(m for m in (await hub.model_registry()).models if m.type == "speech-to-text")
            route = Route(name=stt.name, type=stt.type, revision=stt.revision)
            assert (await hub.model_ready(route)).warming is False

            stream = await hub.model_listen(
                Dictation(name=stt.name, type=stt.type, revision=stt.revision, recent="T-1783")
            )
            session = hub.streams[stream.stream]

            # Chunk 0 kicks off preview #1 in the background without blocking upload.
            ack0 = await hub.model_upload(
                Upload(
                    stream=stream.stream,
                    index=0,
                    mimeType="audio/webm",
                    audioBase64=base64.b64encode(b"chunk-0-").decode("ascii"),
                )
            )
            assert ack0.stream == stream.stream
            assert session.preview_task is not None
            await session.preview_task

            # Simulate throttle elapsed; chunk 1 surfaces preview #1 and kicks off preview #2.
            session.last_preview_at = 0.0
            ack1 = await hub.model_upload(
                Upload(
                    stream=stream.stream,
                    index=1,
                    mimeType="audio/webm",
                    audioBase64=base64.b64encode(b"chunk-1-").decode("ascii"),
                )
            )
            assert ack1.preview == "hello"
            await session.preview_task

            # Chunk 2 surfaces updated preview #2 and starts slow preview #3.
            session.last_preview_at = 0.0
            ack2 = await hub.model_upload(
                Upload(
                    stream=stream.stream,
                    index=2,
                    mimeType="audio/webm",
                    audioBase64=base64.b64encode(b"chunk-2").decode("ascii"),
                )
            )
            assert ack2.preview == "hello world"
            deadline = time.monotonic() + 3.0
            while not preview_started.is_set() and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert preview_started.is_set()

            # Finish immediately preempts preview #3 and runs the full pass on all bytes.
            await hub.model_finish(stream)
            result = await hub.model_pull(stream)
            assert result.done is True
            assert result.failed is False
            assert result.text == "Hello world, final accurate pass."
            assert preview_cancelled.is_set()
            assert final_calls == [b"chunk-0-chunk-1-chunk-2"]
            assert len(session.buffer) == 0
        finally:
            await supervisor.stop()

    asyncio.run(run())


def test_pcm_rms_silence_gate():
    assert _pcm_rms(b"") == 0.0
    assert _pcm_rms(b"\x00\x00" * 1600) == 0.0
    assert _pcm_rms(b"\x00\x00" * 1600) < PREVIEW_SILENCE_RMS_THRESHOLD
    loud = (b"\x00\x20" + b"\x00\xe0") * 800  # +/- 8192 amplitude
    assert _pcm_rms(loud) > PREVIEW_SILENCE_RMS_THRESHOLD
