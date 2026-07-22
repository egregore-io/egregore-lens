"""Process-isolated reads of the plugin's durable PACT projections.

Transcript pages and Session Brief artifacts deliberately use different
single-worker executors, caches, and in-flight maps. A historical artifact
search therefore cannot block chat hydration, and neither path opens a full
ContextTree: both consume Pact v1's bounded ``stream_page`` API.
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
from collections import OrderedDict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Callable

from lens_nexus.pact_recorder import ensure_temporary_pact_safety_limit

_artifact_process_executor: ProcessPoolExecutor | None = None
_transcript_process_executor: ProcessPoolExecutor | None = None
_artifact_executor_lock = threading.Lock()
_transcript_executor_lock = threading.Lock()
_ERROR_KEY = "__lens_nexus_projection_error__"

_artifact_cache: "OrderedDict[tuple[Any, ...], tuple[int, dict[str, Any]]]" = (
    OrderedDict()
)
_transcript_cache: "OrderedDict[tuple[Any, ...], tuple[int, dict[str, Any]]]" = (
    OrderedDict()
)
_artifact_inflight: dict[tuple[int, tuple[Any, ...]], asyncio.Future] = {}
_transcript_inflight: dict[tuple[int, tuple[Any, ...]], asyncio.Future] = {}
_artifact_state_lock = threading.Lock()
_transcript_state_lock = threading.Lock()
_ARTIFACT_CACHE_LIMIT = 8
_TRANSCRIPT_CACHE_LIMIT = 32


def _new_executor() -> ProcessPoolExecutor:
    return ProcessPoolExecutor(
        max_workers=1,
        mp_context=multiprocessing.get_context("spawn"),
        max_tasks_per_child=1,
    )


def _artifact_executor() -> ProcessPoolExecutor:
    global _artifact_process_executor
    with _artifact_executor_lock:
        if _artifact_process_executor is None:
            _artifact_process_executor = _new_executor()
        return _artifact_process_executor


def _transcript_executor() -> ProcessPoolExecutor:
    global _transcript_process_executor
    with _transcript_executor_lock:
        if _transcript_process_executor is None:
            _transcript_process_executor = _new_executor()
        return _transcript_process_executor


def _shutdown_executors() -> None:
    global _artifact_process_executor, _transcript_process_executor
    with _artifact_executor_lock:
        artifact, _artifact_process_executor = _artifact_process_executor, None
    with _transcript_executor_lock:
        transcript, _transcript_process_executor = _transcript_process_executor, None
    for executor in (artifact, transcript):
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)


atexit.register(_shutdown_executors)


def _arm_parent_death(parent_pid: int) -> None:
    if not sys.platform.startswith("linux"):
        return
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(1, signal.SIGKILL) != 0:
            return
        if os.getppid() != parent_pid:
            os._exit(0)
    except Exception:
        return


def _worker_error(exc: Exception) -> dict[str, str]:
    try:
        return {_ERROR_KEY: f"{type(exc).__name__}: {exc}"}
    except Exception:
        return {_ERROR_KEY: type(exc).__name__}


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
    try:
        import pactree

        from lens_nexus.pact_projection import session_artifact_groups_paged

        result = session_artifact_groups_paged(
            pactree,
            Path(sessions_root),
            session_key,
            query=query,
            limit=limit,
        )
        return os.getpid(), result
    except Exception as exc:  # noqa: BLE001 - native exceptions are not picklable
        return os.getpid(), _worker_error(exc)


def _read_transcript_worker(
    parent_pid: int,
    sessions_root: str,
    session_key: str,
    anchor_row_id: str | None,
    anchor_seq: int | None,
    direction: str,
    limit: int,
) -> tuple[int, dict[str, Any]]:
    _arm_parent_death(parent_pid)
    try:
        os.nice(10)
    except OSError:
        pass
    try:
        import pactree

        from lens_nexus.pact_projection import session_transcript_page

        result = session_transcript_page(
            pactree,
            Path(sessions_root),
            session_key,
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=limit,
        )
        return os.getpid(), result
    except Exception as exc:  # noqa: BLE001 - native exceptions are not picklable
        return os.getpid(), _worker_error(exc)


def _snapshot_key(sessions_root: Path, session_key: str) -> tuple[Any, ...]:
    pact_dir = Path(sessions_root) / session_key / "pact"
    files: list[tuple[str, int, int]] = []
    if pact_dir.is_dir():
        for path in sorted(pact_dir.glob("*.pact")):
            try:
                stat = path.stat()
            except OSError:
                continue
            files.append((path.name, stat.st_size, stat.st_mtime_ns))
    return (str(Path(sessions_root).resolve()), session_key, tuple(files))


def _cache_get(
    cache: OrderedDict,
    lock: threading.Lock,
    key: tuple[Any, ...],
) -> tuple[int, dict[str, Any]] | None:
    with lock:
        value = cache.get(key)
        if value is not None:
            cache.move_to_end(key)
        return value


def _cache_put(
    cache: OrderedDict,
    lock: threading.Lock,
    key: tuple[Any, ...],
    value: tuple[int, dict[str, Any]],
    limit: int,
) -> None:
    with lock:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > limit:
            cache.popitem(last=False)


async def _coalesced_read(
    *,
    key: tuple[Any, ...],
    cache: OrderedDict,
    inflight: dict[tuple[int, tuple[Any, ...]], asyncio.Future],
    lock: threading.Lock,
    executor: ProcessPoolExecutor,
    call: Callable[[], tuple[int, dict[str, Any]]],
    cache_limit: int,
) -> tuple[int, dict[str, Any]]:
    cached = _cache_get(cache, lock, key)
    if cached is not None:
        return cached
    loop = asyncio.get_running_loop()
    inflight_key = (id(loop), key)
    with lock:
        future = inflight.get(inflight_key)
        if future is None:
            future = loop.run_in_executor(executor, call)
            inflight[inflight_key] = future
    try:
        value = await asyncio.shield(future)
    finally:
        if future.done():
            with lock:
                if inflight.get(inflight_key) is future:
                    inflight.pop(inflight_key, None)
    error = value[1].get(_ERROR_KEY)
    if isinstance(error, str):
        raise RuntimeError(error)
    _cache_put(cache, lock, key, value, cache_limit)
    return value


def invalidate_session_projection(sessions_root: Path, session_key: str) -> None:
    """Drop cached shadows after a canonical recorder commit."""
    prefix = (str(Path(sessions_root).resolve()), session_key)
    for cache, lock in (
        (_artifact_cache, _artifact_state_lock),
        (_transcript_cache, _transcript_state_lock),
    ):
        with lock:
            for key in list(cache):
                if key[:2] == prefix:
                    cache.pop(key, None)


async def session_artifact_groups_streamed(
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    ensure_temporary_pact_safety_limit(
        Path(sessions_root) / session_key / "pact" / "session.pact"
    )
    normalized_query = query.strip().lower() if query and query.strip() else None
    bounded_limit = min(max(1, int(limit)), 1_000)
    for attempt in range(2):
        base = _snapshot_key(sessions_root, session_key)
        key = (*base, "artifacts", normalized_query, bounded_limit)
        call = functools.partial(
            _read_artifacts_worker,
            os.getpid(),
            str(sessions_root),
            session_key,
            normalized_query,
            bounded_limit,
        )
        _pid, result = await _coalesced_read(
            key=key,
            cache=_artifact_cache,
            inflight=_artifact_inflight,
            lock=_artifact_state_lock,
            executor=_artifact_executor(),
            call=call,
            cache_limit=_ARTIFACT_CACHE_LIMIT,
        )
        if _snapshot_key(sessions_root, session_key) == base or attempt == 1:
            return result
        invalidate_session_projection(sessions_root, session_key)
    raise AssertionError("unreachable artifact projection retry")


async def session_transcript_rows_streamed(
    sessions_root: Path,
    session_key: str,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
) -> dict[str, Any]:
    ensure_temporary_pact_safety_limit(
        Path(sessions_root) / session_key / "pact" / "session.pact"
    )
    bounded_limit = min(max(1, int(limit)), 500)
    for attempt in range(2):
        base = _snapshot_key(sessions_root, session_key)
        key = (
            *base,
            "transcript",
            anchor_row_id,
            anchor_seq,
            direction,
            bounded_limit,
        )
        call = functools.partial(
            _read_transcript_worker,
            os.getpid(),
            str(sessions_root),
            session_key,
            anchor_row_id,
            anchor_seq,
            direction,
            bounded_limit,
        )
        _pid, result = await _coalesced_read(
            key=key,
            cache=_transcript_cache,
            inflight=_transcript_inflight,
            lock=_transcript_state_lock,
            executor=_transcript_executor(),
            call=call,
            cache_limit=_TRANSCRIPT_CACHE_LIMIT,
        )
        if _snapshot_key(sessions_root, session_key) == base or attempt == 1:
            return result
        invalidate_session_projection(sessions_root, session_key)
    raise AssertionError("unreachable transcript projection retry")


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
        min(max(1, int(limit)), 1_000),
    )
    pid, result = await asyncio.get_running_loop().run_in_executor(
        _artifact_executor(), call
    )
    error = result.get(_ERROR_KEY)
    if isinstance(error, str):
        raise RuntimeError(f"artifact projection failed: {error}")
    return pid, result


async def session_artifact_groups_isolated(
    sessions_root: Path,
    session_key: str,
    *,
    query: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    _pid, result = await session_artifact_groups_isolated_with_pid(
        sessions_root, session_key, query=query, limit=limit
    )
    return result


async def session_transcript_rows_isolated_with_pid(
    sessions_root: Path,
    session_key: str,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
) -> tuple[int, dict[str, Any]]:
    call = functools.partial(
        _read_transcript_worker,
        os.getpid(),
        str(sessions_root),
        session_key,
        anchor_row_id,
        anchor_seq,
        direction,
        min(max(1, int(limit)), 500),
    )
    pid, result = await asyncio.get_running_loop().run_in_executor(
        _transcript_executor(), call
    )
    error = result.get(_ERROR_KEY)
    if isinstance(error, str):
        raise RuntimeError(f"session transcript projection failed: {error}")
    return pid, result


async def session_transcript_rows_isolated(
    sessions_root: Path,
    session_key: str,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
) -> dict[str, Any]:
    _pid, result = await session_transcript_rows_isolated_with_pid(
        sessions_root,
        session_key,
        anchor_row_id=anchor_row_id,
        anchor_seq=anchor_seq,
        direction=direction,
        limit=limit,
    )
    return result
