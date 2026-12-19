"""T-1170 B2: lens.nexus/asks. The asks table is the state; the lane is its
declared change feed. A record and its event commit together, carry ids and
state only (never the command line, tool input or form content), survive a
reload, and resume by last_seq with tombstones (plan sections 4.3, 7 and 12)."""

from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens.bus.bus import LaneBus
from lens.bus.declarations import parse_manifest_lanes
from lens.plugin.host import PluginLanes
from lens_nexus.models.hook_requests import parse_frame
from lens_nexus_plugin.asks import LANE_ASKS, AsksLedger, ask_key
from lens_nexus_plugin.hook_watches import _Watch

MANIFEST = Path(__file__).resolve().parents[2] / "lens-plugin.json"
GW = "http://gw.local:4100"
LANE = {"agentId": "a_test", "sessionId": "s_test"}
SCOPE = {**LANE, "runtimeId": "r_test"}
BINDING = {"watchId": "w1", "gatewayUrl": GW, **LANE}
SECRET = "rm -rf /home/secret"
ITEM = {**SCOPE, "requestId": "q1", "harness": "claude", "method": "session/request_permission",
        "createdAtMs": 10, "deadlineMs": 10000, "deadlineAtMs": 10010,
        "params": {"sessionId": "s_test",
                   "toolCall": {"toolCallId": "call1", "title": SECRET, "kind": "execute", "rawInput": {"command": SECRET}},
                   "options": [{"kind": "allow_once", "optionId": "o1", "name": "Allow once"},
                               {"kind": "reject_once", "optionId": "o2", "name": "Reject"}]}}
FORM = {**SCOPE, "requestId": "q2", "harness": "claude", "method": "elicitation/create", "createdAtMs": 20,
        "params": {"sessionId": "s_test", "mode": "form", "message": SECRET,
                   "requestedSchema": {"type": "object", "properties": {"answer": {"type": "string", "description": SECRET}}}}}


def frame(t, seq, **body):
    return parse_frame({"t": t, **SCOPE, "streamIncarnation": "inc1", "seq": seq, **body}, "a_test", "s_test")


@pytest.fixture
def bus(tmp_path):
    manifest = json.loads(MANIFEST.read_text())
    b = LaneBus(tmp_path / "data", deliver="sync")
    lanes, uses = parse_manifest_lanes("lens.nexus", manifest["lanes"], manifest.get("laneUses"))
    b.registry.register("lens.nexus", lanes, uses)
    yield b
    b.close()


@pytest.fixture
def ledger(bus, tmp_path):
    return AsksLedger(tmp_path / "plugin" / "asks.sqlite3", PluginLanes("lens.nexus", bus))


def seen(bus):
    events = []
    bus.subscribe("lens.core", LANE_ASKS, events.append)
    return events


def rows(ledger):
    return {r["askKey"]: r for r in ledger.list(0)["records"]}


def test_manifest_declares_the_asks_event_lane_keyed_by_ask():
    manifest = json.loads(MANIFEST.read_text())
    lane = {entry["name"]: entry for entry in manifest["lanes"]}["asks"]
    assert lane["kind"] == "event" and lane["key"] == "askKey"
    assert set(lane["types"]) == {"ask.opened", "ask.settled", "ask.gone", "ask.pruned"}


def test_an_opened_ask_is_one_record_and_one_event_with_the_same_seq_and_no_content(bus, ledger):
    events = seen(bus)
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    key = ask_key(GW, "a_test", "s_test", "q1")
    record = rows(ledger)[key]
    assert record["state"] == "open" and record["kind"] == "permission" and record["toolKind"] == "execute"
    assert record["toolCallId"] == "call1" and record["harness"] == "claude" and record["runtimeId"] == "r_test"
    assert record["deadlineAtMs"] == 10010 and record["createdAtMs"] == 10
    assert [(e.type, e.key, e.seq) for e in events] == [("ask.opened", key, record["lastSeq"])]
    assert SECRET not in json.dumps(events[0].payload) and SECRET not in json.dumps(record)


def test_a_form_question_records_its_mode_but_never_the_message_or_schema(bus, ledger):
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **FORM)})
    record = rows(ledger)[ask_key(GW, "a_test", "s_test", "q2")]
    assert record["kind"] == "form" and record["method"] == "elicitation/create"
    assert SECRET not in json.dumps(record)


def test_settlement_records_who_answered_and_the_chosen_option_kind(bus, ledger):
    events = seen(bus)
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    w.publish({"kind": "frame", "frame": frame("acp.request.settled", 2, requestId="q1", state="settled",
                                                resolvedBy="tui", settledAtMs=50, selectedOptionId="o2")})
    record = rows(ledger)[ask_key(GW, "a_test", "s_test", "q1")]
    assert (record["state"], record["resolvedBy"], record["settledAtMs"]) == ("settled", "tui", 50)
    assert (record["selectedOptionId"], record["outcome"]) == ("o2", "reject_once")
    assert [e.type for e in events] == ["ask.opened", "ask.settled"] and record["lastSeq"] == events[-1].seq


def test_a_snapshot_closes_open_asks_that_vanished_while_unwatched(bus, ledger):
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.requests.snapshot", 0, items=[ITEM, FORM])})
    w.publish({"kind": "disconnected"})                       # the Gateway is still the truth: rows stay open
    assert {r["state"] for r in rows(ledger).values()} == {"open"}
    w.publish({"kind": "frame", "frame": frame("acp.requests.snapshot", 0, items=[ITEM])})
    states = {r["requestId"]: r["state"] for r in rows(ledger).values()}
    assert states == {"q1": "open", "q2": "gone"}


def test_a_snapshot_never_touches_another_sessions_asks(bus, ledger):
    other = {**BINDING, "watchId": "w2", "sessionId": "s_other"}
    _Watch(stream=None, emit=lambda e: None, binding=other, asks=ledger).publish(
        {"kind": "frame", "frame": parse_frame({"t": "acp.request", "agentId": "a_test", "sessionId": "s_other",
                                                 "runtimeId": "r_test", "streamIncarnation": "x", "seq": 1,
                                                 **{**ITEM, "sessionId": "s_other", "params": {**ITEM["params"], "sessionId": "s_other"}}}, "a_test", "s_other")})
    _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger).publish(
        {"kind": "frame", "frame": frame("acp.requests.snapshot", 0, items=[])})
    assert {r["sessionId"]: r["state"] for r in rows(ledger).values()} == {"s_other": "open"}


def test_the_renderer_still_gets_its_frame_when_the_ledger_fails(bus, tmp_path, caplog):
    emitted = []

    class Broken:
        def record_frame(self, *_a, **_kw):
            raise sqlite3.OperationalError("disk I/O error")

    w = _Watch(stream=None, emit=emitted.append, binding=BINDING, asks=Broken())
    with caplog.at_level(logging.ERROR):
        w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    assert [e["kind"] for e in emitted] == ["frame"]
    assert "asks ledger" in caplog.text


def test_records_survive_a_restart_and_resume_by_last_seq(bus, ledger, tmp_path):
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    first = ledger.list(0)
    reopened = AsksLedger(tmp_path / "plugin" / "asks.sqlite3", PluginLanes("lens.nexus", bus))
    assert reopened.list(0)["records"] == first["records"]
    w2 = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=reopened)
    w2.publish({"kind": "frame", "frame": frame("acp.request", 2, **FORM)})
    delta = reopened.list(first["headSeq"])
    assert [r["requestId"] for r in delta["records"]] == ["q2"] and delta["headSeq"] > first["headSeq"]
    assert delta["tombstones"] == [] and delta["fullReload"] is False


def test_settled_asks_older_than_30_days_are_deleted_with_a_tombstone(bus, tmp_path):
    clock = [1_000]
    ledger = AsksLedger(tmp_path / "plugin" / "asks.sqlite3", PluginLanes("lens.nexus", bus), clock=lambda: clock[0])
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    w.publish({"kind": "frame", "frame": frame("acp.request", 2, **FORM)})
    w.publish({"kind": "frame", "frame": frame("acp.request.settled", 3, requestId="q1", state="settled",
                                                resolvedBy="lens", settledAtMs=50, selectedOptionId="o1")})
    before = ledger.list(0)["headSeq"]
    clock[0] += 31 * 24 * 3600 * 1000
    assert ledger.prune() == 1                                  # open asks are never pruned
    delta = ledger.list(before)
    assert [t["key"] for t in delta["tombstones"]] == [ask_key(GW, "a_test", "s_test", "q1")]
    assert [r["requestId"] for r in ledger.list(0)["records"]] == ["q2"]


def test_an_http_receipt_and_a_rule_answer_settle_the_record(bus, ledger):
    w = _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger)
    w.publish({"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    ledger.record_receipt(BINDING, "q1", {"state": "settled", "resolvedBy": "lens", "settledAtMs": 70,
                                         "selectedOptionId": "o1"}, outcome="allow_once", approval_rule_id="rule_7")
    record = rows(ledger)[ask_key(GW, "a_test", "s_test", "q1")]
    assert (record["state"], record["resolvedBy"], record["approvalRuleId"], record["outcome"]) == (
        "settled", "lens", "rule_7", "allow_once")


def test_without_a_bus_the_table_is_still_written(tmp_path):
    ledger = AsksLedger(tmp_path / "plugin" / "asks.sqlite3", None)
    _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger).publish(
        {"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    assert [r["state"] for r in ledger.list(0)["records"]] == ["open"]


def test_backend_registers_asks_list_and_the_capacity_report():
    from lens_nexus_plugin.backend import register

    names = []
    register(SimpleNamespace(command=lambda fn: names.append(fn.__name__)))
    assert {"asks_list", "hook_requests_capacity"} <= set(names)


def test_capacity_report_is_logged_and_set_on_the_link_lane(caplog):
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus.models.hook_requests import HookCapacity

    calls = []
    be = object.__new__(backend_module.NexusBackend)
    be._host = SimpleNamespace(lanes=SimpleNamespace(
        set_now=lambda lane, event_type, key, value, **kw: calls.append((lane, event_type, key, value))),
        require_capability=lambda _cap: None)
    body = HookCapacity.model_validate({"gatewayUrl": GW, "watched": 64, "capped": [
        {"agentId": "a_9", "sessionId": "s_9"}, {"agentId": "a_8", "sessionId": "s_8", "node": "n1"}]})
    import asyncio
    with caplog.at_level(logging.WARNING):
        asyncio.run(be.hook_requests_capacity(body, SimpleNamespace()))
    assert calls == [("lens.nexus/link", "hook-watch.capacity", f"hook-watch|{GW}",
                      {"gatewayUrl": GW, "watched": 64, "cappedCount": 2,
                       "capped": [{"agentId": "a_9", "sessionId": "s_9"}, {"agentId": "a_8", "sessionId": "s_8", "node": "n1"}]})]
    assert "64-watch cap" in caplog.text and "2 lane" in caplog.text


def test_link_lane_snapshot_keeps_connection_and_push_capability_apart(bus):
    """nel B1 N1: a now-lane reader that joins late sees both values."""
    from lens_nexus_plugin import lanes as nexus_lanes

    host_lanes = PluginLanes("lens.nexus", bus)
    nexus_lanes.route_fleet_event(host_lanes, GW, {"kind": "gateway_connection", "gatewayUrl": GW, "state": "connected"})
    nexus_lanes.route_fleet_event(host_lanes, GW, {"kind": "gateway_push_capability", "gatewayUrl": GW, "supported": False})
    snapshot = bus.now_snapshot("lens.nexus/link")
    kinds = sorted(item["payload"]["kind"] for item in snapshot["items"])
    assert kinds == ["gateway_connection", "gateway_push_capability"]


def test_the_asks_store_is_bound_at_register_before_any_subscriber(bus, tmp_path):
    """Found in the B2 real-app run: the renderer subscribed to lens.nexus/asks
    before the backend opened its ledger, the bus bound the lane to its default
    store, and the ledger's own bind was refused (store_rebind)."""
    from lens_nexus_plugin.backend import register

    storage = tmp_path / "plugin-storage"
    host = SimpleNamespace(command=lambda fn: None, lanes=PluginLanes("lens.nexus", bus), storage_dir=storage)
    register(host)
    bus.subscribe("lens.core", LANE_ASKS, lambda env: None)        # the renderer, first
    ledger = AsksLedger(storage / "asks.sqlite3", host.lanes)      # the backend, later
    _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger).publish(
        {"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    assert [r["state"] for r in ledger.list(0)["records"]] == ["open"]


def test_subscriber_before_bind_upgrades_empty_default_store_and_still_refuses_explicit_rebind(bus, tmp_path):
    """T-1876: Renderer subscribing to lens.nexus/asks before backend.register()
    calls bind_store() must not leave the lane permanently stuck on the bus
    default store (store_rebind). Explicit rebinds to a different file remain refused."""
    from unittest.mock import patch
    from lens.bus.registry import BusRefused

    received = []
    gaps = []
    # Renderer subscribes FIRST (while lane is declared, before plugin bind_store runs).
    bus.subscribe("lens.core", LANE_ASKS, received.append, on_gap=gaps.append)
    assert bus.bound_store(LANE_ASKS) == bus.default_store_path("lens.nexus").resolve()

    storage = tmp_path / "plugin-storage"
    lanes = PluginLanes("lens.nexus", bus)
    emitted = []
    with patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw):
        ledger = AsksLedger(storage / "asks.sqlite3", lanes)

    assert bus.bound_store(LANE_ASKS) == (storage / "asks.sqlite3").resolve()
    assert any(e["event"] == "lens.bus.store_bind_upgraded" and e["data"]["lane"] == LANE_ASKS for e in emitted)

    # Publishing through the asks ledger commits to asks.sqlite3 and reaches the early subscriber.
    _Watch(stream=None, emit=lambda e: None, binding=BINDING, asks=ledger).publish(
        {"kind": "frame", "frame": frame("acp.request", 1, **ITEM)})
    assert [r["state"] for r in ledger.list(0)["records"]] == ["open"]
    assert len(received) == 1

    # Rebinding an ALREADY explicitly bound store to a different file is still refused and logged.
    emitted.clear()
    with (
        patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw),
        pytest.raises(BusRefused) as err,
    ):
        lanes.bind_store(LANE_ASKS, tmp_path / "other.sqlite3")
    assert err.value.reason == "store_rebind"
    assert any(e["event"] == "lens.bus.store_rebind_refused" for e in emitted)


def test_lanes_subscribe_waits_for_lazy_plugin_domain(monkeypatch):
    """T-1876: LanesService.subscribe() ensures the lane's owning plugin domain
    is loaded off the event loop before bus.subscribe() runs."""
    import asyncio
    from unittest.mock import MagicMock, patch
    from lens.bus import commands as bus_commands

    loaded_namespaces = []
    fake_bus = MagicMock()
    fake_bus.subscribe.return_value = (lambda: None, {"lane": LANE_ASKS, "headSeq": 0, "resync": False})

    monkeypatch.setattr(bus_commands, "default_bus", lambda: fake_bus)
    monkeypatch.setattr(
        bus_commands,
        "ensure_domain_loaded",
        lambda ns: (loaded_namespaces.append(ns) or True),
    )
    svc = bus_commands.LanesService()
    emitted = []
    with patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw):
        res = asyncio.run(
            svc.subscribe(
                bus_commands.SubscribeLaneArgs(channel_id="ch-1", lane=LANE_ASKS, plugin_id="lens.core"),
                app_handle=MagicMock(),
            )
        )
    assert res["ok"] is True
    assert loaded_namespaces == ["nexus"]
    assert any(e["event"] == "lens.bus.lane_subscribe_loaded_owner" for e in emitted)
