"""Process-local Lens handles for Egregore session runners."""

from __future__ import annotations

from typing import Any


class SessionRuntime:
    """Thin Lens handle for one Egregore session runner.

    Egregore owns the runtime lane. Lens keeps this handle so IPC commands can
    find the selected wrapper and route UI events, but active task state,
    turn ids, stopped ids, locks, and event sequencing delegate to the
    underlying Egregore ``SessionRunner`` whenever an agent is attached.
    """

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self._agent: Any | None = None
        self._runner: Any | None = None
        self._profile_id: str | None = None
        self._active_task: Any | None = None
        self._active_task_id: str | None = None
        self._active_turn_id: str | None = None
        self._stopped_task_ids: set[str] = set()
        self._event_sequence = 0
        self._hydration_state = "cold"

    @property
    def runner(self) -> Any | None:
        return self._runner

    @property
    def agent(self) -> Any | None:
        return self._agent

    @agent.setter
    def agent(self, value: Any | None) -> None:
        self._agent = value
        if value is None:
            if self._runner is not None and not self._runner.is_running:
                self._runner = None
            return
        self._runner = self._resolve_runner(value)
        if self._runner is not None:
            self._runner.hydration_state = self.hydration_state
            if self._profile_id is not None:
                self._runner.profile_id = self._profile_id

    @property
    def profile_id(self) -> str | None:
        if self._runner is not None:
            return self._runner.profile_id
        return self._profile_id

    @profile_id.setter
    def profile_id(self, value: str | None) -> None:
        self._profile_id = value
        if self._runner is not None:
            self._runner.profile_id = value

    @property
    def hydration_state(self) -> str:
        if self._runner is not None:
            return self._runner.hydration_state
        return self._hydration_state

    @hydration_state.setter
    def hydration_state(self, value: str) -> None:
        self._hydration_state = value
        if self._runner is not None:
            self._runner.hydration_state = value

    @property
    def active_task(self) -> Any | None:
        if self._runner is not None:
            return self._runner.active_task
        return self._active_task

    @active_task.setter
    def active_task(self, value: Any | None) -> None:
        self._active_task = value
        if self._runner is not None:
            self._runner.active_task = value

    @property
    def active_task_id(self) -> str | None:
        if self._runner is not None:
            return self._runner.active_task_id
        return self._active_task_id

    @active_task_id.setter
    def active_task_id(self, value: str | None) -> None:
        self._active_task_id = value
        if self._runner is not None:
            self._runner.active_task_id = value

    @property
    def active_turn_id(self) -> str | None:
        if self._runner is not None:
            return self._runner.active_turn_id
        return self._active_turn_id

    @active_turn_id.setter
    def active_turn_id(self, value: str | None) -> None:
        self._active_turn_id = value
        if self._runner is not None:
            self._runner.active_turn_id = value

    @property
    def lens_task(self) -> Any | None:
        """Lens wrapper task for the UI turn, independent of runner internals."""

        return self._active_task

    @property
    def lens_task_id(self) -> str | None:
        """Task id returned to the frontend for the UI turn."""

        return self._active_task_id

    def clear_lens_task_state(self, task_id: str | None = None) -> None:
        """Clear Lens wrapper task state without mutating the runner lane."""

        if task_id is not None and self._active_task_id != task_id:
            return
        self._active_task = None
        self._active_task_id = None
        self._active_turn_id = None

    @property
    def stopped_task_ids(self) -> set[str]:
        if self._runner is not None:
            return self._runner.stopped_task_ids
        return self._stopped_task_ids

    @property
    def lock(self) -> Any:
        if self._runner is not None:
            return self._runner.lock
        # Lazily allocate only for cold handles. Once an agent attaches the
        # runner lock replaces this fallback.
        import asyncio

        lock = getattr(self, "_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._lock = lock
        return lock

    @property
    def is_running(self) -> bool:
        lens_running = self._active_task is not None and not self._active_task.done()
        if self._runner is not None:
            return bool(self._runner.is_running or lens_running)
        return lens_running

    def next_sequence(self) -> int:
        if self._runner is not None:
            return self._runner.next_sequence()
        self._event_sequence += 1
        return self._event_sequence

    def _resolve_runner(self, wrapper: Any) -> Any | None:
        """Return the Egregore SessionRunner for this wrapper/session."""

        agent = getattr(wrapper, "_agent", wrapper)
        session_factory = getattr(agent, "session", None)
        if not callable(session_factory):
            return None
        session = session_factory(session_id=self.session_id)
        runner = getattr(session, "_runner", None)
        if runner is not None:
            try:
                runner.attach_agent(agent)
            except Exception:
                # attach_agent rejects swaps during active turns. In that case
                # keep the existing runner as authority and let the caller's
                # normal running guard surface the conflict.
                pass
        return runner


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


def release_runtime_task_state(
    runtime: SessionRuntime | None,
    task_id: str,
) -> tuple[bool, str | None]:
    """Release a Lens wrapper task without hiding queued runner work.

    Lens still has a thin wrapper task around the Egregore session runner. When
    that wrapper finishes, the UI must only become idle if the underlying runner
    is actually idle too. Otherwise queued/running work can disappear from the
    header even though the session still has work to process.
    """

    if runtime is not None and runtime.lens_task_id == task_id:
        runtime.clear_lens_task_state(task_id)
    if runtime is not None and runtime.active_task_id == task_id:
        runtime.active_task = None
        runtime.active_task_id = None
        runtime.active_turn_id = None
    still_running = bool(runtime is not None and runtime.is_running)
    active_task_id = runtime.active_task_id if still_running and runtime is not None else None
    return still_running, active_task_id
