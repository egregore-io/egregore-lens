from lens import bridge
from lens.bridge_parts import session_runner, sessions
from lens.schemas import SessionMeta


def test_bind_current_runtime_updates_session_selection():
    from lens.session_manager import session_manager

    previous = session_manager().current_session_id
    try:
        bridge._bind_current_runtime("session-sync")
        # Single source: the de-sharded modules all read the selection through
        # session_manager() (the appspace store), so binding updates that one place.
        assert session_manager().current_session_id == "session-sync"
    finally:
        bridge._bind_current_runtime(previous)


def test_session_details_meta_uses_same_current_cycle_as_session_header(monkeypatch):
    monkeypatch.setattr(
        sessions,
        "_pact_current_cycle_for_session",
        lambda session_id: 67 if session_id == "session-a" else None,
    )

    meta = sessions._normalise_session_details_meta(
        {
            "current_cycle": 12,
            "current_cycle_number": 12,
            "cycle": 12,
            "pact_cycle": {"current": 12, "head_count": 12},
        },
        "session-a",
    )

    assert meta["current_cycle"] == 67
    assert meta["current_cycle_number"] == 67
    assert meta["cycle"] == 67
    assert meta["pact_cycle"]["current"] == 67
    assert meta["pact_cycle"]["head_count"] == 12


def test_lightweight_session_model_does_not_open_pact(monkeypatch):
    def fail_terminal(*_args, **_kwargs):
        raise AssertionError("terminal Pact projection should not run for lightweight rows")

    def fail_cycle(*_args, **_kwargs):
        raise AssertionError("Pact cycle read should not run for lightweight rows")

    monkeypatch.setattr(sessions, "_session_terminal_chat_state", fail_terminal)
    monkeypatch.setattr(sessions, "_pact_current_cycle_for_session", fail_cycle)
    monkeypatch.setattr(sessions, "SessionMeta", SessionMeta, raising=False)
    monkeypatch.setattr(sessions, "_current_session_id", None, raising=False)

    class RuntimeRegistry:
        def get(self, _session_id):
            return None

    monkeypatch.setattr(sessions, "_runtime_registry", RuntimeRegistry(), raising=False)

    model = sessions._meta_to_model(
        "session-a",
        {
            "title": "Session A",
            "provider": "test-provider",
            "scaffolds": [],
            "created_at": 1,
            "updated_at": 2,
            "chat_head": {"head_message_role": "user", "head_message_id": "row-a"},
            "pact_cycle": {"current": 12},
        },
        {},
        lightweight=True,
    )

    assert model.id == "session-a"
    assert model.awaiting_assistant is True
    assert model.current_cycle == 12
