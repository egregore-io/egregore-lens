import logging
from types import SimpleNamespace

import pytest

from lens.bridge_parts import session_runner
from lens.event_store import SessionEventStore
from lens.ui_events import assistant_chunks_event, user_message_event


def test_event_store_rejects_live_stream_projection_events(tmp_path):
    store = SessionEventStore(tmp_path / "session-events.sqlite3")

    for kind, payload in (
        ("assistant_delta", {"chunks": [{"delta": "hello", "channel": "text"}]}),
        ("snapshot", {"snapshot": {}}),
    ):
        with pytest.raises(ValueError, match="live projections"):
            store.append(session_id="session-1", kind=kind, payload=payload)


def test_live_stream_events_emit_without_sqlite_append(monkeypatch):
    emitted: list[tuple[str, object]] = []

    class FailingStore:
        def append(self, **_kwargs):
            raise AssertionError("live stream events should not append to sqlite")

    monkeypatch.setattr(session_runner, "SESSION_EVENT_STORE", FailingStore(), raising=False)
    monkeypatch.setattr(session_runner, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(
        session_runner,
        "_emit_frontend_event",
        lambda _app, event_name, payload: emitted.append((event_name, payload)) or True,
        raising=False,
    )

    event = assistant_chunks_event(
        "session-1",
        [
            {
                "component_id": "c1",
                "delta": "hello",
                "channel": "text",
                "done": False,
            }
        ],
        turn_id="turn-1",
    )
    session_runner._record_and_emit_ui_event(object(), event)

    assert emitted == [("session_event", event)]
    assert event["payload"]["chunks"][0]["component_id"] == "c1"


def test_durable_session_events_still_append_before_emit(monkeypatch):
    emitted: list[tuple[str, object]] = []
    appended: list[dict[str, object]] = []

    class Stored:
        def to_dict(self):
            return {
                "event_id": "stored-event",
                "session_id": "session-1",
                "seq": 1,
                "kind": "user_message",
                "timestamp_ms": 123,
                "payload": {"message": {"content": "hello"}},
            }

    class RecordingStore:
        def append(self, **kwargs):
            appended.append(kwargs)
            return Stored()

    monkeypatch.setattr(session_runner, "SESSION_EVENT_STORE", RecordingStore(), raising=False)
    monkeypatch.setattr(session_runner, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(
        session_runner,
        "_emit_frontend_event",
        lambda _app, event_name, payload: emitted.append((event_name, payload)) or True,
        raising=False,
    )

    event = user_message_event(
        "session-1",
        {"id": "message-1", "role": "user", "content": "hello", "timestamp": 123},
        turn_id="turn-1",
    )
    session_runner._record_and_emit_ui_event(object(), event)

    assert appended[0]["kind"] == "user_message"
    assert emitted == [("session_event", Stored().to_dict())]


def test_aux_lane_bus_bridge_forwards_lane_tagged_turns(monkeypatch):
    emitted: list[dict[str, object]] = []
    handlers: list[object] = []

    class FakeBus:
        def subscribe(self, handler):
            handlers.append(handler)
            return lambda: None

    from egregore.core.appspace import bus as appspace_bus

    monkeypatch.setattr(appspace_bus, "resolve_bus", lambda _name: FakeBus())
    monkeypatch.setattr(session_runner, "_aux_lane_bus_unsubscribers", {}, raising=False)
    monkeypatch.setattr(
        session_runner,
        "_record_and_emit_ui_event",
        lambda _app, event: emitted.append(event),
        raising=False,
    )

    session_runner._ensure_aux_lane_bus_bridge(object(), "test-appspace")
    assert len(handlers) == 1

    handler = handlers[0]
    handler(
        SimpleNamespace(
            kind="session.turn.completed",
            payload={
                "session_id": "session-1",
                "turn_id": "turn-1",
                "lane_id": "pager",
                "agent_id": "pager-agent",
                "content": "noted.",
            },
        )
    )

    assert emitted[0]["kind"] == "aux_lane_turn"
    assert emitted[0]["payload"]["lane_id"] == "pager"
    assert emitted[0]["payload"]["agent_id"] == "pager-agent"
    assert emitted[1]["kind"] == "assistant_message"
    message = emitted[1]["payload"]["message"]
    assert message["content"] == "noted."
    assert message["metadata"]["lane_id"] == "pager"
    assert message["auxiliarySurface"] == "pager"


def test_aux_lane_turns_persist_to_event_store(monkeypatch, tmp_path):
    """Same bridge, but through the REAL record path: lane events must land in
    SQLite (cold reload reconstructs lane state from these rows)."""
    emitted: list[tuple[str, object]] = []
    handlers: list[object] = []

    class FakeBus:
        def subscribe(self, handler):
            handlers.append(handler)
            return lambda: None

    from egregore.core.appspace import bus as appspace_bus

    store = SessionEventStore(tmp_path / "session-events.sqlite3")
    monkeypatch.setattr(appspace_bus, "resolve_bus", lambda _name: FakeBus())
    monkeypatch.setattr(session_runner, "_aux_lane_bus_unsubscribers", {}, raising=False)
    monkeypatch.setattr(session_runner, "SESSION_EVENT_STORE", store, raising=False)
    monkeypatch.setattr(session_runner, "logger", logging.getLogger(__name__), raising=False)
    monkeypatch.setattr(
        session_runner,
        "_emit_frontend_event",
        lambda _app, event_name, payload: emitted.append((event_name, payload)) or True,
        raising=False,
    )

    session_runner._ensure_aux_lane_bus_bridge(object(), "test-appspace")
    handlers[0](
        SimpleNamespace(
            kind="session.turn.completed",
            payload={
                "session_id": "session-1",
                "turn_id": "turn-1",
                "lane_id": "pager",
                "agent_id": "pager-agent",
                "content": "noted.",
            },
        )
    )

    stored = store.list_after("session-1", after_seq=0, limit=10)
    kinds = [event.kind for event in stored]
    assert "aux_lane_turn" in kinds
    assert "assistant_message" in kinds
    lane_turn = next(e for e in stored if e.kind == "aux_lane_turn")
    assert lane_turn.payload["lane_id"] == "pager"
    assert lane_turn.payload["agent_id"] == "pager-agent"
    lane_message = next(e for e in stored if e.kind == "assistant_message")
    assert lane_message.payload["message"]["metadata"]["lane_id"] == "pager"
    # Both also reached the frontend, in persisted (seq-stamped) form.
    assert [name for name, _ in emitted] == ["session_event", "session_event"]
