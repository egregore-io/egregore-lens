"""Runtime event and hydration-cache helpers for the Lens bridge."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from .appspace import SESSIONS_ROOT
from .session_manager import session_manager
from .runtime_registry import SessionRuntime, _runtime_for, _runtime_registry

logger = logging.getLogger(__name__)

_HYDRATION_CACHE_MAX = 5
_hydration_cache: dict[str, Any] = {}
_stopped_task_ids: set[str] = set()


def _make_runtime_event(
    runtime: SessionRuntime | None,
    kind: str,
    payload: dict[str, Any],
    *,
    task_id: str | None = None,
) -> dict[str, Any]:
    """Attach session ownership to runtime event payloads."""

    session_id = runtime.session_id if runtime is not None else session_manager().current_session_id
    enriched = dict(payload)
    enriched["session_id"] = session_id
    enriched["task_id"] = task_id
    enriched["sequence"] = runtime.next_sequence() if runtime is not None else None
    enriched["kind"] = kind
    enriched["runtime_id"] = None
    enriched["actor_role"] = None
    return enriched


def _shutdown_agent_best_effort(agent: Any, session_id: str) -> None:
    try:
        loop = asyncio.get_event_loop()
        if loop.is_running():
            asyncio.create_task(agent.shutdown())
        else:
            loop.run_until_complete(agent.shutdown())
    except Exception:
        logger.exception("[hydration-cache] failed to shutdown evicted %s", session_id)


def _cache_touch(session_id: str, agent: Any) -> None:
    """Record or refresh a hydrated session and evict the oldest idle entry."""

    if session_id in _hydration_cache:
        del _hydration_cache[session_id]
    _hydration_cache[session_id] = agent
    _runtime_for(session_id).agent = agent
    while len(_hydration_cache) > _HYDRATION_CACHE_MAX:
        oldest_id, oldest_agent = next(iter(_hydration_cache.items()))
        oldest_runtime = _runtime_registry.get(oldest_id)
        if oldest_runtime is not None and oldest_runtime.is_running:
            del _hydration_cache[oldest_id]
            _hydration_cache[oldest_id] = oldest_agent
            if all(
                _runtime_registry.get(sid) is not None
                and _runtime_registry[sid].is_running
                for sid in _hydration_cache
            ):
                break
            continue
        del _hydration_cache[oldest_id]
        if oldest_runtime is not None and oldest_runtime.agent is oldest_agent:
            oldest_runtime.agent = None
        _shutdown_agent_best_effort(oldest_agent, oldest_id)


def _cache_evict(session_id: str) -> None:
    """Drop a session from the hydrated-agent cache."""

    agent = _hydration_cache.pop(session_id, None)
    runtime = _runtime_registry.get(session_id)
    if runtime is not None and runtime.agent is agent:
        runtime.agent = None
    if agent is not None:
        _shutdown_agent_best_effort(agent, session_id)


def _session_profile_id(session_id: str) -> str | None:
    meta_path = SESSIONS_ROOT / session_id / "meta.json"
    try:
        raw = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if isinstance(raw, dict):
        profile_id = raw.get("profile_id")
        return profile_id if isinstance(profile_id, str) else None
    return None


def _cache_evict_by_profile(profile_id: str, *, except_session: str | None = None) -> None:
    """Evict every cached agent whose session is stamped with ``profile_id``."""

    for session_id in list(_hydration_cache.keys()):
        if session_id == except_session:
            continue
        if _session_profile_id(session_id) == profile_id:
            _cache_evict(session_id)
