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
_MAX_MERGED_CONTINUATION_IDS = 512
_MAX_COMPACTED_IDS = 512
_INCOMPLETE_TOOL_PREVIEW_MARKER = "[earlier output incomplete — reload full history]"
_SOURCE_SEQ_RE = re.compile(r"^(?:(.+):)?(\d+)$")


def _ensure_incomplete_preview_prefix(value: str, incomplete: bool) -> str:
    if not incomplete:
        return value
    if value == _INCOMPLETE_TOOL_PREVIEW_MARKER or value.startswith(
        f"{_INCOMPLETE_TOOL_PREVIEW_MARKER}\n"
    ):
        return value
    if not value:
        return _INCOMPLETE_TOOL_PREVIEW_MARKER
    return bounded_text(
        f"{_INCOMPLETE_TOOL_PREVIEW_MARKER}\n{value}", TOOL_FIELD_PREVIEW_CHARS
    )


def _append_tool_args_preview(current: str, addition: str, incomplete: bool) -> str:
    if incomplete:
        base = _ensure_incomplete_preview_prefix(current, True)
        if base == _INCOMPLETE_TOOL_PREVIEW_MARKER:
            if not addition:
                return base
            sep = "" if addition.startswith("\n") else "\n"
            return bounded_text(base + sep + addition, TOOL_FIELD_PREVIEW_CHARS)
        return bounded_text(base + addition, TOOL_FIELD_PREVIEW_CHARS)
    base_args = current if _has_nonempty_tool_args(current) else ""
    return bounded_text(base_args + addition, TOOL_FIELD_PREVIEW_CHARS)


def _append_tool_result_preview(current: str, addition: str, incomplete: bool) -> str:
    if incomplete:
        base = _ensure_incomplete_preview_prefix(current, True)
        if base == _INCOMPLETE_TOOL_PREVIEW_MARKER:
            if not addition:
                return base
            sep = "" if addition.startswith("\n") else "\n"
            return bounded_text(base + sep + addition, TOOL_FIELD_PREVIEW_CHARS)
        return bounded_text(base + addition, TOOL_FIELD_PREVIEW_CHARS)
    return bounded_text(current + addition, TOOL_FIELD_PREVIEW_CHARS)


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
    if a_id == b_id:
        return 0
    a_key = _continuation_cursor_seq(a_id)
    b_key = _continuation_cursor_seq(b_id)
    if a_key is not None and b_key is not None and a_key[0] == b_key[0]:
        if a_key[1] != b_key[1]:
            return -1 if a_key[1] < b_key[1] else 1
        return 0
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


def _record_bound(rec: dict[str, Any]) -> dict[str, Any]:
    bound: dict[str, Any] = {
        "id": str(rec.get("id") or ""),
        "when": rec.get("when") or 0,
    }
    if "sourceSeq" in rec and rec.get("sourceSeq") is not None:
        bound["sourceSeq"] = rec.get("sourceSeq")
    return bound


def _merge_compacted_id_memberships(
    sources: list[tuple[list[str], bool]],
) -> tuple[list[str], bool]:
    ordered: list[str] = []
    seen: set[str] = set()
    overflow = False
    for ids, src_overflow in sources:
        if src_overflow:
            overflow = True
        for item_id in ids:
            if not item_id or item_id in seen:
                continue
            seen.add(item_id)
            ordered.append(item_id)
    if len(ordered) > _MAX_COMPACTED_IDS:
        overflow = True
        return (ordered[-_MAX_COMPACTED_IDS:], overflow)
    return (ordered, overflow)


def _origin_membership(origin: dict[str, Any]) -> tuple[list[str], bool]:
    if not isinstance(origin.get("compactedThrough"), dict):
        return ([], False)
    compacted_ids = origin.get("compactedIds")
    if isinstance(compacted_ids, list):
        return (
            [str(item) for item in compacted_ids if item],
            bool(origin.get("compactedIdsOverflow")),
        )
    return ([], True)


def _record_membership(rec: dict[str, Any]) -> tuple[list[str], bool]:
    if isinstance(rec.get("compactedFrom"), dict):
        compacted_ids = rec.get("compactedIds")
        if isinstance(compacted_ids, list):
            return (
                [str(item) for item in compacted_ids if item],
                bool(rec.get("compactedIdsOverflow")),
            )
        return ([], True)
    rec_id = str(rec.get("id") or "")
    return ([rec_id] if rec_id else [], False)


def _is_membership_subset(
    sub: tuple[list[str], bool], sup: tuple[list[str], bool]
) -> bool:
    sub_ids, sub_overflow = sub
    sup_ids, sup_overflow = sup
    if sub_overflow or sup_overflow or not sub_ids or not sup_ids:
        return False
    sup_set = set(sup_ids)
    return all(item_id in sup_set for item_id in sub_ids)


def _same_compacted_ids(
    a: tuple[list[str], bool], b: tuple[list[str], bool]
) -> bool:
    a_ids, a_overflow = a
    b_ids, b_overflow = b
    if a_overflow or b_overflow:
        return False
    if len(a_ids) != len(b_ids):
        return False
    return set(a_ids) == set(b_ids)


def _merge_compacted_field(
    earlier_value: str,
    earlier_mode: str,
    earlier_incomplete: bool,
    later_value: str,
    later_mode: str,
    later_incomplete: bool,
    has_later_exact_replace: bool,
) -> tuple[str, str, bool]:
    if earlier_incomplete or later_incomplete:
        if has_later_exact_replace:
            return ("", "none", False)
        return (_INCOMPLETE_TOOL_PREVIEW_MARKER, "replace", True)
    if earlier_mode == "none" and later_mode == "none":
        return ("", "none", False)
    if earlier_mode == "none":
        return (later_value, later_mode, False)
    if later_mode == "none":
        return (earlier_value, earlier_mode, False)
    if has_later_exact_replace:
        return ("", "none", False)
    return (_INCOMPLETE_TOOL_PREVIEW_MARKER, "replace", True)


def _same_compacted_record_payload(a: dict[str, Any], b: dict[str, Any]) -> bool:
    return (
        str(a.get("args") or "") == str(b.get("args") or "")
        and str(a.get("argsMode") or "none") == str(b.get("argsMode") or "none")
        and str(a.get("result") or "") == str(b.get("result") or "")
        and str(a.get("resultMode") or "none") == str(b.get("resultMode") or "none")
        and bool(a.get("argsIncomplete")) == bool(b.get("argsIncomplete"))
        and bool(a.get("resultIncomplete")) == bool(b.get("resultIncomplete"))
    )


def _compare_compacted_spans(a: dict[str, Any], b: dict[str, Any]) -> int:
    from_cmp = _compare_continuation_records(a["compactedFrom"], b["compactedFrom"])
    if from_cmp != 0:
        return from_cmp
    return _compare_continuation_records(b, a)


def _merge_overlapping_compacted_records(
    compacted_records: list[dict[str, Any]],
    exact_records: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if len(compacted_records) <= 1:
        return list(compacted_records)
    sorted_compacted = sorted(compacted_records, key=cmp_to_key(_compare_compacted_spans))
    resolved: list[dict[str, Any]] = []
    for incoming in sorted_compacted:
        if not resolved:
            resolved.append(incoming)
            continue
        prev = resolved[-1]
        if _compare_continuation_records(prev, incoming["compactedFrom"]) < 0:
            resolved.append(incoming)
            continue
        prev_membership = _record_membership(prev)
        inc_membership = _record_membership(incoming)
        same_bounds = (
            _compare_continuation_records(prev["compactedFrom"], incoming["compactedFrom"]) == 0
            and _compare_continuation_records(prev, incoming) == 0
        )
        if _compare_continuation_records(incoming, prev) <= 0:
            if same_bounds:
                if _same_compacted_record_payload(prev, incoming) and _same_compacted_ids(
                    prev_membership, inc_membership
                ):
                    continue
                if _same_compacted_ids(prev_membership, inc_membership):
                    next_prev = dict(prev)
                    args_diverged = (
                        bool(prev.get("argsIncomplete"))
                        or bool(incoming.get("argsIncomplete"))
                        or str(prev.get("args") or "") != str(incoming.get("args") or "")
                        or str(prev.get("argsMode") or "none")
                        != str(incoming.get("argsMode") or "none")
                    )
                    result_diverged = (
                        bool(prev.get("resultIncomplete"))
                        or bool(incoming.get("resultIncomplete"))
                        or str(prev.get("result") or "")
                        != str(incoming.get("result") or "")
                        or str(prev.get("resultMode") or "none")
                        != str(incoming.get("resultMode") or "none")
                    )
                    if args_diverged:
                        next_prev["args"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                        next_prev["argsMode"] = "replace"
                        next_prev["argsIncomplete"] = True
                    if result_diverged:
                        next_prev["result"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                        next_prev["resultMode"] = "replace"
                        next_prev["resultIncomplete"] = True
                    resolved[-1] = next_prev
                    continue
            elif _is_membership_subset(inc_membership, prev_membership):
                if not incoming.get("argsIncomplete") and not incoming.get("resultIncomplete"):
                    continue
                next_prev = dict(prev)
                if incoming.get("argsIncomplete"):
                    next_prev["args"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                    next_prev["argsMode"] = "replace"
                    next_prev["argsIncomplete"] = True
                if incoming.get("resultIncomplete"):
                    next_prev["result"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                    next_prev["resultMode"] = "replace"
                    next_prev["resultIncomplete"] = True
                resolved[-1] = next_prev
                continue
        end_cmp = _compare_continuation_records(prev, incoming)
        earlier = incoming if end_cmp > 0 else prev
        later = prev if end_cmp > 0 else incoming
        overlap_end = later
        has_later_args_replace = any(
            _compare_continuation_records(rec, overlap_end) > 0
            and str(rec.get("argsMode") or "none") == "replace"
            for rec in exact_records
        )
        has_later_result_replace = any(
            _compare_continuation_records(rec, overlap_end) > 0
            and str(rec.get("resultMode") or "none") == "replace"
            for rec in exact_records
        )
        merged_args_val, merged_args_mode, merged_args_inc = _merge_compacted_field(
            str(earlier.get("args") or ""),
            str(earlier.get("argsMode") or "none"),
            bool(earlier.get("argsIncomplete")),
            str(later.get("args") or ""),
            str(later.get("argsMode") or "none"),
            bool(later.get("argsIncomplete")),
            has_later_args_replace,
        )
        merged_res_val, merged_res_mode, merged_res_inc = _merge_compacted_field(
            str(earlier.get("result") or ""),
            str(earlier.get("resultMode") or "none"),
            bool(earlier.get("resultIncomplete")),
            str(later.get("result") or ""),
            str(later.get("resultMode") or "none"),
            bool(later.get("resultIncomplete")),
            has_later_result_replace,
        )
        merged_ids, merged_overflow = _merge_compacted_id_memberships(
            [_record_membership(earlier), _record_membership(later)]
        )
        prev_name = str(prev.get("name") or "")
        inc_name = str(incoming.get("name") or "")
        merged_name = (
            prev_name
            if (prev_name and prev_name != "tool")
            else (inc_name or prev_name or "tool")
        )
        prev_status = str(prev.get("status") or "unknown")
        inc_status = str(incoming.get("status") or "unknown")
        merged_status = (
            inc_status
            if _TOOL_STATUS_RANK.get(inc_status, 0) >= _TOOL_STATUS_RANK.get(prev_status, 0)
            else prev_status
        )
        prev_when = prev.get("when") or 0
        inc_when = incoming.get("when") or 0
        merged_when = (
            min(prev_when, inc_when)
            if (prev_when and inc_when)
            else (prev_when or inc_when)
        )
        merged_rec: dict[str, Any] = {
            "id": str(overlap_end.get("id") or ""),
            "args": merged_args_val,
            "argsMode": merged_args_mode,
            "result": merged_res_val,
            "resultMode": merged_res_mode,
            "status": merged_status,
            "name": merged_name,
            "when": merged_when,
            "compactedFrom": prev["compactedFrom"],
        }
        if merged_ids:
            merged_rec["compactedIds"] = merged_ids
        if merged_overflow:
            merged_rec["compactedIdsOverflow"] = True
        stream_event_id = (
            prev["streamEventId"]
            if prev.get("streamEventId") is not None
            else incoming.get("streamEventId")
        )
        if stream_event_id is not None:
            merged_rec["streamEventId"] = stream_event_id
        source_seq = (
            later.get("sourceSeq")
            if later.get("sourceSeq") is not None
            else earlier.get("sourceSeq")
        )
        if source_seq is not None:
            merged_rec["sourceSeq"] = source_seq
        if "settled" in later:
            merged_rec["settled"] = later["settled"]
        elif "settled" in earlier:
            merged_rec["settled"] = earlier["settled"]
        if "recordingGap" in prev:
            merged_rec["recordingGap"] = prev["recordingGap"]
        elif "recordingGap" in incoming:
            merged_rec["recordingGap"] = incoming["recordingGap"]
        tool_id = prev.get("toolId") or incoming.get("toolId")
        if tool_id:
            merged_rec["toolId"] = str(tool_id)
        if merged_args_inc:
            merged_rec["argsIncomplete"] = True
        if merged_res_inc:
            merged_rec["resultIncomplete"] = True
        resolved[-1] = merged_rec
    return resolved


def _resolve_origin_with_compacted_records(
    initial_origin: dict[str, Any],
    compacted_records: list[dict[str, Any]],
    exact_records: list[dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    through = initial_origin.get("compactedThrough")
    if not isinstance(through, dict) or not compacted_records:
        return (initial_origin, list(compacted_records))
    origin_base = initial_origin
    remaining_compacted: list[dict[str, Any]] = []
    for comp in compacted_records:
        through = origin_base.get("compactedThrough")
        if not isinstance(through, dict):
            remaining_compacted.append(comp)
            continue
        if _compare_continuation_records(comp, through) <= 0 and _is_membership_subset(
            _record_membership(comp), _origin_membership(origin_base)
        ):
            if comp.get("argsIncomplete") or comp.get("resultIncomplete"):
                next_origin = dict(origin_base)
                if comp.get("argsIncomplete"):
                    next_origin["args"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                    next_origin["argsReplaced"] = True
                    next_origin["argsIncomplete"] = True
                    next_origin["argsCompacted"] = True
                if comp.get("resultIncomplete"):
                    next_origin["result"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                    next_origin["resultReplaced"] = True
                    next_origin["resultIncomplete"] = True
                    next_origin["resultCompacted"] = True
                origin_base = next_origin
            continue
        if _compare_continuation_records(through, comp["compactedFrom"]) < 0:
            remaining_compacted.append(comp)
            continue
        overlap_end = (
            comp if _compare_continuation_records(comp, through) > 0 else through
        )
        has_later_args_replace = any(
            _compare_continuation_records(rec, overlap_end) > 0
            and str(rec.get("argsMode") or "none") == "replace"
            for rec in exact_records
        )
        has_later_result_replace = any(
            _compare_continuation_records(rec, overlap_end) > 0
            and str(rec.get("resultMode") or "none") == "replace"
            for rec in exact_records
        )
        args = str(origin_base.get("args") or "")
        args_replaced = bool(origin_base.get("argsReplaced"))
        args_incomplete = bool(origin_base.get("argsIncomplete"))
        comp_args_mode = str(comp.get("argsMode") or "none")
        comp_args_incomplete = bool(comp.get("argsIncomplete"))
        if args_incomplete or comp_args_incomplete or comp_args_mode != "none":
            if has_later_args_replace:
                args = ""
                args_replaced = True
                args_incomplete = False
            else:
                args = _INCOMPLETE_TOOL_PREVIEW_MARKER
                args_replaced = True
                args_incomplete = True

        result = str(origin_base.get("result") or "")
        result_replaced = bool(origin_base.get("resultReplaced"))
        result_incomplete = bool(origin_base.get("resultIncomplete"))
        comp_res_mode = str(comp.get("resultMode") or "none")
        comp_res_incomplete = bool(comp.get("resultIncomplete"))
        if result_incomplete or comp_res_incomplete or comp_res_mode != "none":
            if has_later_result_replace:
                result = ""
                result_replaced = True
                result_incomplete = False
            else:
                result = _INCOMPLETE_TOOL_PREVIEW_MARKER
                result_replaced = True
                result_incomplete = True

        merged_ids, merged_overflow = _merge_compacted_id_memberships(
            [_origin_membership(origin_base), _record_membership(comp)]
        )
        next_compacted_through = (
            _record_bound(comp)
            if _compare_continuation_records(comp, through) > 0
            else through
        )

        orig_name = str(origin_base.get("name") or "")
        comp_name = str(comp.get("name") or "")
        merged_name = (
            orig_name
            if (orig_name and orig_name != "tool")
            else (comp_name or orig_name or "tool")
        )
        orig_status = str(origin_base.get("status") or "unknown")
        comp_status = str(comp.get("status") or "unknown")
        merged_status = (
            comp_status
            if _TOOL_STATUS_RANK.get(comp_status, 0) >= _TOOL_STATUS_RANK.get(orig_status, 0)
            else orig_status
        )
        orig_when = origin_base.get("when") or 0
        comp_when = comp.get("when") or 0
        merged_when = (
            min(orig_when, comp_when)
            if (orig_when and comp_when)
            else (orig_when or comp_when)
        )
        args_compacted = (
            origin_base.get("argsCompacted") is not False
            or args_incomplete
            or comp_args_incomplete
            or comp_args_mode != "none"
        )
        result_compacted = (
            origin_base.get("resultCompacted") is not False
            or result_incomplete
            or comp_res_incomplete
            or comp_res_mode != "none"
        )
        updated: dict[str, Any] = {
            "id": str(origin_base.get("id") or ""),
            "name": merged_name,
            "args": args,
            "result": result,
            "status": merged_status,
            "when": merged_when,
            "compactedThrough": next_compacted_through,
            "argsCompacted": args_compacted,
            "resultCompacted": result_compacted,
        }
        if merged_ids:
            updated["compactedIds"] = merged_ids
        if merged_overflow:
            updated["compactedIdsOverflow"] = True
        stream_event_id = (
            origin_base["streamEventId"]
            if origin_base.get("streamEventId") is not None
            else comp.get("streamEventId")
        )
        if stream_event_id is not None:
            updated["streamEventId"] = stream_event_id
        source_seq = (
            comp.get("sourceSeq")
            if comp.get("sourceSeq") is not None
            else origin_base.get("sourceSeq")
        )
        if source_seq is not None:
            updated["sourceSeq"] = source_seq
        if "settled" in comp:
            updated["settled"] = comp["settled"]
        elif "settled" in origin_base:
            updated["settled"] = origin_base["settled"]
        if "recordingGap" in origin_base:
            updated["recordingGap"] = origin_base["recordingGap"]
        elif "recordingGap" in comp:
            updated["recordingGap"] = comp["recordingGap"]
        tool_id = origin_base.get("toolId") or comp.get("toolId")
        if tool_id:
            updated["toolId"] = str(tool_id)
        if args_replaced:
            updated["argsReplaced"] = True
        if result_replaced:
            updated["resultReplaced"] = True
        if args_incomplete:
            updated["argsIncomplete"] = True
        if result_incomplete:
            updated["resultIncomplete"] = True
        origin_base = updated
    return (origin_base, remaining_compacted)


def _dedupe_compacted_records(
    exact_records: list[dict[str, Any]],
    compacted_records: list[dict[str, Any]],
    origin_base: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    next_origin = dict(origin_base) if isinstance(origin_base, dict) else None
    next_compacted = [dict(comp) for comp in compacted_records]
    compacted_through = (
        next_origin.get("compactedThrough")
        if isinstance(next_origin, dict)
        else None
    )
    origin_known_ids = (
        set(str(item) for item in next_origin["compactedIds"] if item)
        if (isinstance(next_origin, dict) and isinstance(next_origin.get("compactedIds"), list))
        else None
    )
    comp_known_id_sets = [
        (
            set(str(item) for item in comp["compactedIds"] if item)
            if isinstance(comp.get("compactedIds"), list)
            else None
        )
        for comp in next_compacted
    ]
    filtered_exact: list[dict[str, Any]] = []
    for rec in exact_records:
        rec_id = str(rec.get("id") or "")
        if (
            isinstance(compacted_through, dict)
            and _compare_continuation_records(rec, compacted_through) <= 0
        ):
            is_known = bool(origin_known_ids is not None and rec_id in origin_known_ids)
            if not is_known and next_origin is not None:
                affect_args = (
                    bool(rec.get("argsIncomplete"))
                    or str(rec.get("argsMode") or "none") != "none"
                    or _has_nonempty_tool_args(rec.get("args"))
                )
                affect_result = (
                    bool(rec.get("resultIncomplete"))
                    or str(rec.get("resultMode") or "none") != "none"
                    or bool(rec.get("result"))
                )
                if affect_args:
                    next_origin["argsIncomplete"] = True
                    next_origin["argsReplaced"] = True
                    next_origin["argsCompacted"] = True
                    next_origin["args"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                if affect_result:
                    next_origin["resultIncomplete"] = True
                    next_origin["resultReplaced"] = True
                    next_origin["resultCompacted"] = True
                    next_origin["result"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
            continue
        matched_comp = False
        for idx, comp in enumerate(next_compacted):
            if (
                _compare_continuation_records(comp["compactedFrom"], rec) <= 0
                and _compare_continuation_records(rec, comp) <= 0
            ):
                known_set = comp_known_id_sets[idx]
                is_known = bool(known_set is not None and rec_id in known_set)
                if not is_known:
                    affect_args = (
                        bool(rec.get("argsIncomplete"))
                        or str(rec.get("argsMode") or "none") != "none"
                        or _has_nonempty_tool_args(rec.get("args"))
                    )
                    affect_result = (
                        bool(rec.get("resultIncomplete"))
                        or str(rec.get("resultMode") or "none") != "none"
                        or bool(rec.get("result"))
                    )
                    if affect_args:
                        comp["argsIncomplete"] = True
                        comp["argsMode"] = "replace"
                        comp["args"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                    if affect_result:
                        comp["resultIncomplete"] = True
                        comp["resultMode"] = "replace"
                        comp["result"] = _INCOMPLETE_TOOL_PREVIEW_MARKER
                matched_comp = True
                break
        if matched_comp:
            continue
        filtered_exact.append(rec)
    return (
        sorted(
            [*next_compacted, *filtered_exact],
            key=cmp_to_key(_compare_continuation_records),
        ),
        next_origin,
    )


def _merge_origin_bases(
    earlier: dict[str, Any], later: dict[str, Any]
) -> dict[str, Any]:
    earlier_compacted = earlier.get("compactedThrough")
    later_compacted = later.get("compactedThrough")
    both_compacted = isinstance(earlier_compacted, dict) and isinstance(
        later_compacted, dict
    )
    if both_compacted:
        compacted_cmp = _compare_continuation_records(earlier_compacted, later_compacted)
    elif isinstance(earlier_compacted, dict):
        compacted_cmp = 1
    elif isinstance(later_compacted, dict):
        compacted_cmp = -1
    else:
        compacted_cmp = 0

    if isinstance(earlier_compacted, dict) or isinstance(later_compacted, dict):
        if both_compacted and compacted_cmp == 0:
            advanced = later
            behind = earlier
        else:
            advanced = earlier if compacted_cmp > 0 else later
            behind = later if compacted_cmp > 0 else earlier
        adv_name = str(advanced.get("name") or "")
        beh_name = str(behind.get("name") or "")
        merged_name = (
            adv_name
            if (adv_name and adv_name != "tool")
            else (beh_name or adv_name or "tool")
        )
        args_incomplete = bool(
            earlier.get("argsIncomplete") or later.get("argsIncomplete")
        )
        result_incomplete = bool(
            earlier.get("resultIncomplete") or later.get("resultIncomplete")
        )
        adv_membership = _origin_membership(advanced)
        beh_membership = _origin_membership(behind)
        if both_compacted:
            if compacted_cmp == 0:
                covered = _is_membership_subset(
                    beh_membership, adv_membership
                ) and _is_membership_subset(adv_membership, beh_membership)
            else:
                covered = _is_membership_subset(beh_membership, adv_membership)
        else:
            covered = True

        if both_compacted and not covered:
            args_untouched = (
                earlier.get("argsCompacted") is False
                and later.get("argsCompacted") is False
                and str(earlier.get("args") or "") == str(later.get("args") or "")
                and bool(earlier.get("argsReplaced")) == bool(later.get("argsReplaced"))
            )
            if not args_incomplete and not args_untouched:
                args_incomplete = True
            result_untouched = (
                earlier.get("resultCompacted") is False
                and later.get("resultCompacted") is False
                and str(earlier.get("result") or "") == str(later.get("result") or "")
                and bool(earlier.get("resultReplaced"))
                == bool(later.get("resultReplaced"))
            )
            if not result_incomplete and not result_untouched:
                result_incomplete = True

        args_compacted = args_incomplete or (
            (
                earlier.get("argsCompacted") is not False
                or later.get("argsCompacted") is not False
            )
            if both_compacted
            else advanced.get("argsCompacted") is not False
        )
        result_compacted = result_incomplete or (
            (
                earlier.get("resultCompacted") is not False
                or later.get("resultCompacted") is not False
            )
            if both_compacted
            else advanced.get("resultCompacted") is not False
        )

        args_replaced = True if args_incomplete else bool(advanced.get("argsReplaced"))
        result_replaced = (
            True if result_incomplete else bool(advanced.get("resultReplaced"))
        )
        adv_args = str(advanced.get("args") or "")
        beh_args = str(behind.get("args") or "")
        earlier_args_str = str(earlier.get("args") or "")
        later_args_str = str(later.get("args") or "")
        keep_adv_args_marker = (
            not both_compacted
            and bool(advanced.get("argsIncomplete"))
            and not behind.get("argsIncomplete")
            and adv_args.startswith(_INCOMPLETE_TOOL_PREVIEW_MARKER)
        )
        keep_same_args_marker = (
            both_compacted
            and compacted_cmp == 0
            and covered
            and earlier_args_str == later_args_str
            and earlier_args_str.startswith(_INCOMPLETE_TOOL_PREVIEW_MARKER)
        )
        if args_incomplete:
            if keep_adv_args_marker:
                merged_args = adv_args
            elif keep_same_args_marker:
                merged_args = earlier_args_str
            else:
                merged_args = _INCOMPLETE_TOOL_PREVIEW_MARKER
        elif args_replaced:
            merged_args = adv_args
        elif _has_nonempty_tool_args(adv_args):
            merged_args = adv_args
        elif _has_nonempty_tool_args(beh_args):
            merged_args = beh_args
        else:
            merged_args = adv_args or beh_args

        adv_result = str(advanced.get("result") or "")
        beh_result = str(behind.get("result") or "")
        earlier_res_str = str(earlier.get("result") or "")
        later_res_str = str(later.get("result") or "")
        keep_adv_res_marker = (
            not both_compacted
            and bool(advanced.get("resultIncomplete"))
            and not behind.get("resultIncomplete")
            and adv_result.startswith(_INCOMPLETE_TOOL_PREVIEW_MARKER)
        )
        keep_same_res_marker = (
            both_compacted
            and compacted_cmp == 0
            and covered
            and earlier_res_str == later_res_str
            and earlier_res_str.startswith(_INCOMPLETE_TOOL_PREVIEW_MARKER)
        )
        if result_incomplete:
            if keep_adv_res_marker:
                merged_result = adv_result
            elif keep_same_res_marker:
                merged_result = earlier_res_str
            else:
                merged_result = _INCOMPLETE_TOOL_PREVIEW_MARKER
        elif result_replaced:
            merged_result = adv_result
        else:
            merged_result = adv_result or beh_result

        if both_compacted:
            merged_ids, merged_overflow = _merge_compacted_id_memberships(
                [beh_membership, adv_membership]
            )
        else:
            merged_ids, merged_overflow = adv_membership

        adv_status = str(advanced.get("status") or "unknown")
        beh_status = str(behind.get("status") or "unknown")
        merged_status = (
            adv_status
            if _TOOL_STATUS_RANK.get(adv_status, 0)
            >= _TOOL_STATUS_RANK.get(beh_status, 0)
            else beh_status
        )
        adv_when = advanced.get("when") or 0
        beh_when = behind.get("when") or 0
        merged_when = (
            min(adv_when, beh_when)
            if (adv_when and beh_when)
            else (adv_when or beh_when)
        )
        merged_source_seq = (
            advanced.get("sourceSeq")
            if advanced.get("sourceSeq") is not None
            else behind.get("sourceSeq")
        )
        merged_adv: dict[str, Any] = {
            "id": str(advanced.get("id") or behind.get("id") or ""),
            "name": merged_name,
            "args": merged_args,
            "result": merged_result,
            "status": merged_status,
            "when": merged_when,
        }
        stream_event_id = (
            earlier["streamEventId"]
            if earlier.get("streamEventId") is not None
            else later.get("streamEventId")
        )
        if stream_event_id is not None:
            merged_adv["streamEventId"] = stream_event_id
        if merged_source_seq is not None:
            merged_adv["sourceSeq"] = merged_source_seq
        if "settled" in advanced:
            merged_adv["settled"] = advanced["settled"]
        elif "settled" in behind:
            merged_adv["settled"] = behind["settled"]
        if "recordingGap" in advanced:
            merged_adv["recordingGap"] = advanced["recordingGap"]
        elif "recordingGap" in behind:
            merged_adv["recordingGap"] = behind["recordingGap"]
        tool_id = advanced.get("toolId") or behind.get("toolId")
        if tool_id:
            merged_adv["toolId"] = str(tool_id)
        adv_compacted = advanced.get("compactedThrough")
        if isinstance(adv_compacted, dict):
            merged_adv["compactedThrough"] = adv_compacted
        if merged_ids:
            merged_adv["compactedIds"] = merged_ids
        if merged_overflow:
            merged_adv["compactedIdsOverflow"] = True
        merged_adv["argsCompacted"] = args_compacted
        merged_adv["resultCompacted"] = result_compacted
        if args_replaced:
            merged_adv["argsReplaced"] = True
        if result_replaced:
            merged_adv["resultReplaced"] = True
        if args_incomplete:
            merged_adv["argsIncomplete"] = True
        if result_incomplete:
            merged_adv["resultIncomplete"] = True
        return merged_adv

    earlier_name = str(earlier.get("name") or "")
    later_name = str(later.get("name") or "")
    merged_name = (
        earlier_name
        if (earlier_name and earlier_name != "tool")
        else (later_name or earlier_name or "tool")
    )
    earlier_args = earlier.get("args") or ""
    later_args = later.get("args") or ""
    args_incomplete = bool(earlier.get("argsIncomplete") or later.get("argsIncomplete"))
    args_replaced = bool(
        args_incomplete or earlier.get("argsReplaced") or later.get("argsReplaced")
    )
    args_winner = (
        earlier
        if (
            earlier.get("id") == later.get("id")
            and _is_source_newer(earlier.get("sourceSeq"), later.get("sourceSeq"))
        )
        else (
            later
            if (
                earlier.get("id") == later.get("id")
                and _is_source_newer(later.get("sourceSeq"), earlier.get("sourceSeq"))
            )
            else (later if later.get("argsReplaced") else earlier)
        )
    )
    if args_incomplete:
        merged_args = _INCOMPLETE_TOOL_PREVIEW_MARKER
    elif earlier.get("argsReplaced") or later.get("argsReplaced"):
        merged_args = args_winner.get("args") or ""
    elif _has_nonempty_tool_args(earlier_args):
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
    result_incomplete = bool(
        earlier.get("resultIncomplete") or later.get("resultIncomplete")
    )
    result_replaced = bool(
        result_incomplete or earlier.get("resultReplaced") or later.get("resultReplaced")
    )
    result_winner = (
        earlier
        if (
            earlier.get("id") == later.get("id")
            and _is_source_newer(earlier.get("sourceSeq"), later.get("sourceSeq"))
        )
        else (
            later
            if (
                earlier.get("id") == later.get("id")
                and _is_source_newer(later.get("sourceSeq"), earlier.get("sourceSeq"))
            )
            else (later if later.get("resultReplaced") else earlier)
        )
    )
    if result_incomplete:
        merged_result = _INCOMPLETE_TOOL_PREVIEW_MARKER
    elif earlier.get("resultReplaced") or later.get("resultReplaced"):
        merged_result = str(result_winner.get("result") or "")
    elif earlier.get("id") == later.get("id") and _is_source_newer(
        earlier.get("sourceSeq"), later.get("sourceSeq")
    ):
        merged_result = earlier_result or later_result
    else:
        merged_result = later_result or earlier_result
    if earlier.get("id") == later.get("id") and _is_source_newer(
        earlier.get("sourceSeq"), later.get("sourceSeq")
    ):
        merged_source_seq = earlier.get("sourceSeq")
    else:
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
    compacted_through = earlier_compacted if isinstance(earlier_compacted, dict) else later_compacted
    if isinstance(compacted_through, dict):
        merged["compactedThrough"] = compacted_through
    if args_replaced:
        merged["argsReplaced"] = True
    if result_replaced:
        merged["resultReplaced"] = True
    if args_incomplete:
        merged["argsIncomplete"] = True
    if result_incomplete:
        merged["resultIncomplete"] = True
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


def _fold_records_onto_origin_base(
    origin_base: dict[str, Any],
    records: list[dict[str, Any]],
    *,
    update_compacted_through: bool,
) -> dict[str, Any]:
    if not records:
        args_inc = bool(origin_base.get("argsIncomplete"))
        res_inc = bool(origin_base.get("resultIncomplete"))
        if not args_inc and not res_inc:
            return origin_base
        return {
            **origin_base,
            "args": _ensure_incomplete_preview_prefix(
                str(origin_base.get("args") or ""), args_inc
            ),
            "result": _ensure_incomplete_preview_prefix(
                str(origin_base.get("result") or ""), res_inc
            ),
        }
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
    args_replaced = bool(origin_base.get("argsReplaced"))
    result_replaced = bool(origin_base.get("resultReplaced"))
    args_incomplete = bool(origin_base.get("argsIncomplete"))
    result_incomplete = bool(origin_base.get("resultIncomplete"))
    args_compacted = (
        bool(origin_base["argsCompacted"])
        if "argsCompacted" in origin_base and origin_base["argsCompacted"] is not None
        else isinstance(origin_base.get("compactedThrough"), dict)
    )
    result_compacted = (
        bool(origin_base["resultCompacted"])
        if "resultCompacted" in origin_base
        and origin_base["resultCompacted"] is not None
        else isinstance(origin_base.get("compactedThrough"), dict)
    )
    for rec in records:
        rec_name = str(rec.get("name") or "")
        if (not name or name == "tool") and rec_name:
            name = rec_name
        rec_args_mode = str(rec.get("argsMode") or "none")
        rec_args = str(rec.get("args") or "")
        if rec_args_mode == "replace":
            args = rec_args
            args_replaced = True
            args_incomplete = bool(rec.get("argsIncomplete"))
            if update_compacted_through:
                args_compacted = True
        elif rec_args_mode == "append":
            args = _append_tool_args_preview(args, rec_args, args_incomplete)
            if rec.get("argsIncomplete"):
                args_incomplete = True
            if update_compacted_through:
                args_compacted = True
        else:
            if rec.get("argsIncomplete"):
                args_incomplete = True
                if update_compacted_through:
                    args_compacted = True
            if not args_replaced and not args_incomplete and not _has_nonempty_tool_args(args):
                if _has_nonempty_tool_args(rec_args):
                    args = rec_args
                    if update_compacted_through:
                        args_compacted = True
                elif not args and rec_args:
                    args = rec_args
                    if update_compacted_through:
                        args_compacted = True
        rec_result_mode = str(rec.get("resultMode") or "none")
        rec_result = str(rec.get("result") or "")
        if rec_result_mode == "replace":
            result = rec_result
            result_replaced = True
            result_incomplete = bool(rec.get("resultIncomplete"))
            if update_compacted_through:
                result_compacted = True
        elif rec_result_mode == "append":
            result = _append_tool_result_preview(result, rec_result, result_incomplete)
            if rec.get("resultIncomplete"):
                result_incomplete = True
            if update_compacted_through:
                result_compacted = True
        else:
            if rec.get("resultIncomplete"):
                result_incomplete = True
                if update_compacted_through:
                    result_compacted = True
            if not result_replaced and not result_incomplete and rec_result:
                result = rec_result
                if update_compacted_through:
                    result_compacted = True
        rec_status = str(rec.get("status") or "unknown")
        if _TOOL_STATUS_RANK.get(rec_status, 0) >= _TOOL_STATUS_RANK.get(status, 0):
            status = rec_status
        rec_when = rec.get("when") or 0
        when = min(when, rec_when) if (when and rec_when) else (when or rec_when)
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

    args = _ensure_incomplete_preview_prefix(args, args_incomplete)
    result = _ensure_incomplete_preview_prefix(result, result_incomplete)
    folded: dict[str, Any] = {
        "id": str(origin_base.get("id") or ""),
        "name": name or "tool",
        "args": args,
        "result": result,
        "status": status,
        "when": when,
    }
    stream_event_id = origin_base.get("streamEventId") or records[0].get("streamEventId")
    if stream_event_id is not None:
        folded["streamEventId"] = stream_event_id
    if source_seq is not None:
        folded["sourceSeq"] = source_seq
    if has_settled and settled is not None:
        folded["settled"] = settled
    if has_recording_gap:
        folded["recordingGap"] = recording_gap
    if tool_id:
        folded["toolId"] = tool_id
    if update_compacted_through:
        folded["compactedThrough"] = _record_bound(records[-1])
        merged_ids, merged_overflow = _merge_compacted_id_memberships(
            [_origin_membership(origin_base), *[_record_membership(r) for r in records]]
        )
    else:
        if isinstance(origin_base.get("compactedThrough"), dict):
            folded["compactedThrough"] = origin_base["compactedThrough"]
        merged_ids, merged_overflow = _origin_membership(origin_base)
    if merged_ids:
        folded["compactedIds"] = merged_ids
    if merged_overflow:
        folded["compactedIdsOverflow"] = True
    if "compactedThrough" in folded:
        folded["argsCompacted"] = args_compacted
        folded["resultCompacted"] = result_compacted
    if args_replaced:
        folded["argsReplaced"] = True
    if result_replaced:
        folded["resultReplaced"] = True
    if args_incomplete:
        folded["argsIncomplete"] = True
    if result_incomplete:
        folded["resultIncomplete"] = True
    return folded


def _fold_continuation_records(
    records: list[dict[str, Any]],
    *,
    compacted_oldest: bool,
) -> dict[str, Any]:
    earliest = records[0]
    newest = records[-1]
    name = ""
    args = ""
    args_mode = "none"
    result = ""
    result_mode = "none"
    status = str(earliest.get("status") or "unknown")
    when = 0
    source_seq = None
    stream_event_id = None
    has_settled = False
    settled = None
    has_recording_gap = False
    recording_gap = None
    tool_id = ""
    args_incomplete = False
    result_incomplete = False
    for rec in records:
        rec_name = str(rec.get("name") or "")
        if (not name or name == "tool") and rec_name:
            name = rec_name
        rec_args_mode = str(rec.get("argsMode") or "none")
        rec_args = str(rec.get("args") or "")
        if rec_args_mode == "replace":
            args = rec_args
            args_mode = "replace"
            args_incomplete = bool(rec.get("argsIncomplete"))
        elif rec_args_mode == "append":
            args = _append_tool_args_preview(
                "" if args_mode == "none" else args,
                rec_args,
                args_incomplete,
            )
            if args_mode == "none":
                args_mode = "append"
            if rec.get("argsIncomplete"):
                args_incomplete = True
        elif args_mode == "none" and not args_incomplete and not _has_nonempty_tool_args(args):
            if _has_nonempty_tool_args(rec_args):
                args = rec_args
            elif not args and rec_args:
                args = rec_args
        rec_result_mode = str(rec.get("resultMode") or "none")
        rec_result = str(rec.get("result") or "")
        if rec_result_mode == "replace":
            result = rec_result
            result_mode = "replace"
            result_incomplete = bool(rec.get("resultIncomplete"))
        elif rec_result_mode == "append":
            result = _append_tool_result_preview(
                "" if result_mode == "none" else result,
                rec_result,
                result_incomplete,
            )
            if result_mode == "none":
                result_mode = "append"
            if rec.get("resultIncomplete"):
                result_incomplete = True
        elif result_mode == "none" and not result_incomplete and rec_result:
            result = rec_result
        rec_status = str(rec.get("status") or "unknown")
        if _TOOL_STATUS_RANK.get(rec_status, 0) >= _TOOL_STATUS_RANK.get(status, 0):
            status = rec_status
        rec_when = rec.get("when") or 0
        when = min(when, rec_when) if (when and rec_when) else (when or rec_when)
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

    args = _ensure_incomplete_preview_prefix(args, args_incomplete)
    result = _ensure_incomplete_preview_prefix(result, result_incomplete)
    folded: dict[str, Any] = {
        "id": str(newest.get("id") or ""),
        "args": args,
        "argsMode": args_mode,
        "result": result,
        "resultMode": result_mode,
        "status": status,
        "name": name or (str(newest.get("name") or "") if compacted_oldest else "tool"),
        "when": when,
    }
    eff_stream_event_id = stream_event_id if stream_event_id is not None else newest.get("streamEventId")
    if eff_stream_event_id is not None:
        folded["streamEventId"] = eff_stream_event_id
    eff_source_seq = source_seq if source_seq is not None else newest.get("sourceSeq")
    if eff_source_seq is not None:
        folded["sourceSeq"] = eff_source_seq
    if has_settled and settled is not None:
        folded["settled"] = settled
    if has_recording_gap:
        folded["recordingGap"] = recording_gap
    if tool_id:
        folded["toolId"] = tool_id
    if compacted_oldest:
        earliest_from = earliest.get("compactedFrom")
        folded["compactedFrom"] = (
            earliest_from if isinstance(earliest_from, dict) else _record_bound(earliest)
        )
        compacted_ids, compacted_overflow = _merge_compacted_id_memberships(
            [_record_membership(r) for r in records]
        )
        if compacted_ids:
            folded["compactedIds"] = compacted_ids
        if compacted_overflow:
            folded["compactedIdsOverflow"] = True
    if args_incomplete:
        folded["argsIncomplete"] = True
    if result_incomplete:
        folded["resultIncomplete"] = True
    return folded


def _merge_projected_tool_rows(
    earlier: dict[str, Any],
    later: dict[str, Any],
    *,
    max_records: int = _MAX_MERGED_CONTINUATION_IDS,
) -> dict[str, Any]:
    """Merge a carried tool continuation onto its original projected row."""
    record_limit = max(1, int(max_records))
    earlier_origin = _extract_origin_base(earlier)
    later_origin = _extract_origin_base(later)
    exact_by_id: dict[str, dict[str, Any]] = {}
    compacted_raw: list[dict[str, Any]] = []
    for rec in _extract_continuation_records(earlier):
        if isinstance(rec.get("compactedFrom"), dict):
            compacted_raw.append(rec)
        else:
            rec_id = rec["id"]
            if rec_id not in exact_by_id:
                exact_by_id[rec_id] = rec
    for rec in _extract_continuation_records(later):
        if isinstance(rec.get("compactedFrom"), dict):
            compacted_raw.append(rec)
        else:
            rec_id = rec["id"]
            if rec_id not in exact_by_id:
                exact_by_id[rec_id] = rec
    if (
        not earlier.get("originBase")
        and not later.get("originBase")
        and not exact_by_id
        and not compacted_raw
    ):
        return _merge_non_continuation_tool_rows(earlier, later)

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
    exact_records = list(exact_by_id.values())
    compacted_records = _merge_overlapping_compacted_records(
        compacted_raw, exact_records
    )
    if origin_base is not None:
        origin_base, compacted_records = _resolve_origin_with_compacted_records(
            origin_base, compacted_records, exact_records
        )
    sorted_records, origin_base = _dedupe_compacted_records(
        exact_records, compacted_records, origin_base
    )

    if origin_base is not None:
        if len(sorted_records) > record_limit:
            split_idx = len(sorted_records) - record_limit
            evicted = sorted_records[:split_idx]
            bounded_records = sorted_records[split_idx:]
            origin_base = _fold_records_onto_origin_base(
                origin_base, evicted, update_compacted_through=True
            )
        else:
            bounded_records = list(sorted_records)
        merged_cont_ids = [rec["id"] for rec in bounded_records]
        folded = _fold_records_onto_origin_base(
            origin_base, bounded_records, update_compacted_through=False
        )
        merged: dict[str, Any] = {
            **base_row,
            "id": str(origin_base.get("id") or base_row.get("id") or ""),
            "streamEventId": folded.get("streamEventId"),
            "sourceSeq": folded.get("sourceSeq"),
            "when": folded.get("when") or 0,
            "tool": {
                "id": str(
                    folded.get("toolId")
                    or earlier["tool"].get("id")
                    or later["tool"].get("id")
                    or ""
                ),
                "name": str(folded.get("name") or "tool"),
                "status": str(folded.get("status") or "unknown"),
                "args": str(folded.get("args") or ""),
                "result": str(folded.get("result") or ""),
            },
            "originBase": origin_base,
            "continuationRecords": bounded_records,
            "mergedContinuationIds": merged_cont_ids,
        }
        if folded.get("argsIncomplete") or folded.get("resultIncomplete"):
            merged["previewIncomplete"] = True
        else:
            merged.pop("previewIncomplete", None)
        if "settled" in folded:
            merged["settled"] = folded["settled"]
        if "recordingGap" in folded:
            merged["recordingGap"] = folded["recordingGap"]
        merged.pop("toolArgsMode", None)
        merged.pop("toolResultMode", None)
        return merged

    if len(sorted_records) > record_limit:
        split_idx = len(sorted_records) - record_limit
        compacted = _fold_continuation_records(
            sorted_records[: split_idx + 1], compacted_oldest=True
        )
        bounded_records = [compacted, *sorted_records[split_idx + 1 :]]
    else:
        bounded_records = list(sorted_records)
    merged_cont_ids = [rec["id"] for rec in bounded_records]
    folded = _fold_continuation_records(bounded_records, compacted_oldest=False)
    merged = {
        **base_row,
        "id": folded["id"],
        "streamEventId": folded.get("streamEventId"),
        "sourceSeq": folded.get("sourceSeq"),
        "when": folded.get("when") or 0,
        "tool": {
            "id": str(
                folded.get("toolId")
                or earlier["tool"].get("id")
                or later["tool"].get("id")
                or ""
            ),
            "name": str(folded.get("name") or "tool"),
            "status": str(folded.get("status") or "unknown"),
            "args": str(folded.get("args") or ""),
            "result": str(folded.get("result") or ""),
        },
        "toolArgsMode": folded["argsMode"],
        "toolResultMode": folded["resultMode"],
        "continuationRecords": bounded_records,
        "mergedContinuationIds": merged_cont_ids,
    }
    if folded.get("argsIncomplete") or folded.get("resultIncomplete"):
        merged["previewIncomplete"] = True
    else:
        merged.pop("previewIncomplete", None)
    if "settled" in folded:
        merged["settled"] = folded["settled"]
    if "recordingGap" in folded:
        merged["recordingGap"] = folded["recordingGap"]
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
