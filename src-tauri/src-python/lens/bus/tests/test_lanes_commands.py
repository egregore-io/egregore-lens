"""T-1170 B0: the renderer's door (lanes.subscribe / unsubscribe / status)."""

from __future__ import annotations

from lens.bus import default_bus
from lens.bus.commands import LanesService, SubscribeLaneArgs, StatusArgs, UnsubscribeLaneArgs
from lens.bus.declarations import parse_lane_uses, parse_lanes


class FakeAppHandle:
    """Records frames as the renderer decodes them (AG-UI CustomEvent "lane")."""

    def __init__(self) -> None:
        self.frames: list[tuple[str, dict]] = []

    def emit(self, channel: str, encoded: str) -> None:
        import json

        data = json.loads(encoded.split("data:", 1)[1].strip())
        assert data["type"] == "CUSTOM" and data["name"] == "lane"
        self.frames.append((channel, data["value"]))


def _setup():
    bus = default_bus()
    bus.registry.register("lens.board", parse_lanes("lens.board", [
        {"name": "items", "kind": "event", "types": {"item.changed": {"type": "object"}}},
    ]), [])
    bus.registry.register("lens.viewer", [], parse_lane_uses("lens.viewer", [{"lane": "lens.board/items"}]))
    return bus


def _service() -> LanesService:
    # Construction registers the commands once; reuse is harmless in tests.
    try:
        return LanesService()
    except Exception:
        return LanesService.__new__(LanesService)


def test_subscribe_streams_frames_on_the_channel():
    bus = _setup()
    handle = FakeAppHandle()
    ack = _service().subscribe(SubscribeLaneArgs(channel_id="c1", lane="lens.board/items", plugin_id="lens.viewer"), handle)
    assert ack["ok"] and ack["channel"] == "lanes:c1" and ack["headSeq"] == 0
    bus.publish("lens.board", "lens.board/items", "item.changed", {"n": 1})
    assert handle.frames[0][0] == "lanes:c1"
    assert handle.frames[0][1]["t"] == "event" and handle.frames[0][1]["event"]["payload"] == {"n": 1}
    _service().unsubscribe(UnsubscribeLaneArgs(channel_id="c1"))
    bus.publish("lens.board", "lens.board/items", "item.changed", {"n": 2})
    assert len(handle.frames) == 1


def test_subscribe_without_lane_uses_is_refused_not_raised():
    _setup()
    default_bus().registry.register("lens.stranger", [], [])
    ack = _service().subscribe(SubscribeLaneArgs(channel_id="c2", lane="lens.board/items", plugin_id="lens.stranger"), FakeAppHandle())
    assert ack == {"ok": False, "refused": "undeclared_use", "detail": 'lens.stranger does not list "lens.board/items" in laneUses'}


def test_lens_core_may_watch_any_lane_for_the_debug_view():
    _setup()
    ack = _service().subscribe(SubscribeLaneArgs(channel_id="c3", lane="lens.board/items", plugin_id="lens.core"), FakeAppHandle())
    assert ack["ok"]


def test_status_reports_lanes_cap_and_alarm():
    _setup()
    status = _service().status(StatusArgs())
    assert status["capBytes"] == 64 * 1024 * 1024 and status["alarm"] is None
    assert any(l["lane"] == "lens.board/items" for l in status["lanes"])
