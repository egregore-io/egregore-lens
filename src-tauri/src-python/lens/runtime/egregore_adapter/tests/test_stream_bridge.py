from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

import pytest


class _FakeAppHandle:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, Any]]] = []

    def emit(self, channel: str, payload: str) -> None:
        assert payload.startswith("data: ")
        self.emitted.append((channel, json.loads(payload.removeprefix("data: "))))


class _FakeRuntimeSession:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self._callbacks: list[Callable[[Any], None]] = []

    def stream_tap(self, callback: Callable[[Any], None]) -> Callable[[], None]:
        self._callbacks.append(callback)

        def unsubscribe() -> None:
            self._callbacks.remove(callback)

        return unsubscribe

    def publish(self, event: Any) -> None:
        for callback in list(self._callbacks):
            callback(event)


def _tap_event(
    *,
    session_id: str = "sid-1",
    agent_id: str = "main-agent",
    lane_role: str = "main",
    turn_id: str = "turn-1",
    queue_source: str = "user",
    event: Any,
) -> Any:
    from egregore.core.appspace.stream_tap import TurnStreamEvent

    return TurnStreamEvent(
        session_id=session_id,
        agent_id=agent_id,
        lane_role=lane_role,
        turn_id=turn_id,
        queue_source=queue_source,
        event=event,
    )


def _text_chunk(text: str) -> Any:
    from egregore.providers.core.delta import StreamChunk

    return StreamChunk(
        component_id="msg_001",
        channel="text",
        delta=text,
        done=False,
    )


def _content_chunk(text: str) -> Any:
    from egregore.core.agent.events.stream import ContentChunk

    return ContentChunk(text=text, sequence=1, chunk_msg_id="msg_001")


def _done() -> Any:
    from egregore.core.agent.events.agent import Done

    return Done()


async def _wait_for_events(app: _FakeAppHandle, count: int) -> None:
    for _ in range(50):
        if len(app.emitted) >= count:
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"expected at least {count} events, got {len(app.emitted)}")


def test_agui_channel_keeps_main_lane_bare_and_suffixes_agents() -> None:
    from lens.runtime.events.emitter import agui_channel

    assert agui_channel("sid-1") == "agui:sid-1"
    assert agui_channel("sid-1", None) == "agui:sid-1"
    assert agui_channel("sid-1", "pager") == "agui:sid-1:pager"
    assert agui_channel(None, "pager") == "agui"


@pytest.mark.asyncio
async def test_main_turn_emits_once_on_bare_session_channel() -> None:
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    session.publish(_tap_event(event=_text_chunk("Hello")))
    session.publish(_tap_event(event=_done()))
    await _wait_for_events(app, 4)
    bridge.close()

    channels = [channel for channel, _payload in app.emitted]
    assert channels
    assert set(channels) == {"agui:sid-1"}
    assert [payload["type"] for _channel, payload in app.emitted].count("RUN_STARTED") == 1
    assert [payload["type"] for _channel, payload in app.emitted].count("RUN_FINISHED") == 1


@pytest.mark.asyncio
async def test_auxiliary_wake_turn_emits_bracketed_run_on_agent_channel() -> None:
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    session.publish(
        _tap_event(
            agent_id="pager",
            lane_role="auxiliary",
            turn_id="wake-1",
            queue_source="wake",
            event=_text_chunk("Memory saved"),
        )
    )
    session.publish(
        _tap_event(
            agent_id="pager",
            lane_role="auxiliary",
            turn_id="wake-1",
            queue_source="wake",
            event=_done(),
        )
    )
    await _wait_for_events(app, 4)
    bridge.close()

    assert {channel for channel, _payload in app.emitted} == {"agui:sid-1:pager"}
    types = [payload["type"] for _channel, payload in app.emitted]
    assert types[0] == "RUN_STARTED"
    assert types[-1] == "RUN_FINISHED"


@pytest.mark.asyncio
async def test_subagent_turn_emits_on_child_agent_channel() -> None:
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    session.publish(
        _tap_event(
            agent_id="sub-1234abcd",
            lane_role="subagent",
            turn_id="spawn-1",
            queue_source="spawn",
            event=_text_chunk("Child reporting"),
        )
    )
    session.publish(
        _tap_event(
            agent_id="sub-1234abcd",
            lane_role="subagent",
            turn_id="spawn-1",
            queue_source="spawn",
            event=_done(),
        )
    )
    await _wait_for_events(app, 4)
    bridge.close()

    assert {channel for channel, _payload in app.emitted} == {
        "agui:sid-1:sub-1234abcd"
    }
    types = [payload["type"] for _channel, payload in app.emitted]
    assert types[0] == "RUN_STARTED"
    assert types[-1] == "RUN_FINISHED"


@pytest.mark.asyncio
async def test_content_chunk_only_turn_emits_text_events() -> None:
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    session.publish(_tap_event(event=_content_chunk("Hello from acall")))
    session.publish(_tap_event(event=_done()))
    await _wait_for_events(app, 5)
    bridge.close()

    payloads = [payload for _channel, payload in app.emitted]
    assert [payload["type"] for payload in payloads] == [
        "RUN_STARTED",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "RUN_FINISHED",
    ]
    assert payloads[2]["delta"] == "Hello from acall"


@pytest.mark.asyncio
async def test_content_chunk_after_live_delta_does_not_duplicate_text() -> None:
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    session.publish(_tap_event(event=_text_chunk("Hello once")))
    session.publish(_tap_event(event=_content_chunk("Hello once")))
    session.publish(_tap_event(event=_done()))
    await _wait_for_events(app, 5)
    bridge.close()

    content = [
        payload["delta"]
        for _channel, payload in app.emitted
        if payload["type"] == "TEXT_MESSAGE_CONTENT"
    ]
    assert content == ["Hello once"]


@pytest.mark.asyncio
async def test_runtime_registry_reset_closes_stream_bridges() -> None:
    from lens.runtime.egregore_adapter import runtime_registry
    from lens.runtime.egregore_adapter.stream_bridge import attach_stream_bridge

    session = _FakeRuntimeSession("sid-1")
    app = _FakeAppHandle()
    bridge = attach_stream_bridge("sid-1", session, app)

    runtime_registry.reset()

    session.publish(_tap_event(event=_text_chunk("after reset")))
    await asyncio.sleep(0.02)
    assert app.emitted == []
    assert bridge._closed is True
