"""Managed LGPL ffmpeg/ffprobe resolution and SHA-256-verified provisioning (D-76)."""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import platform
import shutil
import stat
import tarfile
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Callable

# Pinned LGPL static builds per platform (no GPL components, no PATH/admin edits).
# Each entry maps platform key -> archive URL + expected SHA-256 digest.
# Operators/tests may override via LENS_VIDEO_FFMPEG_MANIFEST (local JSON file) for offline/hermetic tests.
PINNED_LGPL_BUILDS: dict[str, dict[str, str]] = {
    "linux-x86_64": {
        "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-14-12-45/ffmpeg-n8.1.4-24-ge1b5b997de-linux64-lgpl-8.1.tar.xz",
        "sha256": "35b377db4b323331875594645e5edf848d1042398e670169ee2de2e9ce54a6ea",
        "license": "LGPL-2.1-or-later",
    },
    "linux-aarch64": {
        "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-14-12-45/ffmpeg-n8.1.4-24-ge1b5b997de-linuxarm64-lgpl-8.1.tar.xz",
        "sha256": "857e8be2498a0394a0c99e686dbad78ee1c4fc9155a96694cd016d11aba5a4d1",
        "license": "LGPL-2.1-or-later",
    },
    "darwin-arm64": {
        "url": "https://github.com/genesis-webagentur-org/ffmpeg-lgpl-macos/releases/download/9.0.2-1/ffmpeg-darwin-arm64.gz",
        "sha256": "c9ff6614a678ef0540d63c9d0ff252c44736c90ce9473d45df232c88ebb3927d",
        "license": "LGPL-2.1-or-later",
    },
    "darwin-x86_64": {
        "url": "https://github.com/genesis-webagentur-org/ffmpeg-lgpl-macos/releases/download/9.0.2-1/ffmpeg-darwin-x86_64.gz",
        "sha256": "f72ebc3b2488fcb8d77a9dad3f0eac824b80fb84b830b4e07f57c701ab7114dc",
        "license": "LGPL-2.1-or-later",
    },
    "win32-x86_64": {
        "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-14-12-45/ffmpeg-n8.1.4-24-ge1b5b997de-win64-lgpl-8.1.zip",
        "sha256": "e514897c53902d0337574bce0f10ede9365396406150e54272814f58727fb785",
        "license": "LGPL-2.1-or-later",
    },
    "win32-arm64": {
        "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-14-12-45/ffmpeg-n8.1.4-24-ge1b5b997de-winarm64-lgpl-8.1.zip",
        "sha256": "8b487e828ea9ef70b66d5e2f04da7f36f94510f82e428e686bf97367c9c0ff9a",
        "license": "LGPL-2.1-or-later",
    },
}


def platform_key() -> str:
    sys_name = platform.system().lower()
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64"):
        arch = "x86_64"
    elif machine in ("arm64", "aarch64"):
        arch = "aarch64" if sys_name == "linux" else "arm64"
    else:
        arch = machine
    if sys_name.startswith("win"):
        sys_name = "win32"
    return f"{sys_name}-{arch}"


def _exe_names() -> tuple[str, str]:
    if platform.system().lower().startswith("win"):
        return ("ffmpeg.exe", "ffprobe.exe")
    return ("ffmpeg", "ffprobe")


def _managed_bins(runtime_root: Path) -> tuple[Path, Path]:
    ff_name, fp_name = _exe_names()
    bin_dir = runtime_root / "bin"
    return (bin_dir / ff_name, bin_dir / fp_name)


def _is_exec(path: Path) -> bool:
    try:
        st = path.stat()
        return stat.S_ISREG(st.st_mode) and os.access(path, os.X_OK)
    except OSError:
        return False


def locate_ffmpeg(runtime_root: Path) -> dict:
    """Resolve system ffmpeg/ffprobe first, then plugin-managed runtime binaries."""
    force_managed = os.environ.get("LENS_VIDEO_FORCE_MANAGED_FFMPEG") == "1"
    if not force_managed:
        sys_ff = shutil.which("ffmpeg")
        sys_fp = shutil.which("ffprobe")
        if sys_ff and sys_fp:
            return {
                "available": True,
                "source": "system",
                "ffmpeg": sys_ff,
                "ffprobe": sys_fp,
                "message": "Using system ffmpeg.",
            }
    managed_ff, managed_fp = _managed_bins(runtime_root)
    if _is_exec(managed_ff):
        return {
            "available": True,
            "source": "managed",
            "ffmpeg": str(managed_ff),
            "ffprobe": str(managed_fp) if _is_exec(managed_fp) else "",
            "message": "Using plugin-managed LGPL ffmpeg.",
        }
    return {
        "available": False,
        "source": "missing",
        "message": "ffmpeg is not installed yet. It will download automatically into Video plugin storage on first export.",
    }


def _load_build_spec() -> dict[str, str]:
    key = platform_key()
    override = os.environ.get("LENS_VIDEO_FFMPEG_MANIFEST")
    table = PINNED_LGPL_BUILDS
    if override:
        override_path = Path(override)
        if override_path.is_file():
            loaded = json.loads(override_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                table = loaded
    spec = table.get(key)
    if not spec or not spec.get("url") or not spec.get("sha256"):
        raise RuntimeError(f"No pinned LGPL ffmpeg build is configured for {key}. Install system ffmpeg to export.")
    return spec


def _extract_binaries(archive: Path, dest_dir: Path, archive_kind: str) -> tuple[Path, Path | None]:
    """Extract only ffmpeg (and ffprobe when present) safely (no path traversal, no symlinks)."""
    ff_name, fp_name = _exe_names()
    wanted = {ff_name.lower(): ff_name, fp_name.lower(): fp_name}
    found: dict[str, Path] = {}
    dest_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = dest_dir / f".extract-{uuid.uuid4().hex}"
    tmp_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        if archive_kind == "zip":
            with zipfile.ZipFile(archive, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    base = Path(info.filename).name.lower()
                    if base not in wanted or base in found:
                        continue
                    out = tmp_dir / wanted[base]
                    with zf.open(info, "r") as src, open(out, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    os.chmod(out, 0o755)
                    found[base] = out
        elif archive_kind == "gz":
            out = tmp_dir / ff_name
            with gzip.open(archive, "rb") as src, open(out, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.chmod(out, 0o755)
            found[ff_name.lower()] = out
        else:
            with tarfile.open(archive, "r:*") as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    base = Path(member.name).name.lower()
                    if base not in wanted or base in found:
                        continue
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    out = tmp_dir / wanted[base]
                    with src, open(out, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    os.chmod(out, 0o755)
                    found[base] = out
        if ff_name.lower() not in found:
            raise RuntimeError("Downloaded archive did not contain an ffmpeg binary.")
        final_ff = dest_dir / ff_name
        os.replace(found[ff_name.lower()], final_ff)
        final_fp: Path | None = None
        if fp_name.lower() in found:
            final_fp = dest_dir / fp_name
            os.replace(found[fp_name.lower()], final_fp)
        return (final_ff, final_fp)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def ensure_ffmpeg(
    runtime_root: Path,
    on_progress: Callable[[int, str], None] | None = None,
) -> dict:
    """Return ready ffmpeg/ffprobe, downloading a pinned SHA-256-verified LGPL build if missing."""
    existing = locate_ffmpeg(runtime_root)
    if existing["available"]:
        return existing

    spec = _load_build_spec()
    url = spec["url"]
    expected_sha = spec["sha256"].strip().lower()
    if not (url.startswith("https://") or (os.environ.get("LENS_VIDEO_FFMPEG_MANIFEST") and url.startswith(("http://127.0.0.1", "file://")))):
        raise RuntimeError("Refused non-HTTPS ffmpeg download URL.")

    downloads = runtime_root / "downloads"
    downloads.mkdir(mode=0o700, parents=True, exist_ok=True)
    lower_url = url.lower()
    if lower_url.endswith(".zip"):
        archive_kind, suffix = "zip", ".zip"
    elif lower_url.endswith(".gz") and not lower_url.endswith(".tar.gz"):
        archive_kind, suffix = "gz", ".gz"
    else:
        archive_kind, suffix = "tar", ".tar.xz"
    part = downloads / f"ffmpeg-{uuid.uuid4().hex}{suffix}.part"

    if on_progress:
        on_progress(5, "Downloading local ffmpeg (LGPL build)…")

    hasher = hashlib.sha256()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Lens-Video-Plugin/0.1"})
        with urllib.request.urlopen(req, timeout=60) as resp, open(part, "wb") as out:
            total = int(resp.headers.get("Content-Length") or 0)
            read_bytes = 0
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                hasher.update(chunk)
                read_bytes += len(chunk)
                if on_progress and total > 0:
                    pct = min(85, 5 + int(read_bytes * 80 / total))
                    on_progress(pct, f"Downloading ffmpeg ({pct}%)…")
            out.flush()
            os.fsync(out.fileno())

        if on_progress:
            on_progress(90, "Verifying ffmpeg SHA-256 checksum…")
        actual_sha = hasher.hexdigest().lower()
        if actual_sha != expected_sha:
            raise RuntimeError("ffmpeg download checksum mismatch. No files were installed.")

        if on_progress:
            on_progress(95, "Extracting ffmpeg into Video plugin storage…")
        ff_path, fp_path = _extract_binaries(part, runtime_root / "bin", archive_kind)
        if on_progress:
            on_progress(100, "ffmpeg ready.")
        return {
            "available": True,
            "source": "managed",
            "ffmpeg": str(ff_path),
            "ffprobe": str(fp_path) if fp_path else "",
            "message": "Downloaded and verified plugin-managed LGPL ffmpeg.",
        }
    except urllib.error.URLError as exc:
        raise RuntimeError(
            "Could not download ffmpeg — check your internet connection or install ffmpeg locally, then retry."
        ) from exc
    finally:
        part.unlink(missing_ok=True)
