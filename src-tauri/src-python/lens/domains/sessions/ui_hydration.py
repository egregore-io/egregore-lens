"""Event-store and UI-cache helpers for the sessions domain.

Pure functions: no agent, no session_manager, no runtime_registry.
The service delegates here; the store instances are passed in.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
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
    runtime = getattr(lens_agent, "runtime", {})
    scaffolds = runtime.get("scaffolds", []) if isinstance(runtime, dict) else []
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
    return SessionToolsResult(session_id=str(session_id), tools=tools)


def _normalise_auxiliary_kind(value: Any) -> str:
    # Overseers are do-not-port — no overseer-kind classification here.
    raw = str(value or "").strip()
    return raw.lower() if raw else "auxiliary"


def _peer_pact_path(peer_dir: Path) -> Path | None:
    """The peer session's canonical pact file (new ``session.pact``; legacy ``current.pact``)."""
    for name in ("session.pact", "current.pact"):
        candidate = peer_dir / "pact" / name
        if candidate.exists():
            return candidate
    return None


def _resolve_auxiliary_peer_session_dir(
    lens_session_id: str,
    meta: dict[str, Any],
) -> Path | None:
    """Find the egregore-owned peer session behind a Lens auxiliary inspection row.

    Walks the auxiliary meta the same way the OLD bridge did: explicit peer ids in
    ``fork_ref``/meta first, then a glob over the egregore sessions root by parent +
    auxiliary kind, then the row's own id. Returns the most-recently-written match.
    """
    from lens.appspace import EGREGORE_SESSIONS_ROOT

    fork_ref = meta.get("fork_ref") if isinstance(meta.get("fork_ref"), dict) else {}
    candidates: list[Path] = []
    for key in ("peer_session_id", "peer_branch_id", "branch_session_id"):
        raw = fork_ref.get(key) or meta.get(key)
        if isinstance(raw, str) and raw.strip():
            candidates.append(EGREGORE_SESSIONS_ROOT / raw.strip())

    parent = (
        str(meta.get("target_branch_id") or "")
        or str(meta.get("parent_id") or "")
        or str(meta.get("parent_branch_id") or "")
    )
    auxiliary_kind = _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
    if parent and EGREGORE_SESSIONS_ROOT.exists():
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}*{auxiliary_kind}*peer-*"))
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}*peer-*"))

    # A cold row might already share the id of its egregore peer session.
    candidates.append(EGREGORE_SESSIONS_ROOT / lens_session_id)

    seen: set[str] = set()
    existing: list[tuple[float, Path]] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        if not candidate.is_dir():
            continue
        pact_path = _peer_pact_path(candidate)
        if pact_path is None:
            continue
        try:
            mtime = pact_path.stat().st_mtime
        except OSError:
            mtime = 0.0
        existing.append((mtime, candidate))
    if not existing:
        return None
    existing.sort(key=lambda item: item[0], reverse=True)
    return existing[0][1]


def auxiliary_branch_transcript(
    session_id: str | None,
) -> dict[str, Any]:
    """Return the egregore-owned peer-branch transcript for a Lens auxiliary row.

    Resolves the auxiliary's egregore peer session (``_resolve_auxiliary_peer_session_dir``)
    and projects its messages + tool calls straight from the peer pact via the new
    artifact reader (``_read_pact_artifact`` + ``_messages_from_pact`` /
    ``tool_calls_from_pact``) — the same canonical on-disk source ``get_messages``
    uses for chat. No live agent. The peer branch is the auxiliary's own transcript,
    so its tool calls are first-class rows (``row_source="auxiliary_pact"``).
    """
    empty: dict[str, Any] = {
        "episode": 0,
        "scaffolds": [],
        "history": [],
        "active": None,
        "messages": [],
        "tool_calls": [],
    }
    if not session_id:
        return empty

    from lens.context_artifact_reader.pact_projection import _read_pact_artifact
    from lens.context_artifact_reader import _messages_from_pact, tool_calls_from_pact

    session_dir = SESSIONS_ROOT / str(session_id)
    meta = _read_session_meta_safe(session_dir)
    peer_dir = _resolve_auxiliary_peer_session_dir(str(session_id), meta)
    warnings: list[str] = []
    messages: list[dict[str, Any]] = []
    tool_calls: list[dict[str, Any]] = []
    peer_meta: dict[str, Any] = {}
    if peer_dir is None:
        warnings.append("No egregore peer PACT branch was found for this auxiliary row.")
    else:
        peer_meta = _read_session_meta_safe(peer_dir)
        pact_path = _peer_pact_path(peer_dir)
        try:
            pact_tree = _read_pact_artifact(pact_path) if pact_path is not None else None
            if isinstance(pact_tree, dict):
                messages = _messages_from_pact(pact_tree)
                tool_calls = tool_calls_from_pact(pact_tree, row_source="auxiliary_pact")
        except Exception:
            logger.exception("[aux-branch] failed to read peer PACT branch: %s", pact_path)
            warnings.append(f"Failed to read peer PACT branch: {pact_path}")

    return {
        "episode": int(peer_meta.get("current_turn_index") or meta.get("current_cycle") or 0),
        "scaffolds": [],
        "history": [],
        "active": None,
        "provider": meta.get("provider") or peer_meta.get("provider"),
        "messages": messages,
        "tool_calls": tool_calls,
        "context_debug": {
            "source": "auxiliary_branch",
            "lens_session_id": str(session_id),
            "peer_session_id": peer_dir.name if peer_dir is not None else None,
            "peer_session_dir": str(peer_dir) if peer_dir is not None else None,
            "target_branch_id": meta.get("target_branch_id") or meta.get("parent_id"),
            "auxiliary_kind": _normalise_auxiliary_kind(meta.get("auxiliary_kind")),
            "warnings": warnings,
        },
    }


def _read_session_meta_safe(session_dir: Path) -> dict[str, Any]:
    meta_path = session_dir / "meta.json"
    if not meta_path.exists():
        return {}
    try:
        loaded = json.loads(meta_path.read_text())
        return loaded if isinstance(loaded, dict) else {}
    except Exception:
        logger.debug("[aux-branch] unreadable meta at %s", meta_path, exc_info=True)
        return {}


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
