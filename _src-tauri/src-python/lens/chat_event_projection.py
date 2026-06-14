"""Project canonical PACT chat artifacts into Lens UI rows.

The chat row cache is a disposable presentation index. Cold hydrate rebuilds
chat rows from resolver/PACT artifacts; live session events are no longer a
second reconstruction source for historical chat.
"""

from __future__ import annotations

from typing import Any


CHAT_SURFACE = "chat"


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
