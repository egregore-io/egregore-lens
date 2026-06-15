"""Frontend event helpers shared by Lens bridge modules."""

from __future__ import annotations

from typing import Any


def emit_change(app_handle: Any, kind: str, payload: dict | None = None) -> None:
    """Emit a change-notification as an AG-UI ``CustomEvent`` on the ``agui`` channel.

    A3 antipattern fix: change-notifications (``sessions_changed`` / ``profiles_changed`` /
    ``projects_changed`` / ...) used to ride lens-custom Tauri channels. They now flow
    through the **same AG-UI seam** as every other backend→frontend signal, so the frontend
    consumes them uniformly through its AG-UI reader. Failures are swallowed (best-effort).
    """
    try:
        from ag_ui.core import CustomEvent

        from lens.runtime.events.emitter import EventEmitter

        EventEmitter(app_handle).emit(CustomEvent(name=kind, value=payload or {}))
    except Exception:
        import logging

        logging.getLogger(__name__).debug("[pubsub] emit %s failed", kind, exc_info=True)
