"""Workspace/file command registration."""

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

try:
    from pytauri import AppHandle
except (ImportError, RuntimeError):
    class AppHandle:  # type: ignore[no-redef]
        pass

from ..context_serializer import _file_manager_tree, _scaffold_state
from ..schemas import (
    ExportConversationArgs,
    ExportConversationResult,
    FileManagerTreeArgs,
    FileManagerTreeResult,
    OpenExternalEditorArgs,
    OpenExternalEditorResult,
    ReadWorkspaceFileArgs,
    WorkspaceFileReadResult,
)

_WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024


def _resolve_workspace_file_target(path: str, cwd: str | None, default_cwd: str) -> Path:
    base = Path(cwd or default_cwd or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)

    if target.exists() and not target.is_file():
        raise IsADirectoryError(str(target))
    launch_cwd = target.parent
    if not launch_cwd.exists():
        raise FileNotFoundError(str(launch_cwd))
    return target


def _external_editor_command(target: Path, command_override: str | None) -> list[str]:
    command_text = (command_override or os.environ.get("EGREGORE_LENS_EXTERNAL_EDITOR") or "").strip()
    if command_text:
        parts = shlex.split(command_text, posix=os.name != "nt")
        if not parts:
            raise RuntimeError("External editor command is empty.")
        target_arg = str(target)
        if any("{path}" in part for part in parts):
            return [part.replace("{path}", target_arg) for part in parts]
        return [*parts, target_arg]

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


def _launch_external_editor(target: Path, command: list[str]) -> None:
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


def register(
    commands: Any,
    *,
    logger: Any,
    lens_data_home: Path,
    default_starting_cwd: str,
    get_current_session_id: Callable[[], str | None],
    runtime_for: Callable[[str], Any],
    file_manager_state_from_cold_storage: Callable[[str], dict[str, Any]],
    install_frontend_log_handler: Callable[[Any], None],
) -> None:
    @commands.command()
    async def export_conversation(
        body: ExportConversationArgs,
        app_handle: AppHandle,
    ) -> ExportConversationResult:
        """Write a plain-text conversation dump to ~/Downloads."""
        install_frontend_log_handler(app_handle)
        downloads = Path.home() / "Downloads"
        target_dir = downloads if downloads.is_dir() else (lens_data_home / "exports")
        target_dir.mkdir(parents=True, exist_ok=True)
        safe_name = body.filename or f"egregore-lens-{int(time.time())}.txt"
        safe_name = safe_name.replace("/", "_").replace("\\", "_")
        target = target_dir / safe_name
        target.write_text(body.content, encoding="utf-8")
        logger.info("[export] wrote conversation to %s (%d bytes)", target, len(body.content))
        return ExportConversationResult(path=str(target))

    @commands.command()
    async def read_workspace_file(
        body: ReadWorkspaceFileArgs,
        app_handle: AppHandle,
    ) -> WorkspaceFileReadResult:
        """Read a file for the UI preview only."""
        raw = Path(body.path).expanduser()
        if not raw.is_absolute():
            base = Path(body.cwd or default_starting_cwd or os.getcwd()).expanduser()
            raw = base / raw

        path = raw.resolve(strict=False)
        if not path.exists():
            raise FileNotFoundError(str(path))
        if not path.is_file():
            raise IsADirectoryError(str(path))

        size_bytes = path.stat().st_size
        limit = body.max_bytes or _WORKSPACE_FILE_PREVIEW_MAX_BYTES
        limit = max(1, min(int(limit), 10 * 1024 * 1024))

        with path.open("rb") as f:
            raw_bytes = f.read(limit + 1)

        truncated = len(raw_bytes) > limit
        preview_bytes = raw_bytes[:limit]
        binary = b"\0" in preview_bytes[:4096]
        contents = preview_bytes.decode("utf-8", errors="replace")
        lines = contents.count("\n") + (1 if contents else 0)
        tokens = max(0, len(contents) // 4)

        return WorkspaceFileReadResult(
            path=str(path),
            contents=contents,
            lines=lines,
            tokens=tokens,
            size_bytes=size_bytes,
            truncated=truncated,
            binary=binary,
        )

    @commands.command()
    async def get_file_manager_tree(
        body: FileManagerTreeArgs,
        app_handle: AppHandle,
    ) -> FileManagerTreeResult:
        """Build the current file-manager tree outside the main hydrate path."""
        install_frontend_log_handler(app_handle)
        session_id = body.session_id or get_current_session_id()

        started_at = time.perf_counter()
        if session_id:
            runtime = runtime_for(session_id)
            agent = runtime.agent
            scaffold = agent.get_scaffold("file_manager") if agent is not None else None
        else:
            scaffold = None

        if session_id and scaffold is not None:
            state = _scaffold_state(scaffold)
            tree = _file_manager_tree(scaffold, state)
        elif session_id:
            state = file_manager_state_from_cold_storage(session_id)

            class _ColdFileManager:
                type = "file_manager"

            tree = _file_manager_tree(_ColdFileManager(), state)
        else:
            state = {"active_directory": default_starting_cwd or os.getcwd()}

            class _DefaultFileManager:
                type = "file_manager"

            tree = _file_manager_tree(_DefaultFileManager(), state)
        total_ms = int((time.perf_counter() - started_at) * 1000)
        if total_ms > 100:
            logger.info(
                "[boot-timing] file_manager_tree session=%s took=%dms cwd=%s",
                session_id,
                total_ms,
                state.get("active_directory") or state.get("working_dir"),
            )
        return FileManagerTreeResult(
            tree=tree,
            active_directory=state.get("active_directory"),
            working_dir=state.get("working_dir"),
        )

    @commands.command()
    async def open_external_editor(
        body: OpenExternalEditorArgs,
        app_handle: AppHandle,
    ) -> OpenExternalEditorResult:
        """Open a file in the user's configured external editor/opener."""
        install_frontend_log_handler(app_handle)
        target = _resolve_workspace_file_target(body.path, body.cwd, default_starting_cwd)
        command = _external_editor_command(target, body.command)
        _launch_external_editor(target, command)
        logger.info("[external-editor] launched %s", " ".join(command))
        return OpenExternalEditorResult(ok=True, target=str(target), command=command)
