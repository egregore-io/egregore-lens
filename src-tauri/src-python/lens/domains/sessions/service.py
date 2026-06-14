"""Sessions domain service.

Owns the `sessions.*` command namespace. Thin command methods delegate to
`ui_hydration` (event-store / UI-cache operations) and `session_admin`
(filesystem metadata and PACT projections).

Agent-lifecycle commands (init_agent, send_message, continue_session,
stop_send, inject_message, respond_control, rewind_session, save_session,
load_session, generate_session_title) are DEFERRED — they need the
egregore seam that is not yet wired in the new runtime tree.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from lens.appspace import CACHE_ROOT
from lens.bridge_events import emit_change
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    AppendSessionEventArgs,
    ArchiveSessionArgs,
    DeleteSessionArgs,
    GetSessionUiHydrationArgs,
    InitArgs,
    InitResult,
    InjectMessageArgs,
    InjectMessageResult,
    LensProjectionWindowArgs,
    ListSessionEventsArgs,
    ListSessionToolTimelineEventsArgs,
    NavigationArgs,
    PactStreamArgs,
    RenameSessionArgs,
    ReplaceUiRowsArgs,
    ReserveBranchSessionArgs,
    RespondControlArgs,
    SendArgs,
    SendStartResult,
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
    UpsertSessionUiStateArgs,
    UpsertSurfaceStateArgs,
    UpsertUiRowArgs,
)
from lens.stores.event_store import SessionEventStore
from lens.stores.ui_cache import SessionUiCache

from lens.domains.sessions import ui_hydration, session_admin

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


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

        from lens.appspace import SESSIONS_ROOT
        from lens.domains.profiles.store import ProfileStore
        from lens.domains.scaffolds.registry import _instantiate_scaffolds
        from lens.runtime.egregore_adapter import agent_factory, bus_relay, runtime_registry
        from lens.runtime.egregore_adapter.agent_factory import _normalise_lens_send_mode
        from lens.runtime.events.emitter import EventEmitter

        install_frontend_log_handler(app_handle)
        # Consume egregore's bus (scaffold.state.changed / tool.task.* / control.*) and
        # forward it to the frontend as AG-UI STATE/CUSTOM events. Idempotent.
        bus_relay.attach(app_handle)
        session_id = body.session_id or self._current_session_id()
        task_id = uuid.uuid4().hex

        if runtime_registry.active_task(session_id) is not None:
            raise RuntimeError("a turn is already in flight for this session — stop it or wait")

        # Reuse the cached agent (pact-backed across turns); build on first send.
        # TODO(6a): mid-turn model/profile change → rebuild for the *next* turn.
        agent = runtime_registry.agent_for(session_id)
        if agent is None:
            active_id = str(self.store.get("active_profile_id") or "default")
            profile = ProfileStore().read_profile(active_id) or {}
            provider = profile.get("provider")
            if not provider:
                raise RuntimeError(f"active profile {active_id!r} has no provider; cannot send")
            scaffolds = _instantiate_scaffolds(
                list(profile.get("scaffolds") or []),
                configs=profile.get("scaffold_configs") or {},
                session_id=session_id,
            )
            agent = agent_factory.build_agent(
                str(provider),
                scaffolds=scaffolds,
                instructions=profile.get("instructions"),
                session_id=session_id,
                session_storage_root=SESSIONS_ROOT,
            )
            runtime_registry.bind_agent(session_id, agent)

        emitter = EventEmitter(app_handle)
        mode = _normalise_lens_send_mode(body.mode or "stream")

        async def _drive() -> None:
            try:
                await agent.turns.run(
                    body.content,
                    emitter.emit,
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
            except Exception:
                logger.exception("[sessions] send_message turn failed task=%s", task_id)
            finally:
                runtime_registry.clear_active_task(session_id)

        task = asyncio.create_task(_drive(), name=f"send:{task_id[:8]}")
        runtime_registry.set_active_task(session_id, task)
        return SendStartResult(task_id=task_id)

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

        install_frontend_log_handler(app_handle)
        session_id = body.session_id or self._current_session_id()
        task = runtime_registry.active_task(session_id)
        stopped = False
        task_name: str | None = None
        if task is not None:
            task_name = task.get_name()
            task.cancel()
            stopped = True
        runtime_registry.clear_active_task(session_id)
        return StopSendResult(stopped=stopped, task_id=task_name)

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
        import json
        import time

        from lens.appspace import SESSIONS_ROOT
        from lens.runtime.egregore_adapter import agent_factory, runtime_registry

        install_frontend_log_handler(app_handle)
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            raise RuntimeError("save_session requires a session_id")
        agent_factory.flush_session(str(session_id))  # consume: egregore flushes scaffold/state

        session_dir = SESSIONS_ROOT / str(session_id)
        session_dir.mkdir(parents=True, exist_ok=True)
        meta_path = session_dir / "meta.json"
        meta: dict[str, Any] = {}
        if meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text())
            except Exception:
                meta = {}
        agent = runtime_registry.agent_for(session_id)
        if agent is not None:
            meta["provider"] = agent.provider
            meta["scaffolds"] = agent.scaffold_types
            meta["instructions"] = agent.runtime["instructions"]
        now = int(time.time() * 1000)
        meta.setdefault("created_at", now)
        meta["updated_at"] = now
        if body.title is not None:
            meta["title"] = body.title
        meta.setdefault("title", "New session")
        meta_path.write_text(json.dumps(meta, indent=2))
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
        import json

        from lens.appspace import SESSIONS_ROOT
        from lens.domains.scaffolds.registry import _instantiate_scaffolds
        from lens.runtime.egregore_adapter import agent_factory, runtime_registry

        install_frontend_log_handler(app_handle)
        session_id = str(body.session_id)
        self.store["current_session_id"] = session_id

        agent = runtime_registry.agent_for(session_id)
        if agent is None:
            meta_path = SESSIONS_ROOT / session_id / "meta.json"
            if not meta_path.exists():
                raise RuntimeError(f"session not found: {session_id}")
            meta = json.loads(meta_path.read_text())
            provider = meta.get("provider")
            if not provider or provider == "?":
                raise RuntimeError(f"session {session_id!r} has no provider to rebuild from")
            scaffolds = _instantiate_scaffolds(list(meta.get("scaffolds") or []), session_id=session_id)
            agent = agent_factory.build_agent(
                str(provider),
                scaffolds=scaffolds,
                instructions=meta.get("instructions"),
                session_id=session_id,
                session_storage_root=SESSIONS_ROOT,
            )
            agent_factory.resume_session(session_id, agent, storage_root=SESSIONS_ROOT)
            runtime_registry.bind_agent(session_id, agent)

        return InitResult(
            agent_id=agent.agent_id,
            provider=agent.provider,
            scaffolds=agent.scaffold_types,
            snapshot={},
            session_id=session_id,
            running=False,
        )

    @register_command
    async def inject_message(
        self,
        body: InjectMessageArgs,
        app_handle: "AppHandle",
    ) -> InjectMessageResult:
        """Queue a steering message on egregore's session injection lane (mid-turn).

        Consumes ``RuntimeSession.enqueue_injection`` — egregore delivers it at the next
        safe yield boundary.  wire: sessions.inject_message
        """
        from lens.runtime.egregore_adapter import agent_factory, runtime_registry

        install_frontend_log_handler(app_handle)
        session_id = body.session_id or self._current_session_id()
        if not session_id:
            raise RuntimeError("inject_message requires a session_id")
        in_flight = runtime_registry.active_task(session_id) is not None
        priority = body.priority or "later"
        if not agent_factory.enqueue_injection(str(session_id), body.text, priority):
            raise RuntimeError("no live session to inject into — start a turn first")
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

        install_frontend_log_handler(app_handle)
        agent = runtime_registry.agent_for(body.session_id or self._current_session_id())
        if agent is None:
            return {"ok": False, "success": False, "error": "no active agent for session"}
        return control.respond_control(
            agent, body.request_id, body.action, args=body.args, reason=body.reason
        )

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
        install_frontend_log_handler(app_handle)
        return ui_hydration.append_session_event(self._event_store, body)

    @register_command
    async def list_session_events(
        self,
        body: ListSessionEventsArgs,
        app_handle: "AppHandle",
    ) -> SessionEventsResult:
        """List events for a session after a sequence number.  wire: sessions.list_session_events"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.list_session_events(self._event_store, body)

    @register_command
    async def list_session_tool_timeline_events(
        self,
        body: ListSessionToolTimelineEventsArgs,
        app_handle: "AppHandle",
    ) -> SessionEventsResult:
        """List tool-timeline events.  wire: sessions.list_session_tool_timeline_events"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.list_session_tool_timeline_events(self._event_store, body)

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
        install_frontend_log_handler(app_handle)
        return ui_hydration.upsert_session_ui_state(self._ui_cache, body)

    @register_command
    async def upsert_session_surface_state(
        self,
        body: UpsertSurfaceStateArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Upsert per-surface viewport state.  wire: sessions.upsert_session_surface_state"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.upsert_session_surface_state(self._ui_cache, body)

    @register_command
    async def upsert_session_ui_row(
        self,
        body: UpsertUiRowArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """No-op passthrough — PACT stream is row source of truth.  wire: sessions.upsert_session_ui_row"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.upsert_session_ui_row(self._ui_cache, body)

    @register_command
    async def replace_session_ui_rows(
        self,
        body: ReplaceUiRowsArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """No-op passthrough — PACT stream is row source of truth.  wire: sessions.replace_session_ui_rows"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.replace_session_ui_rows(self._ui_cache, body)

    @register_command
    async def get_session_ui_hydration(
        self,
        body: GetSessionUiHydrationArgs,
        app_handle: "AppHandle",
    ) -> SessionUiHydrationResult:
        """Hydrate UI surfaces and row windows for a session.  wire: sessions.get_session_ui_hydration"""
        install_frontend_log_handler(app_handle)
        return ui_hydration.get_session_ui_hydration(self._ui_cache, body)

    @register_command
    async def get_messages(
        self,
        body: SessionScopedArgs,
        app_handle: "AppHandle",
    ) -> list[dict[str, Any]]:
        """Return chat messages — deferred stub (no live agent).  wire: sessions.get_messages"""
        install_frontend_log_handler(app_handle)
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
        install_frontend_log_handler(app_handle)
        return session_admin.list_sessions(self._current_session_id())

    @register_command
    async def get_session_details(
        self,
        body: SessionDetailsArgs,
        app_handle: "AppHandle",
    ) -> SessionDetailsResult:
        """Return filesystem details for the active or requested session.  wire: sessions.get_session_details"""
        install_frontend_log_handler(app_handle)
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
        install_frontend_log_handler(app_handle)
        return session_admin.get_lens_ui_projection(body, self._current_session_id())

    @register_command
    async def get_lens_ui_projection_window(
        self,
        body: LensProjectionWindowArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Return a cursor-addressed PACT stream window.  wire: sessions.get_lens_ui_projection_window"""
        install_frontend_log_handler(app_handle)
        return session_admin.get_lens_ui_projection_window(body, self._current_session_id())

    @register_command
    async def get_pact_stream(
        self,
        body: PactStreamArgs,
        app_handle: "AppHandle",
    ) -> dict[str, Any]:
        """Return a cursor-addressed PACT stream window.  wire: sessions.get_pact_stream"""
        install_frontend_log_handler(app_handle)
        return session_admin.get_pact_stream(body, self._current_session_id())

    @register_command
    async def new_session(
        self,
        body: InitArgs,
        app_handle: "AppHandle",
    ) -> InitResult:
        """Mint a blank session and bind it as current.  wire: sessions.new_session"""
        install_frontend_log_handler(app_handle)
        new_id, result = session_admin.new_session(
            body, self._ui_cache, self._event_store, self._current_session_id()
        )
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
        install_frontend_log_handler(app_handle)
        self.store["current_session_id"] = None
        logger.info(
            "[session] selected draft lane (epoch=%s)",
            body.navigation_epoch,
        )
        return session_admin.clear_current_session(body)

    @register_command
    async def rename_session(
        self,
        body: RenameSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Update the display title for a session.  wire: sessions.rename_session"""
        install_frontend_log_handler(app_handle)
        result = session_admin.rename_session(body)
        emit_change(app_handle, "sessions_changed", {"id": body.session_id})
        return result

    @register_command
    async def archive_session(
        self,
        body: ArchiveSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Archive or restore a session without deleting its files.  wire: sessions.archive_session"""
        install_frontend_log_handler(app_handle)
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
        install_frontend_log_handler(app_handle)
        deleted = await session_admin.delete_session(body)
        if deleted:
            emit_change(app_handle, "sessions_changed", {
                "id": body.session_id,
                "deleted": True,
            })
        return deleted

    # ------------------------------------------------------------------
    # Agent-lifecycle commands (phase 6a)
    # ------------------------------------------------------------------

    @register_command
    async def send_message(
        self,
        body: SendArgs,
        app_handle: "AppHandle",
    ) -> SendStartResult:
        """Kick off one chat turn and stream AG-UI events on the 'agui' channel.

        Returns ``SendStartResult(task_id=...)`` immediately; the actual reply
        arrives via the 'agui' event channel.  The turn is spawned as an asyncio
        Task so the IPC dispatcher can return without blocking the UI for the
        duration of the LLM call.

        wire: sessions.send_message
        """
        import asyncio
        import uuid

        install_frontend_log_handler(app_handle)

        from lens.runtime.egregore_adapter.agent_factory import (
            get_or_build_agent,
            _normalise_lens_send_mode,
        )
        from lens.runtime.events.emitter import EventEmitter

        # Resolve provider from store; fall back to a sentinel that forces
        # build_agent to raise early if never initialised.
        provider: str = self.store.get("provider") or self.store.get("current_provider") or ""
        session_id: str | None = body.session_id or self._current_session_id()

        task_id = str(uuid.uuid4())
        mode = _normalise_lens_send_mode(body.mode)
        thread_id = session_id or task_id
        run_id = task_id

        # TODO(6a): pull real scaffolds/instructions/auxiliaries from the
        # session profile store once profile hydration is wired here.
        lens_agent = get_or_build_agent(provider, session_id=session_id)

        emitter = EventEmitter(app_handle)

        async def _turn() -> None:
            try:
                await lens_agent.turns.run(
                    body.content,
                    emitter.emit,
                    thread_id=thread_id,
                    run_id=run_id,
                    mode=mode,
                    session_id=session_id,
                    queue_priority=body.queue_priority or "normal",
                    queue_source=body.queue_source or "user",
                    queue_kind=body.queue_kind or "message",
                    replay_of_turn_id=body.replay_of_turn_id,
                )
            except asyncio.CancelledError:
                logger.info("[sessions] turn %s cancelled", task_id)
            except Exception:
                logger.exception("[sessions] turn %s failed", task_id)

        task = asyncio.create_task(_turn(), name=f"turn:{task_id}")
        # TODO(6a): stash task in a per-session handle for stop_send / cancel support.
        self.store[f"active_task:{session_id}"] = task

        logger.info(
            "[sessions] send_message session=%s task_id=%s mode=%s",
            session_id,
            task_id,
            mode,
        )
        return SendStartResult(task_id=task_id)

    @register_command
    async def reserve_branch_session(
        self,
        body: ReserveBranchSessionArgs,
        app_handle: "AppHandle",
    ) -> SessionMeta:
        """Reserve a branch session identity before rewind.  wire: sessions.reserve_branch_session"""
        install_frontend_log_handler(app_handle)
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
