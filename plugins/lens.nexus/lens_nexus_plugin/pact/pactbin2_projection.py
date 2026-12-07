"""PACTBIN2 projection adapter backed by Pactree v0.1 read handles.

One snapshot handle is held per canonical PACTBIN2 file while consuming the
engine's index-only bounded ``message_surface`` turn subtrees. PACTBIN1 files
are offline legacy artifacts and are never opened here.
"""

from __future__ import annotations

import json
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from .artifacts import artifact_groups_from_component_sources
from .indexed_artifacts import read_artifact_sources
from .payload_bounds import TOOL_FIELD_PREVIEW_CHARS, bounded_text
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
_MAX_MERGED_CONTINUATION_IDS = 64
_SOURCE_SEQ_RE = re.compile(r"^(?:(.+):)?(\d+)$")


def _has_nonempty_tool_args(args: Any) -> bool:
    return isinstance(args, str) and args.strip() not in ("", "{}")


def _continuation_cursor_seq(row_id: Any) -> tuple[str, int] | None:
    if not isinstance(row_id, str):
        return None
    idx = row_id.find(":cont:")
    if idx < 0:
        return None
    suffix = row_id[idx + len(":cont:"):]
    last_colon = suffix.rfind(":")
    if last_colon <= 0:
        return None
    boot = suffix[:last_colon]
    seq_raw = suffix[last_colon + 1:]
    if not seq_raw.isdigit():
        return None
    return (boot, int(seq_raw))


def _is_source_newer(candidate: Any, baseline: Any) -> bool:
    if candidate is None or baseline is None:
        return False
    next_m = _SOURCE_SEQ_RE.match(str(candidate))
    prev_m = _SOURCE_SEQ_RE.match(str(baseline))
    if next_m and prev_m:
        return next_m.group(1) == prev_m.group(1) and int(next_m.group(2)) > int(prev_m.group(2))
    return False


def _is_continuation_after(a: dict[str, Any], b: dict[str, Any]) -> bool:
    a_key = _continuation_cursor_seq(a.get("id"))
    b_key = _continuation_cursor_seq(b.get("id"))
    if a_key is not None and b_key is not None and a_key[0] == b_key[0]:
        return a_key[1] > b_key[1]
    return _is_source_newer(a.get("sourceSeq"), b.get("sourceSeq"))


def _merge_projected_tool_rows(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
    """Merge a carried tool continuation onto its original projected row."""
    earlier_id = str(earlier.get("id") or "")
    later_id = str(later.get("id") or "")
    earlier_is_cont = ":cont:" in earlier_id
    later_is_cont = ":cont:" in later_id
    orig, cont = (later, earlier) if (earlier_is_cont and not later_is_cont) else (earlier, later)
    if earlier_is_cont and later_is_cont and _is_continuation_after(orig, cont):
        orig, cont = cont, orig
    orig_id = str(orig.get("id") or "")
    cont_id = str(cont.get("id") or "")
    orig_is_cont = ":cont:" in orig_id
    cont_is_cont = ":cont:" in cont_id
    if orig_is_cont and cont_is_cont:
        orig_ids = {
            x for x in [orig_id, *(orig.get("mergedContinuationIds") or [])]
            if isinstance(x, str) and x
        }
        if cont_id and cont_id in orig_ids:
            return orig
        cont_ids = {
            x for x in [cont_id, *(cont.get("mergedContinuationIds") or [])]
            if isinstance(x, str) and x
        }
        if orig_id and orig_id in cont_ids:
            return cont
    elif cont_is_cont and cont_id and cont_id in (orig.get("mergedContinuationIds") or []):
        return orig
    orig_tool = orig["tool"]
    cont_tool = cont["tool"]
    orig_name = str(orig_tool.get("name") or "")
    cont_name = str(cont_tool.get("name") or "")
    merged_name = (
        orig_name
        if (orig_name and orig_name != "tool")
        else (cont_name or orig_name or "tool")
    )
    orig_args = orig_tool.get("args") or ""
    cont_args = cont_tool.get("args") or ""
    orig_args_mode = str(orig.get("toolArgsMode") or "none")
    cont_args_mode = str(cont.get("toolArgsMode") or "none")
    next_args_mode = orig_args_mode
    if cont_args_mode == "replace":
        merged_args = cont_args
        next_args_mode = "replace"
    elif cont_args_mode == "append":
        if orig_is_cont and orig_args_mode == "none":
            merged_args = cont_args
            next_args_mode = "append"
        else:
            base_args = orig_args if _has_nonempty_tool_args(orig_args) else ""
            merged_args = bounded_text(base_args + cont_args, TOOL_FIELD_PREVIEW_CHARS)
            next_args_mode = orig_args_mode if orig_is_cont else "none"
    elif orig_is_cont:
        if orig_args_mode == "none" and not _has_nonempty_tool_args(orig_args):
            merged_args = cont_args
        else:
            merged_args = orig_args
    elif _has_nonempty_tool_args(orig_args):
        merged_args = orig_args
    elif _has_nonempty_tool_args(cont_args):
        merged_args = cont_args
    else:
        merged_args = orig_args or cont_args

    orig_status = str(orig_tool.get("status") or "unknown")
    cont_status = str(cont_tool.get("status") or "unknown")
    merged_status = (
        cont_status
        if _TOOL_STATUS_RANK.get(cont_status, 0)
        >= _TOOL_STATUS_RANK.get(orig_status, 0)
        else orig_status
    )
    orig_result = str(orig_tool.get("result") or "")
    cont_result = str(cont_tool.get("result") or "")
    orig_result_mode = str(orig.get("toolResultMode") or "none")
    cont_result_mode = str(cont.get("toolResultMode") or "none")
    next_result_mode = orig_result_mode
    if cont_result_mode == "replace":
        merged_result = cont_result
        next_result_mode = "replace"
    elif cont_result_mode == "append":
        if orig_is_cont and orig_result_mode == "none":
            merged_result = cont_result
            next_result_mode = "append"
        else:
            merged_result = bounded_text(orig_result + cont_result, TOOL_FIELD_PREVIEW_CHARS)
            next_result_mode = orig_result_mode if orig_is_cont else "none"
    else:
        merged_result = cont_result if cont_result else orig_result
    orig_when = orig.get("when") or 0
    cont_when = cont.get("when") or 0
    merged_when = (
        min(orig_when, cont_when)
        if (orig_when and cont_when)
        else (orig_when or cont_when)
    )
    merged_id = (
        orig_id
        if (not orig_is_cont and orig_id)
        else (
            cont_id
            if (not cont_is_cont and cont_id)
            else ((cont_id or orig_id) if (orig_is_cont and cont_is_cont) else (orig_id or cont_id))
        )
    )
    merged = {
        **orig,
        "id": merged_id,
        "streamEventId": orig.get("streamEventId") or cont.get("streamEventId"),
        "sourceSeq": (
            cont.get("sourceSeq")
            if cont.get("sourceSeq") is not None
            else orig.get("sourceSeq")
        ),
        "when": merged_when,
        "tool": {
            "id": str(orig_tool.get("id") or cont_tool.get("id") or ""),
            "name": merged_name,
            "status": merged_status,
            "args": merged_args,
            "result": merged_result,
        },
    }
    if orig_is_cont and cont_is_cont:
        merged["toolArgsMode"] = next_args_mode
        merged["toolResultMode"] = next_result_mode
    else:
        merged.pop("toolArgsMode", None)
        merged.pop("toolResultMode", None)
    merged_cont_ids = list(
        dict.fromkeys(
            item
            for item in [
                *(orig.get("mergedContinuationIds") or []),
                *( [orig_id] if (orig_is_cont and orig_id) else [] ),
                *(cont.get("mergedContinuationIds") or []),
                *( [cont_id] if (cont_is_cont and cont_id) else [] ),
            ]
            if isinstance(item, str) and item
        )
    )[-_MAX_MERGED_CONTINUATION_IDS:]
    if merged_cont_ids:
        merged["mergedContinuationIds"] = merged_cont_ids
    else:
        merged.pop("mergedContinuationIds", None)
    if "recordingGap" not in merged and "recordingGap" in cont:
        merged["recordingGap"] = cont["recordingGap"]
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
