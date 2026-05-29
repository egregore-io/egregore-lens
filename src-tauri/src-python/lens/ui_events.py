"""Normalize backend activity into UI-safe session events."""

from __future__ import annotations

import time
import uuid
from typing import Any


def now_ms() -> int:
    return int(time.time() * 1000)


def make_ui_event(
    *,
    session_id: str,
    kind: str,
    payload: dict[str, Any] | None = None,
    turn_id: str | None = None,
    cycle_id: str | None = None,
    event_id: str | None = None,
    timestamp_ms: int | None = None,
) -> dict[str, Any]:
    return {
        "event_id": event_id or uuid.uuid4().hex,
        "session_id": session_id,
        "kind": kind,
        "turn_id": turn_id,
        "cycle_id": cycle_id,
        "timestamp_ms": timestamp_ms or now_ms(),
        "payload": payload or {},
    }


def token_event(
    session_id: str,
    delta: str,
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
    channel: str | None = None,
    visibility: str | None = None,
    display_ref: str | None = None,
    pending_ref: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"delta": delta}
    if channel:
        payload["channel"] = channel
    if visibility:
        payload["visibility"] = visibility
    if display_ref:
        payload["display_ref"] = display_ref
    if pending_ref:
        payload["pending_ref"] = pending_ref
    return make_ui_event(
        session_id=session_id,
        kind="assistant_delta",
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload=payload,
    )


def response_segment_event(
    session_id: str,
    text: str,
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
    response_id: str | None = None,
    segment_id: str | None = None,
    segment_index: int | None = None,
    role: str | None = "assistant",
    channel: str | None = "content",
    visibility: str | None = None,
    sequence: int | None = None,
    display_ref: str | None = None,
    pending_ref: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "text": text,
        "role": role or "assistant",
        "channel": channel or "content",
    }
    if response_id:
        payload["response_id"] = response_id
    if segment_id:
        payload["segment_id"] = segment_id
    if segment_index is not None:
        payload["segment_index"] = segment_index
    if sequence is not None:
        payload["sequence"] = sequence
    if visibility:
        payload["visibility"] = visibility
    if display_ref:
        payload["display_ref"] = display_ref
    if pending_ref:
        payload["pending_ref"] = pending_ref
    return make_ui_event(
        session_id=session_id,
        kind="response_segment",
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload=payload,
    )


def tool_event(
    session_id: str,
    raw: dict[str, Any],
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
) -> dict[str, Any]:
    phase = raw.get("phase")
    if phase == "start":
        kind = "tool_start"
    elif phase == "end":
        kind = "tool_end"
    elif phase == "error":
        kind = "tool_error"
    else:
        kind = "tool_event"
    return make_ui_event(
        session_id=session_id,
        kind=kind,
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload=dict(raw),
    )


def assistant_message_event(
    session_id: str,
    message: dict[str, Any],
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
) -> dict[str, Any]:
    return make_ui_event(
        session_id=session_id,
        kind="assistant_message",
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload={"message": message},
    )


def user_message_event(
    session_id: str,
    message: dict[str, Any],
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
) -> dict[str, Any]:
    return make_ui_event(
        session_id=session_id,
        kind="user_message",
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload={"message": message},
    )


def snapshot_event(
    session_id: str,
    snapshot: dict[str, Any],
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
) -> dict[str, Any]:
    return make_ui_event(
        session_id=session_id,
        kind="snapshot",
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload={"snapshot": snapshot},
    )
