"""Sessions domain round-trip tests — no egregore, no agent."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from lens.domains.sessions import SessionsService
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    AppendSessionEventArgs,
    GetSessionUiHydrationArgs,
    ListSessionEventsArgs,
    UiRowWindowArgs,
    UpsertSessionUiStateArgs,
    SessionDetailsArgs,
)
from lens.stores.event_store import SessionEventStore
from lens.stores.ui_cache import SessionUiCache


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

class _AppHandle:
    """Minimal stand-in for pytauri AppHandle."""


def _run(coro: Any) -> Any:
    return asyncio.new_event_loop().run_until_complete(coro)


@pytest.fixture
def event_store(tmp_path: Path) -> SessionEventStore:
    return SessionEventStore(tmp_path / "events.sqlite3")


@pytest.fixture
def ui_cache(tmp_path: Path) -> SessionUiCache:
    return SessionUiCache(tmp_path / "ui.sqlite3")


@pytest.fixture
def svc(
    tmp_path: Path,
    event_store: SessionEventStore,
    ui_cache: SessionUiCache,
    monkeypatch: pytest.MonkeyPatch,
) -> SessionsService:
    # Patch out egregore-dependent calls at service boundaries.
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.sessions.service.emit_change",
        lambda *a, **k: None,
    )
    # The store property is defined on CommandService. Patch it there so the
    # lookup succeeds without egregore being available.
    from lens.runtime.command import CommandService
    _store: dict[str, Any] = {}
    monkeypatch.setattr(
        CommandService,
        "store",
        property(lambda self: _store),
    )
    service = SessionsService(event_store=event_store, ui_cache=ui_cache)
    service._test_store = _store  # expose for assertions
    return service


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------

EXPECTED_WIRE_NAMES = {
    "sessions.append_session_event",
    "sessions.list_session_events",
    "sessions.list_session_tool_timeline_events",
    "sessions.upsert_session_ui_state",
    "sessions.upsert_session_surface_state",
    "sessions.upsert_session_ui_row",
    "sessions.replace_session_ui_rows",
    "sessions.get_session_ui_hydration",
    "sessions.get_messages",
    "sessions.list_sessions",
    "sessions.get_session_details",
    "sessions.get_lens_ui_projection",
    "sessions.get_lens_ui_projection_window",
    "sessions.get_pact_stream",
    "sessions.new_session",
    "sessions.clear_current_session",
    "sessions.rename_session",
    "sessions.archive_session",
    "sessions.delete_session",
    "sessions.reserve_branch_session",
}


def test_sessions_wire_names_registered(svc: SessionsService) -> None:
    registered = {k for k in _REGISTRY if k.startswith("sessions.")}
    missing = EXPECTED_WIRE_NAMES - registered
    assert not missing, f"Wire names missing from registry: {missing}"


# ---------------------------------------------------------------------------
# Event append → list round-trip
# ---------------------------------------------------------------------------

def test_append_and_list_events(svc: SessionsService) -> None:
    handle = _AppHandle()
    session_id = "test-session-01"

    append_args = AppendSessionEventArgs(
        session_id=session_id,
        kind="user_message",
        payload={"content": "hello"},
        event_id="evt-001",
    )
    stored = _run(svc.append_session_event(append_args, handle))
    assert stored["session_id"] == session_id
    assert stored["kind"] == "user_message"
    seq = stored["seq"]

    list_args = ListSessionEventsArgs(session_id=session_id, after_seq=0)
    result = _run(svc.list_session_events(list_args, handle))
    assert len(result.events) == 1
    assert result.events[0]["event_id"] == "evt-001"
    assert result.events[0]["seq"] == seq

    # After-seq pagination — nothing past the only event.
    result2 = _run(svc.list_session_events(
        ListSessionEventsArgs(session_id=session_id, after_seq=seq),
        handle,
    ))
    assert result2.events == []


def test_append_multiple_events_list_order(svc: SessionsService) -> None:
    handle = _AppHandle()
    session_id = "test-session-02"
    for i in range(5):
        _run(svc.append_session_event(
            AppendSessionEventArgs(
                session_id=session_id,
                kind="user_message" if i % 2 == 0 else "assistant_message",
                payload={"index": i},
                event_id=f"evt-{i:03d}",
            ),
            handle,
        ))
    result = _run(svc.list_session_events(
        ListSessionEventsArgs(session_id=session_id, after_seq=0, limit=10),
        handle,
    ))
    assert len(result.events) == 5
    seqs = [e["seq"] for e in result.events]
    assert seqs == sorted(seqs), "Events must be in ascending seq order"


# ---------------------------------------------------------------------------
# UI-state upsert → hydration round-trip
# ---------------------------------------------------------------------------

def test_upsert_and_hydrate_ui_state(svc: SessionsService) -> None:
    handle = _AppHandle()
    session_id = "test-session-03"

    upsert_args = UpsertSessionUiStateArgs(
        session_id=session_id,
        active_surface="chat",
        layout={"split": False},
        counters={"current_cycle": 2},
        selection={"profile_id": "default"},
        payload={"title": "My session"},
    )
    _run(svc.upsert_session_ui_state(upsert_args, handle))

    hydration_args = GetSessionUiHydrationArgs(
        session_id=session_id,
        windows=[],
    )
    result = _run(svc.get_session_ui_hydration(hydration_args, handle))
    assert result.state is not None
    assert result.state.get("active_surface") == "chat"


# ---------------------------------------------------------------------------
# list_sessions over a tmp sessions root
# ---------------------------------------------------------------------------

def test_list_sessions_empty_root(
    svc: SessionsService,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """list_sessions over an empty directory returns an empty list."""
    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin.SESSIONS_ROOT",
        sessions_root,
    )
    handle = _AppHandle()
    result = _run(svc.list_sessions(handle))
    assert result.sessions == []
    assert result.current_session_id is None


def test_list_sessions_with_session(
    svc: SessionsService,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """list_sessions discovers sessions that have a valid meta.json."""
    sessions_root = tmp_path / "sessions"
    session_id = "aabbcc112233"
    session_dir = sessions_root / session_id
    session_dir.mkdir(parents=True)
    import time as _time
    now = int(_time.time() * 1000)
    meta = {
        "title": "Test Chat",
        "provider": "anthropic",
        "scaffolds": [],
        "created_at": now,
        "updated_at": now,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    (session_dir / "meta.json").write_text(json.dumps(meta))

    # Also patch the SQLite path away from the real cache.
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin.SESSIONS_ROOT",
        sessions_root,
    )
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin._read_session_ui",
        lambda sid: None,
    )
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin._read_session_ui_map",
        lambda: {},
    )
    # Also patch the PACT call in _session_terminal_chat_state
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin.pact_stream_from_artifacts",
        lambda *a, **kw: {"rows": []},
    )

    handle = _AppHandle()
    result = _run(svc.list_sessions(handle))
    assert len(result.sessions) == 1
    assert result.sessions[0].id == session_id
    assert result.sessions[0].provider == "anthropic"


# ---------------------------------------------------------------------------
# get_session_details round-trip (stub without PACT)
# ---------------------------------------------------------------------------

def test_get_session_details_not_found(svc: SessionsService, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    handle = _AppHandle()
    # No body.session_id and no current_session_id → empty result
    result = _run(svc.get_session_details(SessionDetailsArgs(session_id=None), handle))
    assert result.session_id is None


# ---------------------------------------------------------------------------
# get_messages — projects chat rows from PACT artifacts (no live agent)
# ---------------------------------------------------------------------------

def test_get_messages_projects_chat_rows_from_artifacts(svc: SessionsService, monkeypatch) -> None:
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs
    rows = [{"row_id": "r1", "kind": "message"}, {"row_id": "r2", "kind": "tool_call"}]
    monkeypatch.setattr(
        "lens.domains.sessions.ui_hydration.lens_ui_projection_from_artifacts",
        lambda sid, **kw: {"chat_rows": rows},
    )
    result = _run(svc.get_messages(SessionScopedArgs(session_id="s1"), handle))
    assert result == rows  # real PACT-artifact read, not a [] stub


def test_get_messages_empty_for_unknown_session(svc: SessionsService, monkeypatch) -> None:
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs
    monkeypatch.setattr(
        "lens.domains.sessions.ui_hydration.lens_ui_projection_from_artifacts",
        lambda sid, **kw: {"chat_rows": []},
    )
    result = _run(svc.get_messages(SessionScopedArgs(session_id="nope"), handle))
    assert result == []
