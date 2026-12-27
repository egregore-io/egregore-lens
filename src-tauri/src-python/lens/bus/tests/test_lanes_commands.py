"""B0: the renderer's door (lanes.subscribe / unsubscribe / status)."""

from __future__ import annotations

import asyncio
import threading
import time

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
    ack = asyncio.run(_service().subscribe(SubscribeLaneArgs(channel_id="c1", lane="lens.board/items", plugin_id="lens.viewer"), handle))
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
    ack = asyncio.run(_service().subscribe(SubscribeLaneArgs(channel_id="c2", lane="lens.board/items", plugin_id="lens.stranger"), FakeAppHandle()))
    assert ack == {"ok": False, "refused": "undeclared_use", "detail": 'lens.stranger does not list "lens.board/items" in laneUses'}


def test_lens_core_may_watch_any_lane_for_the_debug_view():
    _setup()
    ack = asyncio.run(_service().subscribe(SubscribeLaneArgs(channel_id="c3", lane="lens.board/items", plugin_id="lens.core"), FakeAppHandle()))
    assert ack["ok"]


def test_status_reports_lanes_cap_and_alarm():
    _setup()
    status = _service().status(StatusArgs())
    assert status["capBytes"] == 64 * 1024 * 1024 and status["alarm"] is None
    assert any(l["lane"] == "lens.board/items" for l in status["lanes"])


def test_subscribe_loads_slow_lazy_owner_off_event_loop(tmp_path):
    """Real unmocked lazy loader runs in a worker thread while the asyncio loop keeps serving."""
    from lens.runtime import command as cmd_mod

    bus = default_bus()
    ns = "slowplug"
    lane_name = f"lens.{ns}/asks"
    bus.registry.register(
        f"lens.{ns}",
        parse_lanes(f"lens.{ns}", [{"name": "asks", "kind": "event", "types": {"ask.changed": {"type": "object"}}}]),
        [],
    )
    bus.registry.register("lens.viewer", [], parse_lane_uses("lens.viewer", [{"lane": lane_name}]))

    load_started = threading.Event()
    allow_finish = threading.Event()
    asks_db = tmp_path / "asks.sqlite3"

    def _slow_loader() -> None:
        load_started.set()
        allow_finish.wait(timeout=5.0)
        bus.bind_store(lane_name, asks_db)

    cmd_mod.register_lazy_domain(ns, _slow_loader)
    svc = _service()

    async def _run() -> tuple[dict, int]:
        handle = FakeAppHandle()
        sub_task = asyncio.create_task(
            svc.subscribe(
                SubscribeLaneArgs(channel_id="slow-c1", lane=lane_name, plugin_id="lens.viewer"),
                handle,
            )
        )
        # Wait until the worker thread actually entered _slow_loader, then verify
        # the event loop keeps executing concurrent coroutines unblocked.
        ticks = 0
        deadline = time.monotonic() + 3.0
        while not load_started.is_set() and time.monotonic() < deadline:
            await asyncio.sleep(0.005)
        assert load_started.is_set(), "lazy loader never started on worker thread"
        for _ in range(5):
            await asyncio.sleep(0.01)
            ticks += 1
        assert not sub_task.done(), "subscribe must wait until lazy loader finishes bind_store"
        allow_finish.set()
        ack = await sub_task
        return ack, ticks

    try:
        ack, ticks = asyncio.run(_run())
        assert ticks == 5
        assert ack["ok"] is True
        assert bus._store_for(bus.registry.require_lane(lane_name)).path == asks_db.resolve()
    finally:
        svc.unsubscribe(UnsubscribeLaneArgs(channel_id="slow-c1"))
        with cmd_mod._REGISTRY_LOCK:
            getattr(cmd_mod, "_LAZY_LOADERS", {}).pop(ns, None)


def test_subscribe_loads_hyphenated_plugin_owner_before_registering_lane(tmp_path):
    """A plugin whose id contains a hyphen (e.g. lens.action-board, lens.ext.build-queue)
    registers its lazy loader under the underscore namespace; lanes.subscribe must resolve
    that same normalized namespace so cold-boot subscriptions never fail with undeclared_lane."""
    from lens.plugin.generated_schema import plugin_namespace
    from lens.runtime import command as cmd_mod

    bus = default_bus()
    plugin_id = "lens.ext.hyphen-demo"
    lane_name = f"{plugin_id}/items"
    normalized_ns = plugin_namespace(plugin_id)
    assert normalized_ns == "hyphen_demo"

    loaded_calls: list[str] = []
    lane_db = tmp_path / "hyphen_demo.sqlite3"

    def _lazy_plugin_loader() -> None:
        loaded_calls.append(normalized_ns)
        bus.registry.register(
            plugin_id,
            parse_lanes(
                plugin_id,
                [{"name": "items", "kind": "event", "types": {"item.changed": {"type": "object"}}}],
            ),
            [],
        )
        bus.bind_store(lane_name, lane_db)

    cmd_mod.register_lazy_domain(normalized_ns, _lazy_plugin_loader)
    svc = _service()
    try:
        ack = asyncio.run(
            svc.subscribe(
                SubscribeLaneArgs(channel_id="hyphen-c1", lane=lane_name, plugin_id="lens.core"),
                FakeAppHandle(),
            )
        )
        assert ack["ok"] is True, f"expected ok subscription after lazy load, got {ack}"
        assert loaded_calls == [normalized_ns]
        assert bus._store_for(bus.registry.require_lane(lane_name)).path == lane_db.resolve()
    finally:
        svc.unsubscribe(UnsubscribeLaneArgs(channel_id="hyphen-c1"))
        with cmd_mod._LAZY_LOCK:
            cmd_mod._LAZY_DOMAIN_LOADERS.pop(normalized_ns, None)
