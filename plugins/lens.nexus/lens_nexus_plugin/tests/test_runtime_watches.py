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
