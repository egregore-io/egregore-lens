"""T-1170 B1: the Nexus plugin publishes what it learns from Nexus into its own
declared lanes instead of the nexus:fleet / transcript_updated emits."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from lens_nexus_plugin import lanes as nexus_lanes

MANIFEST = Path(__file__).resolve().parents[2] / "lens-plugin.json"


class RecordingLanes:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def set_now(self, lane, event_type, key, value, **kw):
        self.calls.append(("now", lane, event_type, key, value))

    def publish(self, lane, event_type, payload, **kw):
        self.calls.append(("event", lane, event_type, kw.get("key"), payload))


def test_manifest_declares_the_nexus_lanes():
    manifest = json.loads(MANIFEST.read_text())
    lanes = {lane["name"]: lane for lane in manifest["lanes"]}
    # T-1170 B2 adds lens.nexus/asks (its own test is in test_asks_lane.py).
    assert set(lanes) == {"link", "agents", "messages", "transcripts", "asks", "models"}
    assert lanes["models"]["kind"] == "now"
    assert set(lanes["models"]["types"]) == {"registry.changed"}
    assert lanes["messages"]["kind"] == "event"
    assert {lanes[n]["kind"] for n in ("link", "agents", "transcripts")} == {"now"}


def test_status_and_lifecycle_go_to_the_agents_lane():
    lanes = RecordingLanes()
    status = {"kind": "status", "topic": "sys.fleet.status", "agentId": "a1", "data": {"t": "status", "presence": "idle"}}
    nexus_lanes.route_fleet_event(lanes, "http://gw", status)
    life = {"topic": "sys.agent.lifecycle", "agentId": "a1", "lifecycle": "started"}
    nexus_lanes.route_fleet_event(lanes, "http://gw", life)
    assert [c[:3] for c in lanes.calls] == [("now", "lens.nexus/agents", "fleet.event")] * 2
    assert lanes.calls[0][3] == "http://gw|a1"
    assert lanes.calls[1][4]["gatewayUrl"] == "http://gw"     # lifecycle keeps its gateway


def test_messages_carry_ids_and_state_never_the_text():
    lanes = RecordingLanes()
    event = {"kind": "message", "thread": "general", "from": "triage", "messageId": "m1",
             "body": "SECRET", "text": "SECRET", "content": "SECRET", "ts": 5}
    nexus_lanes.route_fleet_event(lanes, "http://gw", event)
    kind, lane, event_type, key, payload = lanes.calls[0]
    assert (kind, lane, event_type) == ("event", "lens.nexus/messages", "message.notice")
    assert "SECRET" not in json.dumps(payload)
    assert payload["thread"] == "general" and payload["messageId"] == "m1" and payload["kind"] == "message"


def test_connection_and_push_capability_go_to_the_link_lane():
    lanes = RecordingLanes()
    nexus_lanes.route_fleet_event(lanes, "http://gw", {"kind": "gateway_connection", "gatewayUrl": "http://gw", "state": "disconnected"})
    nexus_lanes.route_fleet_event(lanes, "http://gw", {"kind": "gateway_push_capability", "gatewayUrl": "http://gw", "supported": False})
    # T-1170 B2 (nel B1 N1): each value type has its own key, so a now-lane
    # snapshot keeps both instead of one overwriting the other.
    assert [(c[1], c[2], c[3]) for c in lanes.calls] == [
        ("lens.nexus/link", "gateway.connection", "connection|http://gw"),
        ("lens.nexus/link", "gateway.push-capability", "push-capability|http://gw"),
    ]


def test_loops_changed_goes_to_the_agents_lane():
    lanes = RecordingLanes()
    nexus_lanes.route_fleet_event(lanes, "", {"kind": "loops_changed", "loopId": "l1"})
    assert lanes.calls == [("now", "lens.nexus/agents", "loops.changed", "loops", {"kind": "loops_changed", "loopId": "l1"})]


def test_transcript_updated_goes_to_the_transcripts_lane_and_other_mutations_do_not():
    lanes = RecordingLanes()
    payload = {"session": "lane-1", "gateway": "http://gw", "agentId": "a1", "op": "transcript_updated", "latestSeq": 7}
    assert nexus_lanes.route_session_mutation(lanes, payload) is True
    assert lanes.calls == [("now", "lens.nexus/transcripts", "transcript.updated", "lane-1", payload)]
    assert nexus_lanes.route_session_mutation(lanes, {"session": "lane-1", "op": "queue_snapshot"}) is False


@pytest.mark.asyncio
async def test_fleet_reader_publishes_to_lanes_and_never_emits_nexus_fleet(monkeypatch):
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin.tests.test_comment_dm import _backend, _mock_async_client
    import httpx

    backend = _backend(monkeypatch)
    lanes = RecordingLanes()
    monkeypatch.setattr(backend._host, "lanes", lanes, raising=False)
    listener = Mock()
    monkeypatch.setattr(backend_module, "TopicEventReader", listener)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", backend_module.NexusBackend._ensure_fleet_reader.__get__(backend))
    _mock_async_client(monkeypatch, lambda request: httpx.Response(200, json={"members": []}))
    app = SimpleNamespace(emit=Mock())
    await backend.members(backend_module.NexusEmptyArgs(), app)
    _, _, _topics, emit = listener.call_args.args
    await emit({"kind": "message", "messageId": "msg", "thread": "general"})
    assert not any(call.args[0] == backend_module.FLEET_EVENT for call in app.emit.call_args_list)
    assert lanes.calls and lanes.calls[0][1] == "lens.nexus/messages"


def test_session_stream_sends_transcript_updates_to_the_lane(monkeypatch):
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin.tests.test_comment_dm import _backend

    backend = _backend(monkeypatch)
    lanes = RecordingLanes()
    monkeypatch.setattr(backend._host, "lanes", lanes, raising=False)
    app = SimpleNamespace(emit=Mock())
    captured = {}
    monkeypatch.setattr(backend._observers, "set_on_mutation", lambda fn: captured.setdefault("fn", fn))
    backend._bind_session_stream_emitter(app)
    notify = captured["fn"]
    notify({"session": "lane-1", "op": "transcript_updated", "latestSeq": 3})
    notify({"session": "lane-1", "op": "queue_snapshot"})
    assert [c[1] for c in lanes.calls] == ["lens.nexus/transcripts"]
    assert [call.args[1]["op"] for call in app.emit.call_args_list] == ["queue_snapshot"]
