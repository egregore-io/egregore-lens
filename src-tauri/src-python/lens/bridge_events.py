"""Frontend event helpers shared by Lens bridge modules."""

from __future__ import annotations

import json
from typing import Any

from .json_safety import json_dumps

try:
    from pytauri import Emitter
except (ImportError, RuntimeError):
    Emitter = None  # type: ignore[assignment]


def emit_frontend_event(app_handle: Any, event: str, payload: Any) -> bool:
    """Emit a frontend event in both Tauri and Electron dev hosts."""

    if not isinstance(payload, str):
        emit_payload = getattr(Emitter, "emit_payload", None)
        if callable(emit_payload):
            try:
                emit_payload(app_handle, event, payload)
                return True
            except Exception:
                if not hasattr(app_handle, "emit"):
                    raise
    encoded = payload if isinstance(payload, str) else json_dumps(payload)
    emit_str = getattr(Emitter, "emit_str", None)
    if callable(emit_str):
        try:
            emit_str(app_handle, event, encoded)
            return True
        except Exception:
            if not hasattr(app_handle, "emit"):
                raise
    emit = getattr(app_handle, "emit", None)
    if callable(emit):
        try:
            try:
                decoded = json.loads(encoded)
            except Exception:
                decoded = encoded
            emit(event, decoded)
            return True
        except Exception:
            raise
    return False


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
