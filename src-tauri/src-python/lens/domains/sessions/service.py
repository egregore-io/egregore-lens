"""Sessions domain service.

Owns the `sessions.*` command namespace. Thin command methods delegate to
`ui_hydration` (event-store / UI-cache operations) and `session_admin`
(filesystem metadata and PACT projections).

Agent-lifecycle commands (init_agent, send_message, continue_session,
stop_send, inject_message, respond_control, rewind_session, save_session,
load_session, generate_session_title) consume the egregore seam via the
``egregore_adapter`` runtime registry. ``inject_message`` is the Lens wire
command for native queue/steer: ``priority=now`` imposes at the next yield
boundary, while ``priority=later`` dispatches after the active tool chain.
``rewind_session`` orchestrates the lens-side fork identity and drives
egregore's ``RuntimeSession.rewind`` for the
hard fork-at-revision; it refuses (rather than no-op'ing) when no live runtime
is up for the session.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.appspace import CACHE_ROOT
from lens.bridge_events import emit_change
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    AppendSessionEventArgs,
    ArchiveSessionArgs,
    ContinueSessionArgs,
    DeleteSessionArgs,
    AppliedFileRestoreResult,
    ApplyFileRestoreArgs,
    FileVersionReadResult,
    FileVersionsResult,
    GenerateSessionTitleArgs,
    GetSessionUiHydrationArgs,
    InitArgs,
    InitResult,
    InjectMessageArgs,
    InjectMessageResult,
    LensProjectionWindowArgs,
    ListSessionEventsArgs,
    ListFileVersionsArgs,
    ListSessionArtifactsArgs,
    ListSessionToolTimelineEventsArgs,
    NavigationArgs,
    PactStreamArgs,
    PrepareFileRestoreArgs,
    PreparedFileRestoreResult,
    RenameSessionArgs,
    ReadFileVersionArgs,
    ReplaceUiRowsArgs,
    ReserveBranchSessionArgs,
    OpenControlsResult,
    RespondControlArgs,
    RewindSessionArgs,
    RewindSessionResult,
    AguiHistoryResult,
    GetAguiHistoryArgs,
    SendArgs,
    SendStartResult,
    SessionArtifactsResult,
    SessionToolsResult,
    StopSendArgs,
    StopSendResult,
    LoadSessionArgs,
    SaveSessionArgs,
    SaveSessionResult,
    SessionDetailsArgs,
    SessionDetailsResult,
    SessionEventsResult,
    SessionListResult,
    SessionMeta,
    SessionScopedArgs,
    SessionUiHydrationResult,
    ToolUiDebugDumpArgs,
    ToolUiDebugDumpResult,
    UpsertSessionUiStateArgs,
    UpsertSurfaceStateArgs,
    UpsertUiRowArgs,
)
from lens.stores.event_store import SessionEventStore
from lens.stores.ui_cache import SessionUiCache

from lens.domains.sessions import file_versions, ui_hydration, session_admin

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

class SendNotAdmittedError(RuntimeError):
    """a send/inject refused BEFORE admission: no turn, nothing queued.

    The one machine-readable proof that a user message was not admitted. The
    Electron bridge maps this exception TYPE (never its text) to the error
    code ``lens_error_code`` on the response for the exact request, and the
    renderer offers Retry only on that code. Any other failure (a lost reply,
    an error after admission, any text) is delivery-unknown.
    """

    lens_error_code = "not_admitted"


def _format_attachment_size(byte_count: int | None) -> str | None:
    if byte_count is None or byte_count <= 0:
        return None
    if byte_count >= 1024 * 1024:
        mb = byte_count / (1024 * 1024)
        return f"{round(mb)} MB" if mb >= 10 else f"{mb:.1f}".rstrip("0").rstrip(".") + " MB"
    if byte_count >= 1024:
        return f"{max(1, round(byte_count / 1024))} KB"
    return f"{byte_count} B"


def _turn_content_from_send_args(body: SendArgs, session_id: str | None) -> Any:
    """Return the runtime turn content, preserving PACT-native media parts and file refs."""
    if not body.attachments:
        return body.content

    has_images = any((att.media_kind or "image").lower() == "image" for att in body.attachments)
    if has_images and not session_id:
        raise RuntimeError("image attachments require a bound session_id")

    ImageContent = None
    if has_images:
        from egregore.media import ImageContent as _ImageContent

        ImageContent = _ImageContent

    parts: list[Any] = [body.content] if body.content else []
    for attachment in body.attachments:
        media_kind = (attachment.media_kind or "image").lower()
        if media_kind == "image":
            assert ImageContent is not None
            parts.append(
                ImageContent.from_file(
                    attachment.path,
                    session_id=str(session_id),
                    store=True,
                    mime_type=attachment.mime_type,
                    label=attachment.label,
                )
            )
            continue
        if media_kind == "file":
            label = (attachment.label or "").strip() or Path(attachment.path).name or "file"
            meta_parts: list[str] = []
            if attachment.mime_type and attachment.mime_type.strip():
                meta_parts.append(attachment.mime_type.strip())
            size_label = _format_attachment_size(attachment.bytes)
            if size_label:
                meta_parts.append(size_label)
            meta_suffix = f" ({', '.join(meta_parts)})" if meta_parts else ""
            parts.append(f"Attached file: {label}{meta_suffix} at {attachment.path}")
            continue
        raise RuntimeError(f"unsupported attachment media_kind: {attachment.media_kind!r}")

    if len(parts) == 1 and isinstance(parts[0], str):
        return parts[0]
    if all(isinstance(part, str) for part in parts):
        return "\n\n".join(parts)
    return parts


class SessionsService(CommandService):
    name = "sessions"

    def __init__(
        self,
        event_store: SessionEventStore | None = None,
        ui_cache: SessionUiCache | None = None,
    ) -> None:
        self._event_store = event_store or SessionEventStore(
            CACHE_ROOT / "session-events.sqlite3"
        )
        self._ui_cache = ui_cache or SessionUiCache(
            CACHE_ROOT / "session-ui.sqlite3"
        )
        self._file_restore_candidates = file_versions.FileRestoreCandidateStore()

    def _current_session_id(self) -> str | None:
        return self.store.get("current_session_id")

    # ------------------------------------------------------------------
    # Turn lifecycle (egregore seam)
    # ------------------------------------------------------------------

    @register_command
    async def send_message(
        self,
        body: SendArgs,
        app_handle: "AppHandle",
    ) -> SendStartResult:
        """User → assistant turn over the AG-UI seam.

        Builds the agent from the active profile, spawns the turn as a task, and
        streams typed AG-UI events on the ``agui`` channel; returns a task_id now.

        TODO(6a): the TurnCoordinator — agent cache/reuse, mid-turn model/profile
        guard, draft-lane minting, autosave + title-gen, nav-epoch staleness. This
        drives a fresh agent per turn (pact-backed: history persists via the
        session_id rebind).  wire: sessions.send_message
        """
        import asyncio
        import uuid

        from lens.domains.sessions.agent_boot import ensure_session_agent
        from lens.runtime.egregore_adapter import bus_relay, runtime_registry
        from lens.runtime.egregore_adapter.agent_factory import _normalise_lens_send_mode
        # Consume egregore's bus (scaffold.state.changed / tool.task.* / control.*) and
        # forward it to the frontend as AG-UI STATE/CUSTOM events. Idempotent.
        session_id = body.session_id or self._current_session_id()
        task_id = uuid.uuid4().hex

        # everything up to create_task runs BEFORE admission: no turn
        # exists yet, so any failure here is a proven refusal.
        try:
            bus_relay.attach(app_handle)
            if runtime_registry.active_task(session_id) is not None:
                raise RuntimeError("a turn is already in flight for this session — stop it or wait")

            # Reuse the cached agent (pact-backed across turns); build it from the active
            # profile on first send. egregore persists the agent's config as session state.
            agent = ensure_session_agent(session_id, self.store)
            turn_content = _turn_content_from_send_args(body, session_id)

            from lens.runtime.egregore_adapter.stream_bridge import attach_agent_stream_bridge

            stream_bridge = attach_agent_stream_bridge(agent, session_id, app_handle)
            mode = _normalise_lens_send_mode(body.mode or "stream")
        except Exception as exc:
            raise SendNotAdmittedError(exc) from exc

        def _emit_turn_event(event: Any) -> None:
            return None

        async def _drive() -> None:
            try:
                await agent.turns.run(
                    turn_content,
                    _emit_turn_event,
                    thread_id=str(session_id or task_id),
                    run_id=task_id,
                    mode=mode,
                    session_id=session_id,
                    turn_id=task_id,
                    queue_priority=body.queue_priority or "normal",
                    queue_source=body.queue_source or "user",
                    queue_kind=body.queue_kind or "message",
                    replay_of_turn_id=body.replay_of_turn_id,
                )
            except Exception as exc:
                logger.exception("[sessions] send_message turn failed task=%s", task_id)
                try:
                    from lens.runtime.egregore_adapter.turns import friendly_turn_error_message

                    stream_bridge.emit_error(
                        agent_id=str(getattr(agent, "agent_id", session_id or task_id)),
                        lane_role="main",
                        turn_id=task_id,
                        message=friendly_turn_error_message(exc),
                    )
                except Exception:
                    logger.exception(
                        "[sessions] failed to emit fallback run error task=%s",
                        task_id,
                    )
            finally:
                if runtime_registry.active_task(session_id) is asyncio.current_task():
                    runtime_registry.clear_active_task(session_id)
                    emit_change(app_handle, "sessions_changed", {"id": session_id, "turn_changed": True})

        task = asyncio.create_task(_drive(), name=f"send:{task_id[:8]}")
        runtime_registry.set_active_task(session_id, task)
        emit_change(app_handle, "sessions_changed", {"id": session_id, "turn_changed": True})
        return SendStartResult(task_id=task_id)

    @register_command
    async def get_agui_history(
        self,
        body: GetAguiHistoryArgs,
        app_handle: "AppHandle",
    ) -> AguiHistoryResult:
        """Resumed session's pact history as AG-UI messages (MESSAGES_SNAPSHOT shape).

        The CopilotKit chat calls this on session open and setMessages() the result so
        past turns render before any new send. Reuses egregore's ``_history_snapshot``
        over the live/resumed agent — consume, don't re-derive.  wire: sessions.get_agui_history
        """
        from egregore.interfaces.agui.translate import _history_snapshot
        from lens.domains.sessions.agent_boot import ensure_session_agent
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            return AguiHistoryResult(session_id=session_id, messages=[])
        agent = ensure_session_agent(session_id, self.store)
        snapshot = _history_snapshot(agent._agent)
        messages = (
            [message.model_dump(by_alias=True) for message in snapshot.messages]
            if snapshot is not None
            else []
        )
        return AguiHistoryResult(session_id=session_id, messages=messages)

    @register_command
    async def stop_send(
        self,
        body: StopSendArgs,
        app_handle: "AppHandle",
    ) -> StopSendResult:
        """Cancel the in-flight turn for a session — abandon the turn entirely.

        Mid-turn steering ("send now"/"send when done") is ``inject_message``, not
        this.  wire: sessions.stop_send
        """
        from lens.runtime.egregore_adapter import runtime_registry
        session_id = body.session_id or self._current_session_id()
        task = runtime_registry.active_task(session_id)
        stopped = False
        task_name: str | None = None
        if task is not None:
            task_name = task.get_name()
            task.cancel()
            stopped = True
        runtime_registry.clear_active_task(session_id)
        if stopped:
            emit_change(app_handle, "sessions_changed", {"id": session_id, "turn_changed": True})
        return StopSendResult(stopped=stopped, task_id=task_name)

    @register_command
    async def continue_session(
        self,
        body: ContinueSessionArgs,
        app_handle: "AppHandle",
    ) -> SendStartResult:
        """Resume the latest user turn that never produced an assistant reply (Play).

        Finds the stalled turn from the durable event stream (D5: the session
        lane, not the projection) and replays it through ``send_message`` so the
        turn rides the normal AG-UI path — counters, tool events, autosave, and
        the active-task guard all apply.  wire: sessions.continue_session
        """
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            raise RuntimeError("continue_session requires a session_id")
        replayable = ui_hydration.latest_replayable_user_turn(self._event_store, str(session_id))
        if replayable is None:
            raise RuntimeError("no interrupted user turn to continue for this session")
        turn_id, content = replayable
        return await self.send_message(
            SendArgs(
                content=content,
                session_id=str(session_id),
                render_user_message=False,
                replay_of_turn_id=turn_id,
                queue_kind="continue",
                navigation_epoch=body.navigation_epoch,
                navigation_client_id=body.navigation_client_id,
            ),
            app_handle,
        )

    @register_command
    async def save_session(
        self,
        body: SaveSessionArgs,
        app_handle: "AppHandle",
    ) -> SaveSessionResult:
        """Flush egregore's RuntimeSession + persist lens session metadata.

        egregore owns the pact (write-through) + runtime-state stores, so saving is a
        flush + writing lens's own session→profile mapping (provider/scaffolds) + title —
        NOT re-persisting egregore state.  wire: sessions.save_session
        """
        import time

        from lens.appspace import SESSIONS_ROOT
        from lens.runtime.egregore_adapter import agent_factory, runtime_registry
        from lens.session_meta import SessionMetaStore
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            raise RuntimeError("save_session requires a session_id")
        agent_factory.flush_session(str(session_id))  # consume: egregore flushes scaffold/state

        session_dir = SESSIONS_ROOT / str(session_id)
        session_dir.mkdir(parents=True, exist_ok=True)
        now = int(time.time() * 1000)
        agent = runtime_registry.agent_for(session_id)

        def update_meta(meta: dict[str, Any]) -> None:
            if agent is not None:
                meta["provider"] = agent.provider
                meta["scaffolds"] = agent.scaffold_types
                meta["instructions"] = agent.runtime["instructions"]
                provider_counters = getattr(agent, "provider_request_counters", None)
                if callable(provider_counters):
                    meta.update(provider_counters())
                token_counters = getattr(agent, "token_usage_counters", None)
                if callable(token_counters):
                    meta.update(token_counters())
            meta.setdefault("created_at", now)
            if body.title is not None:
                meta["title"] = body.title
            meta.setdefault("title", "New session")

        store = SessionMetaStore(SESSIONS_ROOT)
        meta = store.update(
            str(session_id),
            mutate=update_meta,
            touch_updated_at=True,
            now_ms=now,
            create=True,
            malformed_as_empty=True,
            log_context="sessions.save_session",
        )
        if meta is None:
            raise RuntimeError(f"failed to save session meta: {session_id}")
        emit_change(app_handle, "sessions_changed", {"id": str(session_id)})
        return SaveSessionResult(
            session_id=str(session_id),
            meta=session_admin._meta_to_model(str(session_id), meta),
        )

    @register_command
    async def load_session(
        self,
        body: LoadSessionArgs,
        app_handle: "AppHandle",
    ) -> InitResult:
        """Resume a saved session: build the agent from its lens meta, let egregore reopen the pact.

        egregore's ``RuntimeSessions.get_or_create`` reopens the pact ``from_file`` + restores
        state; lens just rebuilds the agent (provider/scaffolds from its session meta) and binds it.
        wire: sessions.load_session
        """
        from lens.appspace import SESSIONS_ROOT
        from lens.domains.sessions.agent_boot import resume_session_agent
        from lens.runtime.egregore_adapter import runtime_registry
        from lens.session_meta import SessionMetaStore
        session_id = str(body.session_id)

        agent = runtime_registry.agent_for(session_id)
        if agent is None:
            if not SessionMetaStore(SESSIONS_ROOT).path(session_id).exists():
                raise RuntimeError(f"session not found: {session_id}")
            agent = resume_session_agent(session_id)
        self.store["current_session_id"] = session_id
        emit_change(app_handle, "sessions_changed", {"id": session_id, "loaded": True})

        return InitResult(
            agent_id=agent.agent_id,
            provider=agent.provider,
            scaffolds=agent.scaffold_types,
            snapshot={},
            session_id=session_id,
            running=False,
        )

    @register_command
    async def init_agent(
        self,
        body: InitArgs,
        app_handle: "AppHandle",
    ) -> InitResult:
        """Ensure the session's agent is live, returning its init state.

        Reuses a running agent; reopens an existing session from its **own** saved
        config; builds a brand-new/draft session from the active profile. egregore
        owns the config as session state — a settings change never rebuilds. The
        explicit ``provider``/``scaffolds`` args are accepted for compatibility, but
        the active profile / session meta is authoritative (the new-chat provider
        flow is reconciled in the 6b frontend).  wire: sessions.init_agent
        """
        from lens.domains.sessions.agent_boot import ensure_session_agent
        from lens.runtime.egregore_adapter import bus_relay, runtime_registry
        bus_relay.attach(app_handle)
        session_id = body.session_id or self._current_session_id()
        prev_session_id = self.store.get("current_session_id")
        had_agent = bool(session_id and runtime_registry.agent_for(session_id) is not None)
        if session_id:
            self.store["current_session_id"] = session_id
        agent = ensure_session_agent(session_id, self.store)
        if (session_id and session_id != prev_session_id) or not had_agent:
            emit_change(app_handle, "sessions_changed", {"id": session_id or "", "initialized": True})
        return InitResult(
            agent_id=agent.agent_id,
            provider=agent.provider,
            scaffolds=agent.scaffold_types,
            snapshot={},
            session_id=session_id,
            running=bool(session_id and runtime_registry.active_task(session_id) is not None),
        )

    @register_command
    async def inject_message(
        self,
        body: InjectMessageArgs,
        app_handle: "AppHandle",
    ) -> InjectMessageResult:
        """Queue or impose a runtime user message through egregore's runner spine.

        ``priority=now`` consumes ``RuntimeSession.impose``; ``priority=later``
        consumes ``RuntimeSession.dispatch``.  wire: sessions.inject_message
        """
        from lens.domains.sessions.agent_boot import ensure_session_agent
        from lens.runtime.egregore_adapter import agent_factory, runtime_registry
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            raise SendNotAdmittedError("inject_message requires a session_id")
        in_flight = runtime_registry.active_task(session_id) is not None
        priority = body.priority or "later"
        route = "impose" if priority == "now" else "dispatch"
        logger.info(
            "[sessions.inject_message] session_id=%s priority=%s route=%s in_flight=%s message_chars=%d",
            session_id,
            priority,
            route,
            in_flight,
            len(body.text or ""),
        )
        # before the runtime enqueue nothing is queued: a proven refusal.
        try:
            agent = ensure_session_agent(str(session_id), self.store)
            from lens.runtime.egregore_adapter.stream_bridge import attach_agent_stream_bridge

            attach_agent_stream_bridge(agent, str(session_id), app_handle)
        except Exception as exc:
            raise SendNotAdmittedError(exc) from exc
        # An exception from the enqueue itself is NOT proof either way.
        if not await agent_factory.enqueue_runtime_message(str(session_id), body.text, priority):
            raise SendNotAdmittedError("no live session to inject into")
        return InjectMessageResult(queued=True, in_flight=in_flight, priority=priority)

    @register_command
    async def respond_control(
        self,
        body: RespondControlArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Answer a system_control request on behalf of the user (consume egregore control; R2).

        wire: sessions.respond_control
        """
        from lens.runtime.egregore_adapter import control, runtime_registry
        agent = runtime_registry.agent_for(body.session_id or self._current_session_id())
        if agent is None:
            return {"ok": False, "success": False, "error": "no active agent for session"}
        return control.respond_control(
            agent, body.request_id, body.action, args=body.args, reason=body.reason
        )

    @register_command
    async def open_controls(self) -> OpenControlsResult:
        """The system_control requests that wait for an answer now, in every live session.

        Read by a window that missed facts on the controls lane.  wire: sessions.open_controls
        """
        from lens.runtime.egregore_adapter import control, runtime_registry
        return OpenControlsResult(requests=control.open_controls(runtime_registry.live_agents()))

    @register_command
    async def rewind_session(
        self,
        body: RewindSessionArgs,
        app_handle: "AppHandle",
    ) -> RewindSessionResult:
        """Rewind a session to a target message-turn, forking into a new branch.

        Lens orchestrates the fork-branch identity + meta (resolve target → reserve
        fork id → stamp parent_id/fork_ref); egregore's RuntimeSession owns the hard
        fork-at-revision. Refuses (rather than silently no-op'ing) when no live
        runtime is up for the session.  wire: sessions.rewind_session
        """
        from lens.runtime.egregore_adapter import runtime_registry
        parent_session_id = body.session_id or self._current_session_id()
        if parent_session_id and runtime_registry.active_task(parent_session_id) is not None:
            raise RuntimeError("cannot rewind a session while a turn is running")
        result = session_admin.rewind_session(
            body, self._ui_cache, self._current_session_id()
        )
        self.store["current_session_id"] = result.fork_session_id
        emit_change(app_handle, "sessions_changed", {
            "id": result.fork_session_id,
            "forked": True,
            "parent_session_id": result.parent_session_id,
        })
        if result.parent_session_id and result.parent_session_id != result.fork_session_id:
            emit_change(app_handle, "sessions_changed", {
                "id": result.parent_session_id,
                "fork_parent": True,
            })
        return result

    # ------------------------------------------------------------------
    # Event store commands
    # ------------------------------------------------------------------

    @register_command
    async def append_session_event(
        self,
        body: AppendSessionEventArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Append a durable session event.  wire: sessions.append_session_event"""
        return ui_hydration.append_session_event(self._event_store, body)

    @register_command
    async def list_session_events(
        self,
        body: ListSessionEventsArgs,
        app_handle: "AppHandle",
    ) -> SessionEventsResult:
        """List events for a session after a sequence number.  wire: sessions.list_session_events"""
        return ui_hydration.list_session_events(self._event_store, body)

    @register_command
    async def list_session_tool_timeline_events(
        self,
        body: ListSessionToolTimelineEventsArgs,
        app_handle: "AppHandle",
    ) -> SessionEventsResult:
        """List tool-timeline events.  wire: sessions.list_session_tool_timeline_events"""
        return ui_hydration.list_session_tool_timeline_events(self._event_store, body)

    @register_command
    async def list_session_tools(
        self,
        body: SessionScopedArgs,
        app_handle: "AppHandle",
    ) -> SessionToolsResult:
        """Project the model's callable tool surface for a session.

        Consumes the live agent's egregore tool registry when a runtime is up
        (attributing each tool to its scaffold); empty otherwise — the cold event
        store records invocations, not the declarable surface.  wire: sessions.list_session_tools
        """
        return ui_hydration.list_session_tools(
            body.session_id or self._current_session_id()
        )

    @register_command
    async def list_session_artifacts(
        self,
        body: ListSessionArtifactsArgs,
        app_handle: "AppHandle",
    ) -> SessionArtifactsResult:
        """Artifacts (durable files) the session's tool calls produced, grouped
        by turn, newest first — the brief's Drill down feed. Projected from the
        committed PACT tool rows.  wire: sessions.list_session_artifacts
        """
        from lens.context_artifact_reader import artifacts

        return artifacts.list_session_artifacts(
            body.session_id or self._current_session_id(),
            query=body.query,
            limit=body.limit,
        )

    @register_command
    async def get_tool_ui_debug_dump(
        self,
        body: ToolUiDebugDumpArgs,
        app_handle: "AppHandle",
    ) -> ToolUiDebugDumpResult:
        """Developer debug dump of a session's tool-UI state.

        Joins the durable tool-timeline events with the live agent's declarable
        tool projection and surfaces name-collision groups.  wire: sessions.get_tool_ui_debug_dump
        """
        return ui_hydration.tool_ui_debug_dump(
            self._event_store,
            body.session_id or self._current_session_id(),
        )

    # ------------------------------------------------------------------
    # UI-cache commands
    # ------------------------------------------------------------------

    @register_command
    async def upsert_session_ui_state(
        self,
        body: UpsertSessionUiStateArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Upsert top-level session UI state.  wire: sessions.upsert_session_ui_state"""
        return ui_hydration.upsert_session_ui_state(self._ui_cache, body)

    @register_command
    async def upsert_session_surface_state(
        self,
        body: UpsertSurfaceStateArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Upsert per-surface viewport state.  wire: sessions.upsert_session_surface_state"""
        return ui_hydration.upsert_session_surface_state(self._ui_cache, body)

    @register_command
    async def upsert_session_ui_row(
        self,
        body: UpsertUiRowArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """No-op passthrough — PACT stream is row source of truth.  wire: sessions.upsert_session_ui_row"""
        return ui_hydration.upsert_session_ui_row(self._ui_cache, body)

    @register_command
    async def replace_session_ui_rows(
        self,
        body: ReplaceUiRowsArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """No-op passthrough — PACT stream is row source of truth.  wire: sessions.replace_session_ui_rows"""
        return ui_hydration.replace_session_ui_rows(self._ui_cache, body)

    @register_command
    async def get_session_ui_hydration(
        self,
        body: GetSessionUiHydrationArgs,
        app_handle: "AppHandle",
    ) -> SessionUiHydrationResult:
        """Hydrate UI surfaces and row windows for a session.  wire: sessions.get_session_ui_hydration"""
        return ui_hydration.get_session_ui_hydration(self._ui_cache, body)

    @register_command
    async def get_messages(
        self,
        body: SessionScopedArgs,
        app_handle: "AppHandle",
    ) -> list[dict[str, Any]]:
        """Return chat messages — deferred stub (no live agent).  wire: sessions.get_messages"""
        return ui_hydration.get_messages(self._current_session_id(), body)

    # ------------------------------------------------------------------
    # Metadata + projection commands
    # ------------------------------------------------------------------

    @register_command
    async def list_sessions(
        self,
        app_handle: "AppHandle",
    ) -> SessionListResult:
        """Browse saved sessions for the sidebar.  wire: sessions.list_sessions"""
        return session_admin.list_sessions(self._current_session_id())

    @register_command
    async def get_session_details(
        self,
        body: SessionDetailsArgs,
        app_handle: "AppHandle",
    ) -> SessionDetailsResult:
        """Return filesystem details for the active or requested session.  wire: sessions.get_session_details"""
        return session_admin.get_session_details(
            body, self._event_store, self._current_session_id()
        )

    @register_command
    async def get_lens_ui_projection(
        self,
        body: SessionScopedArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Return the Lens-owned UI projection from committed PACT.  wire: sessions.get_lens_ui_projection"""
        return session_admin.get_lens_ui_projection(
            body, None if body.session_id else self._current_session_id()
        )

    @register_command
    async def get_lens_ui_projection_window(
        self,
        body: LensProjectionWindowArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Return a cursor-addressed PACT stream window.  wire: sessions.get_lens_ui_projection_window"""
        return session_admin.get_lens_ui_projection_window(
            body, None if body.session_id else self._current_session_id()
        )

    @register_command
    async def get_pact_stream(
        self,
        body: PactStreamArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Return a cursor-addressed PACT stream window.  wire: sessions.get_pact_stream"""
        return session_admin.get_pact_stream(
            body, None if body.session_id else self._current_session_id()
        )

    @register_command
    async def list_file_versions(
        self,
        body: ListFileVersionsArgs,
        app_handle: "AppHandle",
    ) -> FileVersionsResult:
        """List bounded prior states for one session-owned file.  wire: sessions.list_file_versions"""
        return file_versions.list_file_versions(body, store=self.store)

    @register_command
    async def read_file_version(
        self,
        body: ReadFileVersionArgs,
        app_handle: "AppHandle",
    ) -> FileVersionReadResult:
        """Read one immutable historical file state.  wire: sessions.read_file_version"""
        return file_versions.read_file_version(body, store=self.store)

    @register_command
    async def prepare_file_restore(
        self,
        body: PrepareFileRestoreArgs,
        app_handle: "AppHandle",
    ) -> PreparedFileRestoreResult:
        """Prepare an authorized, read-only one-file restore.  wire: sessions.prepare_file_restore"""
        return file_versions.prepare_file_restore(
            body,
            store=self.store,
            candidates=self._file_restore_candidates,
        )

    @register_command
    async def apply_file_restore(
        self,
        body: ApplyFileRestoreArgs,
        app_handle: "AppHandle",
    ) -> AppliedFileRestoreResult:
        """Apply one confirmed path-scoped restore.  wire: sessions.apply_file_restore"""
        result = file_versions.apply_file_restore(
            body,
            candidates=self._file_restore_candidates,
        )
        emit_change(
            app_handle,
            "session_file_restored",
            {"session_id": result.session_id, "path": result.path},
        )
        return result

    @register_command
    async def new_session(
        self,
        body: InitArgs,
        app_handle: "AppHandle",
    ) -> InitResult:
        """Mint a blank session and bind it as current.  wire: sessions.new_session"""
        new_id, result = session_admin.new_session(
            body, self._ui_cache, self._event_store, self._current_session_id()
        )
        if body.bind_as_current:
            self.store["current_session_id"] = new_id
        emit_change(app_handle, "sessions_changed", {"id": new_id, "minted": True})
        logger.info("[session] minted blank %s", new_id)
        return result

    @register_command
    async def clear_current_session(
        self,
        body: NavigationArgs,
        app_handle: "AppHandle",
    ) -> InitResult:
        """Select the draft lane (New Chat navigation).  wire: sessions.clear_current_session"""
        self.store["current_session_id"] = None
        logger.info(
            "[session] selected draft lane (epoch=%s)",
            body.navigation_epoch,
        )
        result = session_admin.clear_current_session(body)
        emit_change(app_handle, "sessions_changed", {"cleared": True})
        return result

    @register_command
    async def rename_session(
        self,
        body: RenameSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Update the display title for a session.  wire: sessions.rename_session"""
        result = session_admin.rename_session(body)
        emit_change(app_handle, "sessions_changed", {"id": body.session_id})
        return result

    @register_command
    async def generate_session_title(
        self,
        body: GenerateSessionTitleArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Generate and store a semantic UI title from the session transcript.

        Pure orchestration over the durable event store; the LLM call rides
        egregore's ``@semantic`` via the adapter.  wire: sessions.generate_session_title
        """
        result = await session_admin.generate_session_title(body, self._event_store)
        emit_change(app_handle, "sessions_changed", {"id": body.session_id, "title_generated": True})
        return result

    @register_command
    async def archive_session(
        self,
        body: ArchiveSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Archive or restore a session without deleting its files.  wire: sessions.archive_session"""
        session_meta, auxiliary_ids = session_admin.archive_session(body)
        emit_change(app_handle, "sessions_changed", {
            "id": body.session_id,
            "archived": body.archived,
            "auxiliary_ids": auxiliary_ids,
        })
        emit_change(app_handle, "projects_changed", {
            "session_id": body.session_id,
            "archived": body.archived,
            "auxiliary_ids": auxiliary_ids,
        })
        return session_meta

    @register_command
    async def delete_session(
        self,
        body: DeleteSessionArgs,
        app_handle: "AppHandle",
    ) -> bool:
        """Delete an archived session folder. Irreversible.  wire: sessions.delete_session"""
        deleted = await session_admin.delete_session(body)
        if deleted:
            emit_change(app_handle, "sessions_changed", {
                "id": body.session_id,
                "deleted": True,
            })
        return deleted

    @register_command
    async def reserve_branch_session(
        self,
        body: ReserveBranchSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Reserve a branch session identity before rewind.  wire: sessions.reserve_branch_session"""
        if body.parent_session_id:
            from lens.runtime.egregore_adapter import runtime_registry

            if runtime_registry.active_task(body.parent_session_id) is not None:
                raise RuntimeError("cannot reserve a branch while a turn is running")
        branch_id, session_meta = session_admin.reserve_branch_session(
            body, self._ui_cache, self._current_session_id()
        )
        emit_change(app_handle, "sessions_changed", {
            "id": branch_id,
            "parent_id": body.parent_session_id,
            "reserved": True,
        })
        logger.info(
            "[branch] reserved session branch=%s parent=%s",
            branch_id,
            body.parent_session_id,
        )
        return session_meta
