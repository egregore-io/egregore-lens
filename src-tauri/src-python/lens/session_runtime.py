"""Per-session live runtime registry."""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any, Literal

from .session_manifest import SessionManifest


HydrationState = Literal["cold", "hydrating", "ready", "failed"]


@dataclass
class SessionRuntime:
    session_id: str
    manifest: SessionManifest
    agent: Any | None = None
    active_task: asyncio.Task | None = None
    active_turn_id: str | None = None
    active_task_id: str | None = None
    hydration_state: HydrationState = "cold"
    event_sequence: int = 0
    last_used_at: float = field(default_factory=time.time)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    @property
    def is_running(self) -> bool:
        return self.active_task is not None and not self.active_task.done()

    def touch(self) -> None:
        self.last_used_at = time.time()

    def next_sequence(self) -> int:
        self.event_sequence += 1
        return self.event_sequence

    def attach_agent(self, agent: Any) -> None:
        self.agent = agent
        self.hydration_state = "ready"
        self.touch()

    def detach_agent(self, agent: Any | None = None) -> None:
        if agent is None or self.agent is agent:
            self.agent = None
            self.hydration_state = "cold"
        self.touch()


class RuntimeRegistry:
    def __init__(self) -> None:
        self._runtimes: dict[str, SessionRuntime] = {}

    def get(self, session_id: str) -> SessionRuntime | None:
        runtime = self._runtimes.get(session_id)
        if runtime is not None:
            runtime.touch()
        return runtime

    def get_or_create(
        self,
        session_id: str,
        manifest: SessionManifest,
    ) -> SessionRuntime:
        runtime = self._runtimes.get(session_id)
        if runtime is None:
            runtime = SessionRuntime(session_id=session_id, manifest=manifest)
            self._runtimes[session_id] = runtime
        else:
            runtime.manifest = manifest
            runtime.touch()
        return runtime

    def remove(self, session_id: str) -> SessionRuntime | None:
        return self._runtimes.pop(session_id, None)

    def values(self) -> list[SessionRuntime]:
        return list(self._runtimes.values())
