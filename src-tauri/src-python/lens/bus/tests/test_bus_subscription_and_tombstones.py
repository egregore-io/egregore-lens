"""T-1170 B0 r2: RED tests for pulse's review (H1-H4, N1)."""

from __future__ import annotations

import asyncio
import threading
import time

import pytest

from lens.bus import bus as bus_mod
from lens.bus import default_bus, reset_default_bus
from lens.bus.bus import LaneBus
from lens.bus.commands import LanesService, SubscribeLaneArgs
from lens.bus.declarations import parse_lane_uses, parse_lanes

OBJ = {"type": "object"}


class Clock:
    def __init__(self) -> None:
        self.ms = 1_800_000_000_000

    def __call__(self) -> int:
        return self.ms


class FakeAppHandle:
    def __init__(self) -> None:
        self.frames: list[str] = []

    def emit(self, channel: str, encoded: str) -> None:
        self.frames.append(encoded)


def _setup(bus: LaneBus, *, required: str | None = "lens.notify") -> None:
    bus.registry.register("lens.board", parse_lanes("lens.board", [
        {"name": "items", "kind": "event", "key": "itemId", "types": {"item.changed": OBJ, "item.deleted": OBJ}},
    ]), [])
    bus.registry.register("lens.viewer", [], parse_lane_uses("lens.viewer", [{"lane": "lens.board/items"}]))
    if required:
        bus.registry.register(required, [], parse_lane_uses(required, [{"lane": "lens.board/items", "delivery": "required"}]))


def _depth(bus: LaneBus) -> int:
    store = bus._store_for(bus.registry.require_lane("lens.board/items"))
    return int(store.conn.execute("SELECT COUNT(*) FROM lens_bus_queue").fetchone()[0])


# -- H1: a renderer window never takes over a backend required subscriber -----

def test_renderer_subscribe_is_always_live_and_never_replaces_the_backend_required_subscriber():
    bus = default_bus()
    _setup(bus)
    backend_seen = []
    bus.subscribe("lens.notify", "lens.board/items", lambda e: (_ for _ in ()).throw(RuntimeError("busy")))
    handle = FakeAppHandle()
    ack = asyncio.run(LanesService().subscribe(SubscribeLaneArgs(channel_id="w1", lane="lens.board/items", plugin_id="lens.notify"), handle))
    assert ack["ok"] and ack["delivery"] == "live"
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    assert len(handle.frames) == 1          # the window saw it
    assert _depth(bus) == 1                  # but the backend has not acked: still held
    bus.subscribe("lens.notify", "lens.board/items", backend_seen.append)
    assert [e.key for e in backend_seen] == ["a"]


# -- H2: expiry and the cap delete even while a window is open ----------------

def test_cap_deletes_even_while_a_live_window_is_open(tmp_path, monkeypatch):
    monkeypatch.setattr(bus_mod, "CAP_BYTES", 2000)
    bus = LaneBus(tmp_path / "d")
    _setup(bus, required="lens.slow")
    bus.subscribe("lens.viewer", "lens.board/items", lambda e: None)
    for i in range(40):
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"i{i}", "pad": "x" * 40})
    assert bus.status()["undeliveredBytes"] <= 2000
    bus.close()


def test_expiry_deletes_even_while_a_live_window_is_open(tmp_path):
    clock = Clock()
    bus = LaneBus(tmp_path / "d", clock=clock)
    _setup(bus)
    bus.subscribe("lens.viewer", "lens.board/items", lambda e: None)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    clock.ms += bus_mod.REQUIRED_WAIT_MS + 1
    bus.pump()
    assert _depth(bus) == 0
    bus.close()


def test_expired_running_subscriber_without_on_gap_is_detached_and_resyncs(tmp_path):
    clock = Clock()
    bus = LaneBus(tmp_path / "d", clock=clock)
    _setup(bus)
    bus.subscribe("lens.notify", "lens.board/items", lambda e: (_ for _ in ()).throw(RuntimeError("stuck")))
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    clock.ms += bus_mod.REQUIRED_WAIT_MS + 1
    bus.pump()
    assert ("lens.board/items", "lens.notify") not in bus._required
    got = []
    _unsub, ack = bus.subscribe("lens.notify", "lens.board/items", got.append)
    assert ack["resync"] is True
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "b"})
    assert [e.key for e in got] == ["b"]
    bus.close()


def test_failing_on_gap_keeps_the_subscriber_expired(tmp_path):
    clock = Clock()
    bus = LaneBus(tmp_path / "d", clock=clock)
    _setup(bus)

    def bad_gap(reason):
        raise RuntimeError("cannot resync")

    bus.subscribe("lens.notify", "lens.board/items", lambda e: (_ for _ in ()).throw(RuntimeError("stuck")), on_gap=bad_gap)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    clock.ms += bus_mod.REQUIRED_WAIT_MS + 1
    bus.pump()
    store = bus._store_for(bus.registry.require_lane("lens.board/items"))
    assert store.ack_row("lens.board/items", "lens.notify")[1] == "expired"
    bus.close()


# -- H3: no event slips between reading the head and registering --------------

def test_event_published_during_subscribe_is_not_missed(tmp_path, monkeypatch):
    bus = LaneBus(tmp_path / "d")
    _setup(bus, required=None)
    store = bus._store_for(bus.registry.require_lane("lens.board/items"))
    original_head = store.head
    started = threading.Event()

    def slow_head(lane):
        result = original_head(lane)
        started.set()
        time.sleep(0.3)          # a publisher on another thread runs now
        return result

    monkeypatch.setattr(store, "head", slow_head)
    writer = threading.Thread(target=lambda: (started.wait(2), bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "race"})))
    writer.start()
    seen = []
    _unsub, ack = bus.subscribe("lens.viewer", "lens.board/items", seen.append)
    writer.join(5)
    assert [e.key for e in seen] == ["race"] or ack["headSeq"] == 1
    assert [e.key for e in seen] == ["race"]
    bus.close()


def test_default_bus_uses_lens_data_home_resolution_and_closes_the_old_bus(tmp_path, monkeypatch):
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    monkeypatch.setenv("EGREGORE_LENS_DATA_HOME", str(tmp_path / "egl"))
    reset_default_bus()
    first = default_bus()
    assert first.data_root == tmp_path / "egl"
    closed = []
    monkeypatch.setattr(first, "close", lambda: closed.append(True))
    monkeypatch.setenv("EGREGORE_LENS_DATA_HOME", str(tmp_path / "other"))
    second = default_bus()
    assert second is not first and closed == [True]


# -- H4: tombstones for resume, 30 days ----------------------------------------

def test_delete_leaves_a_tombstone_and_resume_reads_it(tmp_path):
    clock = Clock()
    bus = LaneBus(tmp_path / "d", clock=clock)
    _setup(bus, required=None)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "keep"})
    env = bus.publish("lens.board", "lens.board/items", "item.deleted", {"itemId": "gone"}, tombstone=True)
    resume = bus.tombstones_since("lens.board/items", 0)
    assert resume["fullReload"] is False
    assert [(t["key"], t["lastSeq"]) for t in resume["items"]] == [("gone", env.seq)]
    assert bus.tombstones_since("lens.board/items", env.seq)["items"] == []
    bus.close()


def test_tombstones_older_than_30_days_are_pruned_and_old_cursors_reload(tmp_path):
    clock = Clock()
    bus = LaneBus(tmp_path / "d", clock=clock)
    _setup(bus, required=None)
    old = bus.publish("lens.board", "lens.board/items", "item.deleted", {"itemId": "old"}, tombstone=True)
    clock.ms += bus_mod.TOMBSTONE_KEEP_MS + 1
    newer = bus.publish("lens.board", "lens.board/items", "item.deleted", {"itemId": "new"}, tombstone=True)
    bus.pump()
    assert bus.tombstones_since("lens.board/items", 0)["fullReload"] is True          # cursor predates the horizon
    recent = bus.tombstones_since("lens.board/items", old.seq)
    assert recent["fullReload"] is False and [t["key"] for t in recent["items"]] == ["new"]
    assert newer.seq > old.seq
    bus.close()


# -- N1: a re-enabled required plugin learns it missed events ------------------

def test_reenabled_required_plugin_gets_resync(tmp_path):
    bus = LaneBus(tmp_path / "d")
    _setup(bus)
    bus.subscribe("lens.notify", "lens.board/items", lambda e: None)
    bus.registry.unregister("lens.notify")
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "while-disabled"})
    assert _depth(bus) == 0
    bus.registry.register("lens.notify", [], parse_lane_uses("lens.notify", [{"lane": "lens.board/items", "delivery": "required"}]))
    _unsub, ack = bus.subscribe("lens.notify", "lens.board/items", lambda e: None)
    assert ack["resync"] is True
    bus.close()
