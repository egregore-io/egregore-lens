"""Part 2 RED->GREEN tests: Python WS wiring for Gateway push events."""
from __future__ import annotations

import asyncio
import json

import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.projections import observe as observe_mod


def _make_reader(
    *,
    name: str = "coordinator",
    base_url: str = "http://127.0.0.1:4100",
    expected_agent_id: str = "a_coordinator",
    expected_session_id: str = "s_coordinator",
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
            "sessionId": "s_examiner",
            "lifecycle": "ready",
            "data": {
                "t": "agent.lifecycle",
                "commandId": "cmd_1",
                "agentId": "a_examiner",
                "sessionId": "s_examiner",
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
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
        "latestSeq": 5,
        "ts": "2026-12-08T14:00:00.000Z",
    }))
    # Duplicate or lower seq is ignored.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
        "latestSeq": 5,
        "ts": "2026-12-08T14:00:01.000Z",
    }))
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
        "latestSeq": 4,
        "ts": "2026-12-08T14:00:02.000Z",
    }))
    # Foreign sessionId or foreign agentId is rejected fail-closed.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_coordinator",
        "sessionId": "s_other",
        "latestSeq": 99,
        "ts": "2026-12-08T14:00:03.000Z",
    }))
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_other",
        "sessionId": "s_coordinator",
        "latestSeq": 100,
        "ts": "2026-12-08T14:00:04.000Z",
    }))
    # Strictly higher seq for matching binding advances.
    reader._consume_message(json.dumps({
        "t": "session.transcript.updated",
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
        "latestSeq": 6,
        "ts": "2026-12-08T14:00:05.000Z",
    }))

    assert [m["op"] for m in mutations] == ["transcript_updated", "transcript_updated"]
    assert [m["latestSeq"] for m in mutations] == [5, 6]
    assert mutations[0]["agentId"] == "a_coordinator"
    assert mutations[0]["runtimeSessionId"] == "s_coordinator"


def test_observe_reader_forwards_session_model_and_agent_lifecycle_fenced():
    reader, mutations = _make_reader()

    model_frame = {
        "t": "session.model",
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
        "runtimeId": "r_coordinator",
        "version": 1,
        "binding": {"agentId": "a_coordinator", "runtimeId": "r_coordinator", "sessionId": "s_coordinator"},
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
        "agentId": "a_coordinator",
        "sessionId": "s_coordinator",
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
    """Part 2 r2: pre-Gateways reject sys.agent.lifecycle with a permanent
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
        # 1. Auth refusal on a Gateway must NOT mark Gateway as too old.
        await reader._consume(json.dumps({
            "t": "subscribe.err",
            "topic": AGENT_LIFECYCLE_TOPIC,
            "error": "agent lifecycle access required",
        }))
        assert not [e for e in emitted if e.get("kind") == "gateway_push_capability"]

        # 2. Pre-Gateway (e.g. 8938c6ea) emits subscribe.ack followed immediately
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
        assert reader.push_unsupported is False
        assert reader.push_unsupported_error is None

    asyncio.run(_run())


def test_backend_status_and_fleet_reuse_preserve_latched_push_unsupported():
    """Part 2 r3 (H1): reloading the UI or opening a second window while the
    Python backend stays alive must still observe latched gatewayPushUnsupported via
    both status() and _ensure_fleet_reader reuse."""
    import asyncio
    from types import SimpleNamespace
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin.projections.observe import AGENT_LIFECYCLE_TOPIC

    emitted: list[tuple[str, dict]] = []

    class _FakeApp:
        def emit(self, name: str, payload: dict) -> None:
            emitted.append((name, payload))

    async def _run() -> None:
        be = object.__new__(backend_module.NexusBackend)
        be._session_source_generation = "gen-1"
        be._fleet_reader_source_generation = "gen-1"
        be._fleet_headers = {"Authorization": "Bearer tok"}
        be._fleet = SimpleNamespace(
            base_url="http://gateway.local:4100",
            topics=backend_module._BUS_TOPICS,
            push_unsupported=True,
            push_unsupported_error="sys.agent.lifecycle is not a Gateway message topic",
        )
        be._topics_for = lambda _url: backend_module._BUS_TOPICS
        be._scoped_pair = lambda _url: (None, None)
        be._scoped_bearer = lambda _url: "tok"
        be._fleet_headers_for = lambda _b, _c: {"Authorization": "Bearer tok"}

        # B1 (replaces the nexus:fleet emit assertion): the latched state is
        # re-announced on lens.nexus/link; app.emit carries no fleet event.
        published: list[tuple[str, str, dict]] = []
        be._host = SimpleNamespace(lanes=SimpleNamespace(
            set_now=lambda lane, event_type, key, payload, **_kw: published.append((lane, event_type, payload)),
            publish=lambda *_a, **_kw: None))

        # 1. Early reuse return in _ensure_fleet_reader re-announces latched state.
        be._ensure_fleet_reader("http://gateway.local:4100", _FakeApp())
        assert any(
            lane == "lens.nexus/link"
            and event_type == "gateway.push-capability"
            and payload.get("kind") == "gateway_push_capability"
            and payload.get("supported") is False
            and payload.get("topic") == AGENT_LIFECYCLE_TOPIC
            and payload.get("gatewayUrl") == "http://gateway.local:4100"
            for lane, event_type, payload in published
        )
        assert not any(name == backend_module.FLEET_EVENT for name, _payload in emitted)

        # 2. status() exposes gatewayPushUnsupported when connected to that same URL.
        async def _resolve_gateway():
            return ("http://gateway.local:4100", "discovery")

        class _FakePortable:
            connected = True
            error = None

            def model_dump(self, *, by_alias: bool = False):
                return {
                    "configured": True,
                    "connected": True,
                    "gatewayUrl": "http://gateway.local:4100",
                }

        class _FakeNexus:
            async def status(self):
                return _FakePortable()

        async def _nexus():
            return _FakeNexus()

        be._resolve_gateway = _resolve_gateway
        be._nexus = _nexus
        be._write_authenticated = lambda _url: False
        be._control_scope = None
        result = await be.status(backend_module.NexusEmptyArgs(), _FakeApp())
        dumped = result.model_dump(by_alias=True)
        assert dumped.get("gatewayPushUnsupported") is True
        assert "not a Gateway message topic" in (dumped.get("gatewayPushUnsupportedError") or "")

    asyncio.run(_run())


