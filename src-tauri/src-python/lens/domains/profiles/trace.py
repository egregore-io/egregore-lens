"""Profile trace helper — structured info-level event log.

No profile-domain imports; safe to import from any module in this package
without creating a cycle.
"""

from __future__ import annotations

import json
import logging

logger = logging.getLogger(__name__)


def profile_trace(event: str, **fields: int | float | str | bool | list | dict | None) -> None:
    """Emit a structured trace line for a profile lifecycle event."""
    safe_fields = {
        key: value
        for key, value in fields.items()
        if value is not None
    }
    logger.info(
        "[profiles:trace] %s %s",
        event,
        json.dumps(safe_fields, sort_keys=True, default=str),
    )
