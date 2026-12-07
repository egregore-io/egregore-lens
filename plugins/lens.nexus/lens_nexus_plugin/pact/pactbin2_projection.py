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

from .artifacts import artifact_groups_from_component_sources
from .indexed_artifacts import read_artifact_sources
from .session_projection import _turn_rows

PACTBIN2_MAGIC = b"PACTBIN2"
_TRANSCRIPT_PAGE_LIMIT = 80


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


def _check_turn_children(page: dict[str, Any]) -> None:
    for row in page.get("rows") or []:
        payload = row.get("payload") if isinstance(row, dict) else None
        if (
            not isinstance(payload, dict)
            or payload.get("componentType") != "message_turn"
        ):
            continue
        if payload.get("id") == "active":
            continue
        if not isinstance(payload.get("children"), list):
            # message_surface is the complete native subtree contract. Do not
            # fall back to component(), which may replay a whole older ledger.
            raise RuntimeError("PACTBIN2 message_surface omitted complete children")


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
            _check_turn_children(page)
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


_TOOL_STATUS_RANK = {"running": 0, "unknown": 1, "done": 2, "error": 2}


def _has_nonempty_tool_args(args: Any) -> bool:
    return isinstance(args, str) and args.strip() not in ("", "{}")


def _merge_projected_tool_rows(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
    """Merge a carried tool continuation onto its original projected row."""
    earlier_tool = earlier["tool"]
    later_tool = later["tool"]
    earlier_name = str(earlier_tool.get("name") or "")
    later_name = str(later_tool.get("name") or "")
    merged_name = (
        earlier_name
        if (earlier_name and earlier_name != "tool")
        else (later_name or earlier_name or "tool")
    )
    earlier_args = earlier_tool.get("args") or ""
    later_args = later_tool.get("args") or ""
    if _has_nonempty_tool_args(earlier_args):
        merged_args = earlier_args
    elif _has_nonempty_tool_args(later_args):
        merged_args = later_args
    else:
        merged_args = earlier_args or later_args
    earlier_status = str(earlier_tool.get("status") or "unknown")
    later_status = str(later_tool.get("status") or "unknown")
    merged_status = (
        later_status
        if _TOOL_STATUS_RANK.get(later_status, 0)
        >= _TOOL_STATUS_RANK.get(earlier_status, 0)
        else earlier_status
    )
    earlier_result = str(earlier_tool.get("result") or "")
    later_result = str(later_tool.get("result") or "")
    merged_result = later_result if later_result else earlier_result
    earlier_when = earlier.get("when") or 0
    later_when = later.get("when") or 0
    merged_when = (
        min(earlier_when, later_when)
        if (earlier_when and later_when)
        else (earlier_when or later_when)
    )
    earlier_id = str(earlier.get("id") or "")
    later_id = str(later.get("id") or "")
    merged_id = (
        later_id
        if ":cont:" in earlier_id and later_id and ":cont:" not in later_id
        else (earlier_id or later_id)
    )
    merged = {
        **earlier,
        "id": merged_id,
        "streamEventId": earlier.get("streamEventId") or later.get("streamEventId"),
        "sourceSeq": (
            later.get("sourceSeq")
            if later.get("sourceSeq") is not None
            else earlier.get("sourceSeq")
        ),
        "when": merged_when,
        "tool": {
            "id": str(earlier_tool.get("id") or later_tool.get("id") or ""),
            "name": merged_name,
            "status": merged_status,
            "args": merged_args,
            "result": merged_result,
        },
    }
    if "recordingGap" not in merged and "recordingGap" in later:
        merged["recordingGap"] = later["recordingGap"]
    return merged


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
    seen_index: dict[str, int] = {}
    for turn in _turn_payloads(page):
        for event in _turn_rows(turn):
            tool = event.get("tool")
            identity = str(event.get("occurrenceId") or "") or (
                f"tool:{tool.get('id')}"
                if isinstance(tool, dict) and tool.get("id")
                else str(event.get("occurrenceId") or event.get("messageId") or event.get("id") or "")
            )
            if not identity:
                continue
            existing_idx = seen_index.get(identity)
            if existing_idx is not None:
                existing = events[existing_idx]
                if isinstance(tool, dict) and isinstance(existing.get("tool"), dict):
                    events[existing_idx] = _merge_projected_tool_rows(existing, event)
                continue
            seen_index[identity] = len(events)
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
        selected, selected_latest = read_artifact_sources(
            engine, pact_path,
            archived=archived,
            source_prefix=source_prefix,
        )
        sources.extend(selected)
        if selected_latest is not None:
            latest_turn_id = selected_latest

    return artifact_groups_from_component_sources(
        session_key,
        sources,
        query=query,
        limit=min(max(1, int(limit)), 1_000),
        latest_turn_id=latest_turn_id,
    )
