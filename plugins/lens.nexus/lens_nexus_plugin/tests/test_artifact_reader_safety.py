"""Resource isolation and recovery of the actual projection process pool."""

import asyncio
import os
import sys
import time
from concurrent.futures.process import BrokenProcessPool

import pytest

from lens_nexus_plugin.pact import artifact_reader as reader


def _process_limits():
    import resource

    return (
        resource.getrlimit(resource.RLIMIT_AS),
        resource.getrlimit(resource.RLIMIT_CPU),
    )


def _crash():
    os._exit(1)


def _healthy():
    return os.getpid(), {"events": []}


def _blocked_native_read():
    reader._READ_SECONDS = 1
    reader._arm_reader_deadline()
    time.sleep(10)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux resource limits")
def test_wall_clock_budget_terminates_blocked_reader():
    executor = reader._new_executor()
    try:
        with pytest.raises(BrokenProcessPool):
            executor.submit(_blocked_native_read).result(timeout=5)
    finally:
        executor.shutdown(wait=True)


def test_result_and_cache_memory_budgets(monkeypatch):
    monkeypatch.setattr(reader, "_RESULT_MEMORY_BYTES", 1024, raising=False)
    with pytest.raises(RuntimeError, match="page exceeds"):
        reader._guard_reader_result({"events": [{"text": "x" * 2048}]})
    monkeypatch.setattr(reader, "_CACHE_MEMORY_BYTES", 3072, raising=False)
    cache = reader.OrderedDict()
    for key in range(8):
        reader._cache_put(
            cache, reader.threading.Lock(), (key,), (1, {"text": "x" * 1024}), 32
        )
    assert len(cache) < 8
    assert list(cache)[-1] == (7,)
    assert sum(reader._payload_memory(value) for value in cache.values()) <= 3072


@pytest.mark.skipif(sys.platform != "linux", reason="Linux resource limits")
def test_reader_process_limits_memory_and_cpu():
    executor = reader._new_executor()
    try:
        memory, cpu = executor.submit(_process_limits).result(timeout=10)
        assert 0 < memory[0] <= 768 * 1024 * 1024
        assert 0 < cpu[0] <= 30
    finally:
        executor.shutdown(wait=True)


def test_dead_reader_is_replaced_for_retry_without_caching_failure(monkeypatch):
    executor = reader._new_executor()
    monkeypatch.setattr(reader, "_transcript_process_executor", executor)
    cache = reader.OrderedDict()
    inflight = {}
    lock = reader.threading.Lock()

    async def read(call):
        return await reader._coalesced_read(
            key=("recovery",),
            cache=cache,
            inflight=inflight,
            lock=lock,
            executor=reader._transcript_executor(),
            call=call,
            cache_limit=1,
        )

    try:
        with pytest.raises(RuntimeError, match="reader process stopped"):
            asyncio.run(read(_crash))
        assert cache == {}
        assert inflight == {}
        pid, result = asyncio.run(read(_healthy))
        assert pid != os.getpid()
        assert result == {"events": []}
        assert reader._transcript_process_executor is not executor
    finally:
        executor.shutdown(wait=True)
        replacement = reader._transcript_process_executor
        if replacement is not None and replacement is not executor:
            replacement.shutdown(wait=True)


@pytest.mark.parametrize("header", [b"PACTBIN1", b"not-pact", b"PACT"])
def test_existing_nonindexed_history_fails_instead_of_becoming_empty(tmp_path, header):
    path = tmp_path / "session" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    path.write_bytes(header)
    with pytest.raises(RuntimeError, match="requires PACTBIN2"):
        asyncio.run(reader.session_transcript_rows_streamed(tmp_path, "session"))
