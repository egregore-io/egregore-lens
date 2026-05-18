"""Project durable session events into chat UI rows.

The session event log is the durable truth. The chat row cache is a
disposable presentation index, so any cold hydrate must be able to rebuild
message/tool rows from events alone.
"""

from __future__ import annotations

from typing import Any


CHAT_SURFACE = "chat"
MESSAGE_KINDS = {"user_message", "assistant_message"}
TOOL_KINDS = {"tool_start", "tool_end", "tool_error"}
AUXILIARY_KINDS = {"auxiliary_wake", "auxiliary_thought"}
FACT_ROW_KINDS = {"notification", "scaffold_mutation"}


def project_chat_rows_from_events(
    events: list[Any],
    *,
    session_id: str,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    hidden_starts: dict[str, dict[str, Any]] = {}
    message_count = 0

    for event in sorted(events, key=_event_seq):
        kind = str(_event_value(event, "kind") or "")
        if kind in MESSAGE_KINDS:
            message = _message_from_event(event, fallback_session_id=session_id)
            if message is None:
                continue
            message_count += 1
            rows.append(
                _row_from_event(
                    event,
                    session_id=session_id,
                    row_id=f"chat:message:{message['id']}",
                    kind="message",
                    payload={"message": message},
                )
            )
            continue

        if kind not in TOOL_KINDS:
            if kind in AUXILIARY_KINDS:
                auxiliary = _auxiliary_from_event(event, payload=_event_payload(event))
                if auxiliary is None:
                    continue
                rows.append(
                    _row_from_event(
                        event,
                        session_id=session_id,
                        row_id=f"chat:{kind}:{auxiliary['id']}",
                        kind=kind,
                        payload={"auxiliary": auxiliary},
                    )
                )
                continue
            if kind in FACT_ROW_KINDS:
                rows.append(
                    _row_from_event(
                        event,
                        session_id=session_id,
                        row_id=f"chat:{kind}:{_event_value(event, 'event_id') or _event_seq(event)}",
                        kind=kind,
                        payload={kind: _event_payload(event)},
                    )
                )
                continue
            continue

        payload = _event_payload(event)
        name = _string(payload.get("name")) or "tool"
        key = _tool_key(event, payload, name)
        if kind == "tool_start":
            hidden_starts[key] = {
                "params": _dict(payload.get("params")),
                "timestamp_ms": _event_timestamp(event),
                "event_id": _event_value(event, "event_id"),
                "db_id": _event_value(event, "id"),
                "message_count": message_count,
            }
            continue

        start = hidden_starts.pop(key, None)
        params = _dict(payload.get("params")) or _dict((start or {}).get("params"))
        tool_id = _tool_id(event, payload, name)
        status = "done" if kind == "tool_end" and payload.get("ok") is not False else "error"
        tool_call = {
            "kind": "tool_call",
            "id": tool_id,
            "name": name,
            "params": params,
            "status": status,
            "timestamp": (start or {}).get("timestamp_ms") or _event_timestamp(event),
            "startedAtMs": (start or {}).get("timestamp_ms"),
            "endedAtMs": _event_timestamp(event),
            "durationMs": payload.get("duration_ms"),
            "anchorMessageCount": (start or {}).get("message_count", message_count),
            "sequence": payload.get("sequence"),
            "eventClass": _string(payload.get("event")) or _string(payload.get("event_class")),
            "signature": _string(payload.get("signature")),
            "toolCallId": _string(payload.get("tool_call_id")),
            "sessionId": _string(_event_value(event, "session_id")) or session_id,
            "taskId": _string(_event_value(event, "turn_id")),
            "turnId": _string(_event_value(event, "turn_id")),
            "rowSource": "event_store",
            "startEventId": _string((start or {}).get("event_id")),
            "endEventId": _string(_event_value(event, "event_id")),
        }
        if kind == "tool_end":
            tool_call["result"] = payload.get("result")
        else:
            tool_call["error"] = _string(payload.get("error")) or "Tool failed."

        rows.append(
            _row_from_event(
                event,
                session_id=session_id,
                row_id=f"chat:tool_call:{tool_id}",
                kind="tool_call",
                payload={"tool_call": tool_call},
                event_start_id=(start or {}).get("db_id"),
                event_end_id=_event_value(event, "id"),
            )
        )

    return rows


def project_chat_rows_from_projection(
    *,
    session_id: str,
    messages: list[Any] | None = None,
    tool_calls: list[Any] | None = None,
) -> list[dict[str, Any]]:
    """Project resolver/PACT chat artifacts into durable UI rows."""

    items: list[tuple[int, int, str, str, dict[str, Any]]] = []
    for index, raw in enumerate(messages or []):
        if not isinstance(raw, dict):
            continue
        message = _message_from_projection(raw, index)
        if message is None:
            continue
        items.append(
            (
                (index + 1) * 10,
                _maybe_int(message.get("timestamp")) or 0,
                f"chat:message:{message['id']}",
                "message",
                {"message": message},
            )
        )

    for index, raw in enumerate(tool_calls or []):
        if not isinstance(raw, dict):
            continue
        tool = _tool_call_from_projection(raw, index, session_id)
        anchor_count = _maybe_int(tool.get("anchorMessageCount"))
        order = anchor_count * 10 + 1 if anchor_count is not None else (index + 1) * 10 + 1
        items.append(
            (
                order,
                _maybe_int(tool.get("timestamp")) or 0,
                f"chat:tool_call:{tool['id']}",
                "tool_call",
                {"tool_call": tool},
            )
        )

    rows: list[dict[str, Any]] = []
    for seq, (_order, timestamp, row_id, kind, payload) in enumerate(
        sorted(items, key=lambda item: (item[0], item[1], item[2])),
        start=1,
    ):
        rows.append(
            {
                "row_id": row_id,
                "session_id": session_id,
                "surface": CHAT_SURFACE,
                "seq": seq,
                "kind": kind,
                "payload": payload,
                "event_start_id": None,
                "event_end_id": None,
                "created_at_ms": timestamp,
                "updated_at_ms": timestamp,
            }
        )
    return rows


def has_tool_rows(rows: list[dict[str, Any]]) -> bool:
    return any(row.get("kind") == "tool_call" for row in rows)


def has_message_rows(rows: list[dict[str, Any]]) -> bool:
    return any(row.get("kind") == "message" for row in rows)


def has_auxiliary_rows(rows: list[dict[str, Any]]) -> bool:
    return any(str(row.get("kind") or "").startswith("auxiliary_") for row in rows)


def _row_from_event(
    event: Any,
    *,
    session_id: str,
    row_id: str,
    kind: str,
    payload: dict[str, Any],
    event_start_id: Any = None,
    event_end_id: Any = None,
) -> dict[str, Any]:
    ts = _event_timestamp(event)
    return {
        "row_id": row_id,
        "session_id": session_id,
        "surface": CHAT_SURFACE,
        "seq": _event_seq(event),
        "kind": kind,
        "payload": payload,
        "event_start_id": _maybe_int(event_start_id),
        "event_end_id": _maybe_int(event_end_id),
        "created_at_ms": ts,
        "updated_at_ms": ts,
    }


def _message_from_event(
    event: Any,
    *,
    fallback_session_id: str,
) -> dict[str, Any] | None:
    payload = _event_payload(event)
    raw = payload.get("message")
    if isinstance(raw, dict):
        role = _string(raw.get("role")) or _role_from_kind(_event_value(event, "kind"))
        content = raw.get("content")
        if not isinstance(content, str):
            content = "" if content is None else str(content)
        return {
            "id": _string(raw.get("id"))
            or f"event:{_event_value(event, 'event_id') or _event_seq(event)}",
            "role": role,
            "content": content,
            "timestamp": _maybe_int(raw.get("timestamp")) or _event_timestamp(event),
        }
    if isinstance(raw, str):
        return {
            "id": f"event:{_event_value(event, 'event_id') or _event_seq(event)}",
            "role": _role_from_kind(_event_value(event, "kind")),
            "content": raw,
            "timestamp": _event_timestamp(event),
        }
    content = payload.get("content")
    if isinstance(content, str):
        return {
            "id": f"event:{_event_value(event, 'event_id') or _event_seq(event)}",
            "role": _role_from_kind(_event_value(event, "kind")),
            "content": content,
            "timestamp": _event_timestamp(event),
        }
    return None


def _message_from_projection(raw: dict[str, Any], index: int) -> dict[str, Any] | None:
    role = _string(raw.get("role")) or "assistant"
    content = raw.get("content")
    if not isinstance(content, str):
        content = "" if content is None else str(content)
    return {
        "id": _string(raw.get("id")) or f"pact-message-{index}",
        "role": role,
        "content": content,
        "timestamp": (
            _maybe_int(raw.get("timestamp"))
            or _maybe_int(raw.get("created_at_ms"))
            or _iso_to_ms(raw.get("created_at_iso"))
            or index
        ),
        "metadata": _dict(raw.get("metadata")) or None,
        "auxiliarySurface": _string(raw.get("auxiliarySurface"))
        or _string(raw.get("auxiliary_surface")),
        "chatKind": _string(raw.get("chatKind")) or _string(raw.get("chat_kind")),
        "renderKind": _string(raw.get("renderKind")) or _string(raw.get("render_kind")),
        "xmlKind": _string(raw.get("xmlKind")) or _string(raw.get("xml_kind")),
    }


def _tool_call_from_projection(
    raw: dict[str, Any],
    index: int,
    session_id: str,
) -> dict[str, Any]:
    name = _string(raw.get("name")) or _string(raw.get("tool_name")) or "tool"
    timestamp = (
        _maybe_int(raw.get("timestamp"))
        or _maybe_int(raw.get("startedAtMs"))
        or _maybe_int(raw.get("started_at_ms"))
        or _maybe_int(raw.get("created_at_ms"))
        or index
    )
    tool_id = (
        _string(raw.get("id"))
        or _string(raw.get("toolCallId"))
        or _string(raw.get("tool_call_id"))
        or f"pact-tool-{index}"
    )
    status = _string(raw.get("status"))
    if status not in {"running", "done", "error"}:
        status = "done"
    return {
        "kind": "tool_call",
        "id": tool_id,
        "name": name,
        "params": _dict(raw.get("params")) or _dict(raw.get("parameters")),
        "status": status,
        "result": raw.get("result"),
        "error": _string(raw.get("error")),
        "durationMs": raw.get("durationMs") or raw.get("duration_ms"),
        "timestamp": timestamp,
        "startedAtMs": raw.get("startedAtMs") or raw.get("started_at_ms") or timestamp,
        "endedAtMs": raw.get("endedAtMs") or raw.get("ended_at_ms"),
        "anchorMessageId": _string(raw.get("anchorMessageId"))
        or _string(raw.get("anchor_message_id")),
        "anchorMessageCount": (
            raw.get("anchorMessageCount")
            if raw.get("anchorMessageCount") is not None
            else raw.get("anchor_message_count")
        ),
        "sequence": raw.get("sequence"),
        "eventClass": _string(raw.get("eventClass")) or _string(raw.get("event_class")),
        "signature": _string(raw.get("signature")),
        "toolCallId": _string(raw.get("toolCallId")) or _string(raw.get("tool_call_id")),
        "sessionId": _string(raw.get("sessionId")) or _string(raw.get("session_id")) or session_id,
        "taskId": _string(raw.get("taskId")) or _string(raw.get("task_id")),
        "turnId": _string(raw.get("turnId")) or _string(raw.get("turn_id")),
        "rowSource": _string(raw.get("rowSource")) or _string(raw.get("row_source")) or "pact",
        "startEventId": _string(raw.get("startEventId")) or _string(raw.get("start_event_id")),
        "endEventId": _string(raw.get("endEventId")) or _string(raw.get("end_event_id")),
    }


def _role_from_kind(kind: Any) -> str:
    return "user" if kind == "user_message" else "assistant"


def _auxiliary_from_event(
    event: Any,
    *,
    payload: dict[str, Any],
) -> dict[str, Any] | None:
    auxiliary_kind = _string(payload.get("auxiliary_kind")) or "overseer"
    phase = _string(payload.get("phase")) or "event"
    trigger_id = _string(payload.get("trigger_id"))
    run_id = _string(payload.get("run_id"))
    result = _dict(payload.get("result"))
    timestamp = _event_timestamp(event)
    aux_id = f"aux-{auxiliary_kind}-{run_id or trigger_id or _event_value(event, 'event_id') or _event_seq(event)}"
    return {
        "id": aux_id,
        "kind": "auxiliary",
        "auxKind": auxiliary_kind,
        "name": _auxiliary_label(auxiliary_kind),
        "phase": phase,
        "status": _auxiliary_status(phase),
        "summary": _auxiliary_summary(phase, result, payload),
        "reason": _string(payload.get("reason")),
        "detail": _auxiliary_detail(payload, result),
        "result": result or None,
        "error": _string(payload.get("error")),
        "timestamp": timestamp,
        "runId": run_id,
        "triggerId": trigger_id,
        "branchSessionId": (
            _string(payload.get("auxiliary_session_id"))
            or _string(payload.get("auxiliary_branch_id"))
            or _string(result.get("auxiliary_session_id"))
            or _string(result.get("auxiliary_branch_id"))
        ),
        "targetBranchId": (
            _string(payload.get("target_branch_id"))
            or _string(payload.get("branch_id"))
            or _string(result.get("target_branch_id"))
        ),
        "eventCount": len(payload.get("event_ids")) if isinstance(payload.get("event_ids"), list) else None,
    }


def _auxiliary_label(auxiliary_kind: str) -> str:
    if auxiliary_kind == "overseer":
        return "Overseer"
    return auxiliary_kind.replace("_", " ").title()


def _auxiliary_status(phase: str) -> str:
    if phase == "start":
        return "running"
    if phase == "skip":
        return "skipped"
    if phase == "error":
        return "error"
    return "done"


def _auxiliary_summary(
    phase: str,
    result: dict[str, Any],
    payload: dict[str, Any],
) -> str:
    if phase == "start":
        return "Loaded the worker context and started watching this turn."
    if phase == "skip":
        return _string(payload.get("reason")) or "Checked the worker context and stayed quiet."
    if phase == "error":
        return _string(payload.get("error")) or "Auxiliary failed while inspecting the turn."
    interventions = _maybe_int(result.get("applied_interventions")) or 0
    if bool(result.get("blocked")):
        return "Blocked the worker after inspecting its context."
    if interventions > 0:
        suffix = "" if interventions == 1 else "s"
        return f"Applied {interventions} intervention{suffix} to the worker context."
    return "Reviewed the worker context and let the turn continue."


def _auxiliary_detail(payload: dict[str, Any], result: dict[str, Any]) -> str | None:
    pieces = [_string(payload.get("kind")) or "wake"]
    hop = _maybe_int(payload.get("hop"))
    tool_count = _maybe_int(payload.get("tool_count"))
    duration = _maybe_int(payload.get("duration_ms"))
    cleared_tools = _maybe_int(result.get("cleared_tool_calls")) or 0
    cleared_notifications = _maybe_int(result.get("cleared_notifications")) or 0
    if hop is not None:
        pieces.append(f"hop {hop}")
    if tool_count is not None:
        pieces.append(f"{tool_count} tools")
    if cleared_tools:
        pieces.append(f"{cleared_tools} tools cleared")
    if cleared_notifications:
        pieces.append(f"{cleared_notifications} notes cleared")
    if duration is not None:
        pieces.append(f"{duration}ms")
    return " · ".join(pieces) if pieces else None


def _tool_key(event: Any, payload: dict[str, Any], name: str) -> str:
    return "\0".join(
        [
            _string(_event_value(event, "session_id")) or "",
            _string(_event_value(event, "turn_id")) or "",
            name,
            _string(payload.get("tool_call_id"))
            or _string(payload.get("signature"))
            or str(payload.get("sequence") or _event_seq(event)),
        ]
    )


def _tool_id(event: Any, payload: dict[str, Any], name: str) -> str:
    return (
        _string(payload.get("tool_call_id"))
        or _string(payload.get("signature"))
        or f"{name}:{_event_value(event, 'event_id') or _event_seq(event)}"
    )


def _event_payload(event: Any) -> dict[str, Any]:
    payload = _event_value(event, "payload")
    return payload if isinstance(payload, dict) else {}


def _event_seq(event: Any) -> int:
    return _maybe_int(_event_value(event, "seq")) or 0


def _event_timestamp(event: Any) -> int:
    return _maybe_int(_event_value(event, "timestamp_ms")) or 0


def _event_value(event: Any, key: str) -> Any:
    if isinstance(event, dict):
        return event.get(key)
    return getattr(event, key, None)


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _string(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _maybe_int(value: Any) -> int | None:
    try:
        if value is None:
            return None
        return int(value)
    except Exception:
        return None


def _iso_to_ms(value: Any) -> int | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        from datetime import datetime

        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return None
