"""PACT-first transcript projection for Nexus agent sessions.

The plugin's v1 PACT ledger is canonical settled history. WebStream remains the
live tail and is reconciled in the renderer by the stable identities recorded
in component ``aux``. Legacy components without those identities still render,
but only newly recorded turns are guaranteed exact redraw dedupe.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from lens_nexus.artifacts import _v1_pact_paths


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
    if isinstance(value, (str, int)) and str(value):
        return value
    return None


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


def _turn_rows(turn: dict[str, Any]) -> list[dict[str, Any]]:
    role = "operator" if turn.get("role") == "user" else "agent"
    components = _children(turn)
    results = {
        str(component.get("tool_call_id")): component
        for component in components
        if component.get("componentType") == "tool_result"
        and component.get("tool_call_id")
    }
    rows: list[dict[str, Any]] = []
    for component in components:
        kind = component.get("componentType")
        aux = _aux(component)
        if kind == "text_content":
            text = component.get("content")
            if not isinstance(text, str) or not text:
                continue
            source_row_id = _aux_value(aux, "source_row_id")
            message_id = _aux_value(aux, "message_id") or source_row_id
            fallback_id = str(component.get("id") or turn.get("id") or "")
            row_id = str(source_row_id or message_id or fallback_id)
            rows.append(
                {
                    "id": row_id,
                    "messageId": str(message_id or row_id),
                    "streamEventId": _aux_value(aux, "stream_event_id"),
                    "sourceSeq": _aux_value(aux, "source_seq"),
                    "role": role,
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
        result = results.get(tool_id)
        success = result.get("success") if result is not None else True
        source_row_id = _aux_value(aux, "source_row_id")
        rows.append(
            {
                "id": str(source_row_id or f"tool:{tool_id}"),
                "messageId": None,
                "streamEventId": _aux_value(aux, "stream_event_id"),
                "sourceSeq": _aux_value(aux, "source_seq"),
                "role": "tool",
                "from": _aux_value(aux, "source_from"),
                "when": _when_ms(component, turn),
                "text": "",
                "tool": {
                    "id": tool_id,
                    "name": str(component.get("tool_name") or "tool"),
                    "status": "error" if success is False else "done",
                    "args": _json_args(component.get("parameters")),
                    "result": _result_text(result),
                },
            }
        )
    return rows


def _pact_rows(engine: Any, pact_path: Path) -> list[dict[str, Any]]:
    tree = engine.context.base.ContextTree.from_file(pact_path)
    projected = tree.to_pact()
    roots = projected if isinstance(projected, list) else [projected]
    rows: list[dict[str, Any]] = []
    for root in roots:
        for turn in _children(root):
            if turn.get("componentType") == "message_turn":
                rows.extend(_turn_rows(turn))
    return rows


def _bounded_transcript_rows(
    rows: list[dict[str, Any]], limit: int
) -> list[dict[str, Any]]:
    """Keep conversation text before spending the wire budget on tools.

    A single implementation turn can contain hundreds of tool calls. Taking a
    raw newest-row slice made a valid 500-row projection render only a handful
    of conversational turns after remount. PACT still owns every tool fact;
    this bounded chat projection retains the newest text window first, then
    fills its remaining capacity with the newest tool details, preserving the
    canonical order of every retained row.
    """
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
    """Return the newest bounded window of canonical PACT transcript rows.

    PACTBIN2 is always read through its indexed message stream. This legacy
    convenience wrapper remains for callers that do not yet pass cursors; the
    live runtime uses ``pact_projection.session_transcript_page`` directly.
    """
    from lens_nexus.pact_projection import projection_mode

    if projection_mode(Path(sessions_root), session_key) == "pactbin2":
        from lens_nexus.pactbin2_projection import session_transcript_page

        page = session_transcript_page(
            engine,
            sessions_root,
            session_key,
            direction="before",
            limit=limit,
        )
        # The engine's total is message turns; this compatibility API has
        # historically exposed projected UI rows. Preserve that shape for the
        # bounded window and keep the canonical turn total alongside it.
        page["total_turns"] = page.get("total", 0)
        page["total"] = len(page.get("events") or [])
        return page

    session_dir = Path(sessions_root) / session_key
    pact_paths = _v1_pact_paths(session_dir)
    if not pact_paths:
        return {"session_id": session_key, "total": 0, "events": []}

    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    ordinal = 0
    # Current first: retained replay can overlap an archive and current is the
    # authoritative copy. Stable ids make that overlap exactly-once.
    for pact_path, archived in pact_paths:
        try:
            projected = _pact_rows(engine, pact_path)
        except Exception:
            if archived:
                continue
            raise
        for row in projected:
            tool = row.get("tool")
            identity = (
                f"tool:{tool.get('id')}"
                if isinstance(tool, dict) and tool.get("id")
                else str(row.get("messageId") or row.get("id") or "")
            )
            if not identity or identity in seen:
                continue
            seen.add(identity)
            row["_ordinal"] = ordinal
            ordinal += 1
            rows.append(row)

    rows.sort(key=lambda row: (int(row.get("when") or 0), row["_ordinal"]))
    for row in rows:
        row.pop("_ordinal", None)
    total = len(rows)
    bounded_limit = min(max(1, int(limit)), 500)
    events = _bounded_transcript_rows(rows, bounded_limit)
    return {
        "session_id": session_key,
        "total": total,
        "events": events,
        "has_before": len(events) < total,
    }
