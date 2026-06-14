"""AG-UI event vocabulary — imported from egregore, not redefined.

egregore owns the AG-UI layer (`egregore.interfaces.agui` over the `ag_ui` package):
`RunTranslator` translates a turn's StreamChunks into typed AG-UI events, and `ag_ui`
provides `BaseEvent` / `EventType` / `EventEncoder`. We re-export them lazily so the
runtime imports cold; only lens-specific *custom* events (P2: SessionsChanged,
DisplayShapeUpdated, …) will be defined here.
"""

from __future__ import annotations

from typing import Any

_EGREGORE = {"RunTranslator", "create_app", "FrontendTools"}
_AGUI = {"BaseEvent", "EventType", "EventEncoder"}


def __getattr__(name: str) -> Any:
    if name in _EGREGORE:
        from egregore.interfaces import agui

        return getattr(agui, name)
    if name == "EventEncoder":
        from ag_ui.encoder import EventEncoder

        return EventEncoder
    if name in _AGUI:
        from ag_ui import core

        return getattr(core, name)
    raise AttributeError(name)
