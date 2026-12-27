"""Install the native Codex executable from official verified releases."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import platform
import re
import sys
import tempfile
from pathlib import Path

from .local_install import (
    _extract_tgz_member,
    _extract_zip_member,
    _publish_binary_atomic,
)

_REGISTRY = "https://registry.npmjs.org"


def _is_windows() -> bool:
    return sys.platform == "win32"


def _codex_arch() -> str:
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        return "x86_64"
    if machine in ("aarch64", "arm64"):
        return "aarch64"
    raise ValueError("Unsupported Codex architecture")


def _verify(archive: Path, digest: str) -> None:
    with archive.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != "sha256:" + actual:
        raise ValueError("Codex checksum mismatch")


def _verify_sha512(archive: Path, integrity: str) -> None:
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha512").digest()
    if integrity != "sha512-" + base64.b64encode(digest).decode("ascii"):
        raise ValueError("Codex checksum mismatch")


async def _publish_codex_member(
    installer, archive: Path, member: str, version: str, destination: Path,
) -> None:
    # Stage on the destination filesystem. A hard link publishes in one step
    # and fails safely if another installer wins the race for this name.
    destination.parent.mkdir(parents=True, exist_ok=True)
    is_win = _is_windows()
    with tempfile.TemporaryDirectory(
        prefix=".lens-codex-", dir=destination.parent, ignore_cleanup_errors=is_win,
    ) as directory:
        binary = Path(directory) / ("codex.exe" if is_win else "codex")
        if is_win:
            if archive.name.endswith(".zip"):
                await asyncio.to_thread(_extract_zip_member, archive, (member, "codex.exe"), binary)
            else:
                await asyncio.to_thread(_extract_tgz_member, archive, member, binary)
        else:
            with binary.open("xb") as stream:
                await installer._command("/usr/bin/tar", "-xOzf", str(archive), member, stdout=stream)
            binary.chmod(0o755)
        result = await installer._run_version_check(binary)
        if not any(line.strip() == f"codex-cli {version}" for line in result.splitlines()):
            raise ValueError("Codex version not confirmed")
        await _publish_binary_atomic(binary, destination)


async def install_codex(installer, tmp: Path, destination: Path) -> None:
    arch = _codex_arch()
    if _is_windows():
        member = f"codex-{arch}-pc-windows-msvc.exe"
        filename = member + ".zip"
    else:
        member = f"codex-{arch}-unknown-linux-musl"
        filename = member + ".tar.gz"
    metadata = await installer._get(
        "https://api.github.com/repos/openai/codex/releases/latest", tmp / "release.json",
    )
    release = json.loads(metadata.read_bytes())
    tag = release["tag_name"]
    if not re.fullmatch(r"rust-v\d+\.\d+\.\d+", tag) or release.get("prerelease") or release.get("draft"):
        raise ValueError("Unexpected Codex release")
    version = tag.removeprefix("rust-v")
    asset = next((a for a in release["assets"] if a["name"] == filename), None)
    if not asset:
        raise ValueError("Codex release unavailable")
    digest = asset.get("digest") or ""
    size = asset["size"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or type(size) is not int or size <= 0:
        installer.update(state="checking", phase="checking")
        raise ValueError("Incomplete Codex release information")

    installer.update(phase="downloading", version=version, total_bytes=size,
                     output=installer._format_output(f"Codex {version}"))
    archive = await installer._get(
        f"https://github.com/openai/codex/releases/download/{tag}/{filename}",
        tmp / filename, progress=True,
    )
    received = archive.stat().st_size
    installer.update(state="checking", phase="checking", percent=None, done_bytes=received)
    if received != size:
        raise ValueError("Incomplete Codex download")
    await asyncio.to_thread(_verify, archive, digest)
    installer.update(phase="installing", output=f"{installer.job.output}\nSHA-256 OK")
    await _publish_codex_member(installer, archive, member, version, destination)


async def install_codex_npm(installer, tmp: Path, destination: Path) -> None:
    arch = _codex_arch()
    is_win = _is_windows()
    if is_win:
        platform_tag = "win32-x64" if arch == "x86_64" else "win32-arm64"
    else:
        platform_tag = "linux-x64" if arch == "x86_64" else "linux-arm64"
    latest = await installer._get(f"{_REGISTRY}/@openai%2fcodex/latest", tmp / "latest.json")
    version = json.loads(latest.read_bytes())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Unexpected Codex release")
    package_version = f"{version}-{platform_tag}"
    metadata = await installer._get(
        f"{_REGISTRY}/@openai%2fcodex/{package_version}", tmp / "package.json",
    )
    dist = json.loads(metadata.read_bytes())["dist"]
    integrity = dist.get("integrity") or ""
    tarball = f"{_REGISTRY}/@openai/codex/-/codex-{package_version}.tgz"
    if not integrity.startswith("sha512-"):
        installer.update(state="checking", phase="checking")
        raise ValueError("Incomplete Codex release information")

    installer.update(phase="downloading", version=version,
                     output=installer._format_output(f"Codex {version}"))
    archive = await installer._get(tarball, tmp / f"codex-{package_version}.tgz", progress=True)
    received = archive.stat().st_size
    installer.update(state="checking", phase="checking", percent=100, done_bytes=received, total_bytes=received)
    await asyncio.to_thread(_verify_sha512, archive, integrity)
    installer.update(phase="installing", percent=None, output=f"{installer.job.output}\nSHA-512 OK")
    member = (
        f"package/vendor/{arch}-pc-windows-msvc/bin/codex.exe"
        if is_win
        else f"package/vendor/{arch}-unknown-linux-musl/bin/codex"
    )
    await _publish_codex_member(installer, archive, member, version, destination)
