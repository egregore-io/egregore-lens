"""Mocked turn-loop test: verify RunTranslator wiring in Turns.run.

A scripted async generator replaces the real ``agent.session().send()``
so the test runs without a provider/API key.  We assert that the AG-UI
event types arrive in the correct order.
"""

from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from typing import Any
from unittest.mock import MagicMock

import pytest


# ---------------------------------------------------------------------------
# Scripted egregore events
# ---------------------------------------------------------------------------

def _make_stream_chunk(channel: str, delta: str = "", *, done: bool = False) -> Any:
    """Minimal StreamChunk stand-in (matches egregore.providers.core.delta.StreamChunk)."""
    from egregore.providers.core.delta import StreamChunk

    return StreamChunk(
        component_id="msg_001",
        channel=channel,
        delta=delta,
        done=done,
    )


def _make_done_event() -> Any:
    from egregore.core.agent.events.agent import Done

    return Done()


def _scripted_turn_events() -> list[Any]:
    """A minimal realistic sequence: text delta → done StreamChunk → agent Done."""
    return [
        _make_stream_chunk("text", "Hello"),
        _make_stream_chunk("text", " world"),
        _make_stream_chunk("done"),   # provider stream boundary
        _make_done_event(),
    ]


# ---------------------------------------------------------------------------
# Fake egregore agent that yields the scripted sequence
# ---------------------------------------------------------------------------

class _FakeSession:
    def __init__(self, events: list[Any]) -> None:
        self._events = events

    def send(self, content: Any, **kwargs: Any) -> Any:
        async def _gen() -> Any:
            for ev in self._events:
                yield ev

        return _gen()


class _FakeEgregoreAgent:
    agent_id = "fake-agent-001"
    context = None

    def __init__(self, events: list[Any]) -> None:
        self._events = events

    @asynccontextmanager
    async def session(self, *, session_id: Any = None) -> Any:
        yield _FakeSession(self._events)


# ---------------------------------------------------------------------------
# Build a minimal LensAgent with the fake egregore agent
# ---------------------------------------------------------------------------

def _make_lens_agent(events: list[Any]) -> Any:
    from lens.runtime.egregore_adapter.agent import LensAgent

    runtime: dict[str, Any] = {
        "provider": "openai:gpt-4.1",
        "scaffolds": [],
        "instructions": "test",
        "auxiliaries": {},
        "restored_session_id": None,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    return LensAgent(_FakeEgregoreAgent(events), runtime)


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_turn_emits_run_started_and_run_finished() -> None:
    """A scripted turn must open with RUN_STARTED and close with RUN_FINISHED."""
    from ag_ui.core import RunFinishedEvent, RunStartedEvent

    lens_agent = _make_lens_agent(_scripted_turn_events())
    thread_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    emitted: list[Any] = []

    await lens_agent.turns.run(
        "Hello",
        emitted.append,
        thread_id=thread_id,
        run_id=run_id,
        mode="astream",
    )

    types = [type(ev).__name__ for ev in emitted]
    assert types[0] == "RunStartedEvent", f"first event must be RunStartedEvent, got {types}"
    assert types[-1] == "RunFinishedEvent", f"last event must be RunFinishedEvent, got {types}"


@pytest.mark.asyncio
async def test_turn_emits_text_message_events() -> None:
    """A text delta sequence must yield TextMessageStart → Content(s) → TextMessageEnd."""
    from ag_ui.core import (
        RunFinishedEvent,
        RunStartedEvent,
        TextMessageContentEvent,
        TextMessageEndEvent,
        TextMessageStartEvent,
    )

    lens_agent = _make_lens_agent(_scripted_turn_events())
    thread_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    emitted: list[Any] = []

    await lens_agent.turns.run(
        "Hello",
        emitted.append,
        thread_id=thread_id,
        run_id=run_id,
        mode="astream",
    )

    types = [type(ev).__name__ for ev in emitted]

    assert "TextMessageStartEvent" in types
    assert "TextMessageContentEvent" in types
    assert "TextMessageEndEvent" in types

    # The content events should carry the expected delta text.
    content_events = [ev for ev in emitted if isinstance(ev, TextMessageContentEvent)]
    deltas = "".join(ev.delta for ev in content_events)
    assert deltas == "Hello world", f"expected 'Hello world', got {deltas!r}"


@pytest.mark.asyncio
async def test_turn_event_ordering() -> None:
    """RUN_STARTED must precede all message events; RUN_FINISHED must be last."""
    from ag_ui.core import RunFinishedEvent, RunStartedEvent, TextMessageStartEvent

    lens_agent = _make_lens_agent(_scripted_turn_events())
    emitted: list[Any] = []

    await lens_agent.turns.run(
        "Hello",
        emitted.append,
        thread_id=str(uuid.uuid4()),
        run_id=str(uuid.uuid4()),
        mode="astream",
    )

    assert isinstance(emitted[0], RunStartedEvent)
    assert isinstance(emitted[-1], RunFinishedEvent)

    start_idx = next(
        (i for i, ev in enumerate(emitted) if isinstance(ev, TextMessageStartEvent)),
        None,
    )
    assert start_idx is not None, "no TextMessageStartEvent emitted"
    assert start_idx > 0, "TextMessageStart must come after RunStarted"


@pytest.mark.asyncio
async def test_turn_updates_provider_request_count() -> None:
    """Provider request counter in runtime must increment after a turn."""
    lens_agent = _make_lens_agent(_scripted_turn_events())
    assert lens_agent.provider_request_count == 0

    await lens_agent.turns.run(
        "Hello",
        lambda ev: None,
        thread_id=str(uuid.uuid4()),
        run_id=str(uuid.uuid4()),
        mode="astream",
    )

    assert lens_agent.provider_request_count == 1


@pytest.mark.asyncio
async def test_empty_stream_still_emits_run_started_and_finished() -> None:
    """An empty event stream (no events before Done) must still bracket correctly."""
    from ag_ui.core import RunFinishedEvent, RunStartedEvent

    # Only a Done event — no text at all.
    lens_agent = _make_lens_agent([_make_done_event()])
    emitted: list[Any] = []

    await lens_agent.turns.run(
        "Hi",
        emitted.append,
        thread_id=str(uuid.uuid4()),
        run_id=str(uuid.uuid4()),
        mode="astream",
    )

    assert isinstance(emitted[0], RunStartedEvent)
    assert isinstance(emitted[-1], RunFinishedEvent)
