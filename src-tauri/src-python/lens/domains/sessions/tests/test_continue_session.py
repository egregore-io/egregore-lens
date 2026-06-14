"""Phase 6a: continue_session — replay the latest un-answered user turn (Play).

The scan helper is pure (fake event store); the command guard + replay-delegation
are pure lens logic (send_message is stubbed so no live agent is needed).
"""
import asyncio

import pytest

from lens.domains.sessions import ui_hydration
from lens.domains.sessions.service import SessionsService
from lens.schemas import ContinueSessionArgs, SendStartResult
from lens.stores.event_store import StoredSessionEvent


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _ev(seq, kind, turn_id, content=None):
    payload = {"message": {"content": content}} if content is not None else {}
    return StoredSessionEvent(
        id=seq,
        event_id=f"e{seq}",
        session_id="s",
        seq=seq,
        kind=kind,
        timestamp_ms=0,
        payload=payload,
        turn_id=turn_id,
    )


class _FakeStore:
    def __init__(self, events):
        self._events = events

    def list_after(self, session_id, *, after_seq=0, limit=500):
        return list(self._events)


# --- scan helper -----------------------------------------------------------

def test_latest_replayable_returns_newest_unanswered_turn():
    events = [
        _ev(1, "user_message", "t1", "first"),
        _ev(2, "assistant_message", "t1"),
        _ev(3, "user_message", "t2", "second"),  # never answered → replayable
    ]
    assert ui_hydration.latest_replayable_user_turn(_FakeStore(events), "s") == ("t2", "second")


def test_latest_replayable_none_when_all_answered():
    events = [
        _ev(1, "user_message", "t1", "first"),
        _ev(2, "assistant_message", "t1"),
    ]
    assert ui_hydration.latest_replayable_user_turn(_FakeStore(events), "s") is None


def test_latest_replayable_empty_store():
    assert ui_hydration.latest_replayable_user_turn(_FakeStore([]), "s") is None


def test_latest_replayable_skips_blank_user_content():
    events = [_ev(1, "user_message", "t1", "   ")]  # whitespace-only → not replayable
    assert ui_hydration.latest_replayable_user_turn(_FakeStore(events), "s") is None


# --- command ---------------------------------------------------------------

def test_continue_session_no_turn_raises(monkeypatch):
    monkeypatch.setattr("lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.domains.sessions.ui_hydration.latest_replayable_user_turn",
        lambda *a, **k: None,
    )
    svc = SessionsService()
    with pytest.raises(RuntimeError):
        _run(svc.continue_session(ContinueSessionArgs(session_id="s1"), object()))


def test_continue_session_replays_via_send_message(monkeypatch):
    monkeypatch.setattr("lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.domains.sessions.ui_hydration.latest_replayable_user_turn",
        lambda *a, **k: ("turn-9", "hello again"),
    )
    captured = {}

    async def _fake_send(self, body, app_handle):
        captured["body"] = body
        return SendStartResult(task_id="tid")

    monkeypatch.setattr(SessionsService, "send_message", _fake_send)
    svc = SessionsService()
    result = _run(svc.continue_session(ContinueSessionArgs(session_id="s1"), object()))

    assert result.task_id == "tid"
    body = captured["body"]
    assert body.content == "hello again"
    assert body.replay_of_turn_id == "turn-9"
    assert body.render_user_message is False
    assert body.queue_kind == "continue"
    assert body.session_id == "s1"
