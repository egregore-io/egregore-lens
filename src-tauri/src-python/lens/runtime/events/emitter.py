"""Output side of the event spine — encode typed AG-UI events to the frontend.

The ONE place that touches Tauri ``emit`` (replaces the old ``_emit_change`` /
``_emit_frontend_event``). It does *not* listen to the bus — subscription lives in
``egregore_adapter/bus_relay.py``. The emitter only encodes + emits.
"""

from __future__ import annotations

from typing import Any

#: Tauri event channel carrying encoded AG-UI events.
AGUI_CHANNEL = "agui"


class EventEmitter:
    def __init__(self, app_handle: Any) -> None:
        self._app_handle = app_handle
        from ag_ui.encoder import EventEncoder  # lazy: imports cold

        self._encoder = EventEncoder()

    def emit(self, event: Any) -> None:
        """Encode one typed AG-UI event and emit it to the frontend."""
        self._app_handle.emit(AGUI_CHANNEL, self._encoder.encode(event))
