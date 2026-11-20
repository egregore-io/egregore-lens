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
