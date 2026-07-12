"""Artifact projection: durable files a session's tool calls produced.

The session brief's Drill down feed (session-brief-completion-spec Track A).
Derives from PACT tool rows (the ``tool_calls_from_pact`` row shape) — an
artifact is a tool call that wrote a durable file.

Honesty rules (load-bearing, tested):
- only explicit file paths from Write/Edit params qualify — including Codex's
  list-shaped edit records; nothing is guessed from result prose;
- turn numbers come only from real cycle metadata; rows without one group
  under EARLIER rather than getting an invented number.
"""

from __future__ import annotations

import os
from typing import Any

from lens.schemas.sessions import (
    SessionArtifactGroup,
    SessionArtifactInfo,
    SessionArtifactsResult,
)

_WRITE_TOOLS = {"file_manager_write", "write", "Write"}
_EDIT_TOOLS = {"file_manager_edit", "edit", "Edit"}
_KNOWN_KINDS = {
    "png", "jpg", "jpeg", "gif", "webp", "svg",
    "md", "diff", "html", "log", "json", "css",
    "ts", "tsx", "js", "mjs", "py", "rs", "toml", "yaml", "yml", "txt",
}


def _kind_for(path: str, *, edit: bool) -> str:
    if edit:
        return "diff"
    ext = os.path.splitext(path)[1].lstrip(".").lower()
    return ext if ext in _KNOWN_KINDS else (ext or "file")


def _file_paths(params: Any) -> list[str]:
    found: list[str] = []

    def visit(value: Any) -> None:
        if isinstance(value, list):
            for item in value:
                visit(item)
            return
        if not isinstance(value, dict):
            return
        # filePath is opencode's live wire spelling; path is Codex fileChange.
        for key in ("file_path", "filePath", "path"):
            path = value.get(key)
            if isinstance(path, str) and path.strip():
                found.append(path)
                break
        for key in ("artifacts", "changes", "files"):
            if key in value:
                visit(value[key])

    visit(params)
    return list(dict.fromkeys(found))


def _turn_of(row: dict[str, Any]) -> int | None:
    meta = row.get("metadata")
    if isinstance(meta, dict):
        for key in ("cycle", "turn", "turn_index"):
            value = meta.get(key)
            if isinstance(value, int):
                return value
            if isinstance(value, str) and value.isdigit():
                return int(value)
    return None


def artifact_rows_from_tool_rows(
    tool_rows: list[dict[str, Any]],
) -> list[SessionArtifactInfo]:
    artifacts: list[SessionArtifactInfo] = []
    for row in tool_rows:
        if not isinstance(row, dict):
            continue
        name = str(row.get("name") or "")
        edit = name in _EDIT_TOOLS
        if name not in _WRITE_TOOLS and not edit:
            continue
        paths = _file_paths(row.get("params"))
        if not paths:
            continue
        ts = row.get("timestamp")
        row_id = str(row.get("id") or f"artifact-{len(artifacts)}")
        for index, path in enumerate(paths):
            artifacts.append(
                SessionArtifactInfo(
                    id=row_id if len(paths) == 1 else f"{row_id}:{index}",
                    name=os.path.basename(path),
                    kind=_kind_for(path, edit=edit),
                    path=path,
                    sub="edit" if edit else None,
                    turn=_turn_of(row),
                    created_at_ms=ts if isinstance(ts, int) else None,
                )
            )
    return artifacts


def artifact_groups_from_tool_rows(
    tool_rows: list[dict[str, Any]],
    *,
    query: str | None = None,
    limit: int = 200,
) -> list[SessionArtifactGroup]:
    artifacts = artifact_rows_from_tool_rows(tool_rows)
    if query and query.strip():
        needle = query.strip().lower()
        artifacts = [
            artifact
            for artifact in artifacts
            if needle in artifact.name.lower() or needle in artifact.path.lower()
        ]
    artifacts = artifacts[:limit]
    if not artifacts:
        return []
    by_turn: dict[int | None, list[SessionArtifactInfo]] = {}
    for artifact in artifacts:
        by_turn.setdefault(artifact.turn, []).append(artifact)
    groups: list[SessionArtifactGroup] = []
    for turn in sorted((t for t in by_turn if t is not None), reverse=True):
        groups.append(
            SessionArtifactGroup(
                id=f"turn-{turn}",
                label=f"TURN {turn}",
                turn=turn,
                artifacts=by_turn[turn],
            )
        )
    if None in by_turn:
        groups.append(
            SessionArtifactGroup(
                id="earlier", label="EARLIER", turn=None, artifacts=by_turn[None]
            )
        )
    return groups


def list_session_artifacts(
    session_id: str | None,
    *,
    query: str | None = None,
    limit: int = 200,
) -> SessionArtifactsResult:
    if not session_id:
        raise RuntimeError("list_session_artifacts requires a session_id")

    from lens.appspace import SESSIONS_ROOT
    from lens.context_artifact_reader.pact_projection import (
        lens_ui_projection_from_artifacts,
    )

    projection = lens_ui_projection_from_artifacts(
        str(session_id), sessions_root=SESSIONS_ROOT
    )
    tool_rows = (
        list(projection.get("tool_rows") or [])
        if isinstance(projection, dict)
        else []
    )
    groups = artifact_groups_from_tool_rows(tool_rows, query=query, limit=limit)
    total = sum(len(group.artifacts) for group in groups)
    return SessionArtifactsResult(
        session_id=str(session_id), total=total, groups=groups
    )
