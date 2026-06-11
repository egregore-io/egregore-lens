import logging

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
