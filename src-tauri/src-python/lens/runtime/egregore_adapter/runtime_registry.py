"""Per-session live runtime — the cached ``LensAgent`` + active turn task.

Replaces the old bridge ``runtime_registry`` / ``_hydration_cache``. It holds
``LensAgent`` objects, so it lives in ``egregore_adapter`` (R5: domains call in;
this module NEVER imports ``lens.domains`` → no cycle). Keyed by session id, with
a single ``__draft__`` slot for the not-yet-minted draft lane.

Minimal on purpose: agent reuse + active-task tracking. The richer coordination
(mid-turn model/profile guard, draft minting, hydration LRU eviction) layers on top.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent

_DRAFT_KEY = "__draft__"

_AGENTS: dict[str, "LensAgent"] = {}
_TASKS: dict[str, asyncio.Task] = {}


def _key(session_id: str | None) -> str:
    return session_id or _DRAFT_KEY


# -- agent cache ----------------------------------------------------------------

def agent_for(session_id: str | None) -> "LensAgent | None":
    return _AGENTS.get(_key(session_id))


def live_agents() -> list[tuple[str | None, "LensAgent"]]:
    """Every cached agent with its session id; the draft lane has none."""
    return [(None if key == _DRAFT_KEY else key, agent) for key, agent in list(_AGENTS.items())]


def bind_agent(session_id: str | None, agent: "LensAgent") -> None:
    _AGENTS[_key(session_id)] = agent


def rebind_draft_as(session_id: str) -> None:
    """Promote the draft-lane agent to a real session id (first turn mints the id)."""
    draft = _AGENTS.pop(_DRAFT_KEY, None)
    if draft is not None:
        _AGENTS[session_id] = draft


def evict_agent(session_id: str | None) -> None:
    _AGENTS.pop(_key(session_id), None)
    from lens.runtime.egregore_adapter.stream_bridge import close_stream_bridge

    close_stream_bridge(session_id)


# -- active turn task -----------------------------------------------------------

def active_task(session_id: str | None) -> "asyncio.Task | None":
    task = _TASKS.get(_key(session_id))
    return task if task is not None and not task.done() else None


def set_active_task(session_id: str | None, task: "asyncio.Task") -> None:
    _TASKS[_key(session_id)] = task


def clear_active_task(session_id: str | None) -> None:
    _TASKS.pop(_key(session_id), None)


def reset() -> None:
    """Test hook: clear all live state."""
    _AGENTS.clear()
    _TASKS.clear()
    from lens.runtime.egregore_adapter.stream_bridge import reset_stream_bridges

    reset_stream_bridges()
