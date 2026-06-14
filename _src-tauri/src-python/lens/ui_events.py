"""Normalize backend activity into UI-safe session events."""

from __future__ import annotations

import time
import uuid
from typing import Any

import lens.protocol as protocol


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


def assistant_chunks_event(
    session_id: str,
    chunks: list[dict[str, Any]],
    *,
    turn_id: str | None = None,
    cycle_id: str | None = None,
) -> dict[str, Any]:
    """A batch of typed StreamChunk views in their wire shape.

    Chunk fields ARE the schema (streamchunk-cutover directive):
    component_id / delta / channel ("text"|"reasoning"|"tool_args"|"done") /
    done (+ tool fields when present). No renames between here and React.
    """
    return make_ui_event(
        session_id=session_id,
        kind=protocol.ASSISTANT_DELTA,
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload={"chunks": chunks},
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
        kind = protocol.TOOL_START
    elif phase == "end":
        kind = protocol.TOOL_END
    elif phase == "error":
        kind = protocol.TOOL_ERROR
    else:
        kind = protocol.TOOL_EVENT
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
        kind=protocol.ASSISTANT_MESSAGE,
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
        kind=protocol.USER_MESSAGE,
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
        kind=protocol.SNAPSHOT,
        turn_id=turn_id,
        cycle_id=cycle_id,
        payload={"snapshot": snapshot},
    )
