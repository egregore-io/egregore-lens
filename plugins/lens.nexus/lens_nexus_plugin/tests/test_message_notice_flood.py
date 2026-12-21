"""regression tests: stop historical message.notice replay flood."""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from lens_nexus_plugin.backend import NexusAuth, NexusBackend
from lens_nexus_plugin.projections.observe import TopicEventReader


class _FakeWs:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.closed = False

    async def send_json(self, frame: dict[str, Any]) -> None:
        self.sent.append(frame)


def test_cold_start_suppresses_stale_historical_message_notices() -> None:
    emitted: list[dict[str, Any]] = []

    async def emit(event: dict[str, Any]) -> None:
        emitted.append(event)

    reader = TopicEventReader.__new__(TopicEventReader)
    reader.base_url = "http://127.0.0.1:4100"
    reader.topics = ("thread.ticket-updates",)
    reader._emit = emit
    reader._after_seq = {"thread.ticket-updates": 0}
    reader._stream_epoch = None
    now_ms = int(time.time() * 1000)
    reader._started_at_ms = now_ms
    reader._cold_start_topics = {"thread.ticket-updates"}
    reader._retry_tasks = {}
    reader._retry_backoff = {}
    reader._refused_topics = set()
    reader._push_unsupported_emitted = False

    ws = _FakeWs()

    async def run() -> None:
        # 1) Historical message from 10 minutes ago during afterSeq=0 cold start -> suppressed, cursor advances.
        old_frame = {
            "type": "developer.event",
            "event": {
                "kind": "message",
                "topic": "thread.ticket-updates",
                "messageId": "m_old_1",
                "seq": 500,
                "ts": now_ms - 600_000,
            },
        }
        await reader._consume(json.dumps(old_frame), ws=ws)
        assert reader._after_seq["thread.ticket-updates"] == 500
        assert emitted == []

        # 2) Fresh live message within 30s of reader start -> emitted and exits cold start.
        live_frame = {
            "type": "developer.event",
            "event": {
                "kind": "message",
                "topic": "thread.ticket-updates",
                "messageId": "m_live_1",
                "seq": 501,
                "ts": now_ms,
            },
        }
        await reader._consume(json.dumps(live_frame), ws=ws)
        assert reader._after_seq["thread.ticket-updates"] == 501
        assert len(emitted) == 1
        assert emitted[0]["messageId"] == "m_live_1"
        assert "thread.ticket-updates" not in reader._cold_start_topics

    asyncio.run(run())


def test_subscribe_gap_advances_to_current_seq_instead_of_zero() -> None:
    emitted: list[dict[str, Any]] = []

    async def emit(event: dict[str, Any]) -> None:
        emitted.append(event)

    reader = TopicEventReader.__new__(TopicEventReader)
    reader.base_url = "http://127.0.0.1:4100"
    reader.topics = ("thread.ticket-updates",)
    reader._emit = emit
    reader._after_seq = {"thread.ticket-updates": 120}
    reader._stream_epoch = "epoch-1"
    reader._started_at_ms = int(time.time() * 1000)
    reader._cold_start_topics = set()
    reader._retry_tasks = {}
    reader._retry_backoff = {}
    reader._refused_topics = set()
    reader._push_unsupported_emitted = False

    ws = _FakeWs()

    async def run() -> None:
        gap_frame = {
            "t": "subscribe.gap",
            "topic": "thread.ticket-updates",
            "currentSeq": 2535,
        }
        await reader._consume(json.dumps(gap_frame), ws=ws)
        assert reader._after_seq["thread.ticket-updates"] == 2535
        assert ws.sent == [
            {
                "t": "subscribe",
                "topic": "thread.ticket-updates",
                "afterSeq": 2535,
                "streamEpoch": "epoch-1",
            }
        ]
        assert any(e.get("lifecycle") == "resync" for e in emitted)

    asyncio.run(run())


def test_ensure_fleet_reader_updates_headers_in_place_without_recreating() -> None:
    class _StubReader:
        def __init__(self, base_url: str, topics: tuple[str, ...]) -> None:
            self.base_url = base_url
            self.topics = topics
            self.push_unsupported = False
            self.updated: list[dict[str, str]] = []
            self.stopped = False

        def update_headers(self, headers: dict[str, str]) -> None:
            self.updated.append(dict(headers))

        def stop(self) -> None:
            self.stopped = True

    backend = NexusBackend.__new__(NexusBackend)
    stub = _StubReader("http://127.0.0.1:4100", ("sys.agent.lifecycle",))
    backend._fleet = stub
    backend._fleet_headers = {"Authorization": "Bearer old-token"}
    backend._session_source_generation = 1
    backend._fleet_reader_source_generation = 1
    backend._bus_topics = ("sys.agent.lifecycle",)
    backend._source_topics = ()

    auth = NexusAuth(
        bearer="new-token",
        human_cookie=None,
        csrf_token=None,
        gateway="http://127.0.0.1:4100",
    )
    backend._ensure_fleet_reader("http://127.0.0.1:4100", app_handle=None, auth=auth)  # type: ignore[arg-type]

    assert backend._fleet is stub
    assert stub.stopped is False
    assert stub.updated == [{"Authorization": "Bearer new-token"}]
    assert backend._fleet_headers == {"Authorization": "Bearer new-token"}


def test_ensure_fleet_reader_adds_topics_in_place_without_recreating() -> None:
    class _StubReader:
        def __init__(self, base_url: str, topics: tuple[str, ...]) -> None:
            self.base_url = base_url
            self.topics = topics
            self.push_unsupported = False
            self.added: list[tuple[str, ...]] = []
            self.stopped = False

        def add_topics(self, topics: tuple[str, ...] | list[str]) -> tuple[str, ...]:
            new_ones = tuple(t for t in topics if t not in self.topics)
            self.topics = (*self.topics, *new_ones)
            self.added.append(new_ones)
            return new_ones

        def update_headers(self, _headers: dict[str, str]) -> None:
            pass

        def stop(self) -> None:
            self.stopped = True

    backend = NexusBackend.__new__(NexusBackend)
    stub = _StubReader("http://127.0.0.1:4100", ("sys.fleet.status", "sys.agent.lifecycle"))
    backend._fleet = stub
    backend._fleet_headers = {"Authorization": "Bearer tok"}
    backend._session_source_generation = 1
    backend._fleet_reader_source_generation = 1
    backend._bus_topics = ("sys.fleet.status", "sys.agent.lifecycle")
    backend._source_topics = (("sys.dm.designer", "http://127.0.0.1:4100"),)

    auth = NexusAuth(
        bearer="tok",
        human_cookie=None,
        csrf_token=None,
        gateway="http://127.0.0.1:4100",
    )
    backend._ensure_fleet_reader("http://127.0.0.1:4100", app_handle=None, auth=auth)  # type: ignore[arg-type]

    assert backend._fleet is stub
    assert stub.stopped is False
    assert stub.added == [("sys.dm.designer",)]
    assert stub.topics == ("sys.fleet.status", "sys.agent.lifecycle", "sys.dm.designer")


def test_cold_start_suppresses_stale_numeric_created_at_and_fleet_status_backlog() -> None:
    from lens_nexus_plugin.projections.observe import FLEET_STATUS_TOPIC

    emitted: list[dict[str, Any]] = []

    async def emit(event: dict[str, Any]) -> None:
        emitted.append(event)

    reader = TopicEventReader.__new__(TopicEventReader)
    reader.base_url = "http://127.0.0.1:4100"
    reader.topics = (FLEET_STATUS_TOPIC, "sys.dm.designer")
    reader._emit = emit
    reader._after_seq = {FLEET_STATUS_TOPIC: 0, "sys.dm.designer": 0}
    reader._stream_epoch = None
    now_ms = int(time.time() * 1000)
    reader._started_at_ms = now_ms
    reader._cold_start_topics = {FLEET_STATUS_TOPIC, "sys.dm.designer"}
    reader._cold_start_cutoff_ms = {FLEET_STATUS_TOPIC: now_ms, "sys.dm.designer": now_ms}
    reader._retry_tasks = {}
    reader._retry_backoff = {}
    reader._refused_topics = set()
    reader._push_unsupported_emitted = False

    ws = _FakeWs()

    async def run() -> None:
        # 1) Historical message carrying numeric createdAt (no ts field) -> suppressed, cursor advances.
        await reader._consume(json.dumps({
            "type": "developer.event",
            "event": {
                "kind": "message",
                "topic": "sys.dm.designer",
                "messageId": "m_hist_1",
                "seq": 2500,
                "createdAt": now_ms - 14 * 86_400_000,
            },
        }), ws=ws)
        assert reader._after_seq["sys.dm.designer"] == 2500
        assert emitted == []

        # 2) Historical fleet status ticks -> suppressed, cursor advances.
        for i in range(1, 50):
            await reader._consume(json.dumps({
                "type": "developer.event",
                "event": {
                    "kind": "agent_lifecycle",
                    "topic": FLEET_STATUS_TOPIC,
                    "sessionId": f"s_agent_{i % 26}",
                    "lifecycle": "status",
                    "seq": i,
                    "ts": now_ms - 3_600_000,
                    "data": {"presence": "online"},
                },
            }), ws=ws)
        assert reader._after_seq[FLEET_STATUS_TOPIC] == 49
        assert emitted == []

        # 3) Authoritative resync on sys.fleet.status ALWAYS emits and ends cold start.
        await reader._consume(json.dumps({
            "type": "developer.event",
            "event": {
                "kind": "agent_lifecycle",
                "topic": FLEET_STATUS_TOPIC,
                "sessionId": "fleet",
                "lifecycle": "resync",
                "seq": 50,
                "ts": now_ms - 3_600_000,
            },
        }), ws=ws)
        assert len(emitted) == 1
        assert emitted[0]["lifecycle"] == "resync"
        assert FLEET_STATUS_TOPIC not in reader._cold_start_topics

        # 4) Live agent relaunch status after resync emits immediately.
        await reader._consume(json.dumps({
            "type": "developer.event",
            "event": {
                "kind": "agent_lifecycle",
                "topic": FLEET_STATUS_TOPIC,
                "sessionId": "s_designer",
                "lifecycle": "started",
                "seq": 51,
                "ts": now_ms,
                "data": {"presence": "online"},
            },
        }), ws=ws)
        assert len(emitted) == 2
        assert emitted[1]["lifecycle"] == "started"

    asyncio.run(run())


def test_standing_gate_26_agents_uncaptured_dm_thread_and_relaunch_zero_historical_replay() -> None:
    """Standing gate: opening a DM and a thread not yet captured, plus relaunching
    an agent on a 26-agent fleet with real historical backlog, replays 0 historical
    notices and never tears down the live TopicEventReader socket."""
    import aiohttp
    from aiohttp import web
    from lens_nexus_plugin.projections.observe import FLEET_STATUS_TOPIC

    now_ms = int(time.time() * 1000)
    stale_ms = now_ms - 14 * 86_400_000
    ws_connections = 0
    subscribed_frames: list[dict[str, Any]] = []
    server_ws: list[web.WebSocketResponse] = []

    async def ws_handler(request: web.Request) -> web.WebSocketResponse:
        nonlocal ws_connections
        ws_connections += 1
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        server_ws.append(ws)
        async for msg in ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            frame = json.loads(msg.data)
            if frame.get("t") == "subscribe":
                topic = frame["topic"]
                after_seq = int(frame.get("afterSeq", 0))
                subscribed_frames.append(frame)
                await ws.send_json({
                    "t": "subscribe.ack",
                    "topic": topic,
                    "afterSeq": after_seq,
                    "streamEpoch": "gw-epoch-gate-1",
                })
                if after_seq == 0:
                    if topic == FLEET_STATUS_TOPIC:
                        # Replay 537 historical fleet ticks from 26 agents + terminal resync.
                        for seq in range(1, 538):
                            await ws.send_json({
                                "type": "developer.event",
                                "event": {
                                    "kind": "agent_lifecycle",
                                    "topic": topic,
                                    "seq": seq,
                                    "ts": stale_ms + seq * 1000,
                                    "sessionId": f"s_agent_{seq % 26:02d}",
                                    "lifecycle": "status",
                                    "data": {"presence": "online"},
                                },
                            })
                        await ws.send_json({
                            "type": "developer.event",
                            "event": {
                                "kind": "agent_lifecycle",
                                "topic": topic,
                                "seq": 538,
                                "ts": now_ms,
                                "sessionId": "fleet",
                                "lifecycle": "resync",
                            },
                        })
                    elif topic in ("sys.message.thread.ops", "sys.dm.designer", "sys.message.thread.uncaptured"):
                        # Replay 200 historical notices per topic (14 days old).
                        for seq in range(1, 201):
                            await ws.send_json({
                                "type": "developer.event",
                                "event": {
                                    "kind": "message",
                                    "topic": topic,
                                    "seq": seq,
                                    "messageId": f"m_hist_{topic}_{seq}",
                                    "createdAt": stale_ms + seq * 1000,
                                    "thread": topic.removeprefix("sys.message.thread.") if "thread." in topic else None,
                                    "dm": "designer" if topic == "sys.dm.designer" else None,
                                    "from": "designer" if topic == "sys.dm.designer" else f"agent_{seq % 26:02d}",
                                },
                            })
        return ws

    async def members_events_handler(_request: web.Request) -> web.Response:
        return web.Response(status=404)

    async def run() -> None:
        app = web.Application()
        app.router.add_get("/api/agui/ws", ws_handler)
        app.router.add_get("/api/v1/members/events", members_events_handler)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
        base_url = f"http://127.0.0.1:{port}"

        emitted: list[dict[str, Any]] = []

        async def emit(event: dict[str, Any]) -> None:
            emitted.append(event)

        reader = TopicEventReader(
            base_url,
            {},
            (FLEET_STATUS_TOPIC, "sys.message.thread.ops"),
            emit,
        )
        try:
            # Wait for initial resync on sys.fleet.status and ops backlog cursor advance.
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                cursors, epoch = reader.snapshot_cursors()
                if (
                    epoch == "gw-epoch-gate-1"
                    and cursors.get(FLEET_STATUS_TOPIC, 0) >= 538
                    and cursors.get("sys.message.thread.ops", 0) >= 200
                ):
                    break
                await asyncio.sleep(0.02)

            # Open an uncaptured DM (Author) and an uncaptured thread incrementally on the live WS.
            added = reader.add_topics(("sys.dm.designer", "sys.message.thread.uncaptured"))
            assert added == ("sys.dm.designer", "sys.message.thread.uncaptured")

            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                cursors, _ = reader.snapshot_cursors()
                if (
                    cursors.get("sys.dm.designer", 0) >= 200
                    and cursors.get("sys.message.thread.uncaptured", 0) >= 200
                ):
                    break
                await asyncio.sleep(0.02)

            # Relaunch Author (live fleet event) + send 1 fresh live DM notice.
            assert server_ws
            await server_ws[0].send_json({
                "type": "developer.event",
                "event": {
                    "kind": "agent_lifecycle",
                    "topic": FLEET_STATUS_TOPIC,
                    "seq": 539,
                    "ts": int(time.time() * 1000),
                    "sessionId": "s_designer",
                    "lifecycle": "started",
                    "data": {"presence": "online"},
                },
            })
            await server_ws[0].send_json({
                "type": "developer.event",
                "event": {
                    "kind": "message",
                    "topic": "sys.dm.designer",
                    "seq": 201,
                    "messageId": "m_live_designer_1",
                    "createdAt": int(time.time() * 1000),
                    "dm": "designer",
                    "from": "designer",
                },
            })

            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                if any(e.get("messageId") == "m_live_designer_1" for e in emitted) and any(
                    e.get("lifecycle") == "started" for e in emitted
                ):
                    break
                await asyncio.sleep(0.02)

            # Assertions:
            # 1) Single WS connection — adding DM + thread NEVER tore down or reconnected the reader.
            assert ws_connections == 1
            # 2) ZERO historical notices replayed (neither messages nor stale fleet ticks).
            hist_messages = [e for e in emitted if e.get("kind") == "message" and str(e.get("messageId", "")).startswith("m_hist_")]
            hist_fleet = [e for e in emitted if e.get("kind") == "agent_lifecycle" and e.get("lifecycle") == "status"]
            assert hist_messages == []
            assert hist_fleet == []
            # 3) Authoritative resync + live relaunch + live DM notice all delivered.
            assert any(e.get("lifecycle") == "resync" for e in emitted)
            assert any(e.get("lifecycle") == "started" and e.get("sessionId") == "s_designer" for e in emitted)
            assert [e.get("messageId") for e in emitted if e.get("kind") == "message"] == ["m_live_designer_1"]
        finally:
            reader.stop()
            reader._thread.join(timeout=3.0)
            await runner.cleanup()

    asyncio.run(run())
