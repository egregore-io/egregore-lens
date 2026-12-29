"""Background local ffmpeg MP4 render engine with progress, cancel, and restart recovery."""
from __future__ import annotations

from fractions import Fraction
import json
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any

from .ffmpeg_runtime import ensure_ffmpeg, locate_ffmpeg

HEADER = struct.Struct(">I24s")
SAMPLE_VIDEO = Path(__file__).resolve().parent.parent / "assets" / "context.webm"
FPS_BASE = 30.0


def _read_media_to_temp(space_root: Path, media_id: str, dest: Path) -> Path:
    src = space_root / f"{media_id}.media"
    if not src.is_file() or src.is_symlink():
        raise FileNotFoundError(f"Missing media copy {media_id}")
    with open(src, "rb") as stream:
        size, _mime = HEADER.unpack(stream.read(HEADER.size))
        with open(dest, "wb") as out:
            remaining = size
            while remaining > 0:
                buf = stream.read(min(256 * 1024, remaining))
                if not buf:
                    raise ValueError("Incomplete media file")
                out.write(buf)
                remaining -= len(buf)
    return dest


def _store_media_from_file(space_root: Path, src: Path, mime: str = "video/mp4") -> str:
    size = src.stat().st_size
    if size <= 0:
        raise ValueError("Empty render output")
    key = uuid.uuid4().hex
    part = space_root / f"{key}.part"
    final = space_root / f"{key}.media"
    try:
        with open(part, "wb") as out, open(src, "rb") as inp:
            out.write(HEADER.pack(size, mime.encode()))
            shutil.copyfileobj(inp, out, 256 * 1024)
            out.flush()
            os.fsync(out.fileno())
        os.replace(part, final)
        return key
    finally:
        part.unlink(missing_ok=True)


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
        tmp_dir = Path(tempfile.mkdtemp(prefix="lens-video-render-"))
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

            # Optional discrete audio stems
            stems = req.get("stems") or {}
            stem_inputs: list[tuple[str, int, float]] = []
            next_input = 1
            for track in ("Voice", "Music", "Effects"):
                lane = stems.get(track)
                if not lane or lane.get("muted") or not lane.get("id"):
                    continue
                level = max(0.0, min(1.0, float(lane.get("level", 100)) / 100.0))
                if level <= 0.0:
                    continue
                stem_file = _read_media_to_temp(space_root, str(lane["id"]), tmp_dir / f"stem_{track}.audio")
                cmd.extend(["-i", str(stem_file)])
                stem_inputs.append((track, next_input, level))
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

            if req.get("captionsMode") == "Burn in" and req.get("subtitlesVtt"):
                srt_text = _vtt_to_srt(str(req["subtitlesVtt"]))
                if srt_text.strip():
                    srt_path = tmp_dir / "captions.srt"
                    srt_path.write_text(srt_text, encoding="utf-8")
                    escaped = str(srt_path).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
                    v_chain.append(f"subtitles='{escaped}'")

            filters.append(f"[vcat]{','.join(v_chain)}[vout]")

            # Audio filters: source audio + discrete stems + volume/fades/noise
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

            voice_idx = None
            music_idx = None
            for track, idx, level in stem_inputs:
                label = f"[st_{track.lower()}]"
                stem_chain = [f"atrim=start=0:end={total_out_sec:.4f}", "asetpts=PTS-STARTPTS", f"volume={level:.3f}"]
                if abs(speed - 1.0) > 1e-3:
                    stem_chain.insert(2, _atempo_chain(speed))
                filters.append(f"[{idx}:a]{','.join(stem_chain)}{label}")
                if track == "Voice":
                    voice_idx = label
                elif track == "Music":
                    music_idx = label
                else:
                    mix_inputs.append(label)

            if voice_idx and music_idx and req.get("duck"):
                filters.append(f"{voice_idx}asplit=2[v_main][v_sc]")
                filters.append(f"{music_idx}[v_sc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=250[m_duck]")
                mix_inputs.extend(["[v_main]", "[m_duck]"])
            else:
                if voice_idx:
                    mix_inputs.append(voice_idx)
                if music_idx:
                    mix_inputs.append(music_idx)

            out_audio = False
            if len(mix_inputs) == 1:
                filters.append(f"{mix_inputs[0]}anull[aout]")
                out_audio = True
            elif len(mix_inputs) > 1:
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
