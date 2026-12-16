"""Profile trace helper — opt-in debug-level structured event log.

No profile-domain imports; safe to import from any module in this package
without creating a cycle.
"""

from __future__ import annotations

import json
import logging
import os

logger = logging.getLogger(__name__)
_TRUTHY_ENV = {"1", "true", "yes", "on"}


def profile_trace_enabled() -> bool:
    return os.environ.get("LENS_PROFILE_TRACE", "").strip().lower() in _TRUTHY_ENV


def profile_trace(event: str, **fields: int | float | str | bool | list | dict | None) -> None:
    """Emit a structured debug trace line when LENS_PROFILE_TRACE is enabled."""
    if not profile_trace_enabled():
        return
    safe_fields = {
        key: value
        for key, value in fields.items()
        if value is not None
    }
    logger.debug(
        "[profiles:trace] %s %s",
        event,
        json.dumps(safe_fields, sort_keys=True, default=str),
    )
