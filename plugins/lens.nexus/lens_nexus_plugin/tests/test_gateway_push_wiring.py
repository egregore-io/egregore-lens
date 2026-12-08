"""T-1159 Part 2 RED->GREEN tests: Python WS wiring for T-1161 Gateway push events."""
from __future__ import annotations

import asyncio
import json

import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.projections import observe as observe_mod


def _make_reader(
    *,
    name: str = "triage",
    base_url: str = "http://127.0.0.1:4100",
    expected_agent_id: str = "a_triage",
    expected_session_id: str = "s_triage",
):
    reader = observe_mod.ObserveReader.__new__(observe_mod.ObserveReader)
    reader.name = name
    reader._base_url = base_url
    reader.expected_agent_id = expected_agent_id
    reader.expected_session_id = expected_session_id
    reader.expected_node = None
    reader.observed_agent_id = expected_agent_id
    reader.observed_session_id = expected_session_id
    reader._lock = __import__("threading").Lock()
    reader._events = []
    reader._live_source_bound = None
    reader._separate_recording = True
    reader._queue_hydrated = False
    reader._queue_authority_ok = True
    reader._queue_err_typed = False
    reader._active_compaction = None
    reader._compaction_rows = {}
    reader._suppressed_reasoning_ids = set()
    reader._deferred_reasoning = {}
    reader._last_pushed_transcript_seq = 0
    mutations: list[dict] = []
    reader._on_mutation = mutations.append
    return reader, mutations


def test_bus_topics_include_sys_agent_lifecycle():
    assert getattr(observe_mod, "AGENT_LIFECYCLE_TOPIC", None) == "sys.agent.lifecycle"
    assert "sys.agent.lifecycle" in backend_module._BUS_TOPICS


def test_topic_event_reader_forwards_sys_agent_lifecycle_envelope():
    emitted: list[dict] = []

    async def _emit(event: dict) -> None:
        emitted.append(event)

    reader = observe_mod.TopicEventReader.__new__(observe_mod.TopicEventReader)
    reader.base_url = "http://127.0.0.1:4100"
    reader.topics = (observe_mod.FLEET_STATUS_TOPIC, "sys.agent.lifecycle")
    reader._emit = _emit
    reader._after_seq = {topic: 0 for topic in reader.topics}
    reader._stream_epoch = None
    reader._ws = None
    reader._retry_tasks = {}
    reader._retry_backoff = {}
    reader._refused_topics = set()

    frame = {
        "type": "developer.event",
        "event": {
            "kind": "agent_lifecycle",
            "topic": "sys.agent.lifecycle",
            "seq": 7,
            "ts": 1700000000000,
            "sessionId": "s_rover",
            "lifecycle": "ready",
            "data": {
                "t": "agent.lifecycle",
                "commandId": "cmd_1",
                "agentId": "a_rover",
                "sessionId": "s_rover",
                "action": "restart",
                "phase": "ready",
                "revision": 3,
                "detail": "ready",
                "error": None,
                "incarnation": {"id": "inc_2", "startedAt": 2000},
                "incarnationRevision": 4,
                "ts": "2026-12-08T14:00:00.000Z",
            },
        },
    }
    asyncio.run(reader._consume(json.dumps(frame)))
    assert len(emitted) == 1
    assert emitted[0]["topic"] == "sys.agent.lifecycle"
    assert emitted[0]["data"]["t"] == "agent.lifecycle"
    assert emitted[0]["data"]["commandId"] == "cmd_1"
    assert reader._after_seq["sys.agent.lifecycle"] == 7


def test_observe_reader_forwards_transcript_updated_monotonic_and_fenced():
    reader, mutations = _make_reader()

    # Matching session pushes mutation.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "latestSeq": 5,
        "ts": "2026-12-08T14:00:00.000Z",
    }))
    # Duplicate or lower seq is ignored.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "latestSeq": 5,
        "ts": "2026-12-08T14:00:01.000Z",
    }))
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "latestSeq": 4,
        "ts": "2026-12-08T14:00:02.000Z",
    }))
    # Foreign sessionId or foreign agentId is rejected fail-closed.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_triage",
        "sessionId": "s_other",
        "latestSeq": 99,
        "ts": "2026-12-08T14:00:03.000Z",
    }))
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_other",
        "sessionId": "s_triage",
        "latestSeq": 100,
        "ts": "2026-12-08T14:00:04.000Z",
    }))
    # Strictly higher seq for matching binding advances.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "latestSeq": 6,
        "ts": "2026-12-08T14:00:05.000Z",
    }))

    assert [m["op"] for m in mutations] == ["transcript_updated", "transcript_updated"]
    assert [m["latestSeq"] for m in mutations] == [5, 6]
    assert mutations[0]["agentId"] == "a_triage"
    assert mutations[0]["runtimeSessionId"] == "s_triage"


def test_observe_reader_forwards_session_model_and_agent_lifecycle_fenced():
    reader, mutations = _make_reader()

    model_frame = {
        "t": "session.model",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "runtimeId": "r_triage",
        "version": 1,
        "binding": {"agentId": "a_triage", "runtimeId": "r_triage", "sessionId": "s_triage"},
        "backend": "headed",
        "revision": 3,
        "availability": "available",
        "effortAvailability": "available",
        "reason": None,
        "configOptions": [],
        "selectors": [],
        "configured": [],
        "reportedActive": None,
        "methods": ["_nexus/session/queue_model_switch"],
        "ts": "2026-12-08T14:00:00.000Z",
    }
    reader._consume_message(json.dumps(model_frame))
    # Foreign session model frame is dropped.
    reader._consume_message(json.dumps({**model_frame, "sessionId": "s_other"}))

    lifecycle_frame = {
        "t": "agent.lifecycle",
        "commandId": "cmd_9",
        "agentId": "a_triage",
        "sessionId": "s_triage",
        "action": "restart",
        "phase": "ready",
        "revision": 2,
        "detail": None,
        "error": None,
        "incarnation": {"id": "inc_9", "startedAt": 1234},
        "incarnationRevision": 5,
        "ts": "2026-12-08T14:00:01.000Z",
    }
    reader._consume_message(json.dumps(lifecycle_frame))
    # Foreign agent lifecycle frame is dropped.
    reader._consume_message(json.dumps({**lifecycle_frame, "agentId": "a_foreign"}))

    assert [m["op"] for m in mutations] == ["session_model", "agent_lifecycle"]
    assert mutations[0]["catalog"]["revision"] == 3
    assert mutations[0]["catalog"]["t"] == "session.model"
    assert mutations[1]["frame"]["commandId"] == "cmd_9"
    assert mutations[1]["frame"]["phase"] == "ready"


def test_topic_reader_emits_gateway_push_capability_on_sys_agent_lifecycle_subscribe_err():
    """T-1159 Part 2 r2: pre-T-1161 Gateways reject sys.agent.lifecycle with a permanent
    unsupported-topic subscribe.err (often right after subscribe.ack). Emit a visible
    capability signal instead of going quietly stale, without false-positiving on auth
    or transient errors, and clear it once an upgraded Gateway acks or delivers events."""
    import asyncio
    from lens_nexus_plugin.projections.observe import (
        AGENT_LIFECYCLE_TOPIC,
        FLEET_STATUS_TOPIC,
        TopicEventReader,
    )

    emitted: list[dict] = []

    async def _emit(event: dict) -> None:
        emitted.append(event)

    reader = object.__new__(TopicEventReader)
    reader.base_url = "http://gateway.local:4100"
    reader.topics = (FLEET_STATUS_TOPIC, AGENT_LIFECYCLE_TOPIC)
    reader._emit = _emit
    reader._after_seq = {FLEET_STATUS_TOPIC: 0, AGENT_LIFECYCLE_TOPIC: 0}
    reader._stream_epoch = None
    reader._refused_topics = set()
    reader._retry_tasks = {}
    reader._retry_backoff = {}
    reader._ws = None
    reader._push_unsupported_emitted = False

    async def _run() -> None:
        # 1. Auth refusal on a T-1161 Gateway must NOT mark Gateway as too old.
        await reader._consume(json.dumps({
            "t": "subscribe.err",
            "topic": AGENT_LIFECYCLE_TOPIC,
            "error": "agent lifecycle access required",
        }))
        assert not [e for e in emitted if e.get("kind") == "gateway_push_capability"]

        # 2. Pre-T-1161 Gateway (e.g. 8938c6ea) emits subscribe.ack followed immediately
        # by subscribe.err ("sys.agent.lifecycle is not a Gateway message topic").
        reader._refused_topics.clear()
        await reader._consume(json.dumps({
            "t": "subscribe.ack",
            "topic": AGENT_LIFECYCLE_TOPIC,
            "afterSeq": 0,
        }))
        await reader._consume(json.dumps({
            "t": "subscribe.err",
            "topic": AGENT_LIFECYCLE_TOPIC,
            "error": "sys.agent.lifecycle is not a Gateway message topic",
        }))
        cap_events = [e for e in emitted if e.get("kind") == "gateway_push_capability"]
        assert len(cap_events) == 1
        assert cap_events[0]["supported"] is False
        assert cap_events[0]["gatewayUrl"] == "http://gateway.local:4100"
        assert cap_events[0]["topic"] == AGENT_LIFECYCLE_TOPIC

        # 3. Subsequent reconnect/upgrade that cleanly acks clears the notice.
        await reader._consume(json.dumps({
            "t": "subscribe.ack",
            "topic": AGENT_LIFECYCLE_TOPIC,
            "afterSeq": 0,
        }))
        cap_events = [e for e in emitted if e.get("kind") == "gateway_push_capability"]
        assert len(cap_events) == 2
        assert cap_events[1]["supported"] is True
        assert cap_events[1]["gatewayUrl"] == "http://gateway.local:4100"

    asyncio.run(_run())

