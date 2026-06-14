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
    LensProjectionWindowArgs,
    ListSessionEventsArgs,
    ListSessionToolTimelineEventsArgs,
    NavigationArgs,
    PactStreamArgs,
    RenameSessionArgs,
    ReplaceUiRowsArgs,
    ReserveBranchSessionArgs,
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
