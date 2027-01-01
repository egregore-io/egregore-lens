"""Background local ffmpeg MP4 render engine with progress, cancel, and restart recovery."""
from __future__ import annotations

from fractions import Fraction
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any

from .ffmpeg_runtime import ensure_ffmpeg, locate_ffmpeg
from .media_file import HEAD_SIZE, abandoned, pack_head, require_room, unpack_head

SAMPLE_VIDEO = Path(__file__).resolve().parent.parent / "assets" / "context.webm"
FPS_BASE = 30.0


def _read_media_to_temp(space_root: Path, media_id: str, dest: Path) -> Path:
    src = space_root / f"{media_id}.media"
    if not src.is_file() or src.is_symlink():
        raise FileNotFoundError(f"Missing media copy {media_id}")
    with open(src, "rb") as stream:
        size, _mime = unpack_head(stream.read(HEAD_SIZE))
        require_room(dest.parent, size)
        with open(dest, "wb") as out:
            remaining = size
            while remaining > 0:
                buf = stream.read(min(1024 * 1024, remaining))
                if not buf:
                    raise ValueError("Incomplete media file")
                out.write(buf)
                remaining -= len(buf)
    return dest


def _store_media_from_file(space_root: Path, src: Path, mime: str = "video/mp4") -> str:
    size = src.stat().st_size
    if size <= 0:
        raise ValueError("Empty render output")
    require_room(space_root, size)
    key = uuid.uuid4().hex
    part = space_root / f"{key}.part"
    final = space_root / f"{key}.media"
    try:
        with open(part, "wb") as out, open(src, "rb") as inp:
            out.write(pack_head(size, mime))
            shutil.copyfileobj(inp, out, 1024 * 1024)
            out.flush()
            os.fsync(out.fileno())
        os.replace(part, final)
        return key
    finally:
        part.unlink(missing_ok=True)


def _ass_timestamp(sec: float) -> str:
    cs = max(0, int(round(sec * 100)))
    h = cs // 360000
    m = (cs % 360000) // 6000
    s = (cs % 6000) // 100
    c = cs % 100
    return f"{h}:{m:02d}:{s:02d}.{c:02d}"


def _escape_ass_text(text: str) -> str:
    return (
        text.replace("\\", r"\\")
        .replace("{", r"\{")
        .replace("}", r"\}")
        .replace("\r\n", r"\N")
        .replace("\n", r"\N")
    )


def _text_overlays_to_ass(
    overlays: list[dict[str, Any]],
    *,
    width: int,
    height: int,
    export_start: int,
    export_end: int,
    speed: float,
) -> str:
    font_size = max(14, int(round(width * 0.036)))
    bold_size = max(18, int(round(width * 0.052)))
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Quiet,DejaVu Sans,{font_size},&H00FCF8F8,&H00FCF8F8,&H38050505,&H38050505,0,0,0,0,100,100,0,0,3,6,0,2,24,24,20,1",
        f"Style: LowerThird,DejaVu Sans,{font_size},&H00FCF8F8,&H00FCF8F8,&H38050505,&H38050505,0,0,0,0,100,100,0,0,3,6,0,1,24,24,20,1",
        f"Style: Chapter,DejaVu Sans,{bold_size},&H00FCF8F8,&H00FCF8F8,&H38050505,&H38050505,1,0,0,0,100,100,0,0,3,8,0,2,24,24,20,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    count = 0
    for idx, ov in enumerate(overlays):
        text = str(ov.get("text") or "").strip()
        if not text:
            continue
        s_frame = max(export_start, int(ov.get("start", 0)))
        e_frame = min(export_end, int(ov.get("end", 0)))
        if e_frame <= s_frame:
            continue
        t0 = (s_frame - export_start) / (FPS_BASE * speed)
        t1 = (e_frame - export_start) / (FPS_BASE * speed)
        bottom_pct = max(0.0, min(90.0, float(ov.get("bottomPct", 6.0))))
        margin_v = max(8, int(round(height * bottom_pct / 100.0)))
        style_raw = str(ov.get("style") or "Quiet title")
        style_name = "Chapter" if style_raw == "Chapter" else "LowerThird" if style_raw == "Lower third" else "Quiet"
        lines.append(
            f"Dialogue: {idx},{_ass_timestamp(t0)},{_ass_timestamp(t1)},{style_name},,0,0,{margin_v},,{_escape_ass_text(text)}"
        )
        count += 1
    return "\n".join(lines) + "\n" if count else ""


def _vtt_to_srt(vtt_text: str) -> str:
    """Convert simple WebVTT cues into SRT for ffmpeg subtitles burn-in."""
    blocks = re.split(r"\r?\n\r?\n+", vtt_text.strip())
    out = []
    idx = 1
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines or lines[0].upper().startswith("WEBVTT"):
            continue
        if "-->" in lines[0]:
            timing = lines[0].replace(".", ",")
            body = "\n".join(lines[1:])
        elif len(lines) >= 2 and "-->" in lines[1]:
            timing = lines[1].replace(".", ",")
            body = "\n".join(lines[2:])
        else:
            continue
        if body:
            out.append(f"{idx}\n{timing}\n{body}\n")
            idx += 1
    return "\n".join(out)


def _has_audio_stream(ffprobe: str, path: Path, ffmpeg: str = "") -> bool:
    try:
        if ffprobe:
            res = subprocess.run(
                [ffprobe, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(path)],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            return bool(res.stdout.strip())
        if ffmpeg:
            res = subprocess.run([ffmpeg, "-hide_banner", "-i", str(path)], capture_output=True, text=True, timeout=15, check=False)
            return " Audio: " in (res.stderr or "")
        return False
    except Exception:
        return False


def _pick_video_encoder(ffmpeg: str) -> list[str]:
    try:
        res = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=10, check=False)
        text = res.stdout
        if " libx264 " in text:
            return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"]
        if " h264_videotoolbox " in text:
            return ["-c:v", "h264_videotoolbox", "-pix_fmt", "yuv420p"]
        if " libopenh264 " in text:
            return ["-c:v", "libopenh264", "-pix_fmt", "yuv420p"]
    except Exception:
        pass
    return ["-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p"]


def _atempo_chain(speed: float) -> str:
    """ffmpeg atempo supports 0.5..2.0 per stage; chain safely for 0.25..2.0."""
    s = max(0.25, min(2.0, float(speed)))
    if s < 0.5:
        return f"atempo=0.5,atempo={s / 0.5:.4f}"
    return f"atempo={s:.4f}"


def _db_to_linear(db: float) -> float:
    if db <= -59.5:
        return 0.0
    return 10.0 ** (max(-60.0, min(24.0, float(db))) / 20.0)


def _channel_strip_filters(channel: dict[str, Any] | None) -> list[str]:
    """Translate a per-sound-layer mixer ChannelStrip into matching FFmpeg audio filters."""
    if not isinstance(channel, dict):
        return []
    out: list[str] = []
    gain_db = max(-24.0, min(24.0, float(channel.get("gain", 0.0))))
    if abs(gain_db) > 0.05:
        out.append(f"volume={_db_to_linear(gain_db):.4f}")

    enabled = channel.get("enabled") if isinstance(channel.get("enabled"), dict) else {}
    if enabled.get("eq"):
        eq_vals = channel.get("eq") if isinstance(channel.get("eq"), list) else []
        bands = [
            max(-18.0, min(18.0, float(eq_vals[i]))) if i < len(eq_vals) else 0.0
            for i in range(4)
        ]
        if abs(bands[0]) > 0.05:
            out.append(f"lowshelf=f=100:g={bands[0]:.2f}")
        if abs(bands[1]) > 0.05:
            out.append(f"equalizer=f=400:t=q:w=1.0:g={bands[1]:.2f}")
        if abs(bands[2]) > 0.05:
            out.append(f"equalizer=f=2200:t=q:w=1.0:g={bands[2]:.2f}")
        if abs(bands[3]) > 0.05:
            out.append(f"highshelf=f=8000:g={bands[3]:.2f}")

    if enabled.get("noise"):
        noise_amt = max(0.0, min(100.0, float(channel.get("noise", 0.0))))
        if noise_amt > 0.5:
            hp_f = 60.0 + noise_amt * 1.4
            lp_f = max(4000.0, 16000.0 - noise_amt * 60.0)
            out.append(f"highpass=f={hp_f:.1f}")
            out.append(f"lowpass=f={lp_f:.1f}")
        de_ess = max(0.0, min(100.0, float(channel.get("deEss", 0.0))))
        if de_ess > 0.5:
            cut_db = -(de_ess / 100.0) * 12.0
            out.append(f"equalizer=f=6500:t=q:w=2.4:g={cut_db:.2f}")

    if enabled.get("comp"):
        thr_db = max(-60.0, min(0.0, float(channel.get("threshold", -18.0))))
        ratio = max(1.0, min(20.0, float(channel.get("ratio", 3.0))))
        makeup_db = max(0.0, min(24.0, float(channel.get("makeup", 0.0))))
        thr_lin = max(0.000976563, min(1.0, 10.0 ** (thr_db / 20.0)))
        makeup_lin = max(1.0, min(64.0, 10.0 ** (makeup_db / 20.0)))
        out.append(
            f"acompressor=threshold={thr_lin:.6f}:ratio={ratio:.2f}:attack=10:release=200:makeup={makeup_lin:.4f}"
        )

    if enabled.get("room"):
        reverb = max(0.0, min(100.0, float(channel.get("reverb", 0.0))))
        delay = max(0.0, min(100.0, float(channel.get("delay", 0.0))))
        delays: list[str] = []
        decays: list[str] = []
        if reverb > 0.5:
            rev_d = max(0.05, min(0.65, (reverb / 100.0) * 0.55))
            delays.extend(["45", "95"])
            decays.extend([f"{rev_d:.3f}", f"{rev_d * 0.6:.3f}"])
        if delay > 0.5:
            del_d = max(0.05, min(0.65, (delay / 100.0) * 0.45))
            delays.append("220")
            decays.append(f"{del_d:.3f}")
        if delays:
            out.append(f"aecho=0.8:0.88:{'|'.join(delays)}:{'|'.join(decays)}")

    pan = max(-100.0, min(100.0, float(channel.get("pan", 0.0))))
    if abs(pan) > 0.5:
        p = pan / 100.0
        # Mirror W3C Web Audio StereoPannerNode equal-power stereo panning with crossfeed.
        if p <= 0.0:
            x = p + 1.0
            gain_l = math.cos(x * math.pi / 2.0)
            gain_r = math.sin(x * math.pi / 2.0)
            c0_expr = f"1.0000*c0+{gain_l:.4f}*c1"
            c1_expr = f"{gain_r:.4f}*c1"
        else:
            x = p
            gain_l = math.cos(x * math.pi / 2.0)
            gain_r = math.sin(x * math.pi / 2.0)
            c0_expr = f"{gain_l:.4f}*c0"
            c1_expr = f"{gain_r:.4f}*c0+1.0000*c1"
        out.append("aformat=channel_layouts=stereo")
        out.append(f"pan=stereo|c0={c0_expr}|c1={c1_expr}")

    fader_db = max(-60.0, min(12.0, float(channel.get("db", 0.0))))
    out.append(f"volume={_db_to_linear(fader_db):.4f}")
    return out


class RenderManager:
    """Manages local background ffmpeg render jobs with disk-backed restart recovery."""

    def __init__(self, runtime_root: Path):
        self.runtime_root = runtime_root
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._cancelled: set[str] = set()
        self._ensure_lock = threading.Lock()
        self._ffmpeg_progress: dict[str, Any] = {}

    def _job_file(self, space_root: Path, job_id: str) -> Path:
        jobs_dir = space_root / "jobs"
        jobs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        return jobs_dir / f"{job_id}.json"

    def _save_job(self, space_root: Path, state: dict[str, Any]) -> None:
        path = self._job_file(space_root, state["jobId"])
        tmp = path.with_suffix(".tmp")
        try:
            tmp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)

    def _update(self, space_root: Path, job_id: str, **fields: Any) -> dict[str, Any]:
        with self._lock:
            cur = self._jobs.get(job_id, {"jobId": job_id, "status": "queued", "progress": 0})
            cur.update(fields)
            self._jobs[job_id] = cur
            snapshot = dict(cur)
        self._save_job(space_root, snapshot)
        return snapshot

    def ffmpeg_status(self) -> dict[str, Any]:
        base = locate_ffmpeg(self.runtime_root)
        with self._lock:
            if self._ffmpeg_progress.get("downloading"):
                return {**base, **self._ffmpeg_progress}
        return base

    def ffmpeg_ensure(self) -> dict[str, Any]:
        with self._ensure_lock:
            def on_prog(pct: int, msg: str) -> None:
                with self._lock:
                    self._ffmpeg_progress = {"downloading": True, "progress": pct, "message": msg}
            try:
                res = ensure_ffmpeg(self.runtime_root, on_prog)
                with self._lock:
                    self._ffmpeg_progress = {}
                return res
            except Exception as exc:
                with self._lock:
                    self._ffmpeg_progress = {}
                return {
                    "available": False,
                    "source": "missing",
                    "error": str(exc),
                }

    def status(self, space_root: Path, job_id: str) -> dict[str, Any]:
        with self._lock:
            if job_id in self._jobs:
                return dict(self._jobs[job_id])
        path = self._job_file(space_root, job_id)
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            # A job recorded as running/queued/provisioning on disk with no live process was interrupted by restart.
            if data.get("status") in ("provisioning", "queued", "running"):
                data["status"] = "failed"
                data["error"] = "Export was interrupted by a restart. Click Retry export to run it again."
                data["retryable"] = True
                self._save_job(space_root, data)
            return data
        return {"jobId": job_id, "status": "failed", "progress": 0, "error": "Unknown render job.", "retryable": True}

    def cancel(self, space_root: Path, job_id: str) -> dict[str, Any]:
        with self._lock:
            self._cancelled.add(job_id)
            proc = self._procs.get(job_id)
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        return self._update(space_root, job_id, status="cancelled", stage="Cancelled", retryable=True)

    def start(self, space_root: Path, req: dict[str, Any]) -> dict[str, Any]:
        job_id = str(req["jobId"])
        with self._lock:
            self._cancelled.discard(job_id)
        initial = self._update(space_root, job_id, status="queued", progress=0, stage="Preparing export…", error=None, output=None, retryable=False)
        thread = threading.Thread(target=self._run_job, args=(space_root, job_id, dict(req)), daemon=True)
        thread.start()
        return initial

    def _run_job(self, space_root: Path, job_id: str, req: dict[str, Any]) -> None:
        # Beside the media: the folder for temporary files is held in RAM on many computers.
        self.runtime_root.mkdir(parents=True, exist_ok=True)
        for path in abandoned(self.runtime_root, "render-*"):
            shutil.rmtree(path, ignore_errors=True)
        tmp_dir = Path(tempfile.mkdtemp(prefix="render-", dir=self.runtime_root))
        try:
            # 1. Ensure ffmpeg/ffprobe (system first, else pinned LGPL auto-download into plugin runtime).
            loc = locate_ffmpeg(self.runtime_root)
            if not loc["available"]:
                self._update(space_root, job_id, status="provisioning", progress=5, stage="Downloading ffmpeg…")
                def prog(pct: int, msg: str) -> None:
                    self._update(space_root, job_id, status="provisioning", progress=min(20, max(5, pct // 5)), stage=msg)
                with self._ensure_lock:
                    loc = ensure_ffmpeg(self.runtime_root, prog)

            if self._is_cancelled(job_id):
                return

            ffmpeg = loc["ffmpeg"]
            ffprobe = loc["ffprobe"]
            self._update(space_root, job_id, status="running", progress=10, stage="Preparing media…")

            media_id = req.get("mediaId")
            if media_id:
                src_video = _read_media_to_temp(space_root, media_id, tmp_dir / "source.media")
            else:
                src_video = SAMPLE_VIDEO

            if not src_video.is_file():
                raise FileNotFoundError("Source video file is unavailable.")

            # Resolve timeline clips intersecting requested [start, end)
            clips = req.get("clips") or [{"start": 0, "end": max(1, int(req.get("end", 30)))}]
            export_start = max(0, int(req.get("start", 0)))
            export_end = max(export_start + 1, int(req.get("end", export_start + 30)))
            segments: list[tuple[float, float]] = []
            cursor = 0
            for c in clips:
                c_start = int(c["start"])
                c_end = int(c["end"])
                c_len = max(0, c_end - c_start)
                seg_a = max(cursor, export_start)
                seg_b = min(cursor + c_len, export_end)
                if seg_b > seg_a:
                    src_a = (c_start + (seg_a - cursor)) / FPS_BASE
                    src_b = (c_start + (seg_b - cursor)) / FPS_BASE
                    segments.append((src_a, src_b))
                cursor += c_len
            if not segments:
                segments = [(export_start / FPS_BASE, export_end / FPS_BASE)]

            speed = float(req.get("speed") or 1.0)
            speed = speed if speed in (0.25, 0.5, 0.75, 1.0, 1.5, 2.0) else 1.0
            total_out_sec = max(0.05, sum(b - a for a, b in segments) / speed)

            width = max(16, int(req.get("width") or 1280))
            height = max(16, int(req.get("height") or 720))
            # H.264 yuv420p requires even dimensions
            width += width % 2
            height += height % 2
            fps = int(req.get("fps") or 30)
            fps = fps if fps in (24, 30, 60) else 30

            has_src_audio = _has_audio_stream(ffprobe, src_video, ffmpeg)
            cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-i", str(src_video)]

            next_input = 1
            # Optional discrete audio clips (independent of picture cuts) + legacy soundLayers/stems.
            raw_sound_layers = req.get("soundLayers")
            raw_sound_clips = req.get("soundClips")
            stem_inputs: list[tuple[str, str, int, float, dict[str, Any] | None]] = []
            sound_clip_inputs: list[tuple[str, str, int, dict[str, Any]]] = []
            cached_audio_paths: dict[str, Path] = {}

            def _audio_path_for(media_id: str) -> Path:
                if media_id not in cached_audio_paths:
                    cached_audio_paths[media_id] = _read_media_to_temp(
                        space_root, media_id, tmp_dir / f"aud_{len(cached_audio_paths)}.audio"
                    )
                return cached_audio_paths[media_id]

            if isinstance(raw_sound_layers, list):
                for idx_s, lane in enumerate(raw_sound_layers):
                    if not isinstance(lane, dict) or lane.get("muted") or not lane.get("mediaId"):
                        continue
                    level = max(0.0, min(1.5, float(lane.get("level", 100)) / 100.0))
                    ch_cfg = lane.get("channel") if isinstance(lane.get("channel"), dict) else None
                    if level <= 0.0 or (ch_cfg and _db_to_linear(float(ch_cfg.get("db", 0.0))) <= 0.0):
                        continue
                    stem_file = _audio_path_for(str(lane["mediaId"]))
                    cmd.extend(["-i", str(stem_file)])
                    role = str(lane.get("role") or "")
                    stem_inputs.append((f"sl_{idx_s}", role, next_input, level, ch_cfg))
                    next_input += 1
            elif not isinstance(raw_sound_clips, list):
                stems = req.get("stems") or {}
                for track in ("Voice", "Music", "Effects"):
                    lane = stems.get(track)
                    if not lane or lane.get("muted") or not lane.get("id"):
                        continue
                    level = max(0.0, min(1.0, float(lane.get("level", 100)) / 100.0))
                    if level <= 0.0:
                        continue
                    stem_file = _audio_path_for(str(lane["id"]))
                    cmd.extend(["-i", str(stem_file)])
                    stem_inputs.append((track.lower(), track, next_input, level, None))
                    next_input += 1

            if isinstance(raw_sound_clips, list):
                for idx_c, sc in enumerate(raw_sound_clips):
                    if not isinstance(sc, dict) or not sc.get("mediaId"):
                        continue
                    sc_start = int(sc.get("start", 0))
                    sc_end = int(sc.get("end", 0))
                    if min(export_end, sc_end) <= max(export_start, sc_start):
                        continue
                    level = max(0.0, min(1.5, float(sc.get("level", 100)) / 100.0))
                    ch_cfg = sc.get("channel") if isinstance(sc.get("channel"), dict) else None
                    if level <= 0.0 or (ch_cfg and _db_to_linear(float(ch_cfg.get("db", 0.0))) <= 0.0):
                        continue
                    clip_file = _audio_path_for(str(sc["mediaId"]))
                    cmd.extend(["-i", str(clip_file)])
                    role = str(sc.get("role") or "")
                    sound_clip_inputs.append((f"sc_{idx_c}", role, next_input, sc))
                    next_input += 1

            # Optional picture overlay inputs (any number of upper picture layers).
            raw_pic_overlays = req.get("pictureOverlays")
            pic_overlay_specs: list[tuple[int, dict[str, Any]]] = []
            if isinstance(raw_pic_overlays, list) and raw_pic_overlays:
                cached_ov_paths: dict[str, Path] = {}
                for ov_idx, ov in enumerate(raw_pic_overlays):
                    if not isinstance(ov, dict):
                        continue
                    s_ov = max(export_start, int(ov.get("start", 0)))
                    e_ov = min(export_end, int(ov.get("end", 0)))
                    if e_ov <= s_ov:
                        continue
                    ov_media_id = ov.get("mediaId")
                    if ov_media_id:
                        key_m = str(ov_media_id)
                        if key_m not in cached_ov_paths:
                            cached_ov_paths[key_m] = _read_media_to_temp(
                                space_root, key_m, tmp_dir / f"ov_{len(cached_ov_paths)}.media"
                            )
                        ov_path = cached_ov_paths[key_m]
                    else:
                        ov_path = src_video
                    cmd.extend(["-i", str(ov_path)])
                    pic_overlay_specs.append((next_input, ov))
                    next_input += 1

            # Build filter_complex for trim/concat + picture/audio effects
            filters: list[str] = []
            v_labels: list[str] = []
            a_labels: list[str] = []
            for i, (sa, sb) in enumerate(segments):
                filters.append(f"[0:v]trim=start={sa:.4f}:end={sb:.4f},setpts=PTS-STARTPTS[v{i}]")
                v_labels.append(f"[v{i}]")
                if has_src_audio:
                    filters.append(f"[0:a]atrim=start={sa:.4f}:end={sb:.4f},asetpts=PTS-STARTPTS[a{i}]")
                    a_labels.append(f"[a{i}]")

            if len(segments) > 1:
                if has_src_audio:
                    interleaved = "".join(f"{v}{a}" for v, a in zip(v_labels, a_labels))
                    filters.append(f"{interleaved}concat=n={len(segments)}:v=1:a=1[vcat][acat]")
                else:
                    filters.append(f"{''.join(v_labels)}concat=n={len(segments)}:v=1:a=0[vcat]")
            else:
                filters.append(f"{v_labels[0]}null[vcat]")
                if has_src_audio:
                    filters.append(f"{a_labels[0]}anull[acat]")

            # Video filters: speed, aspect/scale, explicit crop inset (uniform or per-span), color/filter, burn-in subtitles
            v_chain = []
            if abs(speed - 1.0) > 1e-3:
                v_chain.append(f"setpts=PTS/{speed:.4f}")
            v_chain.append(f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}")
            crop_ratios = {"16:9": 16.0 / 9.0, "1:1": 1.0, "9:16": 9.0 / 16.0}
            container_ratio = width / float(height) if height > 0 else 0.0
            raw_spans = req.get("cropSpans")
            if isinstance(raw_spans, list) and raw_spans and container_ratio > 0.0:
                v_chain.append(f"fps={fps}")
                for span in raw_spans:
                    target_ratio = crop_ratios.get(str(span.get("crop") or ""))
                    s_frame = max(0, int(span.get("start", 0)))
                    e_frame = max(s_frame, int(span.get("end", 0)))
                    if not target_ratio or e_frame <= s_frame:
                        continue
                    speed_frac = Fraction(str(speed))
                    n_first = math.ceil(Fraction(s_frame * fps, 30) / speed_frac)
                    n_last = math.ceil(Fraction(e_frame * fps, 30) / speed_frac) - 1
                    if n_last < n_first:
                        continue
                    enable = f"between(n\\,{n_first}\\,{n_last})"
                    if container_ratio > target_ratio + 0.01:
                        cw = max(2, int(round(height * target_ratio)) & ~1)
                        ix = max(0, (width - cw) // 2)
                        if ix > 0:
                            v_chain.append(f"drawbox=x=0:y=0:w={ix}:h={height}:color=#050505:t=fill:enable='{enable}'")
                            v_chain.append(f"drawbox=x={width - ix}:y=0:w={ix}:h={height}:color=#050505:t=fill:enable='{enable}'")
                    elif container_ratio < target_ratio - 0.01:
                        ch = max(2, int(round(width / target_ratio)) & ~1)
                        iy = max(0, (height - ch) // 2)
                        if iy > 0:
                            v_chain.append(f"drawbox=x=0:y=0:w={width}:h={iy}:color=#050505:t=fill:enable='{enable}'")
                            v_chain.append(f"drawbox=x=0:y={height - iy}:w={width}:h={iy}:color=#050505:t=fill:enable='{enable}'")
            else:
                target_ratio = crop_ratios.get(str(req.get("crop") or ""))
                if target_ratio and container_ratio > 0.0:
                    if container_ratio > target_ratio + 0.01:
                        cw = max(2, int(round(height * target_ratio)) & ~1)
                        v_chain.append(f"crop={cw}:{height},pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=#050505")
                    elif container_ratio < target_ratio - 0.01:
                        ch = max(2, int(round(width / target_ratio)) & ~1)
                        v_chain.append(f"crop={width}:{ch},pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=#050505")
                v_chain.append(f"fps={fps}")

            contrast = max(0.0, min(2.0, float(req.get("contrast", 100)) / 100.0))
            saturation = max(0.0, min(2.0, float(req.get("saturation", 100)) / 100.0))
            brightness = max(-1.0, min(1.0, (float(req.get("brightness", 100)) - 100.0) / 100.0))
            filt = str(req.get("filter") or "Original")
            if filt == "Monochrome":
                saturation = 0.0
            if abs(contrast - 1.0) > 0.01 or abs(saturation - 1.0) > 0.01 or abs(brightness) > 0.01:
                v_chain.append(f"eq=contrast={contrast:.3f}:saturation={saturation:.3f}:brightness={brightness:.3f}")
            if filt == "Warm":
                v_chain.append("colorbalance=rs=0.06:gs=0.02:bs=-0.05")

            if req.get("basePictureHidden"):
                v_chain.append("drawbox=x=0:y=0:w=iw:h=ih:color=#050505:t=fill")

            if req.get("captionsMode") == "Burn in" and req.get("subtitlesVtt"):
                srt_text = _vtt_to_srt(str(req["subtitlesVtt"]))
                if srt_text.strip():
                    srt_path = tmp_dir / "captions.srt"
                    srt_path.write_text(srt_text, encoding="utf-8")
                    escaped = str(srt_path).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
                    v_chain.append(f"subtitles='{escaped}'")

            cur_v = "[vbase]"
            filters.append(f"[vcat]{','.join(v_chain)}{cur_v}")

            speed_frac = Fraction(str(speed))
            for ov_i, (inp_idx, ov) in enumerate(pic_overlay_specs):
                ov_start = int(ov.get("start", 0))
                ov_end = int(ov.get("end", 0))
                clipped_start = max(export_start, ov_start)
                clipped_end = min(export_end, ov_end)
                if clipped_end <= clipped_start:
                    continue
                s_rel = clipped_start - export_start
                e_rel = clipped_end - export_start
                n_first = math.ceil(Fraction(s_rel * fps, 30) / speed_frac)
                n_last = math.ceil(Fraction(e_rel * fps, 30) / speed_frac) - 1
                if n_last < n_first:
                    continue
                ow = max(2, int(round(width * float(ov.get("w", 0.34)))) & ~1)
                oh = max(2, int(round(height * float(ov.get("h", 0.34)))) & ~1)
                ox = max(0, min(width - ow, int(round(width * float(ov.get("x", 0.6))))))
                oy = max(0, min(height - oh, int(round(height * float(ov.get("y", 0.04))))))
                src_offset_frames = max(0, clipped_start - ov_start)
                src_s = max(0.0, (float(ov.get("sourceStart", 0)) + src_offset_frames) / FPS_BASE)
                dur_s = max(0.05, (e_rel - s_rel) / FPS_BASE)
                start_out_s = s_rel / (FPS_BASE * speed)
                ov_chain = [
                    f"trim=start={src_s:.4f}:duration={dur_s:.4f}",
                    "setpts=PTS-STARTPTS",
                ]
                if abs(speed - 1.0) > 1e-3:
                    ov_chain.append(f"setpts=PTS/{speed:.4f}")
                if start_out_s > 0.0001:
                    ov_chain.append(f"setpts=PTS+{start_out_s:.6f}/TB")
                ov_chain.extend([
                    f"scale={ow}:{oh}:force_original_aspect_ratio=increase",
                    f"crop={ow}:{oh}",
                    f"fps={fps}",
                ])
                ov_lbl = f"[ovp{ov_i}]"
                next_v = f"[vc{ov_i}]"
                filters.append(f"[{inp_idx}:v]{','.join(ov_chain)}{ov_lbl}")
                filters.append(
                    f"{cur_v}{ov_lbl}overlay=x={ox}:y={oy}:eof_action=pass:enable='between(n\\,{n_first}\\,{n_last})'{next_v}"
                )
                cur_v = next_v

            raw_text_overlays = req.get("textOverlays")
            if isinstance(raw_text_overlays, list) and raw_text_overlays and req.get("captionsMode", "Burn in") != "None":
                ass_text = _text_overlays_to_ass(
                    raw_text_overlays,
                    width=width,
                    height=height,
                    export_start=export_start,
                    export_end=export_end,
                    speed=speed,
                )
                if ass_text:
                    ass_path = tmp_dir / "text_layers.ass"
                    ass_path.write_text(ass_text, encoding="utf-8")
                    escaped_ass = str(ass_path).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
                    filters.append(f"{cur_v}ass='{escaped_ass}'[vout]")
                    cur_v = "[vout]"

            if cur_v != "[vout]":
                filters.append(f"{cur_v}null[vout]")

            # Audio filters: source audio + discrete audio layers/stems + volume/fades/noise
            mix_inputs: list[str] = []
            if has_src_audio:
                a_chain = []
                if abs(speed - 1.0) > 1e-3:
                    a_chain.append(_atempo_chain(speed))
                if req.get("reduceNoise"):
                    a_chain.append("highpass=f=120,lowpass=f=7500")
                vol = max(0.0, min(1.0, float(req.get("volume", 100)) / 100.0))
                a_chain.append(f"volume={vol:.3f}")
                fade_in = max(0.0, float(req.get("fadeIn", 0)) / FPS_BASE)
                fade_out = max(0.0, float(req.get("fadeOut", 0)) / FPS_BASE)
                if fade_in > 0.01:
                    a_chain.append(f"afade=t=in:st=0:d={fade_in:.3f}")
                if fade_out > 0.01:
                    st = max(0.0, total_out_sec - fade_out)
                    a_chain.append(f"afade=t=out:st={st:.3f}:d={fade_out:.3f}")
                filters.append(f"[acat]{','.join(a_chain)}[asrc]")
                mix_inputs.append("[asrc]")

            voice_labels: list[str] = []
            music_labels: list[str] = []
            max_seg_end = max(sb for _, sb in segments)
            for tag, role, idx, level, ch_cfg in stem_inputs:
                label = f"[st_{tag}]"
                post_chain: list[str] = []
                if abs(speed - 1.0) > 1e-3:
                    post_chain.append(_atempo_chain(speed))
                if ch_cfg:
                    post_chain.extend(_channel_strip_filters(ch_cfg))
                    if abs(level - 1.0) > 1e-3:
                        post_chain.append(f"volume={level:.3f}")
                else:
                    post_chain.append(f"volume={level:.3f}")
                if len(segments) == 1:
                    sa, sb = segments[0]
                    stem_chain = [
                        f"apad=whole_dur={sb:.4f}",
                        f"atrim=start={sa:.4f}:end={sb:.4f}",
                        "asetpts=PTS-STARTPTS",
                        *post_chain,
                    ]
                    filters.append(f"[{idx}:a]{','.join(stem_chain)}{label}")
                else:
                    split_labels = [f"[st_{tag}_sp{si}]" for si in range(len(segments))]
                    filters.append(
                        f"[{idx}:a]apad=whole_dur={max_seg_end:.4f},asplit={len(segments)}{''.join(split_labels)}"
                    )
                    seg_labels: list[str] = []
                    for si, (sa, sb) in enumerate(segments):
                        slbl = f"[st_{tag}_sg{si}]"
                        filters.append(
                            f"{split_labels[si]}atrim=start={sa:.4f}:end={sb:.4f},asetpts=PTS-STARTPTS{slbl}"
                        )
                        seg_labels.append(slbl)
                    filters.append(
                        f"{''.join(seg_labels)}concat=n={len(segments)}:v=0:a=1,{','.join(post_chain)}{label}"
                    )
                if role == "Voice":
                    voice_labels.append(label)
                elif role == "Music":
                    music_labels.append(label)
                else:
                    mix_inputs.append(label)

            # Discrete timeline-positioned sound clips: full-clip fades first, then export-window trim, speed, level, delay.
            for tag, role, idx, sc in sound_clip_inputs:
                clip_start = int(sc.get("start", 0))
                clip_end = int(sc.get("end", 0))
                clipped_start = max(export_start, clip_start)
                clipped_end = min(export_end, clip_end)
                if clipped_end <= clipped_start:
                    continue
                full_src_s = max(0.0, float(sc.get("sourceStart", 0)) / FPS_BASE)
                full_dur_s = max(0.02, (clip_end - clip_start) / FPS_BASE)
                crop_in_s = max(0.0, (clipped_start - clip_start) / FPS_BASE)
                clipped_dur_s = max(0.02, (clipped_end - clipped_start) / FPS_BASE)
                fade_in = max(0.0, min(full_dur_s, float(sc.get("fadeIn", 0))))
                fade_out = max(0.0, min(max(0.0, full_dur_s - fade_in), float(sc.get("fadeOut", 0))))
                level = max(0.0, min(1.5, float(sc.get("level", 100)) / 100.0))
                delay_s = max(0.0, (clipped_start - export_start) / (FPS_BASE * speed))
                label = f"[st_{tag}]"
                clip_chain = [
                    "aformat=sample_rates=44100:channel_layouts=stereo",
                    f"apad=whole_dur={full_src_s + full_dur_s:.4f}",
                    f"atrim=start={full_src_s:.4f}:duration={full_dur_s:.4f}",
                    "asetpts=PTS-STARTPTS",
                ]
                if fade_in > 0.005:
                    clip_chain.append(f"afade=t=in:st=0:d={fade_in:.4f}:curve=tri")
                if fade_out > 0.005:
                    fo_st = max(0.0, full_dur_s - fade_out)
                    clip_chain.append(f"afade=t=out:st={fo_st:.4f}:d={fade_out:.4f}:curve=tri")
                if crop_in_s > 0.0005 or abs(clipped_dur_s - full_dur_s) > 0.0005:
                    clip_chain.append(f"atrim=start={crop_in_s:.4f}:duration={clipped_dur_s:.4f}")
                    clip_chain.append("asetpts=PTS-STARTPTS")
                if abs(speed - 1.0) > 1e-3:
                    clip_chain.append(_atempo_chain(speed))
                ch_cfg = sc.get("channel") if isinstance(sc.get("channel"), dict) else None
                if ch_cfg:
                    clip_chain.extend(_channel_strip_filters(ch_cfg))
                    if abs(level - 1.0) > 1e-3:
                        clip_chain.append(f"volume={level:.3f}")
                else:
                    clip_chain.append(f"volume={level:.3f}")
                if delay_s > 0.0005:
                    body_lbl = f"[st_{tag}_body]"
                    lead_lbl = f"[st_{tag}_lead]"
                    filters.append(f"[{idx}:a]{','.join(clip_chain)}{body_lbl}")
                    filters.append(
                        f"anullsrc=r=44100:cl=stereo,atrim=0:{delay_s:.6f},asetpts=PTS-STARTPTS{lead_lbl}"
                    )
                    filters.append(
                        f"{lead_lbl}{body_lbl}concat=n=2:v=0:a=1,apad=whole_dur={total_out_sec:.4f},atrim=0:{total_out_sec:.4f},asetpts=PTS-STARTPTS{label}"
                    )
                else:
                    clip_chain.append(f"apad=whole_dur={total_out_sec:.4f}")
                    clip_chain.append(f"atrim=0:{total_out_sec:.4f}")
                    clip_chain.append("asetpts=PTS-STARTPTS")
                    filters.append(f"[{idx}:a]{','.join(clip_chain)}{label}")
                if role == "Voice":
                    voice_labels.append(label)
                elif role == "Music":
                    music_labels.append(label)
                else:
                    mix_inputs.append(label)

            voice_bus: str | None = None
            if len(voice_labels) == 1:
                voice_bus = voice_labels[0]
            elif len(voice_labels) > 1:
                filters.append(
                    f"{''.join(voice_labels)}amix=inputs={len(voice_labels)}:duration=longest:normalize=0[voice_bus]"
                )
                voice_bus = "[voice_bus]"

            music_bus: str | None = None
            if len(music_labels) == 1:
                music_bus = music_labels[0]
            elif len(music_labels) > 1:
                filters.append(
                    f"{''.join(music_labels)}amix=inputs={len(music_labels)}:duration=longest:normalize=0[music_bus]"
                )
                music_bus = "[music_bus]"

            if voice_bus and music_bus and req.get("duck"):
                filters.append(f"{voice_bus}asplit=2[v_main][v_sc]")
                filters.append(f"{music_bus}[v_sc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=250[m_duck]")
                mix_inputs.extend(["[v_main]", "[m_duck]"])
            else:
                if voice_bus:
                    mix_inputs.append(voice_bus)
                if music_bus:
                    mix_inputs.append(music_bus)

            master_db_raw = req.get("masterDb")
            master_lin = _db_to_linear(float(master_db_raw)) if master_db_raw is not None else 1.0
            out_audio = False
            if len(mix_inputs) == 1:
                if master_db_raw is not None and abs(master_lin - 1.0) > 1e-4:
                    filters.append(f"{mix_inputs[0]}volume={master_lin:.4f}[aout]")
                else:
                    filters.append(f"{mix_inputs[0]}anull[aout]")
                out_audio = True
            elif len(mix_inputs) > 1:
                if master_db_raw is not None and abs(master_lin - 1.0) > 1e-4:
                    filters.append(
                        f"{''.join(mix_inputs)}amix=inputs={len(mix_inputs)}:duration=first:normalize=0,volume={master_lin:.4f}[aout]"
                    )
                else:
                    filters.append(f"{''.join(mix_inputs)}amix=inputs={len(mix_inputs)}:duration=first:normalize=0[aout]")
                out_audio = True

            out_mp4 = tmp_dir / "output.mp4"
            cmd.extend(["-filter_complex", ";".join(filters), "-map", "[vout]"])
            if out_audio:
                cmd.extend(["-map", "[aout]", "-c:a", "aac", "-b:a", "160k"])
            else:
                cmd.append("-an")
            cmd.extend(_pick_video_encoder(ffmpeg))
            cmd.extend(["-movflags", "+faststart", str(out_mp4)])

            self._update(space_root, job_id, status="running", progress=15, stage="Encoding MP4 with ffmpeg…")
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            with self._lock:
                self._procs[job_id] = proc

            assert proc.stdout is not None
            for line in proc.stdout:
                if self._is_cancelled(job_id):
                    proc.terminate()
                    break
                if line.startswith("out_time_us="):
                    try:
                        us = int(line.split("=", 1)[1].strip())
                        pct = min(95, 15 + int((us / 1_000_000.0) / total_out_sec * 80))
                        self._update(space_root, job_id, status="running", progress=pct, stage=f"Encoding MP4 ({pct}%)…")
                    except ValueError:
                        pass

            stderr = proc.stderr.read() if proc.stderr else ""
            code = proc.wait()
            with self._lock:
                self._procs.pop(job_id, None)

            if self._is_cancelled(job_id):
                self._update(space_root, job_id, status="cancelled", stage="Cancelled", retryable=True)
                return
            if code != 0 or not out_mp4.is_file():
                msg = stderr.strip().splitlines()[-1] if stderr.strip() else "ffmpeg render failed."
                self._update(space_root, job_id, status="failed", error=msg[:240], stage="Failed", retryable=True)
                return

            self._update(space_root, job_id, status="running", progress=97, stage="Saving rendered MP4…")
            output_id = _store_media_from_file(space_root, out_mp4, "video/mp4")
            self._update(
                space_root,
                job_id,
                status="complete",
                progress=100,
                stage="Complete",
                output=output_id,
                mime="video/mp4",
                error=None,
                retryable=False,
            )
        except Exception as exc:
            if not self._is_cancelled(job_id):
                self._update(space_root, job_id, status="failed", error=str(exc)[:240], stage="Failed", retryable=True)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def _is_cancelled(self, job_id: str) -> bool:
        with self._lock:
            return job_id in self._cancelled
