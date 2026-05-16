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


def has_tool_rows(rows: list[dict[str, Any]]) -> bool:
    return any(row.get("kind") == "tool_call" for row in rows)


def has_message_rows(rows: list[dict[str, Any]]) -> bool:
    return any(row.get("kind") == "message" for row in rows)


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


def _role_from_kind(kind: Any) -> str:
    return "user" if kind == "user_message" else "assistant"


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
