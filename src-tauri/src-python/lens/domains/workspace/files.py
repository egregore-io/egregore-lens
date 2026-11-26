"""Workspace file-read helpers — pure functions, no class state."""

from __future__ import annotations

import os
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path

from lens.schemas import (
    WorkspaceFileReadResult,
)

_WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024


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


def read_workspace_file(
    path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    max_bytes: int | None = None,
) -> WorkspaceFileReadResult:
    raw = Path(path).expanduser()
    if not raw.is_absolute():
        base = Path(cwd or default_cwd or os.getcwd()).expanduser()
        raw = base / raw
    resolved = raw.resolve(strict=False)
    # The Files pane shows these messages as they are.
    try:
        metadata = resolved.stat()
    except (FileNotFoundError, NotADirectoryError) as error:
        raise FileNotFoundError(f"No file at {resolved}") from error
    if stat.S_ISDIR(metadata.st_mode):
        raise IsADirectoryError(f"{resolved} is a folder, not a file")
    if not stat.S_ISREG(metadata.st_mode):
        raise ValueError(f"{resolved} is not a regular file")

    size_bytes = metadata.st_size
    if max_bytes == 0:
        return WorkspaceFileReadResult(
            path=str(resolved), contents="", lines=0, tokens=0,
            size_bytes=size_bytes, truncated=size_bytes > 0,
        )
    limit = max_bytes or _WORKSPACE_FILE_PREVIEW_MAX_BYTES
    limit = max(1, min(int(limit), 10 * 1024 * 1024))

    with resolved.open("rb") as f:
        raw_bytes = f.read(limit + 1)

    truncated = len(raw_bytes) > limit
    preview_bytes = raw_bytes[:limit]
    binary = b"\0" in preview_bytes[:4096]
    contents = preview_bytes.decode("utf-8", errors="replace")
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
    )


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
