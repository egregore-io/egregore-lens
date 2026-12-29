"""Lens event bus: Lens's own transient delivery queue with lanes.

One process-wide :class:`LaneBus` per data home. Plugins reach it only through
``host.lanes`` (gated by their manifest's ``lanes`` / ``laneUses``).
"""

from __future__ import annotations

import importlib
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.bus.bus import LaneBus
    from lens.bus.envelope import Envelope, actor, new_corr_id
    from lens.bus.nudge import nudge
    from lens.bus.registry import BusRefused, LaneRegistry

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "BusRefused": ("lens.bus.registry", "BusRefused"),
    "Envelope": ("lens.bus.envelope", "Envelope"),
    "LaneBus": ("lens.bus.bus", "LaneBus"),
    "LaneRegistry": ("lens.bus.registry", "LaneRegistry"),
    "NexusBusTransport": ("lens.bus.nexus_transport", "NexusBusTransport"),
    "NexusDaemonIpcTransport": ("lens.bus.nexus_transport", "NexusDaemonIpcTransport"),
    "NexusGatewayHttpTransport": ("lens.bus.nexus_transport", "NexusGatewayHttpTransport"),
    "NexusTransportNotFound": ("lens.bus.nexus_transport", "NexusTransportNotFound"),
    "SqliteConsumerBusTransport": ("lens.bus.nexus_transport", "SqliteConsumerBusTransport"),
    "resolve_nexus_bus_transport": ("lens.bus.nexus_transport", "resolve_nexus_bus_transport"),
    "actor": ("lens.bus.envelope", "actor"),
    "new_corr_id": ("lens.bus.envelope", "new_corr_id"),
    "nudge": ("lens.bus.nudge", "nudge"),
}

__all__ = [
    "BusRefused",
    "Envelope",
    "LaneBus",
    "LaneRegistry",
    "NexusBusTransport",
    "NexusDaemonIpcTransport",
    "NexusGatewayHttpTransport",
    "NexusTransportNotFound",
    "SqliteConsumerBusTransport",
    "actor",
    "default_bus",
    "new_corr_id",
    "nudge",
    "reset_default_bus",
    "resolve_nexus_bus_transport",
]

_DEFAULT: LaneBus | None = None
_DEFAULT_LOCK = threading.Lock()


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attr_name = target
    value = getattr(importlib.import_module(module_name), attr_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))


def _data_root() -> Path:
    from lens.appspace import resolve_lens_data_home

    return resolve_lens_data_home()


def default_bus() -> LaneBus:
    from lens.bus.bus import LaneBus

    global _DEFAULT
    with _DEFAULT_LOCK:
        root = _data_root()
        if _DEFAULT is None or _DEFAULT.data_root != root:
            if _DEFAULT is not None:
                _DEFAULT.close()
            # Outside the app (CLI, MCP) the bus keeps events and nudges the
            # app; the app's start() switches it to threaded delivery.
            from lens.program_identity import tell_identity

            _DEFAULT = LaneBus(root, deliver="none", on_identity=tell_identity)
        return _DEFAULT


def reset_default_bus() -> None:
    global _DEFAULT
    with _DEFAULT_LOCK:
        if _DEFAULT is not None:
            _DEFAULT.close()
        _DEFAULT = None
