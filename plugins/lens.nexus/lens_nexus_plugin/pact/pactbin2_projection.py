"""PACTBIN2 projection adapter backed by Pactree v0.1 read handles.

One snapshot handle is held per canonical PACTBIN2 file while consuming the
engine's index-only bounded ``message_surface`` turn subtrees. PACTBIN1 files
are offline legacy artifacts and are never opened here.
"""

from __future__ import annotations

import json
import re
from contextlib import contextmanager
from functools import cmp_to_key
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


def _is_continuation_tool_row(row: dict[str, Any]) -> bool:
    row_id = row.get("id")
    return isinstance(row_id, str) and ":cont:" in row_id


def _origin_base_from_row(row: dict[str, Any]) -> dict[str, Any]:
    tool = row["tool"]
    base: dict[str, Any] = {
        "id": str(row.get("id") or ""),
        "name": str(tool.get("name") or ""),
        "args": str(tool.get("args") or ""),
        "result": str(tool.get("result") or ""),
        "status": str(tool.get("status") or "unknown"),
        "when": row.get("when") or 0,
    }
    if "streamEventId" in row:
        base["streamEventId"] = row.get("streamEventId")
    if "sourceSeq" in row:
        base["sourceSeq"] = row.get("sourceSeq")
    if "settled" in row:
        base["settled"] = row.get("settled")
    if "recordingGap" in row:
        base["recordingGap"] = row.get("recordingGap")
    if tool.get("id"):
        base["toolId"] = str(tool["id"])
    return base


def _cont_record_from_row(row: dict[str, Any]) -> dict[str, Any]:
    tool = row["tool"]
    rec: dict[str, Any] = {
        "id": str(row.get("id") or ""),
        "args": str(tool.get("args") or ""),
        "argsMode": str(row.get("toolArgsMode") or "none"),
        "result": str(tool.get("result") or ""),
        "resultMode": str(row.get("toolResultMode") or "none"),
        "status": str(tool.get("status") or "unknown"),
        "name": str(tool.get("name") or ""),
        "when": row.get("when") or 0,
    }
    if "streamEventId" in row:
        rec["streamEventId"] = row.get("streamEventId")
    if "sourceSeq" in row:
        rec["sourceSeq"] = row.get("sourceSeq")
    if "settled" in row:
        rec["settled"] = row.get("settled")
    if "recordingGap" in row:
        rec["recordingGap"] = row.get("recordingGap")
    if tool.get("id"):
        rec["toolId"] = str(tool["id"])
    return rec


def _extract_origin_base(row: dict[str, Any]) -> dict[str, Any] | None:
    origin_base = row.get("originBase")
    if isinstance(origin_base, dict):
        return origin_base
    if not _is_continuation_tool_row(row):
        return _origin_base_from_row(row)
    return None


def _extract_continuation_records(row: dict[str, Any]) -> list[dict[str, Any]]:
    records = row.get("continuationRecords")
    if isinstance(records, list) and len(records) > 0:
        return [r for r in records if isinstance(r, dict) and isinstance(r.get("id"), str) and r.get("id")]
    if _is_continuation_tool_row(row):
        return [_cont_record_from_row(row)]
    return []


def _compare_continuation_records(a: dict[str, Any], b: dict[str, Any]) -> int:
    a_id = str(a.get("id") or "")
    b_id = str(b.get("id") or "")
    a_key = _continuation_cursor_seq(a_id)
    b_key = _continuation_cursor_seq(b_id)
    if a_key is not None and b_key is not None and a_key[0] == b_key[0]:
        if a_key[1] != b_key[1]:
            return -1 if a_key[1] < b_key[1] else 1
    if _is_source_newer(a.get("sourceSeq"), b.get("sourceSeq")):
        return 1
    if _is_source_newer(b.get("sourceSeq"), a.get("sourceSeq")):
        return -1
    a_when = a.get("when") or 0
    b_when = b.get("when") or 0
    if a_when > 0 and b_when > 0 and a_when != b_when:
        return -1 if a_when < b_when else 1
    if a_key is not None and b_key is not None:
        if a_key[0] != b_key[0]:
            return -1 if a_key[0] < b_key[0] else 1
        if a_key[1] != b_key[1]:
            return -1 if a_key[1] < b_key[1] else 1
    return -1 if a_id < b_id else (1 if a_id > b_id else 0)


def _merge_origin_bases(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
    earlier_name = str(earlier.get("name") or "")
    later_name = str(later.get("name") or "")
    merged_name = (
        earlier_name
        if (earlier_name and earlier_name != "tool")
        else (later_name or earlier_name or "tool")
    )
    earlier_args = earlier.get("args") or ""
    later_args = later.get("args") or ""
    if _has_nonempty_tool_args(earlier_args):
        if (
            earlier.get("id") == later.get("id")
            and _is_source_newer(later.get("sourceSeq"), earlier.get("sourceSeq"))
            and _has_nonempty_tool_args(later_args)
        ):
            merged_args = later_args
        else:
            merged_args = earlier_args
    elif _has_nonempty_tool_args(later_args):
        merged_args = later_args
    else:
        merged_args = earlier_args or later_args

    earlier_status = str(earlier.get("status") or "unknown")
    later_status = str(later.get("status") or "unknown")
    merged_status = (
        later_status
        if _TOOL_STATUS_RANK.get(later_status, 0)
        >= _TOOL_STATUS_RANK.get(earlier_status, 0)
        else earlier_status
    )
    earlier_result = str(earlier.get("result") or "")
    later_result = str(later.get("result") or "")
    if earlier.get("id") == later.get("id") and _is_source_newer(
        earlier.get("sourceSeq"), later.get("sourceSeq")
    ):
        merged_result = earlier_result or later_result
        merged_source_seq = earlier.get("sourceSeq")
    else:
        merged_result = later_result or earlier_result
        merged_source_seq = (
            later.get("sourceSeq")
            if later.get("sourceSeq") is not None
            else earlier.get("sourceSeq")
        )
    earlier_when = earlier.get("when") or 0
    later_when = later.get("when") or 0
    merged_when = (
        min(earlier_when, later_when)
        if (earlier_when and later_when)
        else (earlier_when or later_when)
    )
    merged: dict[str, Any] = {
        "id": str(earlier.get("id") or later.get("id") or ""),
        "name": merged_name,
        "args": merged_args,
        "result": merged_result,
        "status": merged_status,
        "when": merged_when,
    }
    stream_event_id = earlier.get("streamEventId") or later.get("streamEventId")
    if stream_event_id is not None:
        merged["streamEventId"] = stream_event_id
    if merged_source_seq is not None:
        merged["sourceSeq"] = merged_source_seq
    if "settled" in later:
        merged["settled"] = later["settled"]
    elif "settled" in earlier:
        merged["settled"] = earlier["settled"]
    if "recordingGap" in earlier:
        merged["recordingGap"] = earlier["recordingGap"]
    elif "recordingGap" in later:
        merged["recordingGap"] = later["recordingGap"]
    tool_id = earlier.get("toolId") or later.get("toolId")
    if tool_id:
        merged["toolId"] = str(tool_id)
    return merged


def _merge_non_continuation_tool_rows(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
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
        if (
            earlier.get("id") == later.get("id")
            and _is_source_newer(later.get("sourceSeq"), earlier.get("sourceSeq"))
            and _has_nonempty_tool_args(later_args)
        ):
            merged_args = later_args
        else:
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
    merged = {
        **earlier,
        "id": str(earlier.get("id") or later.get("id") or ""),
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
    merged.pop("toolArgsMode", None)
    merged.pop("toolResultMode", None)
    merged.pop("originBase", None)
    merged.pop("continuationRecords", None)
    merged.pop("mergedContinuationIds", None)
    if "recordingGap" not in merged and "recordingGap" in later:
        merged["recordingGap"] = later["recordingGap"]
    return merged


def _merge_projected_tool_rows(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
    """Merge a carried tool continuation onto its original projected row."""
    earlier_origin = _extract_origin_base(earlier)
    later_origin = _extract_origin_base(later)
    records_by_id: dict[str, dict[str, Any]] = {}
    for rec in _extract_continuation_records(earlier):
        rec_id = rec["id"]
        if rec_id not in records_by_id:
            records_by_id[rec_id] = rec
    for rec in _extract_continuation_records(later):
        rec_id = rec["id"]
        if rec_id not in records_by_id:
            records_by_id[rec_id] = rec
    if not records_by_id:
        return _merge_non_continuation_tool_rows(earlier, later)

    bounded_records = sorted(
        records_by_id.values(), key=cmp_to_key(_compare_continuation_records)
    )[-_MAX_MERGED_CONTINUATION_IDS:]
    merged_cont_ids = [rec["id"] for rec in bounded_records]
    earlier_is_cont = _is_continuation_tool_row(earlier)
    later_is_cont = _is_continuation_tool_row(later)
    base_row = (
        earlier
        if not earlier_is_cont
        else (
            later
            if not later_is_cont
            else (later if _is_continuation_after(earlier, later) else earlier)
        )
    )
    origin_base = (
        _merge_origin_bases(earlier_origin, later_origin)
        if (earlier_origin is not None and later_origin is not None)
        else (earlier_origin if earlier_origin is not None else later_origin)
    )

    if origin_base is not None:
        name = str(origin_base.get("name") or "")
        args = str(origin_base.get("args") or "")
        result = str(origin_base.get("result") or "")
        status = str(origin_base.get("status") or "unknown")
        when = origin_base.get("when") or 0
        source_seq = origin_base.get("sourceSeq")
        settled = origin_base.get("settled") if "settled" in origin_base else None
        has_settled = "settled" in origin_base
        recording_gap = origin_base.get("recordingGap")
        has_recording_gap = "recordingGap" in origin_base
        tool_id = str(origin_base.get("toolId") or "")
        for rec in bounded_records:
            rec_name = str(rec.get("name") or "")
            if (not name or name == "tool") and rec_name:
                name = rec_name
            rec_args_mode = str(rec.get("argsMode") or "none")
            rec_args = str(rec.get("args") or "")
            if rec_args_mode == "replace":
                args = rec_args
            elif rec_args_mode == "append":
                base_args = args if _has_nonempty_tool_args(args) else ""
                args = bounded_text(base_args + rec_args, TOOL_FIELD_PREVIEW_CHARS)
            elif not _has_nonempty_tool_args(args):
                if _has_nonempty_tool_args(rec_args):
                    args = rec_args
                elif not args and rec_args:
                    args = rec_args
            rec_result_mode = str(rec.get("resultMode") or "none")
            rec_result = str(rec.get("result") or "")
            if rec_result_mode == "replace":
                result = rec_result
            elif rec_result_mode == "append":
                result = bounded_text(result + rec_result, TOOL_FIELD_PREVIEW_CHARS)
            elif rec_result:
                result = rec_result
            rec_status = str(rec.get("status") or "unknown")
            if _TOOL_STATUS_RANK.get(rec_status, 0) >= _TOOL_STATUS_RANK.get(status, 0):
                status = rec_status
            rec_when = rec.get("when") or 0
            when = (
                min(when, rec_when)
                if (when and rec_when)
                else (when or rec_when)
            )
            if rec.get("sourceSeq") is not None:
                source_seq = rec.get("sourceSeq")
            if "settled" in rec:
                settled = rec["settled"]
                has_settled = True
            if not has_recording_gap and "recordingGap" in rec:
                recording_gap = rec["recordingGap"]
                has_recording_gap = True
            if not tool_id and rec.get("toolId"):
                tool_id = str(rec["toolId"])
        merged: dict[str, Any] = {
            **base_row,
            "id": str(origin_base.get("id") or base_row.get("id") or ""),
            "streamEventId": origin_base.get("streamEventId") or bounded_records[0].get("streamEventId"),
            "sourceSeq": source_seq,
            "when": when,
            "tool": {
                "id": tool_id or str(earlier["tool"].get("id") or later["tool"].get("id") or ""),
                "name": name or "tool",
                "status": status,
                "args": args,
                "result": result,
            },
            "originBase": origin_base,
            "continuationRecords": bounded_records,
            "mergedContinuationIds": merged_cont_ids,
        }
        if has_settled and settled is not None:
            merged["settled"] = settled
        if has_recording_gap:
            merged["recordingGap"] = recording_gap
        merged.pop("toolArgsMode", None)
        merged.pop("toolResultMode", None)
        return merged

    name = ""
    args = ""
    args_mode = "none"
    result = ""
    result_mode = "none"
    status = str(bounded_records[0].get("status") or "unknown")
    when = 0
    source_seq = None
    stream_event_id = None
    has_settled = False
    settled = None
    has_recording_gap = False
    recording_gap = None
    tool_id = ""
    for rec in bounded_records:
        rec_name = str(rec.get("name") or "")
        if (not name or name == "tool") and rec_name:
            name = rec_name
        rec_args_mode = str(rec.get("argsMode") or "none")
        rec_args = str(rec.get("args") or "")
        if rec_args_mode == "replace":
            args = rec_args
            args_mode = "replace"
        elif rec_args_mode == "append":
            args = bounded_text(
                ("" if args_mode == "none" else args) + rec_args,
                TOOL_FIELD_PREVIEW_CHARS,
            )
            if args_mode == "none":
                args_mode = "append"
        elif args_mode == "none" and not _has_nonempty_tool_args(args):
            if _has_nonempty_tool_args(rec_args):
                args = rec_args
            elif not args and rec_args:
                args = rec_args
        rec_result_mode = str(rec.get("resultMode") or "none")
        rec_result = str(rec.get("result") or "")
        if rec_result_mode == "replace":
            result = rec_result
            result_mode = "replace"
        elif rec_result_mode == "append":
            result = bounded_text(
                ("" if result_mode == "none" else result) + rec_result,
                TOOL_FIELD_PREVIEW_CHARS,
            )
            if result_mode == "none":
                result_mode = "append"
        elif rec_result:
            result = rec_result
        rec_status = str(rec.get("status") or "unknown")
        if _TOOL_STATUS_RANK.get(rec_status, 0) >= _TOOL_STATUS_RANK.get(status, 0):
            status = rec_status
        rec_when = rec.get("when") or 0
        when = (
            min(when, rec_when)
            if (when and rec_when)
            else (when or rec_when)
        )
        if rec.get("sourceSeq") is not None:
            source_seq = rec.get("sourceSeq")
        if stream_event_id is None and rec.get("streamEventId") is not None:
            stream_event_id = rec.get("streamEventId")
        if "settled" in rec:
            settled = rec["settled"]
            has_settled = True
        if not has_recording_gap and "recordingGap" in rec:
            recording_gap = rec["recordingGap"]
            has_recording_gap = True
        if not tool_id and rec.get("toolId"):
            tool_id = str(rec["toolId"])

    newest_rec = bounded_records[-1]
    merged = {
        **base_row,
        "id": newest_rec["id"],
        "streamEventId": stream_event_id if stream_event_id is not None else newest_rec.get("streamEventId"),
        "sourceSeq": source_seq if source_seq is not None else newest_rec.get("sourceSeq"),
        "when": when,
        "tool": {
            "id": tool_id or str(earlier["tool"].get("id") or later["tool"].get("id") or ""),
            "name": name or "tool",
            "status": status,
            "args": args,
            "result": result,
        },
        "toolArgsMode": args_mode,
        "toolResultMode": result_mode,
        "continuationRecords": bounded_records,
        "mergedContinuationIds": merged_cont_ids,
    }
    if has_settled and settled is not None:
        merged["settled"] = settled
    if has_recording_gap:
        merged["recordingGap"] = recording_gap
    merged.pop("originBase", None)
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
