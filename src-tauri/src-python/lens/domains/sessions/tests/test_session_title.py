"""generate_session_title — pure helpers + orchestration (adapter @semantic mocked).

The transcript is consumed from the durable event store (role = event kind);
the LLM step rides the adapter, which is stubbed here so no provider is hit.
"""
import asyncio

import pytest

from lens.domains.sessions import session_admin
from lens.schemas import GenerateSessionTitleArgs
from lens.stores.event_store import StoredSessionEvent


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _ev(seq, kind, content):
    return StoredSessionEvent(
        id=seq, event_id=f"e{seq}", session_id="s", seq=seq, kind=kind,
        timestamp_ms=0, payload={"message": {"content": content}}, turn_id=f"t{seq}",
    )


class _Store:
    def __init__(self, events):
        self._e = events

    def list_after(self, sid, *, after_seq=0, limit=500):
        return list(self._e)


# --- pure helpers ----------------------------------------------------------

def test_is_placeholder_session_title():
    assert session_admin._is_placeholder_session_title("New session")
    assert session_admin._is_placeholder_session_title("")
    assert session_admin._is_placeholder_session_title("session abc123")
    assert not session_admin._is_placeholder_session_title("Fix the parser")


def test_clean_generated_title():
    assert session_admin._clean_generated_title('  "Hello World."  ') == "Hello World"
    assert session_admin._clean_generated_title("x" * 80) == "x" * 60
    assert session_admin._clean_generated_title("   ") == ""


def test_title_messages_from_events_uses_kind_as_role():
    store = _Store([
        _ev(1, "user_message", "hi"),
        _ev(2, "assistant_message", "yo"),
        _ev(3, "tool_call", "ignored"),
        _ev(4, "user_message", "   "),  # blank → dropped
    ])
    assert session_admin._title_messages_from_events(store, "s") == [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "yo"},
    ]


def test_title_transcript_formats_role_lines():
    t = session_admin._title_transcript(
        [{"role": "user", "content": "hello  there"}, {"role": "assistant", "content": "hi"}]
    )
    assert t == "user: hello there\nassistant: hi"


def test_fallback_title_from_first_user_message():
    msgs = [
        {"role": "assistant", "content": "skip me"},
        {"role": "user", "content": "Build a parser\nsecond line"},
    ]
    assert session_admin._fallback_title_from_messages(msgs) == "Build a parser"


# --- orchestration ---------------------------------------------------------

def test_generate_session_title_writes_semantic_title(monkeypatch):
    writes = {}
    monkeypatch.setattr(session_admin, "_read_session_meta", lambda d: {"provider": "anthropic:claude"})
    monkeypatch.setattr(session_admin, "_read_session_ui", lambda sid: None)
    monkeypatch.setattr(session_admin, "_write_session_ui_title",
                        lambda sid, title, src: writes.update(sid=sid, title=title, src=src))
    monkeypatch.setattr(session_admin, "_meta_to_model", lambda sid, meta: "META")
    monkeypatch.setattr("lens.runtime.egregore_adapter.titles.generate_title_text",
                        lambda prov, tx: "Fix the Parser Bug")
    store = _Store([_ev(1, "user_message", "help with parser"), _ev(2, "assistant_message", "sure")])

    res = _run(session_admin.generate_session_title(GenerateSessionTitleArgs(session_id="s1"), store))
    assert res == "META"
    assert writes == {"sid": "s1", "title": "Fix the Parser Bug", "src": "semantic"}


def test_generate_session_title_placeholder_result_keeps_existing(monkeypatch):
    writes = []
    monkeypatch.setattr(session_admin, "_read_session_meta", lambda d: {"provider": "anthropic:claude"})
    monkeypatch.setattr(session_admin, "_read_session_ui", lambda sid: {"title": "Existing Good Title"})
    monkeypatch.setattr(session_admin, "_write_session_ui_title", lambda *a: writes.append(a))
    monkeypatch.setattr(session_admin, "_meta_to_model", lambda sid, meta: "META")
    monkeypatch.setattr("lens.runtime.egregore_adapter.titles.generate_title_text",
                        lambda prov, tx: "New session")  # placeholder → must not overwrite
    store = _Store([_ev(1, "user_message", "x"), _ev(2, "assistant_message", "y")])

    res = _run(session_admin.generate_session_title(GenerateSessionTitleArgs(session_id="s1"), store))
    assert res == "META"
    assert writes == []


def test_generate_session_title_missing_session_raises(monkeypatch):
    monkeypatch.setattr(session_admin, "_read_session_meta", lambda d: None)
    with pytest.raises(RuntimeError):
        _run(session_admin.generate_session_title(GenerateSessionTitleArgs(session_id="ghost"), _Store([])))
