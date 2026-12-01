import asyncio
import threading
from types import SimpleNamespace

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus_plugin import runtime_watches as module
from lens_nexus_plugin.runtime_watches import RuntimeWatchRegistry


def test_watch_lifetime_revokes_late_callbacks_and_preserves_other_watch(monkeypatch):
    streams = []
    class Stream:
        def __init__(self, *args, **kwargs):
            self.ready = threading.Event()
            self.closed = threading.Event()
            streams.append(self)
        async def run(self, emit):
            self.emit = emit
            self.loop = asyncio.get_running_loop()
            self.done = asyncio.Event()
            self.ready.set()
            await self.done.wait()
            self.closed.set()
        def invalidate(self):
            self.loop.call_soon_threadsafe(self.done.set)
    monkeypatch.setattr(module, "RuntimeSnapshotStream", Stream, raising=False)
    registry, received = RuntimeWatchRegistry(), []
    auth = NexusAuth(bearer="test", gateway="http://localhost:1")
    try:
        registry.start("one", auth.gateway, "a", auth, received.append)
        registry.start("two", auth.gateway, "b", auth, received.append)
        assert len(streams) == 2, "watch commands must start portable readers"
        assert all(s.ready.wait(2) for s in streams)
        streams[0].emit({"kind": "connecting", "subscriptionId": "first"})
        assert received[-1]["watchId"] == "one"
        registry.stop("one")
        before = list(received)
        streams[0].emit({"kind": "frame", "subscriptionId": "first"})
        assert received == before
        streams[1].emit({"kind": "connecting", "subscriptionId": "second"})
        assert received[-1]["watchId"] == "two"
        registry.invalidate_all()
        assert received[-1] == {"watchId": "two", "gatewayUrl": auth.gateway, "agentId": "b", "kind": "closed"}
        before = list(received)
        streams[1].emit({"kind": "frame", "subscriptionId": "second"})
        assert received == before
        assert all(s.closed.wait(2) for s in streams)
    finally:
        registry.invalidate_all()


def test_rejects_duplicate_watch_before_starting_another_reader(monkeypatch):
    class Stream:
        async def run(self, emit): pass
        def invalidate(self): pass
    monkeypatch.setattr(module, "RuntimeSnapshotStream", lambda *a, **kw: Stream(), raising=False)
    registry = RuntimeWatchRegistry()
    # Hold registry membership independently of scheduling the disposable reader.
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    try:
        registry.start("same", "http://localhost:1", "a", NexusAuth(), lambda e: None)
        with pytest.raises(ValueError):
            registry.start("same", "http://localhost:1", "b", NexusAuth(), lambda e: None)
    finally:
        registry.invalidate_all()


def test_auth_invalidation_revokes_every_reader_even_when_ui_emission_fails(monkeypatch):
    streams = []
    class Stream:
        def __init__(self, *args, **kwargs):
            self.closed = False
            streams.append(self)
        def invalidate(self):
            self.closed = True
    monkeypatch.setattr(module, "RuntimeSnapshotStream", Stream)
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    received = []
    def failing_emit(event):
        raise RuntimeError("window disposed")
    registry = RuntimeWatchRegistry()
    registry.start("one", "http://localhost:1", "a", NexusAuth(), failing_emit)
    registry.start("two", "http://localhost:1", "b", NexusAuth(), received.append)
    registry.invalidate_all()
    assert all(stream.closed for stream in streams)
    assert received == [{"watchId": "two", "gatewayUrl": "http://localhost:1", "agentId": "b", "kind": "closed"}]


def test_runtime_and_hook_watch_registries_multiplex_many_watches_onto_one_thread_each(monkeypatch):
    """T-610: starting 10 concurrent watches must spawn only 1 daemon event-loop
    thread per registry instead of 1 OS thread + asyncio loop per watch."""
    from lens_nexus_plugin import hook_watches as hook_module
    from lens_nexus_plugin.hook_watches import HookWatchRegistry

    rt_streams = []
    hk_streams = []

    class SharedStream:
        def __init__(self, bucket, *args, **kwargs):
            self.ready = threading.Event()
            self.closed = threading.Event()
            self.thread_id = None
            self.target = args[0] if args else None
            self.auth = args[1] if len(args) > 1 else kwargs.get("auth")
            bucket.append(self)

        async def run(self, emit):
            self.thread_id = threading.get_ident()
            self.loop = asyncio.get_running_loop()
            self.done = asyncio.Event()
            self.ready.set()
            await self.done.wait()
            self.closed.set()

        def invalidate(self):
            if hasattr(self, "loop") and hasattr(self, "done"):
                self.loop.call_soon_threadsafe(self.done.set)

    monkeypatch.setattr(module, "RuntimeSnapshotStream", lambda *a, **kw: SharedStream(rt_streams, *a, **kw))
    monkeypatch.setattr(hook_module, "HookStream", lambda *a, **kw: SharedStream(hk_streams, *a, **kw))

    rt_reg = RuntimeWatchRegistry()
    hk_reg = HookWatchRegistry()
    auth = NexusAuth(bearer="test", gateway="http://localhost:1")
    try:
        for i in range(10):
            rt_reg.start(f"rt-{i}", auth.gateway, f"a_{i}", auth, lambda _e: None)
            body = SimpleNamespace(
                watch_id=f"hk-{i}",
                agent_id=f"a_{i}",
                session_id=f"s_{i}",
                model_dump=lambda by_alias=True, idx=i: {"watchId": f"hk-{idx}", "agentId": f"a_{idx}", "sessionId": f"s_{idx}"},
            )
            hk_reg.start(body, auth.gateway, auth, lambda _e: None)

        assert all(s.ready.wait(2) for s in rt_streams)
        assert all(s.ready.wait(2) for s in hk_streams)
        assert len({s.thread_id for s in rt_streams}) == 1
        assert len({s.thread_id for s in hk_streams}) == 1
    finally:
        rt_reg.invalidate_all()
        hk_reg.invalidate_all()
        assert all(s.closed.wait(2) for s in rt_streams)
        assert all(s.closed.wait(2) for s in hk_streams)


def test_watch_stop_uses_single_cancellation_owner_so_suspended_cleanup_completes(monkeypatch):
    """Bravo T-645 follow-up: stop() must rely on stream.invalidate() as the single
    cancellation owner so an awaited best-effort unsubscribe in finally: is not
    interrupted by a second external future.cancel()."""
    from lens_nexus_plugin import hook_watches as hook_module
    from lens_nexus_plugin.hook_watches import HookWatchRegistry

    class FaithfulCleanupStream:
        def __init__(self, *args, **kwargs):
            self.ready = threading.Event()
            self.cleanup_completed = threading.Event()
            self.cleanup_interrupted = False
            self._task = None
            self._loop = None
            self.target = args[0] if args else None
            self.auth = args[1] if len(args) > 1 else kwargs.get("auth")

        def invalidate(self):
            if self._task is not None and self._loop is not None and not self._loop.is_closed():
                self._loop.call_soon_threadsafe(self._task.cancel)

        async def run(self, _emit):
            self._task = asyncio.current_task()
            self._loop = asyncio.get_running_loop()
            self.ready.set()
            try:
                await asyncio.sleep(60)
            finally:
                try:
                    # Simulate awaited best-effort ws.send_json(unsubscribe) spanning >2 loop turns.
                    for _ in range(5):
                        await asyncio.sleep(0.01)
                    self.cleanup_completed.set()
                except asyncio.CancelledError:
                    self.cleanup_interrupted = True
                    raise

    rt_holder = []
    hk_holder = []
    monkeypatch.setattr(module, "RuntimeSnapshotStream", lambda *a, **kw: (s := FaithfulCleanupStream(*a, **kw), rt_holder.append(s))[0])
    monkeypatch.setattr(hook_module, "HookStream", lambda *a, **kw: (s := FaithfulCleanupStream(*a, **kw), hk_holder.append(s))[0])

    rt_reg = RuntimeWatchRegistry()
    hk_reg = HookWatchRegistry()
    auth = NexusAuth(bearer="test", gateway="http://localhost:1")
    rt_reg.start("rt-cleanup", auth.gateway, "a_1", auth, lambda _e: None)
    body = SimpleNamespace(
        watch_id="hk-cleanup",
        agent_id="a_1",
        session_id="s_1",
        model_dump=lambda by_alias=True: {"watchId": "hk-cleanup", "agentId": "a_1", "sessionId": "s_1"},
    )
    hk_reg.start(body, auth.gateway, auth, lambda _e: None)

    assert rt_holder[0].ready.wait(2)
    assert hk_holder[0].ready.wait(2)

    rt_reg.stop("rt-cleanup")
    hk_reg.stop("hk-cleanup")

    assert rt_holder[0].cleanup_completed.wait(2), "RuntimeSnapshotStream suspended cleanup was interrupted"
    assert hk_holder[0].cleanup_completed.wait(2), "HookStream suspended cleanup was interrupted"
    assert not rt_holder[0].cleanup_interrupted
    assert not hk_holder[0].cleanup_interrupted
