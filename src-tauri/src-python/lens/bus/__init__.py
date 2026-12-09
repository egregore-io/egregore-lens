"""Lens event bus (T-1170): Lens's own transient delivery queue with lanes.

One process-wide :class:`LaneBus` per data home. Plugins reach it only through
``host.lanes`` (gated by their manifest's ``lanes`` / ``laneUses``).
"""

from __future__ import annotations

import threading
from pathlib import Path

from lens.bus.bus import LaneBus, nudge
from lens.bus.envelope import Envelope, actor, new_corr_id
from lens.bus.registry import BusRefused, LaneRegistry

__all__ = ["BusRefused", "Envelope", "LaneBus", "LaneRegistry", "actor", "default_bus", "new_corr_id", "nudge", "reset_default_bus"]

_DEFAULT: LaneBus | None = None
_DEFAULT_LOCK = threading.Lock()


def _data_root() -> Path:
    from lens.appspace import resolve_lens_data_home

    return resolve_lens_data_home()


def default_bus() -> LaneBus:
    global _DEFAULT
    with _DEFAULT_LOCK:
        root = _data_root()
        if _DEFAULT is None or _DEFAULT.data_root != root:
            if _DEFAULT is not None:
                _DEFAULT.close()
            # Outside the app (CLI, MCP) the bus keeps events and nudges the
            # app; the app's start() switches it to threaded delivery.
            _DEFAULT = LaneBus(root, deliver="none")
        return _DEFAULT


def reset_default_bus() -> None:
    global _DEFAULT
    with _DEFAULT_LOCK:
        if _DEFAULT is not None:
            _DEFAULT.close()
        _DEFAULT = None
