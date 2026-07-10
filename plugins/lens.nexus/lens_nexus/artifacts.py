"""Artifact projection over THIS plugin's recorded sessions — pactree-native.

Reads the plugin's own recordings (C23 space) with the provided pact engine
(manifest `uses: ["pact"]`) — deliberately NOT the kernel's projection code:
PACT is a library capability, not a lens internal (Owner 2026-07-11). The
kernel's honesty rules carry over: an artifact is a Write/Edit tool call with
an EXPLICIT file path; nothing is guessed from prose, and ordering comes only
from the `when_ms` the recorder stamped at commit time.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

_WRITE_TOOLS = {"file_manager_write", "write", "Write"}
_EDIT_TOOLS = {"file_manager_edit", "edit", "Edit"}
_PATH_KEYS = ("file_path", "filePath", "path")
_KNOWN_KINDS = {
    "png", "jpg", "jpeg", "gif", "webp", "svg",
    "md", "diff", "html", "log", "json", "css",
    "ts", "tsx", "js", "mjs", "py", "rs", "toml", "yaml", "yml", "txt",
}


def _file_path(params: Any) -> str | None:
    if not isinstance(params, dict):
        return None
    for key in _PATH_KEYS:
        value = params.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _kind_for(path: str, *, edit: bool) -> str:
    if edit:
        return "diff"
    ext = os.path.splitext(path)[1].lstrip(".").lower()
    return ext if ext in _KNOWN_KINDS else (ext or "file")


def _when_ms(component: Any) -> int | None:
    aux = getattr(component, "aux", None)
    if isinstance(aux, dict):
        value = aux.get("when_ms")
        if isinstance(value, int):
            return value
    return None


def session_artifact_groups(
    engine: Any,
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    """Artifact groups for one recorded session, in the shared brief shape:
    ``{session_id, total, groups: [{id, label, turn, artifacts: [...]}]}``.

    Groups: the newest commit-stamped artifact batch renders as LATEST (so the
    brief tray has a head), everything else as EARLIER. No invented turn
    numbers — the observe stream carries none.
    """
    pact_path = Path(sessions_root) / session_key / "pact" / "session.pact"
    if not pact_path.is_file():
        return {"session_id": session_key, "total": 0, "groups": []}

    tree = engine.context.base.ContextTree.from_file(pact_path)
    artifacts: list[dict[str, Any]] = []
    for call in tree.select(".tool_call"):
        name = str(getattr(call, "tool_name", "") or "")
        edit = name in _EDIT_TOOLS
        if name not in _WRITE_TOOLS and not edit:
            continue
        path = _file_path(getattr(call, "parameters", None))
        if path is None:
            continue
        artifacts.append(
            {
                "id": str(
                    getattr(call, "id", None)
                    or getattr(call, "tool_call_id", None)
                    or f"artifact-{len(artifacts)}"
                ),
                "name": os.path.basename(path),
                "path": path,
                "kind": _kind_for(path, edit=edit),
                "sub": "edit" if edit else None,
                "turn": None,
                "created_at_ms": _when_ms(call),
            }
        )

    if query and query.strip():
        needle = query.strip().lower()
        artifacts = [
            artifact
            for artifact in artifacts
            if needle in artifact["name"].lower() or needle in artifact["path"].lower()
        ]
    artifacts.sort(key=lambda artifact: artifact["created_at_ms"] or 0, reverse=True)
    artifacts = artifacts[:limit]
    if not artifacts:
        return {"session_id": session_key, "total": 0, "groups": []}

    head_stamp = artifacts[0]["created_at_ms"]
    latest = [a for a in artifacts if head_stamp and a["created_at_ms"] == head_stamp]
    earlier = [a for a in artifacts if a not in latest]
    groups: list[dict[str, Any]] = []
    if latest:
        groups.append({"id": "latest", "label": "LATEST", "turn": None, "artifacts": latest})
    if earlier:
        groups.append({"id": "earlier", "label": "EARLIER", "turn": None, "artifacts": earlier})
    return {
        "session_id": session_key,
        "total": len(artifacts),
        "groups": groups,
    }
