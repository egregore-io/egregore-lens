"""T-1519 regression tests: stop historical message.notice replay flood."""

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
