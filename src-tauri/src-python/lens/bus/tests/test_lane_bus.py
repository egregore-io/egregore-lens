"""T-1170 B0: the Lens event bus core, as the approved plan describes it.

Plan: internal-docs plans/2026-12-09-t1170-lens-event-bus-design-orst.md (b0218cb4).
"""

from __future__ import annotations

import json
import logging
import sqlite3
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from lens.bus import bus as bus_mod
from lens.bus.bus import LaneBus
from lens.bus.declarations import parse_lane_uses, parse_lanes
from lens.bus.registry import BusRefused
from lens.plugin.gate import PluginGateError

ITEM = {"type": "object", "properties": {"itemId": {"type": "string"}, "title": {"type": "string"}}, "required": ["itemId"]}


class Clock:
    def __init__(self) -> None:
        self.ms = 1_800_000_000_000

    def __call__(self) -> int:
        return self.ms


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def bus(tmp_path, clock):
    b = LaneBus(tmp_path / "data", clock=clock)
    b.registry.register(
        "lens.board",
        parse_lanes("lens.board", [
            {"name": "items", "kind": "event", "key": "itemId", "types": {"item.changed": ITEM, "ext.changed": "host"}},
            {"name": "presence", "kind": "now", "types": {"presence.set": {"type": "object"}}},
        ]),
        [],
    )
    b.registry.register("lens.viewer", [], parse_lane_uses("lens.viewer", [{"lane": "lens.board/items"}, {"lane": "lens.board/presence"}]))
    yield b
    b.close()


def _required(bus: LaneBus, plugin_id: str = "lens.notify") -> None:
    bus.registry.register(plugin_id, [], parse_lane_uses(plugin_id, [{"lane": "lens.board/items", "delivery": "required"}]))


def _queue_depth(bus: LaneBus, lane: str = "lens.board/items") -> int:
    store = bus._store_for(bus.registry.require_lane(lane))
    return int(store.conn.execute("SELECT COUNT(*) FROM lens_bus_queue WHERE lane = ?", (lane,)).fetchone()[0])


# -- declarations: the manifest gate ------------------------------------------

def test_lane_declaration_needs_declared_types():
    with pytest.raises(PluginGateError) as err:
        parse_lanes("lens.x", [{"name": "items", "kind": "event", "types": {}}])
    assert "only declared types are on the feed" in str(err.value)


def test_lane_declaration_refuses_bad_kind_and_sync_on_now():
    with pytest.raises(PluginGateError):
        parse_lanes("lens.x", [{"name": "a", "kind": "log", "types": {"t": {"type": "object"}}}])
    with pytest.raises(PluginGateError) as err:
        parse_lanes("lens.x", [{"name": "a", "kind": "now", "sync": "owned", "types": {"t": {"type": "object"}}}])
    assert "now lanes never sync" in str(err.value)


def test_lane_uses_must_name_a_lane_and_a_known_delivery():
    with pytest.raises(PluginGateError):
        parse_lane_uses("lens.x", [{"lane": "items"}])
    with pytest.raises(PluginGateError):
        parse_lane_uses("lens.x", [{"lane": "lens.board/items", "delivery": "sometimes"}])


# -- publish: refusals ---------------------------------------------------------

def test_undeclared_lane_and_type_are_refused_and_counted(bus):
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/nope", "item.changed", {"itemId": "a"})
    assert err.value.reason == "undeclared_lane"
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/items", "item.deleted", {"itemId": "a"})
    assert err.value.reason == "undeclared_type"
    assert bus.status()["refusals"] == {"undeclared_lane": 1, "undeclared_type": 1}


def test_only_declared_publishers_may_publish(bus):
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.viewer", "lens.board/items", "item.changed", {"itemId": "a"})
    assert err.value.reason == "publisher_not_allowed"


def test_host_written_types_are_refused_for_plugins(bus):
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/items", "ext.changed", {"itemId": "a"})
    assert err.value.reason == "host_type"
    env = bus.publish("lens.project", "lens.board/items", "ext.changed", {"itemId": "a", "plugin": "lens.project"}, host_write=True)
    assert env.origin["plugin"] == "lens.project"


def test_payload_must_match_schema_and_size(bus):
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/items", "item.changed", {"title": "no id"})
    assert err.value.reason == "payload_invalid"
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a", "title": "x" * 70000})
    assert err.value.reason == "payload_too_large"


def test_subscribe_requires_lane_uses(bus):
    bus.registry.register("lens.stranger", [], [])
    with pytest.raises(BusRefused) as err:
        bus.subscribe("lens.stranger", "lens.board/items", lambda e: None)
    assert err.value.reason == "undeclared_use"


def test_unmet_lane_use_is_reported(bus):
    bus.registry.register("lens.needy", [], parse_lane_uses("lens.needy", [{"lane": "lens.missing/items"}]))
    assert bus.registry.unmet_uses("lens.needy") == ["lens.missing/items"]


# -- envelope and sequencing ---------------------------------------------------

def test_envelope_carries_ids_seq_hlc_and_key(bus):
    first = bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "it_1"}, corr="co_x")
    second = bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "it_2"}, cause=first.id, corr="co_x")
    assert (first.seq, second.seq) == (1, 2)
    assert first.id.startswith("ev_") and first.id != second.id
    assert first.key == "it_1" and second.cause == first.id and second.corr == "co_x"
    assert first.origin["device"] == bus.device and first.origin["seq"] == 1
    assert first.hlc < second.hlc


def test_event_commits_with_the_callers_data_or_not_at_all(bus, tmp_path):
    data = tmp_path / "board.sqlite3"
    bus.bind_store("lens.board/items", data)
    store = bus._store_for(bus.registry.require_lane("lens.board/items"))
    store.conn.execute("CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT)")
    conn = sqlite3.connect(str(data), isolation_level=None)
    conn.execute("BEGIN IMMEDIATE")
    conn.execute("INSERT INTO items VALUES ('it_1', 'kept?')")
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "it_1"}, conn=conn)
    conn.execute("ROLLBACK")
    assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
    assert store.head("lens.board/items") == (None, 0)          # the number went with the rollback
    conn.execute("BEGIN IMMEDIATE")
    conn.execute("INSERT INTO items VALUES ('it_1', 'kept')")
    env = bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "it_1"}, conn=conn)
    conn.execute("COMMIT")
    assert env.seq == 1
    conn.close()


def test_publish_with_a_connection_to_another_file_is_refused(bus, tmp_path):
    bus.bind_store("lens.board/items", tmp_path / "board.sqlite3")
    other = sqlite3.connect(str(tmp_path / "other.sqlite3"), isolation_level=None)
    other.execute("BEGIN IMMEDIATE")
    with pytest.raises(BusRefused) as err:
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"}, conn=other)
    assert err.value.reason == "wrong_store"
    other.close()


def test_two_processes_never_get_the_same_seq(bus, tmp_path):
    store_path = bus.default_store_path("lens.board")
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "warm"})
    script = textwrap.dedent(f"""
        import sqlite3, sys
        sys.path.insert(0, {str(Path(bus_mod.__file__).resolve().parents[2])!r})
        from lens.bus import queue as q
        from lens.bus.envelope import Envelope
        conn = sqlite3.connect({str(store_path)!r}, isolation_level=None, timeout=10)
        for i in range(50):
            conn.execute("BEGIN IMMEDIATE")
            _e, seq = q.next_seq(conn, "lens.board/items")
            env = Envelope(id=f"ev_child{{i}}", lane="lens.board/items", type="item.changed", seq=seq,
                           origin={{}}, hlc="0", at="0", payload={{}})
            q.insert(conn, env, 0)
            conn.execute("COMMIT")
    """)
    child = subprocess.Popen([sys.executable, "-c", script])
    for i in range(50):
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"p{i}"})
    assert child.wait(timeout=60) == 0
    _epoch, head = bus._store_for(bus.registry.require_lane("lens.board/items")).head("lens.board/items")
    assert head == 101


# -- delivery and deletion -----------------------------------------------------

def test_event_is_deleted_once_sent_when_nobody_requires_it(bus):
    seen = []
    bus.subscribe("lens.viewer", "lens.board/items", seen.append)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    assert [e.key for e in seen] == ["a"]
    assert _queue_depth(bus) == 0


def test_required_subscriber_holds_events_until_it_acks(bus):
    _required(bus)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "b"})
    assert _queue_depth(bus) == 2                      # declared, not running: it waits
    got = []
    bus.subscribe("lens.notify", "lens.board/items", got.append)
    assert [e.key for e in got] == ["a", "b"]
    assert _queue_depth(bus) == 0                      # acked, then deleted


def test_failing_required_handler_keeps_the_event(bus):
    _required(bus)

    def boom(env):
        raise RuntimeError("down")

    bus.subscribe("lens.notify", "lens.board/items", boom)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    assert _queue_depth(bus) == 1


def test_disabling_a_required_plugin_releases_its_events(bus):
    _required(bus)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    assert _queue_depth(bus) == 1
    bus.registry.unregister("lens.notify")
    bus.pump()
    assert _queue_depth(bus) == 0


def test_live_subscriber_never_holds_and_resyncs_after_a_break(bus):
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    _unsub, ack = bus.subscribe("lens.viewer", "lens.board/items", lambda e: None, after_seq=0)
    assert ack["resync"] is True and ack["headSeq"] == 1      # catch up from the tables
    _unsub, ack = bus.subscribe("lens.viewer", "lens.board/items", lambda e: None, after_seq=1, epoch=ack["epoch"])
    assert ack["resync"] is False


def test_failing_live_subscriber_is_evicted_with_a_gap(bus):
    gaps = []

    def boom(env):
        raise RuntimeError("window gone")

    bus.subscribe("lens.viewer", "lens.board/items", boom, on_gap=gaps.append)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    assert gaps == ["evicted"]
    assert _queue_depth(bus) == 0


# -- waits, cap and alarm ------------------------------------------------------

def test_required_subscriber_down_for_24h_is_expired_and_resyncs(bus, clock):
    _required(bus)
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    clock.ms += bus_mod.REQUIRED_WAIT_MS + 1
    bus.pump()
    assert _queue_depth(bus) == 0
    gaps, got = [], []
    _unsub, ack = bus.subscribe("lens.notify", "lens.board/items", got.append, on_gap=gaps.append)
    assert gaps == ["expired"] and ack["resync"] is True and got == []
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "b"})
    assert [e.key for e in got] == ["b"]


def test_alarm_when_a_running_required_subscriber_is_5_minutes_behind(bus, clock, caplog):
    _required(bus)
    bus.subscribe("lens.notify", "lens.board/items", lambda e: (_ for _ in ()).throw(RuntimeError("stuck")))
    bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a"})
    clock.ms += bus_mod.ALARM_LAG_MS + 1
    with caplog.at_level(logging.WARNING, logger="lens.bus"):
        bus.pump()
    assert bus.status()["alarm"].startswith("lens.notify is")
    assert any("bus ALARM" in r.message for r in caplog.records)
    alarm = {item["key"]: item for item in bus.now_snapshot("lens.core/bus")["items"]}["alarm"]
    assert alarm["payload"]["on"] is True


def test_queue_over_the_cap_expires_the_furthest_behind(bus, monkeypatch):
    monkeypatch.setattr(bus_mod, "CAP_BYTES", 2000)
    monkeypatch.setattr(bus_mod, "ALARM_BYTES", 1000)
    _required(bus, "lens.slow")
    for i in range(40):
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"i{i}", "title": "x" * 40})
    status = bus.status()
    assert status["undeliveredBytes"] <= 2000
    lane = next(l for l in status["lanes"] if l["lane"] == "lens.board/items")
    assert lane["required"][0]["state"] == "expired"


# -- now lanes -----------------------------------------------------------------

def test_now_lane_keeps_latest_value_per_key_and_snapshots_on_subscribe(bus):
    bus.set_now("lens.board", "lens.board/presence", "presence.set", "triage", {"state": "busy"})
    bus.set_now("lens.board", "lens.board/presence", "presence.set", "triage", {"state": "idle"})
    seen = []
    _unsub, ack = bus.subscribe("lens.viewer", "lens.board/presence", seen.append)
    assert [i["payload"] for i in ack["snapshot"]] == [{"state": "idle"}]
    assert ack["headSeq"] == 2
    bus.set_now("lens.board", "lens.board/presence", "presence.set", "nimbus", {"state": "busy"})
    assert [e.key for e in seen] == ["nimbus"]
    assert _queue_depth(bus, "lens.board/items") == 0


# -- logging: one line per event, ids only, never read back --------------------

def test_each_event_is_one_log_line_without_payload(bus, caplog):
    with caplog.at_level(logging.INFO, logger="lens.bus"):
        env = bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "a", "title": "SECRET-TITLE"})
    lines = [r.getMessage() for r in caplog.records if env.id in r.getMessage()]
    assert lines and all("SECRET-TITLE" not in line for line in lines)
    assert "lane=lens.board/items" in lines[0] and "seq=1" in lines[0]


# -- core lanes and cross-process nudge ----------------------------------------

def test_core_lanes_are_declared(bus):
    names = {d.full_name for d in bus.registry.lanes()}
    assert {"lens.core/app", "lens.core/plugins", "lens.core/settings", "lens.core/sync", "lens.core/bus"} <= names


def test_nudge_from_another_process_triggers_delivery(bus):
    import time

    seen = []
    bus.subscribe("lens.viewer", "lens.board/items", seen.append)
    bus.start()
    try:
        deadline = time.time() + 5
        while not bus.nudge_path.exists() and time.time() < deadline:
            time.sleep(0.02)
        # A CLI process writes straight into the store and nudges.
        writer = LaneBus(bus.data_root)
        writer.registry.register("lens.board", [bus.registry.require_lane("lens.board/items")], [])
        store = writer._store_for(writer.registry.require_lane("lens.board/items"))
        with store.write() as conn:
            writer.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "from-cli"}, conn=conn)
        assert bus_mod.nudge(bus.data_root) is True
        while not seen and time.time() < deadline:
            time.sleep(0.02)
        writer.close()
    finally:
        bus.stop()
    assert [e.key for e in seen] == ["from-cli"]
