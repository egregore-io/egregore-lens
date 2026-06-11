"""The narrow egregore surface Lens actually touches.

Every read of egregore internals — the raw ContextTree behind the agent's
context accessor, the bound ``.pact`` path — goes through this module, so the
next egregore refactor breaks one file instead of one site per shard.

``agent`` here is the EGREGORE agent (``wrapper._agent``), not the Lens
wrapper.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any


def raw_context(agent: Any) -> Any:
    """The raw ContextTree behind the agent's context accessor."""

    context = agent.context
    return getattr(context, "_context", context)


def unwrap_context(context: Any) -> Any:
    """Unwrap a context accessor/controller to the raw ContextTree."""

    return getattr(context, "_context", context)


def bound_pact_path(agent: Any) -> Path | None:
    """The ``session.pact`` path the agent's context is bound to, if any."""

    bound = getattr(raw_context(agent), "_pact_file_path", None)
    return Path(str(bound)).expanduser() if bound else None
