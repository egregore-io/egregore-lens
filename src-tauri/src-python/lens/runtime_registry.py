"""Process-local Lens session runtime registry."""

from __future__ import annotations

import asyncio
from typing import Any


class SessionRuntime:
    """Live process state for one Lens session.

    The session folder on disk stores durable history. This object stores the
    live agent, active task, and event sequence so a background turn can keep
    running after the user changes the visible session.
    """

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.profile_id: str | None = None
        self.agent: Any | None = None
        self.active_task: asyncio.Task | None = None
        self.active_task_id: str | None = None
        self.active_turn_id: str | None = None
        self.stopped_task_ids: set[str] = set()
        self.event_sequence = 0
        self.hydration_state = "cold"
        self.lock = asyncio.Lock()

    @property
    def is_running(self) -> bool:
        return self.active_task is not None and not self.active_task.done()

    def next_sequence(self) -> int:
        self.event_sequence += 1
        return self.event_sequence


_runtime_registry: dict[str, SessionRuntime] = {}


def _runtime_for(session_id: str) -> SessionRuntime:
    runtime = _runtime_registry.get(session_id)
    if runtime is None:
        runtime = SessionRuntime(session_id)
        _runtime_registry[session_id] = runtime
    return runtime


def _runtime_for_optional(session_id: str | None) -> SessionRuntime | None:
    if not session_id:
        return None
    return _runtime_for(session_id)


def _runtime_running(runtime: SessionRuntime | None) -> bool:
    return runtime is not None and runtime.is_running
