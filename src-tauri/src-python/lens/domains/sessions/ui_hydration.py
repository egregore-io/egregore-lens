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
    SessionToolInfo,
    SessionToolsResult,
    SessionUiHydrationResult,
    SystemControlBlock,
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


def list_session_tools(
    session_id: str | None,
) -> SessionToolsResult:
    """Project every tool the model can call right now.

    Consumes the **live** agent's egregore tool registry when a runtime is up
    (``LensAgent._agent.tool_registry.tools`` — the same registry egregore hands
    the provider), attributing each tool to the scaffold that emitted it; anything
    no scaffold claims is the agent's ``core`` surface. With no live runtime there
    is no cold tool projection (the timeline event store records *invocations*, not
    the declarable surface), so we return an empty list rather than re-deriving it.
    """
    if not session_id:
        raise RuntimeError("list_session_tools requires a session_id")

    from lens.runtime.egregore_adapter import runtime_registry

    lens_agent = runtime_registry.agent_for(session_id)
    if lens_agent is None:
        # TODO(tail): no live runtime → no declarable tool surface to read. A cold
        # projection would need a tool-manifest artifact the new tree doesn't emit
        # yet; the timeline event store holds invocations, not the registry.
        return SessionToolsResult(session_id=str(session_id), tools=[])

    inner = getattr(lens_agent, "_agent", None)
    tool_registry = getattr(inner, "tool_registry", None)
    declarations = (
        list(getattr(tool_registry, "tools", {}).values())
        if tool_registry is not None
        else []
    )

    # Attribute each tool to the scaffold that generated it. egregore exposes the
    # live scaffolds on the LensAgent runtime dict; each scaffold's ``get_tools``
    # enumerates the names it owns.
    sources: dict[str, str] = {}
    system_control: SystemControlBlock | None = None
    runtime = getattr(lens_agent, "runtime", {})
    scaffolds = runtime.get("scaffolds", []) if isinstance(runtime, dict) else []
    # egregore APPENDS the SystemControlScaffold to the agent's own scaffold
    # list at construction (system_control_binding) — it never appears in the
    # lens-mounted runtime["scaffolds"], so scan the agent's declared list too.
    agent_scaffolds = list(getattr(inner, "_declared_scaffolds", None) or [])
    for scaffold in list(scaffolds) + agent_scaffolds:
        key = str(getattr(scaffold, "type", type(scaffold).__name__))
        if key == "system_control" and system_control is None:
            system_control = _system_control_block(scaffold)
    for scaffold in scaffolds:
        key = str(getattr(scaffold, "type", type(scaffold).__name__))
        get_tools = getattr(scaffold, "get_tools", None)
        if not callable(get_tools):
            continue
        try:
            for tool in get_tools():
                sources.setdefault(str(getattr(tool, "name", "")), key)
        except Exception:
            logger.debug("tool enumeration failed for scaffold %s", key, exc_info=True)

    tools = [
        SessionToolInfo(
            name=str(getattr(declaration, "name", "")),
            description=str(getattr(declaration, "description", "") or ""),
            source=sources.get(str(getattr(declaration, "name", "")), "core"),
        )
        for declaration in declarations
    ]
    tools.sort(key=lambda tool: (tool.source != "core", tool.source, tool.name))
    return SessionToolsResult(
        session_id=str(session_id), tools=tools, system_control=system_control
    )


def _system_control_block(scaffold: Any) -> SystemControlBlock | None:
    """Project a live SystemControlScaffold: mounted op names (the grant) plus
    granted-by-reference lanes (wake-granted `_mounted_ops`). None on read
    failure — the fold hides rather than rendering fiction."""
    try:
        get_ops = getattr(scaffold, "get_agent_operations", None)
        ops = sorted(str(name) for name in (get_ops() or {})) if callable(get_ops) else []
        mounted = getattr(scaffold, "_mounted_ops", None)
        # granted = the by-REFERENCE extras (paging, rewind, …); ops already
        # on the surface are not re-listed as grants.
        granted = (
            sorted(str(name) for name in mounted if str(name) not in set(ops))
            if isinstance(mounted, dict)
            else []
        )
        return SystemControlBlock(ops=ops, granted=granted)
    except Exception:
        logger.debug("system_control block projection failed", exc_info=True)
        return None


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


# ---------------------------------------------------------------------------
# Tool-UI developer debug dump
# ---------------------------------------------------------------------------

def tool_ui_debug_dump(
    store: SessionEventStore,
    session_id: str | None,
):
    """Developer debug dump of a session's tool-UI state.

    Joins three views the tool surface is built from, all consumed (not
    re-derived):

    * ``events`` — the durable tool-timeline events (the same
      ``CHAT_TIMELINE_EVENT_KINDS`` stream ``list_session_tool_timeline_events``
      reads): the recorded tool *invocations*.
    * ``projected_rows`` — the live agent's declarable tool surface
      (``list_session_tools`` → the egregore tool registry, attributed to its
      scaffold). Empty when no runtime is up (no cold declarable surface exists).
    * ``duplicate_groups`` — tool names that resolve to more than one source in
      the projection (a name claimed by several scaffolds, or scaffold + core):
      the dedupe collisions the UI has to reconcile.
    """
    from lens.schemas import ToolUiDebugDumpResult

    sid = str(session_id or "")
    if not sid:
        return ToolUiDebugDumpResult(
            session_id="",
            events=[],
            projected_rows=[],
            duplicate_groups=[],
        )

    timeline_events = store.list_kinds_after(
        sid,
        list(CHAT_TIMELINE_EVENT_KINDS),
        after_seq=0,
        limit=20000,
    )
    events = [event.to_dict() for event in timeline_events]

    try:
        projection = list_session_tools(sid)
        tools = list(projection.tools)
    except Exception:
        logger.debug("[tool-ui-debug] tool projection unavailable for %s", sid, exc_info=True)
        tools = []
    projected_rows = [
        {"name": tool.name, "description": tool.description, "source": tool.source}
        for tool in tools
    ]

    sources_by_name: dict[str, list[str]] = {}
    for tool in tools:
        sources_by_name.setdefault(tool.name, []).append(tool.source)
    duplicate_groups = [
        {"name": name, "sources": sorted(set(sources)), "count": len(sources)}
        for name, sources in sources_by_name.items()
        if len(sources) > 1
    ]

    return ToolUiDebugDumpResult(
        session_id=sid,
        events=events,
        projected_rows=projected_rows,
        duplicate_groups=duplicate_groups,
    )
