"""Serialize an Egregore Context into the inspector's panel shape.

Wire shape (matches src/lib/types.ts):

    {
        episode: int,
        scaffolds: [{ id, type, coord, summary, state }],
        history: [{ depth, role, preview }],
        active: { role, preview } | null,
    }

Scaffold state is serialized verbatim from the scaffold's Pydantic ScaffoldState
(`scaffold.state.model_dump(mode='json')`), so the frontend can render it with
domain-specific React components keyed by scaffold `type`.
"""

from __future__ import annotations

import hashlib
import os
from typing import Any


_PREVIEW_LEN = 200


def _is_scaffold(component: Any) -> bool:
    try:
        aux = getattr(getattr(component, "metadata", None), "aux", {}) or {}
        if aux.get("scaffold") == "true":
            return True
    except Exception:
        pass
    return any(
        cls.__name__ == "BaseContextScaffold" for cls in type(component).__mro__
    )


def _coord_str(component: Any) -> str:
    coords = getattr(component, "coordinates", None) or getattr(
        getattr(component, "metadata", None), "coordinates", None
    )
    try:
        return str(coords) if coords is not None else "?"
    except Exception:
        return "?"


def _truncate(text: str, n: int = _PREVIEW_LEN) -> str:
    text = (text or "").strip()
    return text if len(text) <= n else text[:n] + "…"


_JSON_PRIMITIVES = (str, int, float, bool, type(None))


def _json_clean(value: Any) -> Any:
    """Recursively coerce a Pydantic-dumped tree into JSON-safe values.

    Some egregore types (e.g. PACT `Coordinates`) lack JSON serializers, so
    `model_dump(mode='json')` raises. We fall back to plain `model_dump()`
    and walk the result, stringifying anything that isn't natively JSONable.
    """
    if isinstance(value, _JSON_PRIMITIVES):
        return value
    if isinstance(value, dict):
        return {str(k): _json_clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_json_clean(v) for v in value]
    if hasattr(value, "model_dump"):
        try:
            return _json_clean(value.model_dump())
        except Exception:
            return str(value)
    return str(value)


def _scaffold_state(scaffold: Any) -> dict[str, Any]:
    state = getattr(scaffold, "state", None)
    if state is None:
        return {}
    type_name = getattr(scaffold, "type", type(scaffold).__name__)
    if hasattr(state, "model_dump"):
        try:
            return _normalize_scaffold_state(type_name, state.model_dump(mode="json"))
        except Exception:
            try:
                return _normalize_scaffold_state(type_name, _json_clean(state.model_dump()))
            except Exception:
                return {}
    if isinstance(state, dict):
        return _normalize_scaffold_state(type_name, _json_clean(state))
    return {}


def _normalize_scaffold_state(type_name: str, state: dict[str, Any]) -> dict[str, Any]:
    if type_name != "internal_notes":
        return state
    notes = state.get("notes")
    if isinstance(notes, list):
        normalized_notes = [note for note in notes if isinstance(note, dict)]
    else:
        normalized_notes = []
    content = state.get("content")
    if not normalized_notes and isinstance(content, str) and content.strip():
        digest = hashlib.blake2s(content.encode("utf-8"), digest_size=8).hexdigest()
        normalized_notes = [
            {
                "id": f"internal-notes-{digest}",
                "content": content.strip(),
                "operation_type": "content",
                "timestamp": None,
                "turn": None,
                "priority": None,
            }
        ]
    max_tokens = state.get("max_tokens") or 0
    token_count = state.get("token_count") or 0
    utilization = state.get("utilization")
    if not isinstance(utilization, (int, float)):
        try:
            utilization = (float(token_count) / float(max_tokens) * 100.0) if max_tokens else 0.0
        except Exception:
            utilization = 0.0
    return {
        **state,
        "notes": normalized_notes,
        "utilization": utilization,
    }


def _scaffold_summary(scaffold: Any, state: dict[str, Any]) -> str:
    """One-line summary for the panel header."""
    type_name = getattr(scaffold, "type", "scaffold")

    if type_name == "shell":
        cwd = state.get("current_directory") or "?"
        n = len(state.get("command_history") or [])
        return f"{cwd} · {n} command{'s' if n != 1 else ''}"

    if type_name == "internal_notes":
        n = len(state.get("notes") or [])
        util = state.get("utilization") or 0
        return f"{n} note{'s' if n != 1 else ''} · {util:.1f}% used"

    if type_name == "file_manager":
        files = state.get("files") or []
        return f"{len(files)} file{'s' if len(files) != 1 else ''}"

    return f"{len(state)} field{'s' if len(state) != 1 else ''}"


_TREE_MAX_DEPTH = 4
_TREE_MAX_ITEMS = 80
_TREE_MAX_NODES = 1200
_TREE_HIDE_NAMES = {".git", ".venv", "node_modules", "__pycache__", "target", "dist"}


def _git_status_map(cwd: str) -> dict[str, str]:
    """Best-effort git status map keyed by absolute path.

    The file manager UI uses this as a visual hint only. If git is not
    installed, cwd is not a repo, or status is slow, return empty and keep
    rendering the plain tree.
    """
    import subprocess
    from pathlib import Path
    try:
        proc = subprocess.run(
            ["git", "-C", cwd, "status", "--porcelain=v1", "-z"],
            capture_output=True,
            text=False,
            timeout=0.35,
            check=False,
        )
    except Exception:
        return {}
    if proc.returncode != 0 or not proc.stdout:
        return {}
    out: dict[str, str] = {}
    parts = [p for p in proc.stdout.split(b"\0") if p]
    root = Path(cwd)
    i = 0
    while i < len(parts):
        raw = parts[i].decode("utf-8", "replace")
        status = raw[:2].strip() or raw[:2]
        rel = raw[3:] if len(raw) > 3 else ""
        if status.startswith("R") or status.startswith("C"):
            i += 1
            if i < len(parts):
                rel = parts[i].decode("utf-8", "replace")
        if rel:
            out[str((root / rel).resolve())] = status
        i += 1
    return out


def _walk_tree(
    path: Any,
    depth: int = 0,
    vcs: dict[str, str] | None = None,
    budget: dict[str, int] | None = None,
) -> dict[str, Any] | None:
    """Walk a directory into a structured tree node. Skips noisy dirs by
    default (.git, node_modules, .venv, etc.) so the panel stays usable on
    real projects. Each node carries its absolute `path` so the frontend
    can call invoke_scaffold("file_manager", "read", {path}) on click."""
    from pathlib import Path
    p = path if isinstance(path, Path) else Path(path)
    if not p.exists():
        return None
    if budget is None:
        budget = {"remaining": _TREE_MAX_NODES}

    abs_path = str(p.resolve())
    if budget["remaining"] <= 0:
        return {
            "name": p.name or str(p),
            "path": abs_path,
            "is_dir": p.is_dir(),
            "truncated": True,
            "overflow": True,
        }
    budget["remaining"] -= 1

    if p.is_file():
        try:
            size = p.stat().st_size
        except OSError:
            size = None
        node = {"name": p.name, "path": abs_path, "is_dir": False, "size": size}
        if vcs and abs_path in vcs:
            node["vcs_status"] = vcs[abs_path]
        return node

    node: dict[str, Any] = {
        "name": p.name or str(p),
        "path": abs_path,
        "is_dir": True,
    }
    if vcs and abs_path in vcs:
        node["vcs_status"] = vcs[abs_path]
    if depth >= _TREE_MAX_DEPTH:
        node["truncated"] = True
        return node

    try:
        raw = list(p.iterdir())
    except (PermissionError, OSError):
        node["error"] = "permission denied"
        return node

    items = [it for it in raw if it.name not in _TREE_HIDE_NAMES]
    items.sort(key=lambda x: (not x.is_dir(), x.name.lower()))
    overflow = max(0, len(items) - _TREE_MAX_ITEMS)
    items = items[:_TREE_MAX_ITEMS]

    children: list[dict[str, Any]] = []
    for index, it in enumerate(items):
        if budget["remaining"] <= 0:
            omitted = len(items) - index + overflow
            children.append(
                {
                    "name": f"… +{omitted} more",
                    "path": "",
                    "is_dir": False,
                    "overflow": True,
                    "overflow_count": omitted,
                }
            )
            node["truncated"] = True
            overflow = 0
            break
        if it.is_dir() and it.name.startswith("."):
            try:
                hidden_path = str(it.resolve())
            except OSError:
                hidden_path = str(it)
            budget["remaining"] -= 1
            child = {"name": it.name, "path": hidden_path, "is_dir": True, "truncated": True}
            if vcs and hidden_path in vcs:
                child["vcs_status"] = vcs[hidden_path]
            children.append(child)
            continue
        child = _walk_tree(it, depth + 1, vcs=vcs, budget=budget)
        if child is not None:
            children.append(child)
    if overflow > 0:
        children.append(
            {
                "name": f"… +{overflow} more",
                "path": "",
                "is_dir": False,
                "overflow": True,
                "overflow_count": overflow,
            }
        )

    node["children"] = children
    return node


def _file_manager_tree(scaffold: Any, state: dict[str, Any]) -> dict[str, Any] | None:
    """Build a structured tree for the FileManager's working directory.

    Returns a recursive {name, is_dir, children?, size?, truncated?, overflow?}
    node, much easier for the React panel to render than ASCII art.
    """
    if getattr(scaffold, "type", None) != "file_manager":
        return None
    cwd = state.get("active_directory") or state.get("working_dir") or os.getcwd()
    if not cwd:
        return None
    try:
        return _walk_tree(cwd, vcs=_git_status_map(str(cwd)))
    except Exception:
        return None


def _serialize_scaffold(scaffold: Any, *, include_file_tree: bool = True) -> dict[str, Any]:
    state = _scaffold_state(scaffold)
    extra: dict[str, Any] = {}
    if include_file_tree:
        tree = _file_manager_tree(scaffold, state)
        if tree is not None:
            extra["tree"] = tree
    # Tokens this scaffold contributes to the prompt — chars/4 over its
    # rendered XML output (the same string the model sees). Computed
    # here so the UI doesn't have to re-derive from `state` differently
    # per scaffold type. Falls back to None if render() isn't accessible.
    tokens = _scaffold_rendered_tokens(scaffold)
    if tokens is not None:
        extra["tokens"] = tokens
    return {
        "id": getattr(scaffold, "id", "?"),
        "type": getattr(scaffold, "type", type(scaffold).__name__),
        "coord": _coord_str(scaffold),
        "summary": _scaffold_summary(scaffold, state),
        "state": {**state, **extra},
        # Live notification toasts for this scaffold. Same data the LLM
        # sees at d0,0,1 — surfaced here so the UI can render them as
        # banners on the panel. Empty list when nothing is firing.
        "notifications": _scaffold_notifications(scaffold),
    }


def _scaffold_rendered_tokens(scaffold: Any) -> int | None:
    """chars/4 token estimate over the scaffold's current rendered XML.
    `content` on a BaseXMLScaffold is set by render() and updated on
    state change, so we can read it without re-rendering. Returns None
    if no string content is available."""
    content = getattr(scaffold, "content", None)
    if isinstance(content, str) and content:
        return max(0, len(content) // 4)
    return None


def _scaffold_notifications(scaffold: Any) -> list[str]:
    """Evaluate the scaffold's @notification methods right now and return
    any non-empty messages. Mirror of what the framework dispatches to
    d0,0,1 each turn — but pulled here for UI display, since the chat
    panel and the inspector aren't where panel-level toasts belong."""
    try:
        from egregore.core.context_scaffolds.notifications import get_scaffold_notifications
        return get_scaffold_notifications(scaffold) or []
    except Exception:
        return []


def _component_text(component: Any) -> str:
    """Best-effort flatten of a depth's contents for history preview."""
    content = getattr(component, "content", None)
    if isinstance(content, str):
        return content
    if content is None:
        return ""
    parts: list[str] = []
    try:
        for child in content:
            child_content = getattr(child, "content", None)
            if isinstance(child_content, str):
                parts.append(child_content)
            else:
                parts.append(_component_text(child))
    except Exception:
        pass
    return "\n".join(p for p in parts if p)


def serialize_context(context: Any, *, include_file_tree: bool = True) -> dict[str, Any]:
    """Produce the inspector snapshot.

    Walks d-1 for scaffolds, d0 for active turn, d1+ for history.
    Non-scaffold components at d-1 are ignored here (system instructions
    show up in the system message but not as panels).
    """
    episode = getattr(context, "current_episode", 0)
    scaffolds: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    active: dict[str, Any] | None = None

    content = getattr(context, "content", None)
    if content is None:
        return {
            "episode": episode,
            "scaffolds": [],
            "history": [],
            "active": None,
            "rewind_policy": getattr(getattr(context, "metadata", None), "rewind_policy", None),
        }

    try:
        for depth_component in content:
            depth = getattr(depth_component, "depth", -1)

            if depth == -1:
                inner = getattr(depth_component, "content", None)
                if inner is not None and not isinstance(inner, str):
                    try:
                        for child in inner:
                            if _is_scaffold(child):
                                scaffolds.append(
                                    _serialize_scaffold(
                                        child,
                                        include_file_tree=include_file_tree,
                                    )
                                )
                    except Exception:
                        pass
                continue

            if depth == 0:
                # d0 holds BOTH the active message AND any active-position
                # scaffolds (anchored siblings of the MessageTurn). Walk for
                # scaffold children so e.g. Shell with position="active"
                # surfaces in `snapshot.scaffolds` and the frontend can
                # render its panel. Pre-substrate-fix all scaffolds lived
                # at d-1, so this branch only had to extract a chat preview.
                inner = getattr(depth_component, "content", None)
                if inner is not None and not isinstance(inner, str):
                    try:
                        for child in inner:
                            if _is_scaffold(child):
                                scaffolds.append(
                                    _serialize_scaffold(
                                        child,
                                        include_file_tree=include_file_tree,
                                    )
                                )
                    except Exception:
                        pass
                role = getattr(depth_component, "role", "user")
                preview = _truncate(_component_text(depth_component))
                if preview:
                    active = {"role": role, "preview": preview}
                continue

            role = getattr(depth_component, "role", "user")
            preview = _truncate(_component_text(depth_component))
            if preview:
                history.append({"depth": depth, "role": role, "preview": preview})
    except Exception:
        pass

    return {
        "episode": episode,
        "scaffolds": scaffolds,
        "history": history,
        "active": active,
        "rewind_policy": getattr(getattr(context, "metadata", None), "rewind_policy", None),
    }
