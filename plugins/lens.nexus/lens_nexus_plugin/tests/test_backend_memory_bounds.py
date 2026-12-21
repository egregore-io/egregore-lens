"""Regression tests for Python backend memory bounds."""

from __future__ import annotations

import asyncio
import threading
import time
from collections import OrderedDict
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor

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
    parked: bool = False,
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
    if parked:
        reader.mark_parked()
    return reader


def test_observe_registry_lru_eviction_releases_buffers_and_protects_pending_work(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    registry = observe.ObserveRegistry(max_readers=3)

    recently_used = _make_reader(registry, 0, parked=True)
    pending_input_reader = _make_reader(registry, 1, pending_input=True, parked=True)
    least_recent = _make_reader(registry, 2, parked=True)
    assert len(registry._readers) == 3

    # Touch recently_used via lookup so recently_used becomes MRU; pending_input_reader has pending work, so least_recent is the LRU evictable parked reader.
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is recently_used

    active_reader = _make_reader(registry, 3)
    assert len(registry._readers) == 3
    assert least_recent._stop.is_set()
    assert len(least_recent._events) == 0
    assert len(least_recent._seen_event_keys) == 0
    assert len(least_recent._settled_messages) == 0

    # recently_used (MRU parked), pending_input_reader (protected by pending input), and active_reader (new active) remain live.
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is recently_used
    assert registry.lookup("http://127.0.0.1:4242", "aid-1", "sess-1") is pending_input_reader
    assert registry.lookup("http://127.0.0.1:4242", "aid-3", "sess-3") is active_reader
    assert registry.lookup("http://127.0.0.1:4242", "aid-2", "sess-2") is None

    # Active-turn parked readers are preserved over idle parked ones; ensure() also unparks.
    recently_used.turn_active = True
    assert registry.park("agent-3", "sess-3", expected_agent_id="aid-3", base_url="http://127.0.0.1:4242") is True
    active_reader.turn_active = False
    newest_reader = _make_reader(registry, 4)
    assert active_reader._stop.is_set()
    assert len(active_reader._events) == 0
    assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is recently_used
    assert registry.lookup("http://127.0.0.1:4242", "aid-4", "sess-4") is newest_reader

    registry.stop_all()
    assert len(recently_used._events) == 0
    assert len(newest_reader._events) == 0


def test_observe_buffer_and_dedupe_bounds_are_tightened():
    assert observe._BUFFER_SIZE <= 300
    assert observe._SEEN_EVENT_LIMIT <= 2048
    assert observe._SETTLED_ID_LIMIT <= 1024
    assert observe._MAX_OBSERVE_READERS >= 1


def test_overflow_does_not_stop_unparked_running_turns_or_leased_readers(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    registry = observe.ObserveRegistry(max_readers=2)
    first = _make_reader(registry, 0, turn_active=False)
    second = _make_reader(registry, 1, turn_active=True)
    try:
        # Unparked idle readers (mounted panes) and running turns are never evicted on overflow.
        third = _make_reader(registry, 2)
        assert not first._stop.is_set()
        assert not second._stop.is_set()
        assert registry.lookup("http://127.0.0.1:4242", "aid-0", "sess-0") is first
        assert registry.lookup("http://127.0.0.1:4242", "aid-1", "sess-1") is second
        assert registry.lookup("http://127.0.0.1:4242", "aid-2", "sess-2") is third

        # Active leases also protect a positively parked idle reader from eviction until released.
        second.turn_active = False
        with first.lease(), second.lease(), third.lease():
            assert registry.park("agent-0", "sess-0", expected_agent_id="aid-0", base_url="http://127.0.0.1:4242") is True
            assert registry.park("agent-1", "sess-1", expected_agent_id="aid-1", base_url="http://127.0.0.1:4242") is True
            assert registry.park("agent-2", "sess-2", expected_agent_id="aid-2", base_url="http://127.0.0.1:4242") is True
            fourth = _make_reader(registry, 3)
            assert not first._stop.is_set()
            assert not second._stop.is_set()
            assert not third._stop.is_set()
            assert registry.lookup("http://127.0.0.1:4242", "aid-3", "sess-3") is fourth

        # Once idle, parked, and unleased, subsequent ensure reaps parked overflow back within cap.
        _make_reader(registry, 4)
        assert len(registry._readers) == 2
        assert first._stop.is_set()
        assert second._stop.is_set()
        assert third._stop.is_set()
    finally:
        registry.stop_all()


def test_production_rpc_holds_reader_lease_against_concurrent_park(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    registry = observe.ObserveRegistry(max_readers=1)
    be = object.__new__(backend_mod.NexusBackend)
    be._observers = registry
    be._bind_session_stream_emitter = lambda _app: None  # type: ignore[method-assign]
    url = "http://127.0.0.1:4242"

    reader = _make_reader(registry, 0)
    monkeypatch.setattr(reader, "send_commands_list", lambda: None)

    async def fake_session_reader(*_args, **_kwargs):
        return reader

    be._session_reader = fake_session_reader  # type: ignore[method-assign]
    lease_seen_during_poll: list[bool] = []
    polls = 0

    def fake_catalog():
        nonlocal polls
        polls += 1
        if polls == 1:
            return None
        # Concurrent park + overflow while commands() is awaiting reply:
        # production _lease_reader must keep the reader protected.
        lease_seen_during_poll.append(reader.has_pending_work())
        registry.park("agent-0", "sess-0", expected_agent_id="aid-0", base_url=url)
        _make_reader(registry, 1)
        assert not reader._stop.is_set()
        return {"catalogVersion": "1", "commands": []}

    monkeypatch.setattr(reader, "catalog", fake_catalog)

    async def exercise():
        result = await be.commands(
            backend_mod.NexusObserveArgs(name="agent-0", agentId="aid-0", sessionId="sess-0"),
            object(),
        )
        assert result.commands == []

    try:
        asyncio.run(exercise())
        assert lease_seen_during_poll == [True]
        assert not reader.has_pending_work()
        # After RPC finishes and releases its lease, parked overflow reaps reader 0.
        _make_reader(registry, 2)
        assert reader._stop.is_set()
    finally:
        registry.stop_all()


def test_command_service_store_uses_appspace_configured_as_sole_witness(monkeypatch):
    import sys
    from types import SimpleNamespace
    import lens.appspace as lens_appspace
    from lens.runtime import command as command_mod

    class _ProbeService(command_mod.CommandService):
        name = "health"

    svc = _ProbeService()
    fake_real_store = {"active": "stale-default"}
    fake_eg_mod = SimpleNamespace(current=SimpleNamespace(store=fake_real_store))
    monkeypatch.setitem(sys.modules, "egregore", SimpleNamespace(appspace=fake_eg_mod))
    monkeypatch.setitem(sys.modules, "egregore.core.appspace", fake_eg_mod)
    monkeypatch.setitem(sys.modules, "egregore.appspace", fake_eg_mod)
    monkeypatch.setattr(lens_appspace, "is_egregore_configured", lambda: False)
    monkeypatch.setattr(command_mod, "_LAZY_STORE", {})

    # Incidental Egregore module presence must NOT switch away from _LAZY_STORE before configuration completes.
    assert svc.store is command_mod._LAZY_STORE
    svc.store["active"] = "cold-write"

    # On configuration handoff, cold-store writes win over pre-existing entries.
    command_mod._sync_lazy_store_to_egregore()
    assert fake_real_store["active"] == "cold-write"
    assert command_mod._LAZY_STORE == {}

    monkeypatch.setattr(lens_appspace, "is_egregore_configured", lambda: True)
    assert svc.store is fake_real_store


def test_observe_park_reclaims_warm_overflow_fences_stale_releases_and_defers_leased_stop(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace
    from lens_nexus_plugin import lane_history

    monkeypatch.setattr(observe.ObserveReader, "_run", lambda self: None)
    registry = observe.ObserveRegistry(max_readers=8)
    be = object.__new__(backend_mod.NexusBackend)
    be._observers = registry
    be._session_source_generation = registry.source_generation
    be._live_write_epoch = 0
    be._live_writer_id = "test-writer"
    be._host = SimpleNamespace(storage_dir=tmp_path, storage={})
    be._scoped_bearer = lambda _url: "test"  # type: ignore[method-assign]
    be._scoped_pair = lambda _url: (None, None)  # type: ignore[method-assign]
    be._bind_session_stream_emitter = lambda _app: None  # type: ignore[method-assign]
    be._channel_history_viewer = lambda _url: "viewer-1"  # type: ignore[method-assign]
    be._will_await_cached_live_stream_id = lambda *_a, **_kw: False  # type: ignore[method-assign]
    be._control_scope = None
    url = "http://127.0.0.1:4242"

    async def fake_cached_stream_id(*_args, **_kwargs):
        return None

    async def fake_fence(*_args, **_kwargs):
        return None

    async def fake_check_source(*_args, **_kwargs):
        return None

    async def fake_resolve_snapshot():
        return (url, {"Authorization": "Bearer test"}, "test", None, registry.source_generation)

    async def fake_nexus():
        return SimpleNamespace(
            configured_gateway=url,
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    be._cached_live_stream_id = fake_cached_stream_id  # type: ignore[method-assign]
    be._fence_observer_read = fake_fence  # type: ignore[method-assign]
    be._check_captured_source = fake_check_source  # type: ignore[method-assign]
    be._resolve_client_snapshot = fake_resolve_snapshot  # type: ignore[method-assign]
    be._nexus = fake_nexus  # type: ignore[method-assign]
    be._ws_protocols = lambda *_a, **_kw: ()  # type: ignore[method-assign]

    async def exercise():
        async def open_lane(idx: int, epoch: int = 1):
            return await be.observe_tail(
                backend_mod.NexusObserveArgs(
                    name=f"lane-{idx}",
                    agentId=f"aid-{idx}",
                    sessionId=f"sess-{idx}",
                    expectedGatewayUrl=url,
                    observerEpoch=epoch,
                ),
                object(),
            )

        async def park_lane(idx: int, epoch: int = 1, source_gen: str | None = None):
            return await be.observe_park(
                backend_mod.NexusObserveArgs(
                    name=f"lane-{idx}",
                    agentId=f"aid-{idx}",
                    sessionId=f"sess-{idx}",
                    gateway=url,
                    observerEpoch=epoch,
                    sourceGeneration=source_gen,
                ),
                object(),
            )

        # 4 mounted active lanes stay open.
        for i in range(4):
            await open_lane(i, epoch=1)

        # 5 lanes open, receive live rows, then close into warm state via observe_park.
        # Total 4 active + 5 warm exceeds cap 8 -> oldest warm lane (lane-4) is reclaimed
        # AFTER its live tail was durably checkpointed to SQLite.
        for i in range(4, 9):
            await open_lane(i, epoch=1)
            r = registry.lookup(url, f"aid-{i}", f"sess-{i}")
            assert r is not None
            r._events.append(
                {"id": f"ev-{i}", "role": "agent", "when": 100 + i, "text": f"checkpoint-{i}"}
            )
            await park_lane(i, epoch=1)

        assert len(registry._readers) == 8
        # All 4 mounted active lanes are preserved.
        for i in range(4):
            r = registry.lookup(url, f"aid-{i}", f"sess-{i}")
            assert r is not None and not r._stop.is_set() and not r.parked
        # Oldest warm lane (lane-4) was evicted to enforce cap 8, and its tail is durably saved.
        assert registry.lookup(url, "aid-4", "sess-4") is None
        saved = lane_history.LaneHistoryStore(tmp_path, url).read(("viewer-1", "aid-4", "sess-4"), "live")
        assert isinstance(saved, dict) and any(row.get("text") == "checkpoint-4" for row in saved.get("events", []))

        # Reopening a parked warm lane (lane-5) at epoch=2 unparks it; a late stale
        # observe_park(epoch=1) or wrong sourceGeneration MUST NOT re-park it.
        await open_lane(5, epoch=2)
        reopened = registry.lookup(url, "aid-5", "sess-5")
        assert reopened is not None and not reopened.parked
        await park_lane(5, epoch=1)
        assert not reopened.parked
        await park_lane(5, epoch=2, source_gen="stale-gen")
        assert not reopened.parked

        # Single unowned RPC acquisition on a closed lane (lane-99) is born parked,
        # protected by its RPC lease, and immediately reaped upon exit when over cap.
        leased_seen: list[observe.ObserveReader] = []

        async def fake_session_reader_real():
            r = await be._session_reader("lane-99", "sess-99", "aid-99")
            leased_seen.append(r)
            assert r.parked
            return r

        leased = await fake_session_reader_real()
        with backend_mod._lease_reader(leased, registry):
            assert leased.has_pending_work()
            # Explicit observe_stop during an active RPC lease defers stop until lease exit.
            await be.observe_stop(
                backend_mod.NexusObserveArgs(
                    name="lane-99", agentId="aid-99", sessionId="sess-99", gateway=url
                ),
                object(),
            )
            assert not leased._stop.is_set()
            assert registry.lookup(url, "aid-99", "sess-99") is None
        # Once the RPC lease releases, the deferred stop completes cleanly.
        assert leased._stop.is_set()

    try:
        asyncio.run(exercise())
    finally:
        registry.stop_all()


def test_transcript_cache_hit_does_not_cancel_idle_retirement(tmp_path, monkeypatch):
    worker = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(artifact_reader, "_transcript_process_executor", worker)
    monkeypatch.setattr(artifact_reader, "_transcript_idle_timer", None)
    monkeypatch.setattr(artifact_reader, "_transcript_cache", OrderedDict())
    monkeypatch.setattr(artifact_reader, "_transcript_inflight", {})
    monkeypatch.setattr(artifact_reader, "_EXECUTOR_IDLE_S", 0.03)
    reads = []

    def read(*args):
        reads.append(args)
        return 1, {"rows": []}

    monkeypatch.setattr(artifact_reader, "_read_transcript_worker", read)

    async def exercise():
        read_page = artifact_reader.session_transcript_rows_streamed
        assert await read_page(tmp_path, "one") == {"rows": []}
        assert await read_page(tmp_path, "one") == {"rows": []}
        assert len(reads) == 1
        await asyncio.sleep(0.2)
        assert artifact_reader._transcript_process_executor is None

    try:
        asyncio.run(exercise())
    finally:
        timer = artifact_reader._transcript_idle_timer
        if timer is not None:
            timer.cancel()
        worker.shutdown()


def test_stale_idle_timer_does_not_retire_replacement_executor(monkeypatch):
    retired_calls: list[str] = []

    class FakeExecutor:
        def __init__(self, label: str) -> None:
            self.label = label

        def shutdown(self, *, wait: bool = True, cancel_futures: bool = False) -> None:
            retired_calls.append(self.label)

    old_exec = FakeExecutor("old")
    new_exec = FakeExecutor("new")
    monkeypatch.setattr(artifact_reader, "_transcript_process_executor", new_exec)
    monkeypatch.setattr(artifact_reader, "_transcript_inflight", {})

    artifact_reader._retire_idle_executor("transcript", old_exec)
    assert artifact_reader._transcript_process_executor is new_exec
    assert retired_calls == []

    artifact_reader._retire_idle_executor("transcript", new_exec)
    assert artifact_reader._transcript_process_executor is None
    assert retired_calls == ["new"]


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

        # A leased pooled client is NOT closed while evicted in-flight; it closes upon lease release.
        borrowed = next(iter(be._http_pool.values()))
        be._acquire_pooled_client_lease(borrowed)
        await be._pooled_client()
        await asyncio.sleep(0)
        assert borrowed.is_closed is False
        be._release_pooled_client_lease(borrowed)
        await asyncio.sleep(0)
        assert borrowed.is_closed is True

    asyncio.run(exercise_pool())
