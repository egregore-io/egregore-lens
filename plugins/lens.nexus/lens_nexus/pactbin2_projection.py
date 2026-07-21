"""PACTBIN2 projection adapter backed by Pactree v0.1 read handles.

One snapshot handle is held per canonical PACTBIN2 file while consuming the
engine's index-only bounded ``message_surface`` turn subtrees. PACTBIN1 files
are offline legacy artifacts and are never opened here.
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from lens_nexus.artifacts import artifact_groups_from_component_sources
from lens_nexus.pact_recorder import (
    _ARTIFACT_ACTION_BY_TOOL,
    _normalized_tool_name,
)
from lens_nexus.session_projection import _turn_rows

PACTBIN2_MAGIC = b"PACTBIN2"
_TRANSCRIPT_PAGE_LIMIT = 80
_ARTIFACT_PAGE_LIMIT = 500


def _mapping(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    to_dict = getattr(value, "to_dict", None)
    if callable(to_dict):
        converted = to_dict()
        if isinstance(converted, dict):
            return converted
    if isinstance(value, str):
        parsed = json.loads(value)
        if isinstance(parsed, dict):
            return parsed
    raise TypeError(
        f"Pact stream returned {type(value).__name__}, expected an object"
    )


def _turn_payloads(page: dict[str, Any]) -> Iterator[dict[str, Any]]:
    for row in page.get("rows") or []:
        if not isinstance(row, dict):
            continue
        payload = row.get("payload")
        if (
            row.get("kind") != "node"
            or row.get("node_type") != "message_turn"
            or not isinstance(payload, dict)
            or payload.get("id") == "active"
        ):
            continue
        yield payload


def _cursor(page: dict[str, Any], side: str) -> dict[str, Any] | None:
    cursors = page.get("cursors")
    value = cursors.get(side) if isinstance(cursors, dict) else None
    if not isinstance(value, dict) or not isinstance(value.get("row_id"), str):
        return None
    return value


def _head(page: dict[str, Any]) -> dict[str, Any] | None:
    value = page.get("head")
    return value if isinstance(value, dict) else None


def _position(page: dict[str, Any]) -> dict[str, Any]:
    value = page.get("position")
    return value if isinstance(value, dict) else {}


def _empty_transcript(session_key: str) -> dict[str, Any]:
    return {
        "session_id": session_key,
        "total": 0,
        "events": [],
        "has_before": False,
        "has_after": False,
        "cursors": {"before": None, "after": None},
        "head": None,
        "source": "none",
        "fallback_used": False,
    }


def _artifact_tagged(component: dict[str, Any]) -> bool:
    tags = component.get("tags")
    return isinstance(tags, list) and any(
        isinstance(tag, str) and (tag == "artifact" or tag.startswith("artifact:"))
        for tag in tags
    )


def _artifact_candidate(component: dict[str, Any], *, archived: bool) -> bool:
    if component.get("componentType") != "tool_call":
        return False
    if _artifact_tagged(component):
        return True
    return archived and _normalized_tool_name(
        str(component.get("tool_name") or "")
    ) in _ARTIFACT_ACTION_BY_TOOL


def _logical_turn_id(turn: dict[str, Any]) -> str | None:
    aux = turn.get("aux")
    if isinstance(aux, dict) and aux.get("turn_id") is not None:
        return str(aux["turn_id"])
    for child in turn.get("children") or []:
        child_aux = child.get("aux") if isinstance(child, dict) else None
        if isinstance(child_aux, dict) and child_aux.get("turn_id") is not None:
            return str(child_aux["turn_id"])
    value = turn.get("id")
    return str(value) if value is not None and str(value) else None


def _pactbin2_paths(session_dir: Path) -> list[tuple[Path, bool]]:
    pact_dir = Path(session_dir) / "pact"
    if not pact_dir.is_dir():
        return []
    current = pact_dir / "session.pact"
    if not current.is_file():
        return []
    try:
        with current.open("rb") as handle:
            if handle.read(len(PACTBIN2_MAGIC)) != PACTBIN2_MAGIC:
                return []
    except OSError:
        return []
    candidates = [current]
    candidates.extend(
        sorted(
            (path for path in pact_dir.glob("session.*.pact") if path != current),
            key=lambda path: path.stat().st_mtime_ns,
            reverse=True,
        )
    )
    readable: list[tuple[Path, bool]] = []
    for path in candidates:
        try:
            with path.open("rb") as handle:
                magic = handle.read(len(PACTBIN2_MAGIC))
        except OSError:
            continue
        if magic == PACTBIN2_MAGIC:
            readable.append((path, path != current))
    return readable


def _hydrate_turn_children(handle: Any, page: dict[str, Any]) -> None:
    component = getattr(handle, "component", None)
    if not callable(component):
        raise RuntimeError("PACTBIN2 read handle has no indexed component API")
    for row in page.get("rows") or []:
        payload = row.get("payload") if isinstance(row, dict) else None
        if (
            not isinstance(payload, dict)
            or payload.get("componentType") != "message_turn"
        ):
            continue
        if payload.get("id") == "active":
            continue
        if isinstance(payload.get("children"), list):
            continue
        child_ids = payload.get("child_ids")
        if not isinstance(child_ids, list):
            raise RuntimeError("PACTBIN2 turn row omitted child_ids")
        payload["children"] = [
            _mapping(component(child_id))
            for child_id in child_ids
            if isinstance(child_id, str) and child_id
        ]


def _checked_page(value: Any) -> dict[str, Any]:
    page = _mapping(value)
    if page.get("schema") != "pact.stream.v1":
        raise RuntimeError("PACTBIN2 read handle returned an unsupported stream")
    return page


@contextmanager
def _stream_reader(
    engine: Any, path: Path
) -> Iterator[Callable[..., dict[str, Any]]]:
    opener = getattr(engine, "open_handle", None)
    if not callable(opener):
        opener = getattr(getattr(engine, "file", None), "open_handle", None)
    if not callable(opener):
        raise RuntimeError("provided PACTBIN2 engine has no read-handle API")
    handle = opener(path)
    stream = getattr(handle, "stream", None)
    if not callable(stream):
        close = getattr(handle, "close", None)
        if callable(close):
            close()
        raise RuntimeError("PACTBIN2 read handle has no bounded stream API")
    try:

        def read(**kwargs: Any) -> dict[str, Any]:
            page = _checked_page(stream(mode="message_surface", **kwargs))
            _hydrate_turn_children(handle, page)
            return page

        yield read
    finally:
        close = getattr(handle, "close", None)
        if callable(close):
            close()


def _stream_page(
    engine: Any,
    path: Path,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = _TRANSCRIPT_PAGE_LIMIT,
) -> dict[str, Any]:
    with _stream_reader(engine, path) as read:
        return read(
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=min(max(1, int(limit)), 500),
        )


def session_transcript_page(
    engine: Any,
    sessions_root: Path,
    session_key: str,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = _TRANSCRIPT_PAGE_LIMIT,
) -> dict[str, Any]:
    pact_paths = _pactbin2_paths(Path(sessions_root) / session_key)
    if not pact_paths:
        return _empty_transcript(session_key)
    current_path = next(
        (path for path, archived in pact_paths if not archived), pact_paths[0][0]
    )
    page = _stream_page(
        engine,
        current_path,
        anchor_row_id=anchor_row_id,
        anchor_seq=anchor_seq,
        direction=direction,
        limit=limit,
    )
    events: list[dict[str, Any]] = []
    seen: set[str] = set()
    for turn in _turn_payloads(page):
        for event in _turn_rows(turn):
            tool = event.get("tool")
            identity = (
                f"tool:{tool.get('id')}"
                if isinstance(tool, dict) and tool.get("id")
                else str(event.get("messageId") or event.get("id") or "")
            )
            if not identity or identity in seen:
                continue
            seen.add(identity)
            events.append(event)

    position = _position(page)
    return {
        "session_id": session_key,
        "total": int(position.get("total_rows") or 0),
        "events": events,
        "has_before": bool(page.get("has_before")),
        "has_after": bool(page.get("has_after")),
        "cursors": {
            "before": _cursor(page, "before"),
            "after": _cursor(page, "after"),
        },
        "position": position,
        "head": _head(page),
        "source": str(page.get("source") or "unknown"),
        "fallback_used": bool(page.get("fallback_used")),
    }


def _paged_turns(engine: Any, path: Path) -> Iterator[dict[str, Any]]:
    anchor: str | None = None
    with _stream_reader(engine, path) as read:
        while True:
            page = read(
                anchor_row_id=anchor,
                anchor_seq=None,
                direction="after",
                limit=_ARTIFACT_PAGE_LIMIT,
            )
            yield from _turn_payloads(page)
            if not page.get("has_after"):
                return
            after = _cursor(page, "after")
            next_anchor = after.get("row_id") if after else None
            if not isinstance(next_anchor, str) or next_anchor == anchor:
                raise RuntimeError("PACTBIN2 artifact stream cursor did not advance")
            anchor = next_anchor


def _collect_artifact_sources(
    turns: Iterator[dict[str, Any]],
    *,
    archived: bool,
    source_prefix: str,
) -> tuple[
    list[tuple[dict[str, Any], dict[str, Any] | None, bool, str]],
    str | None,
]:
    sources: list[tuple[dict[str, Any], dict[str, Any] | None, bool, str]] = []
    latest_turn_id: str | None = None
    for turn in turns:
        if not archived:
            latest_turn_id = _logical_turn_id(turn)
        children = [
            child for child in turn.get("children") or [] if isinstance(child, dict)
        ]
        failed_tool_ids = {
            str(child.get("tool_call_id"))
            for child in children
            if child.get("componentType") == "tool_result"
            and child.get("success") is False
            and child.get("tool_call_id")
        }
        for child in children:
            tool_id = str(child.get("tool_call_id") or "")
            if (
                _artifact_candidate(child, archived=archived)
                and tool_id not in failed_tool_ids
            ):
                sources.append((child, turn, archived, source_prefix))
    return sources, latest_turn_id


def session_artifact_groups_paged(
    engine: Any,
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    pact_paths = _pactbin2_paths(Path(sessions_root) / session_key)
    if not pact_paths:
        return {"session_id": session_key, "total": 0, "groups": []}

    sources: list[tuple[dict[str, Any], dict[str, Any] | None, bool, str]] = []
    latest_turn_id: str | None = None
    for pact_path, archived in pact_paths:
        source_prefix = pact_path.name if archived else "current"
        try:
            selected, selected_latest = _collect_artifact_sources(
                _paged_turns(engine, pact_path),
                archived=archived,
                source_prefix=source_prefix,
            )
            sources.extend(selected)
            if selected_latest is not None:
                latest_turn_id = selected_latest
        except Exception:
            if archived:
                continue
            raise

    return artifact_groups_from_component_sources(
        session_key,
        sources,
        query=query,
        limit=min(max(1, int(limit)), 1_000),
        latest_turn_id=latest_turn_id,
    )
