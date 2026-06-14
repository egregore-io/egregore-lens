"""Event-store and UI-cache helpers for the sessions domain.

Pure functions: no agent, no session_manager, no runtime_registry.
The service delegates here; the store instances are passed in.
"""

from __future__ import annotations

import logging
from typing import Any, TYPE_CHECKING

from lens.appspace import SESSIONS_ROOT
from lens.context_artifact_reader import (
    lens_ui_projection_from_artifacts,
    pact_stream_from_artifacts,
)
from lens.protocol import CHAT_TIMELINE_EVENT_KINDS
from lens.schemas import (
    AppendSessionEventArgs,
    GetSessionUiHydrationArgs,
    ListSessionEventsArgs,
    ListSessionToolTimelineEventsArgs,
    ReplaceUiRowsArgs,
    SessionEventsResult,
    SessionUiHydrationResult,
    SessionScopedArgs,
    UpsertSessionUiStateArgs,
    UpsertSurfaceStateArgs,
    UpsertUiRowArgs,
)
from lens.stores.event_store import SessionEventStore
from lens.stores.ui_cache import SessionUiCache

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def append_session_event(
    store: SessionEventStore,
    body: AppendSessionEventArgs,
) -> dict[str, Any]:
    stored = store.append(
        session_id=body.session_id,
        kind=body.kind,
        payload=body.payload,
        event_id=body.event_id,
        turn_id=body.turn_id,
        cycle_id=body.cycle_id,
        timestamp_ms=body.timestamp_ms,
    )
    return stored.to_dict()


def list_session_events(
    store: SessionEventStore,
    body: ListSessionEventsArgs,
) -> SessionEventsResult:
    events = store.list_after(
        body.session_id,
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


def list_session_tool_timeline_events(
    store: SessionEventStore,
    body: ListSessionToolTimelineEventsArgs,
) -> SessionEventsResult:
    events = store.list_kinds_after(
        body.session_id,
        list(CHAT_TIMELINE_EVENT_KINDS),
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


def upsert_session_ui_state(
    cache: SessionUiCache,
    body: UpsertSessionUiStateArgs,
) -> dict[str, Any]:
    return cache.upsert_state(
        body.session_id,
        active_surface=body.active_surface,
        maximized_surface=body.maximized_surface,
        layout=body.layout,
        counters=body.counters,
        selection=body.selection,
        payload=body.payload,
    )


def upsert_session_surface_state(
    cache: SessionUiCache,
    body: UpsertSurfaceStateArgs,
) -> dict[str, Any]:
    return cache.upsert_surface_state(
        body.session_id,
        body.surface,
        state=body.state,
        viewport=body.viewport,
    )


def upsert_session_ui_row(
    cache: SessionUiCache,
    body: UpsertUiRowArgs,
) -> dict[str, Any]:
    # PACT stream is the row source of truth; this is a no-op passthrough.
    return {
        "row_id": body.row_id,
        "session_id": body.session_id,
        "surface": body.surface,
        "seq": body.seq,
        "kind": body.kind,
        "payload": body.payload,
        "event_start_id": body.event_start_id,
        "event_end_id": body.event_end_id,
        "created_at_ms": 0,
        "updated_at_ms": 0,
        "ignored": True,
        "reason": "Pact stream is the row source of truth",
    }


def replace_session_ui_rows(
    cache: SessionUiCache,
    body: ReplaceUiRowsArgs,
) -> dict[str, Any]:
    return {"rows": []}


def get_session_ui_hydration(
    cache: SessionUiCache,
    body: GetSessionUiHydrationArgs,
) -> SessionUiHydrationResult:
    surfaces: dict[str, dict[str, Any]] = {}
    rows: dict[str, list[dict[str, Any]]] = {}
    for window in body.windows:
        surface_state = cache.get_surface_state(
            body.session_id,
            window.surface,
        )
        viewport = (
            surface_state.get("viewport", {})
            if isinstance(surface_state, dict)
            else {}
        )
        anchor_row_id = (
            window.anchor_row_id
            or viewport.get("anchorRowId")
            or viewport.get("anchor_row_id")
        )
        anchor_seq = (
            window.anchor_seq
            if window.anchor_seq is not None
            else viewport.get("anchorSeq")
            or viewport.get("anchor_seq")
        )
        stick_to_end = bool(
            window.stick_to_end
            or viewport.get("stickToEnd")
            or viewport.get("stick_to_end")
        )
        if surface_state is not None:
            surfaces[window.surface] = surface_state
        if window.surface == "chat":
            logger.info(
                "[session-ui] streaming canonical chat rows from PACT for %s",
                body.session_id,
            )
            stream = pact_stream_from_artifacts(
                body.session_id,
                sessions_root=SESSIONS_ROOT,
                mode="activity_surface",
                anchor_row_id=anchor_row_id if isinstance(anchor_row_id, str) else None,
                anchor_seq=int(anchor_seq) if anchor_seq is not None else None,
                direction="before" if stick_to_end else "around",
                limit=max(int(window.before or 80), int(window.after or 80), 80),
            )
            stream_rows = stream.get("rows") if isinstance(stream, dict) else []
            rows[window.surface] = [
                row for row in stream_rows if isinstance(row, dict)
            ] if isinstance(stream_rows, list) else []
            continue
        surface_rows = [
            row.to_dict()
            for row in cache.row_window(
                body.session_id,
                window.surface,
                anchor_row_id=anchor_row_id if isinstance(anchor_row_id, str) else None,
                anchor_seq=int(anchor_seq) if anchor_seq is not None else None,
                stick_to_end=stick_to_end,
                before=window.before,
                after=window.after,
            )
        ]
        rows[window.surface] = surface_rows
    state = cache.get_state(body.session_id)
    return SessionUiHydrationResult(
        state=state,
        surfaces=surfaces,
        rows=rows,
    )


def get_messages(
    current_session_id: str | None,
    body: SessionScopedArgs,
) -> list[dict[str, Any]]:
    """Return the session's chat rows projected from PACT artifacts.

    Reads the same ``lens_ui_projection_from_artifacts`` envelope that
    ``get_lens_ui_projection`` uses (the canonical on-disk message thread) —
    fully portable, no live agent. The live agent-backed variant (reading the
    in-memory ProviderThread for a hot session) lands with the egregore seam.
    """
    session_id = body.session_id or current_session_id
    if not session_id:
        return []
    projection = lens_ui_projection_from_artifacts(str(session_id), sessions_root=SESSIONS_ROOT)
    rows = projection.get("chat_rows")
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def latest_replayable_user_turn(
    store: SessionEventStore,
    session_id: str,
) -> tuple[str, str] | None:
    """Return ``(turn_id, content)`` of the newest user turn that never produced
    an assistant message — the turn the Play button should continue.

    Derived from the durable UI event stream (not chat rows): the Play button
    continues the actual session lane, not whatever the current projection shows.
    Returns ``None`` when every user turn already has an assistant reply.
    """
    events = store.list_after(str(session_id), after_seq=0, limit=20000)
    if not events:
        return None

    turn_order: list[str] = []
    turns: dict[str, dict[str, Any]] = {}
    for event in events:
        turn_id = event.turn_id or event.event_id
        if turn_id not in turns:
            turns[turn_id] = {"user_content": None, "has_assistant": False}
            turn_order.append(turn_id)
        record = turns[turn_id]
        if event.kind == "user_message":
            message = event.payload.get("message") if isinstance(event.payload, dict) else None
            if isinstance(message, dict):
                content = message.get("content")
                if isinstance(content, str) and content.strip():
                    record["user_content"] = content
        elif event.kind == "assistant_message":
            record["has_assistant"] = True

    for turn_id in reversed(turn_order):
        record = turns[turn_id]
        content = record.get("user_content")
        if isinstance(content, str) and content.strip() and not record.get("has_assistant"):
            return turn_id, content
    return None
