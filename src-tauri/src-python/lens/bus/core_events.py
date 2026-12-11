"""Lens core's own change notices on its declared lanes (T-1170).

Core has no plugin host, so its writers (the loader, the profile, agent,
scaffold and display-shape services) publish here. A notice tells windows to
re-read; the files and tables stay the truth. Publishing never takes the
caller's write down: a refused or failed notice is logged, never raised.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def publish_core(lane: str, event_type: str, payload: dict[str, Any], *, by: str, lane_bus: Any = None) -> None:
    """Publish one notice on a ``lens.core/*`` lane as Lens core.

    ``by`` names the system actor (e.g. ``lens.profiles``). ``lane_bus``
    defaults to the process bus; outside the app (CLI, MCP) that bus queues
    the event and nudges the app, which delivers it."""
    try:
        from lens.bus import default_bus
        from lens.bus.envelope import actor
        from lens.bus.registry import CORE_PLUGIN_ID

        (lane_bus or default_bus()).publish(CORE_PLUGIN_ID, lane, event_type, payload, actor=actor("system", by))
    except Exception:
        logger.exception("%s %s notice failed; the change itself is saved", lane, event_type)
