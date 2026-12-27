"""Process-isolated reads of the plugin's durable PACT projections.

Transcript pages and Session Brief artifacts deliberately use different
single-worker executors, caches, and in-flight maps. A historical artifact
search therefore cannot block chat hydration. Transcript pages use PACTBIN2's
indexed ``message_surface`` API, not a full ContextTree or ``open_head_fast``.
Row limits do not bound hydrated payload bytes: disposable reader processes
also have memory/CPU budgets on Linux. Artifacts use indexed selectors and
bounded fields. Linux reads and recording have no lifetime file-size guard.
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
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any, Callable

_artifact_process_executor: ProcessPoolExecutor | None = None
_transcript_process_executor: ProcessPoolExecutor | None = None
_artifact_executor_lock = threading.Lock()
_transcript_executor_lock = threading.Lock()
_artifact_idle_timer: threading.Timer | None = None
_transcript_idle_timer: threading.Timer | None = None
_EXECUTOR_IDLE_S = 30.0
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
_ARTIFACT_CACHE_LIMIT = 4
_TRANSCRIPT_CACHE_LIMIT = 8
_READ_SECONDS = 30
_RESULT_MEMORY_BYTES = 16 * 1024 * 1024
_CACHE_MEMORY_BYTES = 8 * 1024 * 1024


def _limit_reader_resources() -> None:
    if not sys.platform.startswith("linux"):
        return
    import resource

    for kind, budget in (
        (resource.RLIMIT_AS, 768 * 1024 * 1024),
        (resource.RLIMIT_CPU, 30),
    ):
        soft, hard = resource.getrlimit(kind)
        limits = [budget, *(v for v in (soft, hard) if v != resource.RLIM_INFINITY)]
        limit = min(limits)
        resource.setrlimit(kind, (limit, limit))


def _arm_reader_deadline() -> None:
    if sys.platform.startswith("linux"):
        # Default SIGALRM terminates even while native code holds the GIL.
        # Every worker runs one request only, so this never kills a later read.
        signal.signal(signal.SIGALRM, signal.SIG_DFL)
        signal.alarm(_READ_SECONDS)


def _payload_memory(value: Any) -> int:
    size = sys.getsizeof(value)
    if isinstance(value, dict):
        size += sum(_payload_memory(k) + _payload_memory(v) for k, v in value.items())
    elif isinstance(value, (list, tuple)):
        size += sum(_payload_memory(v) for v in value)
    return size


def _guard_reader_result(result: dict[str, Any]) -> dict[str, Any]:
    if _payload_memory(result) > _RESULT_MEMORY_BYTES:
        raise RuntimeError("PACT history page exceeds the reader response memory budget")
    return result


def _new_executor() -> ProcessPoolExecutor:
    return ProcessPoolExecutor(
        max_workers=1,
        mp_context=multiprocessing.get_context("spawn"),
        max_tasks_per_child=1,
        initializer=_limit_reader_resources,
    )


def _cancel_idle_timer_locked(kind: str) -> None:
    global _artifact_idle_timer, _transcript_idle_timer
    if kind == "artifact":
        if _artifact_idle_timer is not None:
            _artifact_idle_timer.cancel()
            _artifact_idle_timer = None
    else:
        if _transcript_idle_timer is not None:
            _transcript_idle_timer.cancel()
            _transcript_idle_timer = None


def _retire_idle_executor(
    kind: str,
    expected_executor: ProcessPoolExecutor | None = None,
) -> None:
    global _artifact_process_executor, _transcript_process_executor
    global _artifact_idle_timer, _transcript_idle_timer
    if kind == "artifact":
        with _artifact_state_lock:
            if _artifact_inflight:
                return
        with _artifact_executor_lock:
            if (
                expected_executor is not None
                and _artifact_process_executor is not expected_executor
            ):
                return
            _artifact_idle_timer = None
            executor, _artifact_process_executor = _artifact_process_executor, None
    else:
        with _transcript_state_lock:
            if _transcript_inflight:
                return
        with _transcript_executor_lock:
            if (
                expected_executor is not None
                and _transcript_process_executor is not expected_executor
            ):
                return
            _transcript_idle_timer = None
            executor, _transcript_process_executor = _transcript_process_executor, None
    if executor is not None:
        executor.shutdown(wait=False, cancel_futures=False)


def _schedule_idle_retirement(
    kind: str,
    expected_executor: ProcessPoolExecutor | None = None,
) -> None:
    global _artifact_idle_timer, _transcript_idle_timer
    delay = max(0.01, float(_EXECUTOR_IDLE_S))
    lock = _artifact_executor_lock if kind == "artifact" else _transcript_executor_lock
    with lock:
        current = (
            _artifact_process_executor
            if kind == "artifact"
            else _transcript_process_executor
        )
        if current is None:
            _cancel_idle_timer_locked(kind)
            return
        target = expected_executor if expected_executor is not None else current
        if current is not target:
            return
        _cancel_idle_timer_locked(kind)
        timer = threading.Timer(delay, _retire_idle_executor, args=(kind, target))
        timer.daemon = True
        if kind == "artifact":
            _artifact_idle_timer = timer
        else:
            _transcript_idle_timer = timer
        timer.start()


def _artifact_executor() -> ProcessPoolExecutor:
    global _artifact_process_executor
    with _artifact_executor_lock:
        _cancel_idle_timer_locked("artifact")
        if _artifact_process_executor is None:
            _artifact_process_executor = _new_executor()
        return _artifact_process_executor


def _transcript_executor() -> ProcessPoolExecutor:
    global _transcript_process_executor
    with _transcript_executor_lock:
        _cancel_idle_timer_locked("transcript")
        if _transcript_process_executor is None:
            _transcript_process_executor = _new_executor()
        return _transcript_process_executor


def _shutdown_executors() -> None:
    global _artifact_process_executor, _transcript_process_executor
    with _artifact_executor_lock:
        _cancel_idle_timer_locked("artifact")
        artifact, _artifact_process_executor = _artifact_process_executor, None
    with _transcript_executor_lock:
        _cancel_idle_timer_locked("transcript")
        transcript, _transcript_process_executor = _transcript_process_executor, None
    for executor in (artifact, transcript):
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)


def _discard_broken_executor(executor: ProcessPoolExecutor) -> None:
    global _artifact_process_executor, _transcript_process_executor
    with _artifact_executor_lock:
        if _artifact_process_executor is executor:
            _artifact_process_executor = None
    with _transcript_executor_lock:
        if _transcript_process_executor is executor:
            _transcript_process_executor = None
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
    _arm_reader_deadline()
    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    try:
        import pactree

        from .pact_projection import session_artifact_groups_paged

        result = session_artifact_groups_paged(
            pactree,
            Path(sessions_root),
            session_key,
            query=query,
            limit=limit,
        )
        return os.getpid(), _guard_reader_result(result)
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
    _arm_reader_deadline()
    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    try:
        import pactree

        from .pact_projection import session_transcript_page

        result = session_transcript_page(
            pactree,
            Path(sessions_root),
            session_key,
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=limit,
        )
        return os.getpid(), _guard_reader_result(result)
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
        while len(cache) > limit or sum(
            _payload_memory(entry) for entry in cache.values()
        ) > _CACHE_MEMORY_BYTES:
            cache.popitem(last=False)


async def _coalesced_read(
    *,
    key: tuple[Any, ...],
    cache: OrderedDict,
    inflight: dict[tuple[int, tuple[Any, ...]], asyncio.Future],
    lock: threading.Lock,
    executor: ProcessPoolExecutor | None = None,
    executor_factory: Callable[[], ProcessPoolExecutor] | None = None,
    call: Callable[[], tuple[int, dict[str, Any]]],
    cache_limit: int,
) -> tuple[int, dict[str, Any]]:
    cached = _cache_get(cache, lock, key)
    if cached is not None:
        return cached
    loop = asyncio.get_running_loop()
    inflight_key = (id(loop), key)
    future = None
    active_executor: ProcessPoolExecutor | None = executor
    scheduled_new_work = False
    try:
        with lock:
            future = inflight.get(inflight_key)
            if future is None:
                if active_executor is None:
                    if executor_factory is None:
                        raise RuntimeError("projection read requires an executor")
                    active_executor = executor_factory()
                future = loop.run_in_executor(active_executor, call)
                inflight[inflight_key] = future
                scheduled_new_work = True
        value = await asyncio.shield(future)
    except BrokenProcessPool as exc:
        if active_executor is not None:
            _discard_broken_executor(active_executor)
        raise RuntimeError(
            "PACT history reader process stopped (time/memory limit or native failure); "
            "saved history was not changed. Retry history to open a new reader."
        ) from exc
    finally:
        if future is not None and future.done():
            with lock:
                if inflight.get(inflight_key) is future:
                    inflight.pop(inflight_key, None)
        if scheduled_new_work and active_executor is not None:
            if cache is _artifact_cache:
                _schedule_idle_retirement("artifact", active_executor)
            elif cache is _transcript_cache:
                _schedule_idle_retirement("transcript", active_executor)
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
    _ensure_indexed_read_safety(Path(sessions_root) / session_key / "pact" / "session.pact")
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
            executor_factory=_artifact_executor,
            call=call,
            cache_limit=_ARTIFACT_CACHE_LIMIT,
        )
        if _snapshot_key(sessions_root, session_key) == base or attempt == 1:
            return result
        invalidate_session_projection(sessions_root, session_key)
    raise AssertionError("unreachable artifact projection retry")


def _ensure_indexed_read_safety(path: Path) -> None:
    try:
        with path.open("rb") as handle:
            indexed = handle.read(8) == b"PACTBIN2"
        if not indexed:
            raise RuntimeError(
                "Saved Nexus history requires PACTBIN2; the existing file has an "
                "unsupported or invalid header. It was not modified."
            )
    except FileNotFoundError:
        indexed = False
    if not indexed or not sys.platform.startswith("linux"):
        # The native handle validates PACTBIN2 metadata; magic is not validation.
        # Retain the old protection where OS resource budgets are unavailable.
        _ensure_unbudgeted_read_safety(path)


def _ensure_unbudgeted_read_safety(path: Path) -> None:
    """Legacy read-only fallback for platforms without process budgets.

    This is not a recording limit and is not used for Linux PACTBIN2 reads.
    """
    limit = 8 * 1024 * 1024
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        return
    if size > limit:
        raise RuntimeError(
            f"{path} exceeds the temporary PACT safety limit ({limit} bytes); "
            "this platform lacks isolated read resource budgets"
        )


async def session_transcript_rows_streamed(
    sessions_root: Path,
    session_key: str,
    *,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
) -> dict[str, Any]:
    _ensure_indexed_read_safety(Path(sessions_root) / session_key / "pact" / "session.pact")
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
            executor_factory=_transcript_executor,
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
