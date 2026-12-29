"""Tests for managed LGPL ffmpeg provisioning, local MP4 rendering, and speech model discovery."""
import hashlib
import io
import json
import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from lens_video import captions, ffmpeg_runtime, renderer


def _make_fake_archive(serve_dir: Path) -> tuple[Path, str]:
    ff_name, fp_name = ffmpeg_runtime._exe_names()
    if platform.system().lower().startswith("win"):
        archive = serve_dir / "ffmpeg-lgpl.zip"
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name in (ff_name, fp_name):
                zf.writestr(f"ffmpeg-lgpl/bin/{name}", b"MZfake\r\n")
        return archive, hashlib.sha256(archive.read_bytes()).hexdigest()
    archive = serve_dir / "ffmpeg-lgpl.tar.xz"
    with tarfile.open(archive, "w:xz") as tf:
        for name in (ff_name, fp_name):
            data = b"#!/bin/sh\necho fake\n"
            info = tarfile.TarInfo(name=f"ffmpeg-lgpl/bin/{name}")
            info.size = len(data)
            info.mode = 0o755
            tf.addfile(info, io.BytesIO(data))
    return archive, hashlib.sha256(archive.read_bytes()).hexdigest()


class FfmpegRuntimeAndRendererTest(unittest.TestCase):
    def test_managed_download_sha256_verification_mismatch_and_offline(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            serve_dir = root / "serve"
            serve_dir.mkdir()
            archive, good_sha = _make_fake_archive(serve_dir)
            ff_name, _fp_name = ffmpeg_runtime._exe_names()
            archive_url = archive.as_uri()
            key = ffmpeg_runtime.platform_key()
            manifest = root / "manifest.json"
            runtime_dir = root / "runtime"

            # 1. Checksum mismatch must fail cleanly and leave zero binaries / .part files.
            manifest.write_text(json.dumps({
                key: {"url": archive_url, "sha256": "0" * 64}
            }))
            with mock.patch.dict(os.environ, {
                "LENS_VIDEO_FORCE_MANAGED_FFMPEG": "1",
                "LENS_VIDEO_FFMPEG_MANIFEST": str(manifest),
            }):
                self.assertFalse(ffmpeg_runtime.locate_ffmpeg(runtime_dir)["available"])
                with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
                    ffmpeg_runtime.ensure_ffmpeg(runtime_dir)
                self.assertFalse((runtime_dir / "bin" / ff_name).exists())
                self.assertEqual(list((runtime_dir / "downloads").glob("*.part")), [])

            # 2. Valid SHA-256 succeeds, emits progress, installs inside runtime/bin only.
            manifest.write_text(json.dumps({
                key: {"url": archive_url, "sha256": good_sha}
            }))
            progress_events = []
            with mock.patch.dict(os.environ, {
                "LENS_VIDEO_FORCE_MANAGED_FFMPEG": "1",
                "LENS_VIDEO_FFMPEG_MANIFEST": str(manifest),
            }):
                res = ffmpeg_runtime.ensure_ffmpeg(runtime_dir, lambda p, m: progress_events.append((p, m)))
                self.assertTrue(res["available"])
                self.assertEqual(res["source"], "managed")
                self.assertTrue(Path(res["ffmpeg"]).is_file())
                self.assertTrue(Path(res["ffprobe"]).is_file())
                self.assertTrue(any("Verifying" in m for _, m in progress_events))
                # Subsequent locate finds managed runtime immediately.
                self.assertEqual(ffmpeg_runtime.locate_ffmpeg(runtime_dir)["source"], "managed")

            # 3. Offline / unreachable endpoint returns clear plain-language retryable error.
            offline_runtime = root / "offline_runtime"
            manifest.write_text(json.dumps({
                key: {"url": "http://127.0.0.1:1/ffmpeg-lgpl.tar.xz", "sha256": good_sha}
            }))
            with mock.patch.dict(os.environ, {
                "LENS_VIDEO_FORCE_MANAGED_FFMPEG": "1",
                "LENS_VIDEO_FFMPEG_MANIFEST": str(manifest),
            }):
                with self.assertRaisesRegex(RuntimeError, "internet connection|retry"):
                    ffmpeg_runtime.ensure_ffmpeg(offline_runtime)

    def test_real_ffmpeg_mp4_render_presets_speed_and_restart_recovery(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("system ffmpeg/ffprobe not installed")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            space = root / "space"
            runtime = root / "runtime"
            space.mkdir()
            runtime.mkdir()
            mgr = renderer.RenderManager(runtime)

            # Render a 2-second (60-frame) vertical 9:16 720p clip at 2x speed -> ~1s MP4 output.
            job = mgr.start(space, {
                "jobId": "job_mp4_test_1",
                "width": 406,
                "height": 720,
                "fps": 24,
                "start": 0,
                "end": 60,
                "clips": [{"start": 0, "end": 120}],
                "speed": 2.0,
                "filter": "Warm",
                "contrast": 115,
                "saturation": 110,
                "brightness": 100,
                "volume": 80,
                "fadeIn": 6,
                "fadeOut": 6,
                "captionsMode": "None",
            })
            self.assertEqual(job["status"], "queued")
            deadline = time.time() + 30
            st = job
            while time.time() < deadline and st["status"] in ("provisioning", "queued", "running"):
                time.sleep(0.2)
                st = mgr.status(space, "job_mp4_test_1")
            self.assertEqual(st["status"], "complete", st)
            self.assertEqual(st["mime"], "video/mp4")
            self.assertTrue(st["output"])

            # Extract stored MP4 media copy and verify dimensions, fps, duration via ffprobe.
            out_file = root / "decoded.mp4"
            renderer._read_media_to_temp(space, st["output"], out_file)
            probe = subprocess.run(
                [shutil.which("ffprobe"), "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(out_file)],
                capture_output=True, text=True, check=True,
            )
            info = json.loads(probe.stdout)
            vstream = next(s for s in info["streams"] if s["codec_type"] == "video")
            self.assertEqual(int(vstream["width"]), 406)
            self.assertEqual(int(vstream["height"]), 720)
            dur = float(info["format"]["duration"])
            # 60 frames @ 30fps = 2.0s at 2x speed => ~1.0s
            self.assertGreater(dur, 0.7)
            self.assertLess(dur, 1.4)

            # Verify 0.75x speed is honored (not silently reset to 1.0x): 2.0s / 0.75 => ~2.67s
            job_slow = mgr.start(space, {
                "jobId": "job_mp4_test_075",
                "width": 320,
                "height": 180,
                "fps": 30,
                "start": 0,
                "end": 60,
                "clips": [{"start": 0, "end": 120}],
                "speed": 0.75,
                "captionsMode": "None",
            })
            st_slow = job_slow
            deadline = time.time() + 30
            while time.time() < deadline and st_slow["status"] in ("provisioning", "queued", "running"):
                time.sleep(0.2)
                st_slow = mgr.status(space, "job_mp4_test_075")
            self.assertEqual(st_slow["status"], "complete", st_slow)
            slow_file = root / "decoded_075.mp4"
            renderer._read_media_to_temp(space, st_slow["output"], slow_file)
            probe_slow = subprocess.run(
                [shutil.which("ffprobe"), "-v", "error", "-print_format", "json", "-show_format", str(slow_file)],
                capture_output=True, text=True, check=True,
            )
            dur_slow = float(json.loads(probe_slow.stdout)["format"]["duration"])
            self.assertGreater(dur_slow, 2.3)
            self.assertLess(dur_slow, 3.1)

            # Verify exact frame-accurate per-span vertical crop on a 4:3 (320x240) 30fps render:
            # single-frame [2, 3) darkens ONLY frame 2; [6, 9) darkens ONLY frames 6, 7, 8 (first & last exact).
            src_mp4 = root / "bright_43.mp4"
            subprocess.run(
                [
                    shutil.which("ffmpeg"), "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src_mp4),
                ],
                check=True,
            )
            media_id = renderer._store_media_from_file(space, src_mp4)
            job_span = mgr.start(space, {
                "jobId": "job_mp4_crop_spans",
                "mediaId": media_id,
                "width": 320,
                "height": 240,
                "fps": 30,
                "start": 0,
                "end": 15,
                "clips": [{"start": 0, "end": 15}],
                "crop": "",
                "cropSpans": [
                    {"start": 0, "end": 2, "crop": ""},
                    {"start": 2, "end": 3, "crop": "16:9"},
                    {"start": 3, "end": 6, "crop": ""},
                    {"start": 6, "end": 9, "crop": "16:9"},
                    {"start": 9, "end": 15, "crop": ""},
                ],
                "captionsMode": "None",
            })
            st_span = job_span
            deadline = time.time() + 30
            while time.time() < deadline and st_span["status"] in ("provisioning", "queued", "running"):
                time.sleep(0.2)
                st_span = mgr.status(space, "job_mp4_crop_spans")
            self.assertEqual(st_span["status"], "complete", st_span)
            span_file = root / "decoded_span.mp4"
            renderer._read_media_to_temp(space, st_span["output"], span_file)

            raw_strips = subprocess.run(
                [
                    shutil.which("ffmpeg"), "-hide_banner", "-loglevel", "error",
                    "-i", str(span_file),
                    "-vf", "crop=320:10:0:5", "-f", "rawvideo", "-pix_fmt", "gray", "-",
                ],
                capture_output=True, check=True,
            ).stdout
            frame_bytes = 320 * 10
            frame_count = len(raw_strips) // frame_bytes
            self.assertGreaterEqual(frame_count, 12)
            lumas = [
                sum(raw_strips[i * frame_bytes : (i + 1) * frame_bytes]) // frame_bytes
                for i in range(frame_count)
            ]
            dark_frames = {2, 6, 7, 8}
            for idx in range(12):
                if idx in dark_frames:
                    self.assertLess(lumas[idx], 25, f"expected dark crop matte at frame {idx}, luma={lumas[idx]}")
                else:
                    self.assertGreater(lumas[idx], 200, f"expected bright uncropped top at frame {idx}, luma={lumas[idx]}")

            # Simulate restart recovery: job left "running" on disk in a fresh RenderManager marks retryable failed.
            interrupted = space / "jobs" / "job_interrupted.json"
            interrupted.write_text(json.dumps({"jobId": "job_interrupted", "status": "running", "progress": 45}))
            fresh = renderer.RenderManager(runtime)
            recovered = fresh.status(space, "job_interrupted")
            self.assertEqual(recovered["status"], "failed")
            self.assertTrue(recovered["retryable"])
            self.assertIn("restart", recovered["error"].lower())

    def test_speech_model_catalog_defaults_to_whisper_base(self):
        with tempfile.TemporaryDirectory() as tmp:
            hub = Path(tmp) / "hub"
            (hub / "models--openai--whisper-base").mkdir(parents=True)
            (hub / "models--openai--whisper-large-v3-turbo").mkdir(parents=True)
            with mock.patch.dict(os.environ, {"HF_HOME": tmp}):
                cat = captions.list_models()
                self.assertEqual(cat["default"], "openai/whisper-base")
                ids = [m["id"] for m in cat["models"]]
                self.assertEqual(ids[:2], ["openai/whisper-base", "openai/whisper-large-v3-turbo"])
                self.assertTrue(all(m["cached"] for m in cat["models"][:2]))
