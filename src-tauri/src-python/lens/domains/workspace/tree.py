"""Workspace tree-read helpers — pure functions, no class state."""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from typing import Any

from lens.schemas import WorkspaceTreeResult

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


def resolve_workspace_path(path: str, cwd: str | None, default_cwd: str) -> Path:
    base = Path(cwd or default_cwd or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)
    if not target.exists():
        raise FileNotFoundError(str(target))
    return target


def git_status_map(cwd: Path) -> dict[str, str]:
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
            children.append(_overflow_node(omitted))
            node["truncated"] = True
            overflow = 0
            break
        if child_path.is_dir() and child_path.name.startswith("."):
            hidden_path = str(child_path.resolve(strict=False))
            budget["remaining"] -= 1
            child: dict[str, Any] = {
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
            _tree_node(
                child_path,
                depth=depth + 1,
                max_depth=max_depth,
                max_items=max_items,
                budget=budget,
                vcs=vcs,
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
