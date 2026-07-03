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

def _make_stream_chunk(
    channel: str,
    delta: str = "",
    *,
    done: bool = False,
    usage: dict[str, Any] | None = None,
    model: str | None = None,
) -> Any:
    """Minimal StreamChunk stand-in (matches egregore.providers.core.delta.StreamChunk)."""
    from egregore.providers.core.delta import StreamChunk

    return StreamChunk(
        component_id="msg_001",
        channel=channel,
        delta=delta,
        done=done,
        usage=usage,
        model=model,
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


class _FailingSession:
    def __init__(self, error: BaseException) -> None:
        self._error = error

    def send(self, content: Any, **kwargs: Any) -> Any:
        async def _gen() -> Any:
            raise self._error
            yield  # pragma: no cover - keeps this an async generator

        return _gen()


class _FailingEgregoreAgent:
    agent_id = "failing-agent-001"
    context = None

    def __init__(self, error: BaseException) -> None:
        self._error = error

    @asynccontextmanager
    async def session(self, *, session_id: Any = None) -> Any:
        yield _FailingSession(self._error)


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


def _make_failing_lens_agent(error: BaseException) -> Any:
    from lens.runtime.egregore_adapter.agent import LensAgent

    runtime: dict[str, Any] = {
        "provider": "opencode-go:claude-haiku-4-5",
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
    return LensAgent(_FailingEgregoreAgent(error), runtime)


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
async def test_provider_image_error_emits_plain_english_run_error() -> None:
    """Provider/image failures should not surface raw 400/API jargon to users."""
    from ag_ui.core import RunErrorEvent

    raw_error = RuntimeError(
        "Provider error: 400 Bad Request: Invalid image format: image/svg+xml"
    )
    lens_agent = _make_failing_lens_agent(raw_error)
    emitted: list[Any] = []

    with pytest.raises(RuntimeError):
        await lens_agent.turns.run(
            "Describe this image",
            emitted.append,
            thread_id=str(uuid.uuid4()),
            run_id=str(uuid.uuid4()),
            mode="astream",
        )

    errors = [event for event in emitted if isinstance(event, RunErrorEvent)]
    assert len(errors) == 1
    assert errors[0].message == (
        "The image could not be read by the AI model. "
        "Attach a PNG or JPEG screenshot and try again."
    )
    assert "400" not in errors[0].message
    assert "Bad Request" not in errors[0].message


@pytest.mark.asyncio
async def test_turn_records_stream_usage_and_persists_session_meta(
    tmp_path: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Provider done-chunk usage must become runtime/session token totals."""
    import json

    from lens.runtime.egregore_adapter import turns as turns_module

    session_id = "usage-session"
    turn_id = "turn-usage-1"
    session_dir = tmp_path / session_id
    session_dir.mkdir()
    (session_dir / "meta.json").write_text(
        json.dumps(
            {
                "title": "Usage session",
                "provider": "opencode-go:deepseek-v4-pro",
                "scaffolds": [],
                "created_at": 1,
                "updated_at": 1,
                "provider_request_count": 0,
                "provider_request_counts_by_turn": {},
                "outbound_ai_request_count": 0,
                "outbound_ai_request_counts_by_turn": {},
                "outbound_ai_request_log": [],
            }
        )
    )
    monkeypatch.setattr(turns_module, "SESSIONS_ROOT", tmp_path, raising=False)

    lens_agent = _make_lens_agent(
        [
            _make_stream_chunk("text", "Hello"),
            _make_stream_chunk(
                "done",
                done=True,
                usage={
                    "prompt_tokens": 11,
                    "completion_tokens": 7,
                    "total_tokens": 18,
                },
                model="deepseek-v4-pro",
            ),
            _make_done_event(),
        ]
    )

    await lens_agent.turns.run(
        "Hello",
        lambda ev: None,
        thread_id=str(uuid.uuid4()),
        run_id=str(uuid.uuid4()),
        mode="astream",
        session_id=session_id,
        turn_id=turn_id,
    )

    assert lens_agent.runtime["total_input_tokens"] == 11
    assert lens_agent.runtime["total_output_tokens"] == 7
    assert lens_agent.runtime["total_tokens"] == 18
    assert lens_agent.runtime["last_input_tokens"] == 11
    assert lens_agent.runtime["last_output_tokens"] == 7
    assert lens_agent.runtime["last_total_tokens"] == 18
    assert lens_agent.runtime["token_usage_by_turn"][turn_id]["total_tokens"] == 18

    meta = json.loads((session_dir / "meta.json").read_text())
    assert meta["provider_request_count"] == 1
    assert meta["provider_request_counts_by_turn"] == {turn_id: 1}
    assert meta["total_input_tokens"] == 11
    assert meta["total_output_tokens"] == 7
    assert meta["total_tokens"] == 18
    assert meta["last_input_tokens"] == 11
    assert meta["last_output_tokens"] == 7
    assert meta["last_total_tokens"] == 18
    assert meta["token_usage_by_turn"][turn_id]["total_tokens"] == 18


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
