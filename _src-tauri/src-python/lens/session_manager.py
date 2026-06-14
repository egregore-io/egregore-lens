"""The Lens ``SessionManager`` — appspace-level session selection.

The Lens companion to egregore's ``AppspaceStateManager`` (which is keyed by
``(session_id, agent_id)`` and so has no home for selection that exists before
any record does). ``SessionManager`` owns that appspace-level selection: the
visible session, the new-chat active profile, and the new-chat draft agent.

State lives in the appspace store (``appspace.current.store``); the manager is
the typed accessor over it — no module-level state, no private copies. Resolve
it with :func:`session_manager` for the current appspace.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from egregore import appspace as egregore_appspace

if TYPE_CHECKING:
    from egregore.core.appspace import Appspace
    from lens.direct_agent import LensAgent


class SessionManager:
    """Typed view over one appspace's selection state."""

    def __init__(self, appspace: "Appspace") -> None:
        self._appspace = appspace

    @property
    def store(self) -> dict:
        return self._appspace.store

    # -- selection ----------------------------------------------------------

    @property
    def current_session_id(self) -> str | None:
        """Which session the frontend is showing. Runtime ownership still
        belongs to the ``SessionRuntime`` resolved for a concrete session id."""

        return self.store.get("current_session_id")

    @current_session_id.setter
    def current_session_id(self, value: str | None) -> None:
        self.store["current_session_id"] = value

    @property
    def active_profile_id(self) -> str | None:
        """The new-chat default profile id."""

        return self.store.get("active_profile_id")

    @active_profile_id.setter
    def active_profile_id(self, value: str | None) -> None:
        self.store["active_profile_id"] = value

    @property
    def draft_agent(self) -> "LensAgent | None":
        """The live new-chat agent, bound before any session exists."""

        return self.store.get("draft_agent")

    @draft_agent.setter
    def draft_agent(self, value: "LensAgent | None") -> None:
        self.store["draft_agent"] = value

    # -- frontend navigation epochs -----------------------------------------

    def accept_frontend_navigation(
        self, epoch: int | None, client_id: str | None = None
    ) -> bool:
        """Record a frontend navigation epoch without rejecting commands."""

        if epoch is None:
            return True
        store = self.store
        if client_id and client_id != store.get("frontend_navigation_client_id"):
            store["frontend_navigation_client_id"] = client_id
            store["frontend_navigation_epoch"] = epoch
            return True
        store["frontend_navigation_epoch"] = max(
            store.get("frontend_navigation_epoch", -1), epoch
        )
        return True

    def is_stale_frontend_navigation(
        self, epoch: int | None, client_id: str | None = None
    ) -> bool:
        if epoch is None:
            return False
        store = self.store
        client = store.get("frontend_navigation_client_id")
        if client_id and client and client_id != client:
            return True
        return epoch < store.get("frontend_navigation_epoch", -1)


def session_manager() -> SessionManager:
    """The :class:`SessionManager` for the current appspace."""

    return SessionManager(egregore_appspace.current)
