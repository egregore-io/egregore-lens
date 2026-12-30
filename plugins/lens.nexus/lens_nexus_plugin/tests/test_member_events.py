"""audit step 2, B7: Lens consumes the Gateway's roster change stream.

The Gateway already pushes ``roster.changed {keys}`` (fleet-roster, runtimes,
peer-links) on ``GET /api/v1/members/events`` (SSE). Lens never read it, so the
peer-links view polled every 3 s while an invite waited. Now the plugin's topic
reader consumes the stream and routes it onto its own lanes:
``lens.nexus/agents`` ``roster.changed`` and ``lens.nexus/link``
``peer-links.changed``.
"""
from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path

import pytest

from lens_nexus_plugin import lanes as nexus_lanes
from lens_nexus_plugin.projections import observe

MANIFEST = Path(__file__).resolve().parents[2] / "lens-plugin.json"


class RecordingLanes:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def set_now(self, lane, event_type, key, value, **kw):
        self.calls.append((lane, event_type, key, value))

    def publish(self, lane, event_type, payload, **kw):
        self.calls.append((lane, event_type, kw.get("key"), payload))


def test_manifest_declares_the_roster_and_peer_link_types():
    lanes = {lane["name"]: lane for lane in json.loads(MANIFEST.read_text())["lanes"]}
    assert "roster.changed" in lanes["agents"]["types"]
    assert "peer-links.changed" in lanes["link"]["types"]


@pytest.mark.parametrize("envelope", [
    {"kind": "harness.installation"},
    {"kind": "developer", "topic": "sys.harness.installation"},
])
def test_installer_progress_is_per_program_and_never_forwards_local_fields(envelope):
    lanes = RecordingLanes()
    public = {"kind": "codex", "jobId": "j", "revision": 3, "state": "signing_in",
              "doneBytes": 123, "totalBytes": None}
    private = {"details": {"log": "private"}, "signIn": {"url": "private", "code": "private"},
               "reason": "private", "unexpected": "private"}
    key = "job" if envelope["kind"] == "harness.installation" else "data"
    nexus_lanes.route_fleet_event(lanes, "http://gw", {**envelope, key: {**public, **private}})
    assert lanes.calls == [("lens.nexus/agents", "fleet.event", "install|http://gw|codex", {
        "kind": "harness.installation", "gatewayUrl": "http://gw", "job": public,
    })]
    nexus_lanes.route_fleet_event(lanes, "http://gw", {**envelope, key: {**public, "jobId": {}}})
    assert len(lanes.calls) == 1


def test_permission_invalidation_cannot_be_coalesced_out_by_fleet():
    lanes = RecordingLanes()
    for keys in (["permissions", "runtimes"], ["fleet-roster"]):
        nexus_lanes.route_fleet_event(lanes, "http://gw", {"kind": "roster_changed", "keys": keys})
    assert [(c[2], c[3]["keys"]) for c in lanes.calls] == [
        ("permissions|http://gw", ["permissions"]),
        ("roster|http://gw", ["runtimes"]),
        ("roster|http://gw", ["fleet-roster"]),
    ]


def test_roster_change_goes_to_agents_and_peer_links_to_link():
    lanes = RecordingLanes()
    event = {"kind": "roster_changed", "keys": ["runtimes", "peer-links"], "gatewayUrl": "http://gw"}
    nexus_lanes.route_fleet_event(lanes, "http://gw", event)
    assert [(c[0], c[1], c[2]) for c in lanes.calls] == [
        ("lens.nexus/agents", "roster.changed", "roster|http://gw"),
        ("lens.nexus/link", "peer-links.changed", "peer-links|http://gw"),
    ]
    lanes.calls.clear()
    nexus_lanes.route_fleet_event(lanes, "http://gw", {"kind": "roster_changed", "keys": ["fleet-roster"]})
    assert [(c[0], c[1]) for c in lanes.calls] == [("lens.nexus/agents", "roster.changed")]


def _reader(monkeypatch, base_url, emit):
    with monkeypatch.context() as setup:
        setup.setattr(threading.Thread, "start", lambda _thread: None)
        return observe.TopicEventReader(base_url, {"Authorization": "Bearer t"}, ("sys.fleet.status",), emit)


async def _serve(handler):
    from aiohttp import web

    app = web.Application()
    app.router.add_get("/api/v1/members/events", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    return runner, site._server.sockets[0].getsockname()[1]


@pytest.mark.loopback
def test_reader_turns_roster_changed_into_a_notice_and_resyncs_after_a_reconnect(monkeypatch):
    from aiohttp import web

    async def check():
        connections = 0
        seen_auth = []
        emitted = []
        done = asyncio.Event()

        async def members(request):
            nonlocal connections
            connections += 1
            seen_auth.append(request.headers.get("Authorization"))
            resp = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
            await resp.prepare(request)
            await resp.write(b'data: {"type":"roster.ready","ts":1}\n\n')
            if connections == 1:
                await resp.write(b": keepalive\n\n")
                await resp.write(b'data: {"type":"roster.changed","keys":["peer-links"],"ts":2}\n\n')
                return resp          # the stream ends: the reader reconnects
            await asyncio.sleep(5)
            return resp

        async def emit(event):
            emitted.append(event)
            if len(emitted) == 3:
                done.set()

        runner, port = await _serve(members)
        base = f"http://127.0.0.1:{port}"
        monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.01)
        reader = _reader(monkeypatch, base, emit)
        task = asyncio.create_task(reader._consume_member_events())
        try:
            await asyncio.wait_for(done.wait(), 5)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
        assert emitted[0] == {"kind": "roster_changed", "keys": ["permissions"], "gatewayUrl": base}
        assert emitted[1] == {"kind": "roster_changed", "keys": ["peer-links"], "gatewayUrl": base}
        # After a reconnect, changes may have been missed: re-read everything once.
        assert emitted[2] == {"kind": "roster_changed", "keys": list(observe.MEMBER_EVENT_KEYS),
                              "gatewayUrl": base, "resync": True}
        assert seen_auth[0] == "Bearer t"

    asyncio.run(check())


@pytest.mark.loopback
@pytest.mark.parametrize("status", [404, 405])
def test_a_gateway_without_the_stream_is_left_alone(monkeypatch, status):
    from aiohttp import web

    async def check():
        calls = 0

        async def members(request):
            nonlocal calls
            calls += 1
            return web.Response(status=status)

        async def emit(event):
            raise AssertionError(f"nothing to emit, got {event}")

        runner, port = await _serve(members)
        reader = _reader(monkeypatch, f"http://127.0.0.1:{port}", emit)
        try:
            await asyncio.wait_for(reader._consume_member_events(), 5)   # returns: no retry loop
        finally:
            await runner.cleanup()
        assert calls == 1

    asyncio.run(check())


def test_the_topic_reader_runs_the_member_stream_beside_its_socket(monkeypatch):
    """One reader, one lifecycle: the member stream starts with the topic socket
    and is cancelled with it (no second reader thread)."""
    started, cancelled = asyncio.Event(), []

    async def emit(event):
        pass

    reader = _reader(monkeypatch, "https://remote.example.test", emit)

    async def members():
        started.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.append(True)
            raise

    async def socket():
        await started.wait()
        raise RuntimeError("websocket ended")

    monkeypatch.setattr(reader, "_consume_member_events", members)
    monkeypatch.setattr(reader, "_connect_and_consume", socket)
    with pytest.raises(RuntimeError, match="websocket ended"):
        asyncio.run(reader._run_ws_once())
    assert cancelled == [True]

    # On one running socket, a switch alone does not cover live changes.
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusLocalBridgeModeArgs
    from types import SimpleNamespace

    url = "http://127.0.0.1:4100"
    backend = NexusBackend(SimpleNamespace(storage={}, lanes=None, storage_dir=None, data=None))
    reader.base_url = url
    backend._fleet = reader
    monkeypatch.setattr("lens_nexus_plugin.backend._local_gateway_address", lambda: url)
    started, stopped = asyncio.Event(), asyncio.Event()

    async def fallback():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    async def change(subscribed):
        await backend.set_local_bridge_mode(
            NexusLocalBridgeModeArgs(enabled=True, agentsSubscribed=subscribed), None)

    async def local_socket():
        for _ in range(2):
            await asyncio.wait_for(started.wait(), 2)
            started.clear()
            await change(True)
            await asyncio.wait_for(stopped.wait(), 2)
            stopped.clear()
            assert not started.is_set()
            await change(False)

    monkeypatch.setattr(reader, "_consume_member_events", fallback)
    monkeypatch.setattr(reader, "_connect_and_consume", local_socket)
    asyncio.run(reader._run_ws_once())


@pytest.mark.loopback
@pytest.mark.parametrize("status", [401, 403])
def test_a_refused_stream_retries_after_the_credentials_change(monkeypatch, status):
    """Sender r1 (1): a 401/403 waits for new credentials. A same-Gateway token
    refresh only swaps the reader's headers in place (backend.py), so the stream
    must come back on that, not on an unrelated socket drop."""
    from aiohttp import web

    async def check():
        emitted = []
        done = asyncio.Event()
        calls = []

        async def members(request):
            calls.append(request.headers.get("Authorization"))
            if request.headers.get("Authorization") != "Bearer fresh":
                return web.Response(status=status)
            resp = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
            await resp.prepare(request)
            await resp.write(b'data: {"type":"roster.ready"}\n\ndata: {"type":"roster.changed","keys":["runtimes"]}\n\n')
            await asyncio.sleep(5)
            return resp

        async def emit(event):
            emitted.append(event)
            if event["keys"] == ["runtimes"]:
                done.set()

        runner, port = await _serve(members)
        reader = _reader(monkeypatch, f"http://127.0.0.1:{port}", emit)
        task = asyncio.create_task(reader._consume_member_events())
        try:
            await asyncio.sleep(0.3)
            assert not task.done(), "a refused stream must wait for new credentials, not end"
            assert emitted == []
            assert calls == ["Bearer t"]
            await asyncio.to_thread(reader.update_headers, {"Authorization": "Bearer t"})
            await asyncio.sleep(0.05)
            assert calls == ["Bearer t"], "unchanged refused credentials must not retry"
            await asyncio.to_thread(reader.update_headers, {"Authorization": "Bearer fresh"})
            await asyncio.wait_for(done.wait(), 5)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
        assert reader._member_headers_waiter is None
        assert calls == ["Bearer t", "Bearer fresh"]
        assert [item["keys"] for item in emitted] == [["permissions"], ["runtimes"]]

    asyncio.run(check())


@pytest.mark.loopback
def test_rotation_during_the_refused_request_is_not_lost(monkeypatch):
    from aiohttp import web

    async def check():
        entered, release, delivered = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = []

        async def members(request):
            auth = request.headers.get("Authorization")
            calls.append(auth)
            if auth != "Bearer fresh":
                entered.set()
                await release.wait()
                return web.Response(status=401)
            return web.Response(text='data: {"type":"roster.changed","keys":["peer-links"]}\n\n',
                                content_type="text/event-stream")

        async def emit(event):
            assert event["keys"] == ["peer-links"]
            delivered.set()

        runner, port = await _serve(members)
        reader = _reader(monkeypatch, f"http://127.0.0.1:{port}", emit)
        task = asyncio.create_task(reader._consume_member_events())
        try:
            await asyncio.wait_for(entered.wait(), 5)
            await asyncio.to_thread(reader.update_headers, {"Authorization": "Bearer fresh"})
            release.set()
            await asyncio.wait_for(delivered.wait(), 5)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
        assert calls == ["Bearer t", "Bearer fresh"]
        assert reader._member_headers_waiter is None

    asyncio.run(check())


@pytest.mark.loopback
def test_the_resync_survives_a_topic_socket_restart(monkeypatch):
    """Sender r1 (2): the member stream is restarted with each topic socket; the
    first roster.ready after that restart must still ask for a full re-read."""
    from aiohttp import web

    async def check():
        connections = 0
        emitted = []
        first_consumed = asyncio.Event()
        second_consumed = asyncio.Event()

        async def members(request):
            nonlocal connections
            connections += 1
            resp = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
            await resp.prepare(request)
            await resp.write(b'data: {"type":"roster.ready"}\n\n')
            if connections == 1:
                await resp.write(b'data: {"type":"roster.changed","keys":["fleet-roster"]}\n\n')
            else:
                await resp.write(b'data: {"type":"roster.changed","keys":["peer-links"]}\n\n')
            await asyncio.sleep(5)
            return resp

        async def emit(event):
            emitted.append(event)
            if event.get("keys") == ["fleet-roster"] and not event.get("resync"):
                first_consumed.set()
            elif event.get("keys") == ["peer-links"] and not event.get("resync"):
                second_consumed.set()

        runner, port = await _serve(members)
        reader = _reader(monkeypatch, f"http://127.0.0.1:{port}", emit)
        try:
            first = asyncio.create_task(reader._consume_member_events())
            await asyncio.wait_for(first_consumed.wait(), 5)
            first.cancel()                      # the topic socket dropped: its stream goes with it
            await asyncio.gather(first, return_exceptions=True)
            second = asyncio.create_task(reader._consume_member_events())
            await asyncio.wait_for(second_consumed.wait(), 5)
            second.cancel()
            await asyncio.gather(second, return_exceptions=True)
        finally:
            await runner.cleanup()
        assert [e for e in emitted if e.get("resync")] == [
            {
                "kind": "roster_changed",
                "keys": list(observe.MEMBER_EVENT_KEYS),
                "gatewayUrl": f"http://127.0.0.1:{port}",
                "resync": True,
            }
        ]

    asyncio.run(check())
