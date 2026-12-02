"""Regression tests for T-662 Python backend memory bounds."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ProcessPoolExecutor

import pytest

from lens_nexus_plugin import backend as backend_mod
from lens_nexus_plugin.pact import artifact_reader
from lens_nexus_plugin.projections import observe


def _make_reader(
    registry: observe.ObserveRegistry,
    idx: int,
    *,
    turn_active: bool = False,
    pending_input: bool = False,
) -> observe.ObserveReader:
    reader = registry.ensure(
        "http://127.0.0.1:4242",
        {"Authorization": "Bearer test"},
        f"agent-{idx}",
        expected_session_id=f"sess-{idx}",
        expected_agent_id=f"aid-{idx}",
    )
    reader.turn_active = turn_active
    reader._events.append({"id": f"m-{idx}", "kind": "text", "text": "payload" * 50})
    reader._seen_event_keys.add(f"ev-{idx}")
    reader._settled_messages.add(f"m-{idx}")
    if pending_input:
        reader._pending_inputs[f"cid-{idx}"] = {"t": "input", "clientMessageId": f"cid-{idx}"}
    return reader


def test_observe_registry_lru_eviction_releases_buffers_and_protects_pending_work(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    registry = observe.ObserveRegistry(max_readers=3)

    r0 = _make_reader(registry, 0)
    r1 = _make_reader(registry, 1, pending_input=True)
    r2 = _make_reader(registry, 2)
    assert len(registry._readers) == 3

    # Touch r0 via lookup so r0 becomes MRU; r1 has pending work, so r2 is the LRU evictable idle reader.
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is r0

    r3 = _make_reader(registry, 3)
    assert len(registry._readers) == 3
    assert r2._stop.is_set()
    assert len(r2._events) == 0
    assert len(r2._seen_event_keys) == 0
    assert len(r2._settled_messages) == 0

    # r0 (MRU) and r1 (protected by pending input) and r3 (new) remain live.
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is r0
    assert registry.lookup("http://127.0.0.1:4242", "aid-1", "sess-1") is r1
    assert registry.lookup("http://127.0.0.1:4242", "aid-3", "sess-3") is r3
    assert registry.lookup("http://127.0.0.1:4242", "aid-2", "sess-2") is None

    # Active-turn readers are preserved over idle ones.
    r0.turn_active = True
    r3.turn_active = False
    r4 = _make_reader(registry, 4)
    assert r3._stop.is_set()
    assert len(r3._events) == 0
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is r0
    assert registry.lookup("http://127.0.0.1:4242", "aid-4", "sess-4") is r4

    registry.stop_all()
    assert len(r0._events) == 0
    assert len(r4._events) == 0


def test_observe_buffer_and_dedupe_bounds_are_tightened():
    assert observe._BUFFER_SIZE <= 300
    assert observe._SEEN_EVENT_LIMIT <= 2048
    assert observe._SETTLED_ID_LIMIT <= 1024
    assert observe._MAX_OBSERVE_READERS >= 1


def test_artifact_reader_cache_bounds_and_idle_executor_retirement(monkeypatch):
    assert artifact_reader._ARTIFACT_CACHE_LIMIT <= 4
    assert artifact_reader._TRANSCRIPT_CACHE_LIMIT <= 8
    assert artifact_reader._CACHE_MEMORY_BYTES <= 8 * 1024 * 1024

    shutdown_calls: list[tuple[bool, bool]] = []

    class FakeExecutor:
        def shutdown(self, *, wait: bool = True, cancel_futures: bool = False) -> None:
            shutdown_calls.append((wait, cancel_futures))

    fake = FakeExecutor()
    monkeypatch.setattr(artifact_reader, "_transcript_process_executor", fake)
    monkeypatch.setattr(artifact_reader, "_transcript_inflight", {})
    monkeypatch.setattr(artifact_reader, "_EXECUTOR_IDLE_S", 0.02)

    artifact_reader._schedule_idle_retirement("transcript")
    deadline = time.monotonic() + 1.0
    while artifact_reader._transcript_process_executor is not None and time.monotonic() < deadline:
        time.sleep(0.01)

    assert artifact_reader._transcript_process_executor is None
    assert shutdown_calls == [(False, False)]


def test_health_cache_is_bounded_and_http_pool_closes_evicted_clients(monkeypatch):
    monkeypatch.setattr(backend_mod, "_health_cache", {})
    monkeypatch.setattr(backend_mod, "_HEALTH_CACHE_LIMIT", 4)

    class _FakeResp:
        status_code = 200

    class _FakeHealthClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args) -> None:
            return None

        async def get(self, url: str):
            return _FakeResp()

    monkeypatch.setattr(backend_mod.httpx, "AsyncClient", _FakeHealthClient)

    async def exercise_health():
        for i in range(10):
            assert await backend_mod._run_gateway_health_probe(f"http://127.0.0.1:{5000 + i}") is True

    asyncio.run(exercise_health())
    assert len(backend_mod._health_cache) <= 4
    assert "http://127.0.0.1:5009" in backend_mod._health_cache

    # Verify _pooled_client schedules aclose() when evicting the oldest client at capacity 8.
    closed: list[str] = []

    class _FakePooledClient:
        def __init__(self, label: str, url: str) -> None:
            self.label = label
            self.base_url = url
            self.is_closed = False

        async def aclose(self) -> None:
            self.is_closed = True
            closed.append(self.label)

    async def exercise_pool():
        be = object.__new__(backend_mod.NexusBackend)
        be._session_source_generation = "gen-1"
        be._control_scope = None
        be._http_pool = {}
        counter = [0]

        async def fake_snapshot():
            i = counter[0]
            counter[0] += 1
            return (f"http://127.0.0.1:{6000 + i}", {"X-Idx": str(i)}, None, None, "gen-1")

        be._resolve_client_snapshot = fake_snapshot  # type: ignore[method-assign]
        be._build_async_client = lambda url, headers, bearer, scope: _FakePooledClient(  # type: ignore[method-assign]
            f"client-{headers['X-Idx']}", url
        )

        for _ in range(10):
            await be._pooled_client()
        await asyncio.sleep(0)
        assert len(be._http_pool) == 8
        assert closed == ["client-0", "client-1"]

    asyncio.run(exercise_pool())
