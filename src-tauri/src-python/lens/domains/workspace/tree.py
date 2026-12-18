"""Workspace tree-read helpers — pure functions, no class state."""

from __future__ import annotations

import os
import subprocess
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from lens.schemas import WorkspaceTreeResult

_WORKSPACE_TREE_DEFAULT_MAX_DEPTH = 5
_WORKSPACE_TREE_DEFAULT_MAX_ITEMS = 1500
_WORKSPACE_TREE_MAX_DEPTH = 12
_WORKSPACE_TREE_MAX_ITEMS = 5000
_WORKSPACE_TREE_MAX_CHILDREN = 100
_GIT_STATUS_CACHE_TTL_S = 2.0
_GIT_STATUS_CACHE_MAX = 32
_GIT_STATUS_CACHE_LOCK = threading.Lock()
_GIT_STATUS_CACHE: OrderedDict[str, tuple[float, tuple[int, int], dict[str, str]]] = OrderedDict()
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


def resolve_workspace_path(path: str, cwd: str | None, default_cwd: str) -> Path:
    base = Path(cwd or default_cwd or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)
    if not target.exists():
        raise FileNotFoundError(str(target))
    return target


def _git_index_sig(cwd: Path) -> tuple[int, int]:
    """Cheap stat signature of ``.git/index`` so staged changes bypass the 2s cache."""
    cur = cwd
    for _ in range(6):
        git_entry = cur / ".git"
        if git_entry.is_dir():
            try:
                st = (git_entry / "index").stat()
                return (int(st.st_mtime_ns), int(st.st_size))
            except OSError:
                return (0, 0)
        if git_entry.is_file():
            try:
                st = git_entry.stat()
                return (int(st.st_mtime_ns), int(st.st_size))
            except OSError:
                return (0, 0)
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return (0, 0)


def git_status_map(cwd: Path) -> dict[str, str]:
    cache_key = str(cwd)
    now = time.monotonic()
    idx_sig = _git_index_sig(cwd)
    with _GIT_STATUS_CACHE_LOCK:
        hit = _GIT_STATUS_CACHE.get(cache_key)
        if hit is not None and (now - hit[0]) < _GIT_STATUS_CACHE_TTL_S and hit[1] == idx_sig:
            _GIT_STATUS_CACHE.move_to_end(cache_key)
            return dict(hit[2])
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
        statuses: dict[str, str] = {}
    else:
        statuses = {}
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
    with _GIT_STATUS_CACHE_LOCK:
        _GIT_STATUS_CACHE[cache_key] = (now, idx_sig, dict(statuses))
        _GIT_STATUS_CACHE.move_to_end(cache_key)
        while len(_GIT_STATUS_CACHE) > _GIT_STATUS_CACHE_MAX:
            _GIT_STATUS_CACHE.popitem(last=False)
    return statuses


def _overflow_node(count: int) -> dict[str, Any]:
    return {
        "name": f"… +{count} more",
        "path": "",
        "is_dir": False,
        "node_type": "overflow",
        "overflow": True,
        "overflow_count": count,
        "synthetic": True,
    }


def _tree_node(
    path: Path,
    *,
    depth: int = 0,
    max_depth: int,
    max_items: int,
    budget: dict[str, int] | None = None,
    vcs: dict[str, str] | None = None,
    abs_path_override: str | None = None,
    is_dir_hint: bool | None = None,
    file_size_hint: int | None = None,
) -> dict[str, Any]:
    if budget is None:
        budget = {"remaining": max_items}

    abs_path = abs_path_override if abs_path_override is not None else str(path.resolve(strict=False))
    is_dir = is_dir_hint if is_dir_hint is not None else path.is_dir()
    if budget["remaining"] <= 0:
        return {
            "name": path.name or str(path),
            "path": abs_path,
            "is_dir": is_dir,
            "node_type": "directory" if is_dir else "file",
            "truncated": True,
            "overflow": True,
            "synthetic": True,
        }
    budget["remaining"] -= 1

    if not is_dir:
        if file_size_hint is not None:
            size: int | None = file_size_hint
        else:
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
        with os.scandir(abs_path) as it:
            entries = list(it)
    except (OSError, PermissionError):
        node["error"] = "permission denied"
        return node

    hidden: list[str] = []
    visible: list[tuple[bool, str, os.DirEntry[str]]] = []
    for entry in entries:
        name = entry.name
        if name in _WORKSPACE_TREE_HIDE_NAMES:
            hidden.append(name)
            continue
        try:
            entry_is_dir = entry.is_dir(follow_symlinks=True)
        except OSError:
            entry_is_dir = False
        visible.append((entry_is_dir, name.lower(), entry))

    if hidden:
        hidden.sort()
        node["hidden_child_count"] = len(hidden)
        node["hidden_child_names"] = hidden[:10]
        node["skipped_child_count"] = len(hidden)
        node["skipped_child_names"] = hidden[:10]
        node["skipped_child_reason"] = "hidden_name"

    visible.sort(key=lambda item: (not item[0], item[1]))
    overflow = max(0, len(visible) - _WORKSPACE_TREE_MAX_CHILDREN)
    visible = visible[:_WORKSPACE_TREE_MAX_CHILDREN]

    children: list[dict[str, Any]] = []
    for index, (entry_is_dir, _low, entry) in enumerate(visible):
        if budget["remaining"] <= 0:
            omitted = len(visible) - index + overflow
            children.append(_overflow_node(omitted))
            node["truncated"] = True
            overflow = 0
            break
        child_name = entry.name
        child_abs = (
            os.path.realpath(entry.path)
            if entry.is_symlink()
            else os.path.join(abs_path, child_name)
        )
        if entry_is_dir and child_name.startswith("."):
            budget["remaining"] -= 1
            child: dict[str, Any] = {
                "name": child_name,
                "path": child_abs,
                "is_dir": True,
                "node_type": "directory",
                "truncated": True,
            }
            if vcs and child_abs in vcs:
                child["vcs_status"] = vcs[child_abs]
            children.append(child)
            continue
        size_hint: int | None = None
        if not entry_is_dir:
            try:
                size_hint = entry.stat(follow_symlinks=True).st_size
            except OSError:
                size_hint = None
        children.append(
            _tree_node(
                Path(child_abs),
                depth=depth + 1,
                max_depth=max_depth,
                max_items=max_items,
                budget=budget,
                vcs=vcs,
                abs_path_override=child_abs,
                is_dir_hint=entry_is_dir,
                file_size_hint=size_hint,
            )
        )

    if overflow > 0:
        children.append(_overflow_node(overflow))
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
    root = resolve_workspace_path(path, cwd, default_cwd or os.getcwd())
    depth_limit = max(
        0,
        min(
            int(_WORKSPACE_TREE_DEFAULT_MAX_DEPTH if max_depth is None else max_depth),
            _WORKSPACE_TREE_MAX_DEPTH,
        ),
    )
    item_limit = max(
        1,
        min(
            int(_WORKSPACE_TREE_DEFAULT_MAX_ITEMS if max_items is None else max_items),
            _WORKSPACE_TREE_MAX_ITEMS,
        ),
    )
    # Single-path existence probes (max_depth=0, max_items=1, e.g. .mockup-owner lookup)
    # do not display VCS badges and should not spawn a synchronous `git status` subprocess.
    skip_vcs = depth_limit == 0 and item_limit == 1
    git_root = root if root.is_dir() else root.parent
    node = _tree_node(
        root,
        max_depth=depth_limit,
        max_items=item_limit,
        vcs={} if skip_vcs else git_status_map(git_root),
    )
    return WorkspaceTreeResult(
        path=str(root),
        root=node,
        updated_at=int(time.time() * 1000),
    )
