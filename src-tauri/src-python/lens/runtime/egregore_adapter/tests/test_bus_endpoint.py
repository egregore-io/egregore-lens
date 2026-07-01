"""bus_endpoint — subscribe to the egregore bus, re-emit allowlisted facts on bus:<id>."""
import types

import pytest
from lens.runtime import command as cmd
from lens.runtime.egregore_adapter import bus_endpoint as be


class FakeHandle:
    def __init__(self):
        self.emitted = []

    def emit(self, event, payload):
        self.emitted.append((event, payload))


class FakeFact:
    def __init__(self, kind, payload):
        self.kind = kind
        self.payload = payload


@pytest.fixture(autouse=True)
def _clear_subs():
    be._subs.clear()
    yield
    be._subs.clear()


def test_handler_emits_allowlisted_fact_as_envelope():
    handle = FakeHandle()
    handler = be._make_handler("c1", handle, frozenset({"scaffold.state.changed"}))
    handler(FakeFact("scaffold.state.changed", {"session_id": "s1", "scaffold_key": "shell"}))
    assert handle.emitted == [
        ("bus:c1", {"kind": "scaffold.state.changed", "payload": {"session_id": "s1", "scaffold_key": "shell"}})
    ]


def test_handler_emits_scaffold_op_complete():
    # The reliable per-op fact a real scaffold operation emits (carries scaffold_type,
    # NOT scaffold_key) — confirmed live; must be forwarded.
    handle = FakeHandle()
    handler = be._make_handler("c1", handle, be.BUS_FACT_ALLOWLIST)
    handler(FakeFact("scaffold.op.complete", {"session_id": "s1", "scaffold_type": "shell"}))
    assert handle.emitted == [
        ("bus:c1", {"kind": "scaffold.op.complete", "payload": {"session_id": "s1", "scaffold_type": "shell"}})
    ]


def test_handler_ignores_non_allowlisted_kind():
    handle = FakeHandle()
    handler = be._make_handler("c1", handle, be.BUS_FACT_ALLOWLIST)
    handler(FakeFact("tool.task.started", {}))
    assert handle.emitted == []


def test_allowlist_carries_both_scaffold_change_signals():
    assert "scaffold.op.complete" in be.BUS_FACT_ALLOWLIST
    assert "scaffold.state.changed" in be.BUS_FACT_ALLOWLIST


def test_subscribe_registers_and_unsubscribe_tears_down(monkeypatch):
    # The endpoint subscribes the SAME named appspace bus bus_relay uses
    # (resolve_bus), not egregore.core.bus.subscribe — verified live: the
    # contextvar bus is the wrong instance at command time.
    torn = {"n": 0}

    class FakeBus:
        def subscribe(self, handler):
            def _unsub():
                torn["n"] += 1
            return _unsub

    monkeypatch.setattr("egregore.core.appspace.bus.resolve_bus", lambda name: FakeBus())
    svc = be.BusService()
    svc.subscribe(be.SubscribeBusArgs(channel_id="c1"), FakeHandle())
    assert "c1" in be._subs
    # idempotent: second subscribe does not double-register
    svc.subscribe(be.SubscribeBusArgs(channel_id="c1"), FakeHandle())
    assert len(be._subs) == 1
    svc.unsubscribe(be.SubscribeBusArgs(channel_id="c1"))
    assert "c1" not in be._subs and torn["n"] == 1


def test_subscribe_command_uses_pytauri_app_handle_annotation(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    fake_pytauri = types.ModuleType("pytauri")
    fake_pytauri.AppHandle = object
    monkeypatch.setitem(__import__("sys").modules, "pytauri", fake_pytauri)

    be.BusService()
    wrapped = cmd._REGISTRY["bus.subscribe"]

    assert wrapped.__signature__.parameters["app_handle"].annotation is object
    assert wrapped.__annotations__["app_handle"] is object
