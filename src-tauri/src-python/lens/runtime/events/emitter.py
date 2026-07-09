"""Output side of the event spine — encode typed AG-UI events to the frontend.

The ONE place that touches Tauri ``emit`` (replaces the old ``_emit_change`` /
``_emit_frontend_event``). It does *not* listen to the bus — subscription lives in
``egregore_adapter/bus_relay.py``. The emitter only encodes + emits.
"""

from __future__ import annotations

from typing import Any

#: Tauri event channel carrying encoded AG-UI events (the global lifecycle/state lane).
AGUI_CHANNEL = "agui"


def agui_channel(session_id: str | None, agent_id: str | None = None) -> str:
    """Per-session turn channel — concurrent sessions never interleave on one pipe
    (chat-frontend decision #7/#8). A turn stream rides ``agui:<session_id>``; the
    global ``agui`` lane carries bus facts (tagged by ``agent_id``/``lane_id``).
    Non-main agents get per-agent turn channels."""
    if not session_id:
        return AGUI_CHANNEL
    if agent_id:
        return f"{AGUI_CHANNEL}:{session_id}:{agent_id}"
    return f"{AGUI_CHANNEL}:{session_id}"


class EventEmitter:
    def __init__(self, app_handle: Any, channel: str = AGUI_CHANNEL) -> None:
        self._app_handle = app_handle
        self._channel = channel
        from ag_ui.encoder import EventEncoder  # lazy: imports cold

        self._encoder = EventEncoder()

    def emit(self, event: Any) -> None:
        """Encode one typed AG-UI event and emit it to the frontend."""
        self._app_handle.emit(self._channel, self._encoder.encode(event))
