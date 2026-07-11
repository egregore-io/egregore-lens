"""Process-isolated reads of the plugin's durable PACT artifact projection.

Legacy Nexus recordings can require gigabytes of transient pactree state to
open/select. Running that work in the Electron bridge process blocks its
asyncio loop and retains the allocator high-water mark, turning a right-rail
artifact read into apparent WebSocket latency. One single-worker executor
serializes reads; ``max_tasks_per_child=1`` releases the heavy address space
after every result while a parent-death signal prevents orphan readers.
"""

from __future__ import annotations

import asyncio
import atexit
import ctypes
import functools
import multiprocessing
import os
import signal
import sys
import threading
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

_executor: ProcessPoolExecutor | None = None
_executor_lock = threading.Lock()


def _artifact_executor() -> ProcessPoolExecutor:
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ProcessPoolExecutor(
                max_workers=1,
                mp_context=multiprocessing.get_context("spawn"),
                max_tasks_per_child=1,
            )
        return _executor


def _shutdown_executor() -> None:
    global _executor
    with _executor_lock:
        executor, _executor = _executor, None
    if executor is not None:
        executor.shutdown(wait=False, cancel_futures=True)


atexit.register(_shutdown_executor)


def _arm_parent_death(parent_pid: int) -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        # Linux prctl(PR_SET_PDEATHSIG, SIGKILL). Check PPID again after
        # arming to close the fork/parent-exit race.
        if libc.prctl(1, signal.SIGKILL) != 0:
            return
        if os.getppid() != parent_pid:
            os._exit(0)
    except Exception:
        return


def _read_artifacts_worker(
    parent_pid: int,
    sessions_root: str,
    session_key: str,
    query: str | None,
    limit: int,
) -> tuple[int, dict[str, Any]]:
    _arm_parent_death(parent_pid)
    try:
        os.nice(10)
    except OSError:
        pass

    import pactree
    import pactree.components  # noqa: F401 — populate the public engine surface
    import pactree.context.base  # noqa: F401

    from lens_nexus.artifacts import session_artifact_groups

    return (
        os.getpid(),
        session_artifact_groups(
            pactree,
            Path(sessions_root),
            session_key,
            query=query,
            limit=limit,
        ),
    )


async def session_artifact_groups_isolated_with_pid(
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> tuple[int, dict[str, Any]]:
    call = functools.partial(
        _read_artifacts_worker,
        os.getpid(),
        str(sessions_root),
        session_key,
        query,
        limit,
    )
    return await asyncio.get_running_loop().run_in_executor(
        _artifact_executor(), call
    )


async def session_artifact_groups_isolated(
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    _pid, result = await session_artifact_groups_isolated_with_pid(
        sessions_root,
        session_key,
        query=query,
        limit=limit,
    )
    return result
