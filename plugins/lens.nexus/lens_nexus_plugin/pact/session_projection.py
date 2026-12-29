"""PACTBIN2-first transcript projection for Nexus agent sessions.

The plugin's PACTBIN2 ledger is canonical settled history. WebStream remains
the live tail and is reconciled in the renderer by the stable identities
recorded in component ``aux``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .recording_gap import validate_recording_gap

def _children(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, dict):
        return []
    children = value.get("children")
    return [child for child in children or [] if isinstance(child, dict)]


def _aux(component: dict[str, Any]) -> dict[str, Any]:
    value = component.get("aux")
    return value if isinstance(value, dict) else {}


def _aux_value(aux: dict[str, Any], key: str) -> str | int | None:
    value = aux.get(key)
    if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value):
        return value
    return None


def _aux_aliases(aux: dict[str, Any]) -> list[str]:
    value = aux.get("aliases")
    if not isinstance(value, list):
        return []
    cleaned: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        alias = item.strip()
        if 0 < len(alias) <= 512 and alias not in cleaned:
            cleaned.append(alias)
        if len(cleaned) >= 16:
            break
    return cleaned


def _aux_origin_marks(aux: dict[str, Any]) -> dict[str, Any]:
    marks: dict[str, Any] = {}
    turn_origin = aux.get("turn_origin")
    if isinstance(turn_origin, str) and turn_origin.strip():
        marks["turnOrigin"] = turn_origin.strip()
    if aux.get("is_meta") is True:
        marks["isMeta"] = True
    wakeup_source = aux.get("wakeup_source")
    if isinstance(wakeup_source, str) and wakeup_source.strip():
        marks["wakeupSource"] = wakeup_source.strip()
    return marks


def _when_ms(component: dict[str, Any], turn: dict[str, Any]) -> int:
    value = _aux(component).get("when_ms")
    if isinstance(value, int):
        return value
    created_ns = component.get("created_at_ns") or turn.get("created_at_ns")
    if isinstance(created_ns, int) and created_ns > 0:
        return created_ns // 1_000_000
    return 0


def _json_args(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value if value is not None else {}, ensure_ascii=False)
    except (TypeError, ValueError):
        return str(value)


def _result_text(result: dict[str, Any] | None) -> str:
    if result is None:
        return ""
    for key in ("content", "result", "error_message"):
        value = result.get(key)
        if isinstance(value, str):
            return value
    return ""


def _pair_turn_tool_results(
    components: list[dict[str, Any]],
) -> tuple[
    dict[str, dict[str, Any]],
    dict[str, dict[str, Any]],
    dict[str, int],
    dict[str, list[dict[str, Any]]],
    dict[str, int],
]:
    result_by_source: dict[str, dict[str, Any]] = {}
    ambiguous_source: set[str] = set()
    result_by_occ: dict[str, dict[str, Any]] = {}
    ambiguous_occ: set[str] = set()
    result_by_tid: dict[str, list[dict[str, Any]]] = {}
    call_count_by_tid: dict[str, int] = {}
    call_count_by_occ: dict[str, int] = {}

    for component in components:
        kind = component.get("componentType")
        aux = _aux(component)
        if kind == "tool_result":
            source_row_id = _aux_value(aux, "source_row_id")
            if source_row_id is not None:
                key = str(source_row_id)
                if key in result_by_source:
                    ambiguous_source.add(key)
                else:
                    result_by_source[key] = component
            occ_id = _aux_value(aux, "occurrence_id")
            if occ_id is not None:
                occ_key = str(occ_id)
                if occ_key in result_by_occ:
                    ambiguous_occ.add(occ_key)
                else:
                    result_by_occ[occ_key] = component
            tid = str(component.get("tool_call_id") or "")
            if tid:
                result_by_tid.setdefault(tid, []).append(component)
        elif kind == "tool_call":
            tid = str(component.get("tool_call_id") or component.get("id") or "")
            if tid:
                call_count_by_tid[tid] = call_count_by_tid.get(tid, 0) + 1
            occ_id = _aux_value(aux, "occurrence_id")
            if occ_id is not None:
                occ_key = str(occ_id)
                call_count_by_occ[occ_key] = call_count_by_occ.get(occ_key, 0) + 1

    for key in ambiguous_source:
        result_by_source.pop(key, None)
    for key in ambiguous_occ:
        result_by_occ.pop(key, None)
    return result_by_source, result_by_occ, call_count_by_occ, result_by_tid, call_count_by_tid


def _match_tool_result(
    aux: dict[str, Any],
    tool_id: str,
    result_by_source: dict[str, dict[str, Any]],
    result_by_occ: dict[str, dict[str, Any]],
    call_count_by_occ: dict[str, int],
    result_by_tid: dict[str, list[dict[str, Any]]],
    call_count_by_tid: dict[str, int],
) -> dict[str, Any] | None:
    source_row_id = _aux_value(aux, "source_row_id")
    if source_row_id is not None:
        matched = result_by_source.get(str(source_row_id))
        if matched is not None:
            return matched
    occ_id = _aux_value(aux, "occurrence_id")
    if occ_id is not None and call_count_by_occ.get(str(occ_id), 0) == 1:
        matched = result_by_occ.get(str(occ_id))
        if matched is not None:
            return matched
    if call_count_by_tid.get(tool_id, 0) != 1:
        return None
    candidates = result_by_tid.get(tool_id, [])
    if len(candidates) != 1:
        return None
    candidate = candidates[0]
    cand_aux = _aux(candidate)
    if (
        _aux_value(cand_aux, "source_row_id") is not None
        or _aux_value(cand_aux, "occurrence_id") is not None
    ):
        return None
    return candidate


def _turn_rows(turn: dict[str, Any]) -> list[dict[str, Any]]:
    role = "operator" if turn.get("role") == "user" else "agent"
    components = _children(turn)
    (
        result_by_source,
        result_by_occ,
        call_count_by_occ,
        result_by_tid,
        call_count_by_tid,
    ) = _pair_turn_tool_results(components)
    rows: list[dict[str, Any]] = []
    for component in components:
        kind = component.get("componentType")
        aux = _aux(component)
        gap = ({"recordingGap": validate_recording_gap(aux["recording_gap"])}
               if "recording_gap" in aux and kind in {"text_content", "tool_call"}
               else {})
        aliases = _aux_aliases(aux)
        if kind == "text_content":
            text = component.get("content", "")
            if not isinstance(text, str):
                continue
            source_row_id = _aux_value(aux, "source_row_id")
            message_id = _aux_value(aux, "message_id") or source_row_id
            fallback_id = str(component.get("id") or turn.get("id") or "")
            row_id = str(source_row_id or message_id or fallback_id)
            turn_id = _aux_value(aux, "turn_id")
            rows.append(
                {
                    "id": row_id,
                    **gap,
                    **({"occurrenceId": str(aux["occurrence_id"])}
                       if _aux_value(aux, "occurrence_id") else {}),
                    "messageId": str(message_id or row_id),
                    **({"aliases": aliases} if aliases else {}),
                    **({"turnId": str(turn_id)} if turn_id else {}),
                    "streamEventId": _aux_value(aux, "stream_event_id"),
                    "sourceSeq": _aux_value(aux, "source_seq"),
                    "role": role,
                    **({"channel": "reasoning"} if aux.get("channel") == "reasoning" else {}),
                    **_aux_origin_marks(aux),
                    "from": _aux_value(aux, "source_from"),
                    "when": _when_ms(component, turn),
                    "text": text,
                    "tool": None,
                }
            )
            continue
        if kind != "tool_call":
            continue
        tool_id = str(component.get("tool_call_id") or component.get("id") or "")
        if not tool_id:
            continue
        result = _match_tool_result(
            aux,
            tool_id,
            result_by_source,
            result_by_occ,
            call_count_by_occ,
            result_by_tid,
            call_count_by_tid,
        )
        success = result.get("success") if result is not None else True
        source_row_id = _aux_value(aux, "source_row_id")
        args_mode = _aux_value(aux, "tool_args_mode")
        result_mode = _aux_value(aux, "tool_result_mode")
        args_text = (
            aux["tool_args_raw"]
            if isinstance(aux.get("tool_args_raw"), str)
            else _json_args(component.get("parameters"))
        )
        rows.append(
            {
                "id": str(source_row_id or f"tool:{tool_id}"),
                **gap,
                **({"occurrenceId": str(aux["occurrence_id"])}
                   if _aux_value(aux, "occurrence_id") else {}),
                **({"toolArgsMode": str(args_mode)}
                   if args_mode in {"none", "append", "replace"} else {}),
                **({"toolResultMode": str(result_mode)}
                   if result_mode in {"none", "append", "replace"} else {}),
                "messageId": None,
                **({"aliases": aliases} if aliases else {}),
                "streamEventId": _aux_value(aux, "stream_event_id"),
                "sourceSeq": _aux_value(aux, "source_seq"),
                "role": "tool",
                "from": _aux_value(aux, "source_from"),
                "when": _when_ms(component, turn),
                "text": "",
                "tool": {
                    "id": tool_id,
                    "name": str(component.get("tool_name") or "tool"),
                    "status": ("error" if success is False else "done") if result is not None else "unknown",
                    "args": args_text,
                    "result": _result_text(result) if result is not None else str(aux.get("tool_partial_result") or ""),
                },
            }
        )
    return rows


def _bounded_transcript_rows(
    rows: list[dict[str, Any]], limit: int
) -> list[dict[str, Any]]:
    """Keep conversation text before spending the wire budget on tools."""
    if len(rows) <= limit:
        return rows
    text_rows = [row for row in rows if not isinstance(row.get("tool"), dict)]
    if len(text_rows) >= limit:
        retained = {id(row) for row in text_rows[-limit:]}
    else:
        retained = {id(row) for row in text_rows}
        remaining = limit - len(retained)
        for row in reversed(rows):
            if remaining <= 0:
                break
            if id(row) in retained or not isinstance(row.get("tool"), dict):
                continue
            retained.add(id(row))
            remaining -= 1
    return [row for row in rows if id(row) in retained]


def session_transcript_rows(
    engine: Any,
    sessions_root: Path,
    session_key: str,
    *,
    limit: int = 500,
) -> dict[str, Any]:
    """Return the newest bounded PACTBIN2 transcript window."""
    from .pactbin2_projection import session_transcript_page

    page = session_transcript_page(
        engine,
        sessions_root,
        session_key,
        direction="before",
        limit=limit,
    )
    # The engine's total is message turns; this compatibility API exposes
    # projected UI rows while retaining the canonical turn total alongside it.
    page["total_turns"] = page.get("total", 0)
    page["total"] = len(page.get("events") or [])
    return page
