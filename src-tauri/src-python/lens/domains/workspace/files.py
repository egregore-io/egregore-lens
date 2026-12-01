"""Workspace file-read helpers — pure functions, no class state."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

from lens.schemas import (
    WorkspaceFileReadResult,
)

_WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024
_BINARY_PREVIEW_PROBE_BYTES = 4096
_KNOWN_BINARY_EXTENSIONS = frozenset({".pptx", ".ppt"})
_CREDENTIAL_NAME = re.compile(r"\.(key|pem|p12)\Z|token|secret|credential|^(\.env|id_rsa|id_ed25519)", re.IGNORECASE)


def resolve_workspace_file_target(path: str, cwd: str | None, default_cwd: str) -> Path:
    base = Path(cwd or default_cwd or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)
    if target.exists() and not target.is_file():
        raise IsADirectoryError(str(target))
    if not target.parent.exists():
        raise FileNotFoundError(str(target.parent))
    return target


def _workspace_file_metadata(path: str, cwd: str | None, expected_path: str | None) -> tuple[Path, os.stat_result]:
    raw = Path(path).expanduser()
    if not raw.is_absolute():
        raw = Path(cwd or os.getcwd()).expanduser() / raw
    resolved = raw.resolve(strict=False)
    if expected_path is not None and str(resolved) != expected_path:
        raise ValueError("File preview target changed")
    # The Files pane shows these messages as they are.
    try:
        metadata = resolved.stat()
    except (FileNotFoundError, NotADirectoryError) as error:
        raise FileNotFoundError(f"No file at {resolved}") from error
    if stat.S_ISDIR(metadata.st_mode):
        raise IsADirectoryError(f"{resolved} is a folder, not a file")
    if not stat.S_ISREG(metadata.st_mode):
        raise ValueError(f"{resolved} is not a regular file")

    return resolved, metadata


@contextmanager
def _open_regular_file(resolved: Path, metadata: os.stat_result, expected_path: str | None) -> Iterator[BinaryIO]:
    # A replaced FIFO must never block a preview, and a changed symlink must
    # never redirect a read after the renderer checked its canonical target.
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(resolved, flags), "rb") as stream:
        actual = os.fstat(stream.fileno())
        if not stat.S_ISREG(actual.st_mode) or not os.path.samestat(metadata, actual):
            raise ValueError("File preview target changed")
        if expected_path is not None and str(resolved.resolve(strict=True)) != expected_path:
            raise ValueError("File preview target changed")
        yield stream


def _automatic_preview_allowed(path: str, canonical: Path, project_id: str) -> bool:
    from lens.domains.workspace.file_edit import workspace_folder_links
    from lens.domains.workspace.project_documents import PolicyUnavailable

    if not project_id or not os.path.isabs(path):
        return False
    for spelling in (path, str(canonical)):
        if any(part.startswith(".") for part in spelling.split(os.sep)) or _CREDENTIAL_NAME.search(os.path.basename(spelling)):
            return False
    try:
        links = workspace_folder_links(project_id)
    except PolicyUnavailable:
        return False
    selected = Path(path)
    for linked, _trust in links:
        folder = Path(linked)
        try:
            root = folder.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if not folder.is_absolute() or not root.is_dir():
            continue
        if (selected.is_relative_to(folder) or selected.is_relative_to(root)) and canonical.is_relative_to(root):
            return True
    return False


def _file_stamp(metadata: os.stat_result) -> str:
    return ":".join(str(value) for value in (
        metadata.st_dev, metadata.st_ino, metadata.st_size,
        metadata.st_mtime_ns, metadata.st_ctime_ns,
    ))


def read_workspace_file(
    path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    max_bytes: int | None = None,
    expected_path: str | None = None,
    preview_project_id: str | None = None,
) -> WorkspaceFileReadResult:
    resolved, metadata = _workspace_file_metadata(path, cwd or default_cwd, expected_path)
    size_bytes = metadata.st_size
    stamp = _file_stamp(metadata) if preview_project_id is None else None
    automatic = preview_project_id is not None and _automatic_preview_allowed(path, resolved, preview_project_id)
    if max_bytes == 0 or (preview_project_id is not None and not automatic):
        return WorkspaceFileReadResult(
            path=str(resolved), contents="", lines=0, tokens=0,
            size_bytes=size_bytes, truncated=size_bytes > 0, automatic_preview=automatic,
            file_stamp=stamp,
        )
    limit = max_bytes or _WORKSPACE_FILE_PREVIEW_MAX_BYTES
    limit = max(1, min(int(limit), 10 * 1024 * 1024))

    with _open_regular_file(resolved, metadata, expected_path) as f:
        before = _file_stamp(os.fstat(f.fileno())) if stamp is not None else None
        probe_size = min(limit + 1, _BINARY_PREVIEW_PROBE_BYTES)
        head_bytes = f.read(probe_size)
        is_binary = (
            b"\0" in head_bytes
            or resolved.suffix.lower() in _KNOWN_BINARY_EXTENSIONS
        )
        if is_binary:
            raw_bytes = head_bytes
        else:
            remaining = (limit + 1) - len(head_bytes)
            raw_bytes = head_bytes + (f.read(remaining) if remaining > 0 else b"")
        if before != stamp or (stamp is not None and _file_stamp(os.fstat(f.fileno())) != stamp):
            stamp = None

    if is_binary:
        return WorkspaceFileReadResult(
            path=str(resolved),
            contents="",
            lines=0,
            tokens=0,
            size_bytes=size_bytes,
            truncated=size_bytes > limit,
            binary=True,
            automatic_preview=automatic,
            content_hash=None,
            file_stamp=stamp,
        )

    truncated = len(raw_bytes) > limit
    preview_bytes = raw_bytes[:limit]
    binary = False
    contents = preview_bytes.decode("utf-8", errors="replace")
    # Only complete text reads can establish the revision shown in Files.
    content_hash = None
    if (not truncated and not binary and stamp is not None
            and len(raw_bytes) == size_bytes <= _WORKSPACE_FILE_PREVIEW_MAX_BYTES):
        content_hash = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()
    lines = contents.count("\n") + (1 if contents else 0)
    tokens = max(0, len(contents) // 4)

    return WorkspaceFileReadResult(
        path=str(resolved),
        contents=contents,
        lines=lines,
        tokens=tokens,
        size_bytes=size_bytes,
        truncated=truncated,
        binary=binary,
        automatic_preview=automatic,
        content_hash=content_hash,
        file_stamp=stamp,
    )


def workspace_image_thumbnail(
    path: str, *, expected_path: str | None = None, max_bytes: int = 25_000_000, preview_project_id: str | None = None
) -> str:
    """Decode one bounded frame locally and transmit only the resized pixels."""
    from PIL import Image

    if Path(path).suffix.lower() not in {".png", ".apng", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif"}:
        raise ValueError("Unsupported image format")
    limit = min(max_bytes, 25_000_000)
    resolved, metadata = _workspace_file_metadata(path, None, expected_path)
    if preview_project_id is not None and not _automatic_preview_allowed(path, resolved, preview_project_id):
        raise PermissionError("Automatic preview is unavailable for this file")
    if metadata.st_size > limit:
        raise ValueError("Image is too large to preview")
    with _open_regular_file(resolved, metadata, expected_path) as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Image is too large to preview")
    with Image.open(io.BytesIO(raw), formats=["PNG", "JPEG", "GIF", "WEBP", "BMP", "AVIF"]) as image:
        if image.width * image.height > 32_000_000:
            raise ValueError("Image dimensions are too large to preview")
        # RGBA at 256px fits under the Electron bridge's 500,000-character
        # string cap even for incompressible pixels after base64 encoding.
        image.thumbnail((256, 256))
        thumb = image.convert("RGBA")
        thumb.info.clear()
        encoded = io.BytesIO()
        thumb.save(encoded, format="PNG")
    return "data:image/png;base64," + base64.b64encode(encoded.getvalue()).decode("ascii")


def external_editor_command(target: Path, command_override: str | None) -> list[str]:
    command_text = (
        command_override or os.environ.get("EGREGORE_LENS_EXTERNAL_EDITOR") or ""
    ).strip()
    if command_text:
        parts = shlex.split(command_text, posix=os.name != "nt")
        if not parts:
            raise RuntimeError("External editor command is empty.")
        target_arg = str(target)
        if any("{path}" in part for part in parts):
            return [part.replace("{path}", target_arg) for part in parts]
        return [*parts, target_arg]

    return default_application_command(target)


def default_application_command(target: Path) -> list[str]:
    """Return the platform opener without consulting editor overrides."""

    if sys.platform == "darwin":
        return ["open", str(target)]
    if os.name == "nt":
        return ["os.startfile", str(target)]
    opener = shutil.which("xdg-open")
    if not opener:
        raise RuntimeError(
            "No external opener found. Install xdg-open or set an external editor command."
        )
    return [opener, str(target)]


def launch_external_editor(target: Path, command: list[str]) -> None:
    if command[0] == "os.startfile":
        startfile = getattr(os, "startfile", None)
        if startfile is None:
            raise RuntimeError("os.startfile is unavailable on this platform.")
        startfile(str(target))
        return
    subprocess.Popen(
        command,
        cwd=str(target.parent),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.name != "nt",
    )
