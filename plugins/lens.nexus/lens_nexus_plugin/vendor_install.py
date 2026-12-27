"""Fixed vendor installers with verified direct downloads and monotonic progress."""
from __future__ import annotations

import asyncio
import ctypes
import hashlib
import json
import os
import platform
import re
import shutil
import sys
import tempfile
from pathlib import Path

from .local_install import _extract_zip_member, _publish_binary_atomic

_CLAUDE_BASE = "https://downloads.claude.ai/claude-code-releases"
_AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
_AGY_DOWNLOAD_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/"

_SCRIPTS = {
    "claude": "https://claude.ai/install.sh",
    "agy": "https://antigravity.google/cli/install.sh",
    "hermes": "https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh",
}

# Publish only recognised phrases. A terminal line may also contain a path,
# an account name or an authorisation URL.
_STEPS = {
    "claude": (
        ("checking", "Checking installation"),
        ("installing", "Installing Claude Code native build"),
        ("installing", "Setting up launcher"),
        ("installing", "Claude Code successfully installed"),
    ),
    "agy": (
        ("downloading", "Detecting system environment"),
        ("downloading", "Downloading release package"),
        ("checking", "Download complete and checksum verified"),
        ("installing", "Extracting binary from archive"),
        ("installing", "Configuring shell environment"),
        ("installing", "Antigravity CLI installed successfully"),
    ),
    "hermes": (
        ("downloading", "Cloning repository"),
        ("downloading", "Downloading uv"),
        ("downloading", "Downloading Python"),
        ("installing", "Installing dependencies"),
        ("installing", "Building the hermes command and apps"),
        ("installing", "Hermes Agent install complete"),
    ),
}

_PROMPT = re.compile(
    r"\[y/n\]|\(y/n\)|press (?:enter|return)|(?:password|api key|authorization code)\s*:|"
    r"\b(?:continue|proceed)\s*\?",
    re.IGNORECASE,
)


def _is_musl() -> bool:
    return (
        Path("/lib/libc.musl-x86_64.so.1").exists()
        or Path("/lib/libc.musl-aarch64.so.1").exists()
    )


def _verify_hex_digest(path: Path, algorithm: str, expected: str, label: str) -> None:
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, algorithm).hexdigest()
    if actual != expected:
        raise ValueError(f"{label} checksum mismatch")


async def install_claude_direct(installer, tmp: Path, destination: Path | None = None) -> None:
    is_win = sys.platform == "win32"
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        arch = "x64"
    elif machine in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        raise ValueError("Unsupported Claude Code architecture")
    if is_win:
        plat = f"win32-{arch}"
        binary_name = "claude.exe"
    else:
        plat = f"linux-{arch}" + ("-musl" if _is_musl() else "")
        binary_name = "claude"

    latest_file = await installer._get(f"{_CLAUDE_BASE}/latest", tmp / "latest.txt")
    version = latest_file.read_text("utf8").strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Unexpected Claude Code release")

    manifest_file = await installer._get(f"{_CLAUDE_BASE}/{version}/manifest.json", tmp / "manifest.json")
    manifest = json.loads(manifest_file.read_bytes())
    entry = (manifest.get("platforms") or {}).get(plat)
    if not isinstance(entry, dict):
        raise ValueError("Claude Code release unavailable")
    checksum = entry.get("checksum") or ""
    size = entry.get("size")
    if not re.fullmatch(r"[0-9a-f]{64}", checksum) or type(size) is not int or size <= 0:
        installer.update(state="checking", phase="checking")
        raise ValueError("Incomplete Claude Code release information")

    installer.update(
        phase="downloading", version=version, total_bytes=size,
        output=installer._format_output(f"Claude Code {version}"),
    )
    binary = await installer._get(
        f"{_CLAUDE_BASE}/{version}/{plat}/{binary_name}", tmp / binary_name, progress=True,
    )
    received = binary.stat().st_size
    installer.update(state="checking", phase="checking", percent=None, done_bytes=received)
    if received != size:
        raise ValueError("Incomplete Claude Code download")
    await asyncio.to_thread(_verify_hex_digest, binary, "sha256", checksum, "Claude Code")

    installer.update(phase="installing", percent=None, output=f"{installer.job.output}\nSHA-256 OK")
    if is_win:
        if destination is None:
            raise ValueError("Missing destination for Windows Claude Code install")
        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix=".lens-claude-", dir=destination.parent, ignore_cleanup_errors=True,
        ) as directory:
            staged = Path(directory) / "claude.exe"
            await asyncio.to_thread(shutil.copy2, binary, staged)
            result = await installer._run_version_check(staged)
            match = re.search(r"\b[vV]?(\d+\.\d+\.\d+)\b", result)
            if not match or match[1] != version:
                raise ValueError("Claude Code version not confirmed")
            await _publish_binary_atomic(staged, destination)
    else:
        binary.chmod(0o755)
        await installer._command(str(binary), "install", cwd=tmp)


async def install_agy_direct(installer, tmp: Path, destination: Path) -> None:
    is_win = sys.platform == "win32"
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        arch_tag = "amd64"
    elif machine in ("aarch64", "arm64"):
        arch_tag = "arm64"
    else:
        raise ValueError("Unsupported Antigravity architecture")
    if not is_win and _is_musl():
        raise ValueError("Unsupported Antigravity libc")
    plat = f"windows_{arch_tag}" if is_win else f"linux_{arch_tag}"

    manifest_file = await installer._get(f"{_AGY_MANIFEST_BASE}/{plat}.json", tmp / "manifest.json")
    manifest = json.loads(manifest_file.read_bytes())
    version = manifest.get("version") or ""
    url = manifest.get("url") or ""
    sha512 = manifest.get("sha512") or ""
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Unexpected Antigravity release")
    if not url.startswith(_AGY_DOWNLOAD_PREFIX) or not re.fullmatch(r"[0-9a-f]{128}", sha512):
        installer.update(state="checking", phase="checking")
        raise ValueError("Incomplete Antigravity release information")

    installer.update(
        phase="downloading", version=version,
        output=installer._format_output(f"Antigravity {version}"),
    )
    is_tar_gz = url.endswith(".tar.gz")
    is_zip = url.endswith(".zip")
    payload_name = "agy.tar.gz" if is_tar_gz else ("agy.zip" if is_zip else ("agy.exe" if is_win else "agy"))
    payload = await installer._get(url, tmp / payload_name, progress=True)
    received = payload.stat().st_size
    installer.update(state="checking", phase="checking", percent=100, done_bytes=received, total_bytes=received)
    await asyncio.to_thread(_verify_hex_digest, payload, "sha512", sha512, "Antigravity")
    installer.update(phase="installing", percent=None, output=f"{installer.job.output}\nSHA-512 OK")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".lens-agy-", dir=destination.parent, ignore_cleanup_errors=is_win,
    ) as directory:
        binary = Path(directory) / ("agy.exe" if is_win else "agy")
        if is_zip:
            await asyncio.to_thread(_extract_zip_member, payload, ("antigravity.exe", "agy.exe"), binary)
        elif is_tar_gz:
            with binary.open("xb") as stream:
                await installer._command("/usr/bin/tar", "-xOzf", str(payload), "antigravity", stdout=stream)
        elif is_win:
            await asyncio.to_thread(shutil.copy2, payload, binary)
        else:
            # The native binary can exceed 350 MB. Copy in chunks in the
            # worker process so cancellation also reaps the copy.
            await installer._command("/usr/bin/cp", "--", str(payload), str(binary))
        if not is_win:
            binary.chmod(0o755)
        result = await installer._run_version_check(binary)
        match = re.search(r"\b[vV]?(\d+\.\d+\.\d+)\b", result)
        if not match or match[1] != version:
            raise ValueError("Antigravity version not confirmed")
        await _publish_binary_atomic(binary, destination)

    try:
        await asyncio.wait_for(installer._command(str(destination), "install"), timeout=30)
    except Exception:
        # Matches official install.sh: shell setup warnings are non-fatal once the binary is verified.
        pass


async def install_vendor(installer, tmp: Path, kind: str) -> None:
    url = _SCRIPTS[kind]
    args = ()
    if kind == "hermes":
        if not shutil.which("git", path="/usr/bin:/bin"):
            raise FileNotFoundError("git")
        try:
            ctypes.CDLL("libatomic.so.1")
        except OSError as exc:
            raise FileNotFoundError("libatomic.so.1") from exc
        args = ("--skip-setup",)

    script = tmp / "install.sh"
    await installer._command(
        "/usr/bin/curl", "-q", "--proto", "=https", "--connect-timeout", "12",
        "-fsSL", "-o", str(script), url,
    )
    if not script.read_bytes().startswith(b"#!"):
        raise OSError("Unexpected installer response")

    installer.update(phase="downloading", percent=None)
    lines = []
    next_step = 0

    def on_output(tail: str) -> None:
        nonlocal next_step
        # Ink moves the cursor to insert spaces between words.
        plain = re.sub(r"\x1b\[\d*C", " ", tail)
        plain = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", plain)
        if _PROMPT.search(plain):
            raise OSError("Unexpected installer question")
        if re.search(r"checksum (?:verification failed|mismatch)", plain, re.IGNORECASE):
            installer.update(state="checking", phase="checking")
            raise OSError("Download verification failed")
        for index, (phase, phrase) in enumerate(_STEPS[kind]):
            if index >= next_step and phrase in plain:
                next_step = index + 1
                lines.append(phrase)
                installer.update(
                    state="downloading" if phase == "downloading" else "checking",
                    phase=phase,
                    output=installer._format_output("\n".join(lines)),
                )

    await installer._command("/bin/bash", str(script), *args, on_output=on_output)
