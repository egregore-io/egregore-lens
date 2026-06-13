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

from ..schemas import (
    ExportConversationArgs,
    ExportConversationResult,
    OpenExternalEditorArgs,
    ReadWorkspaceTreeArgs,
    OpenExternalEditorResult,
    ReadWorkspaceFileArgs,
    WorkspaceFileReadResult,
    WorkspaceTreeResult,
)

_WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024
_WORKSPACE_TREE_DEFAULT_MAX_DEPTH = 5
_WORKSPACE_TREE_DEFAULT_MAX_ITEMS = 1500
_WORKSPACE_TREE_MAX_DEPTH = 12
_WORKSPACE_TREE_MAX_ITEMS = 5000
_WORKSPACE_TREE_MAX_CHILDREN = 100
_WORKSPACE_TREE_HIDE_NAMES = {
    ".git",
    ".pytest_cache",
    ".venv",
    "__pycache__",
    "dist",
    "graphify-out",
    "node_modules",
    "target",
}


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


def _resolve_workspace_path(path: str, cwd: str | None, default_cwd: str) -> Path:
    base = Path(cwd or default_cwd or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)
    if not target.exists():
        raise FileNotFoundError(str(target))
    return target


def _git_status_map(cwd: Path) -> dict[str, str]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(cwd), "status", "--porcelain=v1", "-z"],
            capture_output=True,
            text=False,
            timeout=0.35,
            check=False,
        )
    except Exception:
        return {}
    if proc.returncode != 0 or not proc.stdout:
        return {}

    statuses: dict[str, str] = {}
    parts = [part for part in proc.stdout.split(b"\0") if part]
    index = 0
    while index < len(parts):
        raw = parts[index].decode("utf-8", "replace")
        status = raw[:2].strip() or raw[:2]
        rel = raw[3:] if len(raw) > 3 else ""
        if status.startswith("R") or status.startswith("C"):
            index += 1
            if index < len(parts):
                rel = parts[index].decode("utf-8", "replace")
        if rel:
            statuses[str((cwd / rel).resolve(strict=False))] = status
        index += 1
    return statuses


def _workspace_tree_overflow_node(count: int) -> dict[str, Any]:
    return {
        "name": f"… +{count} more",
        "path": "",
        "is_dir": False,
        "node_type": "overflow",
        "overflow": True,
        "overflow_count": count,
        "synthetic": True,
    }


def _workspace_tree_node(
    path: Path,
    *,
    depth: int = 0,
    max_depth: int,
    max_items: int,
    budget: dict[str, int] | None = None,
    vcs: dict[str, str] | None = None,
) -> dict[str, Any]:
    if budget is None:
        budget = {"remaining": max_items}

    abs_path = str(path.resolve(strict=False))
    if budget["remaining"] <= 0:
        return {
            "name": path.name or str(path),
            "path": abs_path,
            "is_dir": path.is_dir(),
            "node_type": "directory" if path.is_dir() else "file",
            "truncated": True,
            "overflow": True,
            "synthetic": True,
        }
    budget["remaining"] -= 1

    if path.is_file():
        try:
            size = path.stat().st_size
        except OSError:
            size = None
        node: dict[str, Any] = {
            "name": path.name,
            "path": abs_path,
            "is_dir": False,
            "node_type": "file",
            "size": size,
        }
        if vcs and abs_path in vcs:
            node["vcs_status"] = vcs[abs_path]
        return node

    node = {
        "name": path.name or str(path),
        "path": abs_path,
        "is_dir": True,
        "node_type": "directory",
    }
    if vcs and abs_path in vcs:
        node["vcs_status"] = vcs[abs_path]
    if depth >= max_depth:
        node["truncated"] = True
        return node

    try:
        raw_children = list(path.iterdir())
    except (OSError, PermissionError):
        node["error"] = "permission denied"
        return node

    hidden = sorted(
        child.name for child in raw_children if child.name in _WORKSPACE_TREE_HIDE_NAMES
    )
    if hidden:
        node["hidden_child_count"] = len(hidden)
        node["hidden_child_names"] = hidden[:10]
        node["skipped_child_count"] = len(hidden)
        node["skipped_child_names"] = hidden[:10]
        node["skipped_child_reason"] = "hidden_name"

    visible_children = [
        child for child in raw_children if child.name not in _WORKSPACE_TREE_HIDE_NAMES
    ]
    visible_children.sort(key=lambda child: (not child.is_dir(), child.name.lower()))
    overflow = max(0, len(visible_children) - _WORKSPACE_TREE_MAX_CHILDREN)
    visible_children = visible_children[:_WORKSPACE_TREE_MAX_CHILDREN]

    children: list[dict[str, Any]] = []
    for index, child_path in enumerate(visible_children):
        if budget["remaining"] <= 0:
            omitted = len(visible_children) - index + overflow
            children.append(_workspace_tree_overflow_node(omitted))
            node["truncated"] = True
            overflow = 0
            break
        if child_path.is_dir() and child_path.name.startswith("."):
            hidden_path = str(child_path.resolve(strict=False))
            budget["remaining"] -= 1
            child = {
                "name": child_path.name,
                "path": hidden_path,
                "is_dir": True,
                "node_type": "directory",
                "truncated": True,
            }
            if vcs and hidden_path in vcs:
                child["vcs_status"] = vcs[hidden_path]
            children.append(child)
            continue
        children.append(
            _workspace_tree_node(
                child_path,
                depth=depth + 1,
                max_depth=max_depth,
                max_items=max_items,
                budget=budget,
                vcs=vcs,
            )
        )

    if overflow > 0:
        children.append(_workspace_tree_overflow_node(overflow))
        node["truncated"] = True
    node["children"] = children
    return node


def workspace_tree_payload(
    path: str,
    *,
    cwd: str | None = None,
    default_cwd: str | None = None,
    max_depth: int | None = None,
    max_items: int | None = None,
) -> WorkspaceTreeResult:
    root = _resolve_workspace_path(path, cwd, default_cwd or os.getcwd())
    depth_limit = max(
        0,
        min(int(max_depth or _WORKSPACE_TREE_DEFAULT_MAX_DEPTH), _WORKSPACE_TREE_MAX_DEPTH),
    )
    item_limit = max(
        1,
        min(int(max_items or _WORKSPACE_TREE_DEFAULT_MAX_ITEMS), _WORKSPACE_TREE_MAX_ITEMS),
    )
    git_root = root if root.is_dir() else root.parent
    node = _workspace_tree_node(
        root,
        max_depth=depth_limit,
        max_items=item_limit,
        vcs=_git_status_map(git_root),
    )
    return WorkspaceTreeResult(
        path=str(root),
        root=node,
        updated_at=int(time.time() * 1000),
    )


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
    async def read_workspace_tree(
        body: ReadWorkspaceTreeArgs,
        app_handle: AppHandle,
    ) -> WorkspaceTreeResult:
        """Read a bounded workspace tree for UI navigation only."""
        return workspace_tree_payload(
            body.path,
            cwd=body.cwd,
            default_cwd=default_starting_cwd,
            max_depth=body.max_depth,
            max_items=body.max_items,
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
