"""Artifact projection over THIS plugin's recorded sessions — pactree-native.

Reads the plugin's own recordings (C23 space) with the provided pact engine
(manifest `uses: ["pact"]`) — deliberately NOT the kernel's projection code:
PACT is a library capability, not a lens internal (Owner 2026-07-11). Artifact
facts are ``+artifact`` tool calls tagged with their read/write/edit action;
the selected component's typed parameters carry the explicit path and an
``external_ref`` is authored when the engine preserves that slot. Session
Brief uses PACTBIN2's selector eligibility, indexed metadata and bounded field
reads; there is no parallel artifact index. PACTBIN1 files are retained only as
offline legacy artifacts.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .pact_recorder import (
    _ARTIFACT_ACTION_BY_TOOL,
    _explicit_file_paths,
    _normalized_tool_name,
)

_KNOWN_KINDS = {
    "png", "jpg", "jpeg", "gif", "webp", "svg",
    "md", "diff", "html", "log", "json", "css",
    "ts", "tsx", "js", "mjs", "py", "rs", "toml", "yaml", "yml", "txt",
}


def _kind_for(path: str, *, action: str) -> str:
    if action == "edit":
        return "diff"
    ext = os.path.splitext(path)[1].lstrip(".").lower()
    return ext if ext in _KNOWN_KINDS else (ext or "file")


def _when_ms(component: Any, turn: Any | None = None) -> int | None:
    aux = component.get("aux") if isinstance(component, dict) else None
    if isinstance(aux, dict):
        value = aux.get("when_ms")
        if isinstance(value, int) and 0 <= value <= 8_640_000_000_000_000:
            return value
    for candidate in (component, turn):
        if not isinstance(candidate, dict):
            continue
        created_at_ns = candidate.get("created_at_ns")
        if isinstance(created_at_ns, int) and created_at_ns > 0:
            value = created_at_ns // 1_000_000
            if value <= 8_640_000_000_000_000:
                return value
    return None


def _turn_id(component: Any) -> str | None:
    aux = component.get("aux") if isinstance(component, dict) else None
    if not isinstance(aux, dict):
        return None
    value = aux.get("turn_id")
    return str(value) if isinstance(value, (str, int)) and str(value) else None


def _path_from_ref(ref: dict[str, Any]) -> str | None:
    path = ref.get("path")
    if isinstance(path, str) and path.strip():
        return path.strip()
    uri = ref.get("uri")
    if not isinstance(uri, str):
        return None
    if uri.startswith("file://"):
        return uri.removeprefix("file://")
    if uri.startswith("workspace:///"):
        return uri.removeprefix("workspace:///")
    return None


def _action_from_ref(component: dict[str, Any], ref: dict[str, Any]) -> str:
    role = str(ref.get("role") or "")
    if role == "opened_file":
        return "read"
    if role == "edited_file":
        return "edit"
    if role == "written_file":
        return "write"
    tags = component.get("tags")
    if isinstance(tags, list):
        for action in ("read", "edit", "write"):
            if f"artifact:{action}" in tags:
                return action
    return "write"


def _action_from_component(component: dict[str, Any]) -> str:
    tags = component.get("tags")
    if isinstance(tags, list):
        for action in ("read", "edit", "write"):
            if f"artifact:{action}" in tags:
                return action
    return _ARTIFACT_ACTION_BY_TOOL.get(
        _normalized_tool_name(str(component.get("tool_name") or "")),
        "write",
    )


def _component_refs(component: dict[str, Any]) -> list[dict[str, Any]]:
    refs = component.get("external_refs")
    if isinstance(refs, list):
        typed = [ref for ref in refs if isinstance(ref, dict) and _path_from_ref(ref)]
        if typed:
            return typed

    # Older selected ToolCall views can omit the optional external_refs slot.
    # The +artifact tag is the canonical qualification; take the explicit path
    # from that same selected component rather than scanning transcript prose.
    action = _action_from_component(component)
    role = {
        "read": "opened_file",
        "edit": "edited_file",
        "write": "written_file",
    }[action]
    return [
        {"kind": "workspace_file", "role": role, "path": path}
        for path in _explicit_file_paths(component.get("parameters"))
    ]


def artifact_groups_from_component_sources(
    session_key: str,
    sources: list[tuple[dict[str, Any], dict[str, Any] | None, bool, str]],
    *,
    query: str | None = None,
    limit: int = 200,
    latest_turn_id: str | None = None,
) -> dict[str, Any]:
    """Project already-resolved PACT components into Session Brief groups.

    ``sources`` are ``(tool_call, owning_turn, archived, source_prefix)``.
    The indexed selector reader supplies this pure projection, keeping display
    grouping separate from PACT's storage/query semantics.
    """
    artifacts: list[dict[str, Any]] = []
    seen_artifact_ids: set[str] = set()
    seen_artifact_facts: set[tuple[str, str]] = set()
    for component_index, (component, turn, archived, source_prefix) in enumerate(
        sources
    ):
        refs = _component_refs(component)
        call_id = str(
            component.get("id")
            or component.get("tool_call_id")
            or f"component-{component_index}"
        )
        for index, ref in enumerate(refs):
            path = _path_from_ref(ref)
            if not path:
                continue
            fact_key = (call_id, path)
            if fact_key in seen_artifact_facts:
                continue
            seen_artifact_facts.add(fact_key)
            artifact_id = f"{source_prefix}:{call_id}:{index}"
            if artifact_id in seen_artifact_ids:
                continue
            seen_artifact_ids.add(artifact_id)
            action = _action_from_ref(component, ref)
            artifacts.append(
                {
                    "id": artifact_id,
                    "name": os.path.basename(path),
                    "path": path,
                    "kind": _kind_for(path, action=action),
                    "sub": action,
                    "turn": None,
                    "created_at_ms": _when_ms(component, turn),
                    "_turn_id": _turn_id(component)
                    or _turn_id(turn)
                    or (
                        str(turn.get("id"))
                        if isinstance(turn, dict) and turn.get("id") is not None
                        else None
                    ),
                    "_archived": archived,
                }
            )

    artifacts.sort(key=lambda artifact: artifact["created_at_ms"] or 0, reverse=True)
    current_artifacts = [artifact for artifact in artifacts if not artifact["_archived"]]
    head_stamp = current_artifacts[0]["created_at_ms"] if current_artifacts else None
    head_turn = (
        latest_turn_id
        if latest_turn_id is not None
        else (current_artifacts[0]["_turn_id"] if current_artifacts else None)
    )
    latest_ids = {
        artifact["id"]
        for artifact in current_artifacts
        if (
            (head_turn is not None and artifact["_turn_id"] == head_turn)
            or (
                head_turn is None
                and head_stamp is not None
                and artifact["created_at_ms"] == head_stamp
            )
        )
    }

    if query and query.strip():
        needle = query.strip().lower()
        artifacts = [
            artifact
            for artifact in artifacts
            if needle in artifact["name"].lower()
            or needle in artifact["path"].lower()
        ]
    total = len(artifacts)
    artifacts = artifacts[: max(1, int(limit))]
    if not artifacts:
        return {"session_id": session_key, "total": 0, "groups": []}

    latest = [artifact for artifact in artifacts if artifact["id"] in latest_ids]
    earlier = [artifact for artifact in artifacts if artifact not in latest]
    for artifact in artifacts:
        artifact.pop("_turn_id", None)
        artifact.pop("_archived", None)
    groups: list[dict[str, Any]] = []
    if latest:
        groups.append(
            {"id": "latest", "label": "LATEST", "turn": None, "artifacts": latest}
        )
    elif earlier:
        groups.append(
            {"id": "latest", "label": "LATEST", "turn": None, "artifacts": []}
        )
    if earlier:
        groups.append(
            {"id": "earlier", "label": "EARLIER", "turn": None, "artifacts": earlier}
        )
    return {"session_id": session_key, "total": total, "groups": groups}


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
    from .pactbin2_projection import session_artifact_groups_paged

    return session_artifact_groups_paged(
        engine,
        sessions_root,
        session_key,
        query=query,
        limit=limit,
    )
