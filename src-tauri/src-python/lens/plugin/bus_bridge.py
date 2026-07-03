"""Bus-transport contribution point (contract §3.2, capability bus:transport).

The bus ABSTRACTION stays kernel (`resolve_bus` in egregore); a plugin may
CONTRIBUTE the transport backing it. This module is the seam: the kernel asks
`contributed_transport()` when composing the bus; the nexus plugin registers
its gateway-backed transport here. PACT remains canonical truth.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

_transport: tuple[str, Any] | None = None


def register_transport(plugin_id: str, transport: Any) -> None:
    global _transport
    if _transport is not None and _transport[0] != plugin_id:
        raise RuntimeError(
            f"bus transport already contributed by {_transport[0]};"
            f" {plugin_id} cannot register a second one (single-source)"
        )
    _transport = (plugin_id, transport)
    logger.info("bus transport contributed by %s", plugin_id)


def contributed_transport() -> Any | None:
    return _transport[1] if _transport else None
