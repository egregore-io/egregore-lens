"""T-1170 B1 item 1: delivery runs off the write path (plan §6.2, deviation 7)."""

from __future__ import annotations

import threading
import time

from lens.bus.bus import LaneBus
from lens.bus.declarations import parse_lane_uses, parse_lanes

OBJ = {"type": "object"}


def _setup(bus: LaneBus) -> None:
    bus.registry.register("lens.board", parse_lanes("lens.board", [
        {"name": "items", "kind": "event", "types": {"item.changed": OBJ}},
    ]), [])
    bus.registry.register("lens.viewer", [], parse_lane_uses("lens.viewer", [{"lane": "lens.board/items"}]))


def _depth(bus: LaneBus) -> int:
    store = bus._store_for(bus.registry.require_lane("lens.board/items"))
    return int(store.conn.execute("SELECT COUNT(*) FROM lens_bus_queue").fetchone()[0])


def test_publish_returns_before_a_slow_subscriber_finishes(tmp_path):
    bus = LaneBus(tmp_path / "d")
    _setup(bus)
    bus.start()
    release, seen = threading.Event(), []

    def slow(env):
        release.wait(5)
        seen.append(env.seq)

    bus.subscribe("lens.viewer", "lens.board/items", slow)
    started = time.monotonic()
    bus.publish("lens.board", "lens.board/items", "item.changed", {"n": 1})
    assert time.monotonic() - started < 1.0          # the writer did not wait on delivery
    release.set()
    deadline = time.monotonic() + 5
    while not seen and time.monotonic() < deadline:
        time.sleep(0.02)
    bus.stop()
    assert seen == [1]
    bus.close()


def test_a_non_delivering_process_never_deletes_and_nudges_the_app(tmp_path, monkeypatch):
    from lens.bus import bus as bus_mod

    nudges = []
    monkeypatch.setattr(bus_mod, "nudge", lambda root: nudges.append(root) or True)
    writer = LaneBus(tmp_path / "d", deliver="none")         # e.g. the lens CLI
    _setup(writer)
    writer.publish("lens.board", "lens.board/items", "item.changed", {"n": 1})
    assert _depth(writer) == 1                               # kept for the app to deliver
    assert nudges == [tmp_path / "d"]
    writer.close()


def test_lane_state_is_one_log_line_through_the_existing_logger_only_when_it_changes(tmp_path, caplog):
    """T-1170 (Owner, B4 dropped): bus diagnostics are ordinary Lens log records.
    The maintenance pass writes lane state at a glance as one line, only when it
    changed, so the Logs dock shows it with its existing filters."""
    import logging

    bus = LaneBus(tmp_path / "d", deliver="sync")
    _setup(bus)
    with caplog.at_level(logging.INFO, logger="lens.bus"):
        bus.log_lane_state()
        bus.log_lane_state()                               # unchanged: no second line
        bus.publish("lens.board", "lens.board/items", "item.changed", {"n": 1})
        bus.log_lane_state()
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("bus lanes ")]
    assert len(lines) == 2
    assert "lens.board/items head=1" in lines[1] and "undelivered=" in lines[1]
    assert "payload" not in lines[1] and '"n"' not in lines[1]
    bus.close()
