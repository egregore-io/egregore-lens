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
    PactStreamArgs,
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
    "sessions.list_session_tools",
    "sessions.rewind_session",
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
    "sessions.list_file_versions",
    "sessions.read_file_version",
    "sessions.prepare_file_restore",
    "sessions.apply_file_restore",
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
        "total_input_tokens": 101,
        "total_output_tokens": 29,
        "total_tokens": 130,
        "last_input_tokens": 11,
        "last_output_tokens": 7,
        "last_total_tokens": 18,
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
    assert result.sessions[0].total_input_tokens == 101
    assert result.sessions[0].total_output_tokens == 29
    assert result.sessions[0].total_tokens == 130
    assert result.sessions[0].last_input_tokens == 11
    assert result.sessions[0].last_output_tokens == 7
    assert result.sessions[0].last_total_tokens == 18


def test_batch_pact_current_cycles_join_by_index_for_duplicate_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """batch_open_head_fast echoes expanded paths, so consumers join by index."""
    from lens.domains.sessions import session_admin
    from pactree import file as pact_file

    shared_path = tmp_path / "same-session.pact"
    calls: list[list[Path]] = []

    def _batch_open_head_fast(paths: list[Path]) -> list[dict[str, Any]]:
        calls.append([Path(path) for path in paths])
        expanded = str(Path(paths[0]).expanduser())
        return [
            {
                "ok": True,
                "path": expanded,
                "head": {"schema": "pact.fast_head.v1", "revision": 7},
            },
            {
                "ok": True,
                "path": expanded,
                "head": {"schema": "pact.fast_head.v1", "revision": 8},
            },
        ]

    monkeypatch.setattr(pact_file, "batch_open_head_fast", _batch_open_head_fast)
    monkeypatch.setattr(
        pact_file,
        "open_head_fast",
        lambda path: pytest.fail("single open_head_fast must not be called"),
    )
    monkeypatch.setattr(
        pact_file,
        "open",
        lambda path: pytest.fail("single open fallback must not be called"),
    )

    cycles = session_admin._pact_current_cycles_for_session_paths(
        [("first", shared_path), ("second", shared_path)],
    )

    assert calls == [[shared_path, shared_path]]
    assert cycles == {"first": 7, "second": 8}


def test_list_sessions_uses_batch_open_head_fast_for_current_cycles(
    svc: SessionsService,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Session-list boot gets PACT cycles in one order-preserving engine call."""
    from lens.domains.sessions import session_admin
    from pactree import file as pact_file

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    meta_cycle_by_session: dict[str, int] = {}
    for index, session_id in enumerate(["batch-a", "batch-b", "batch-c"], start=1):
        session_dir = sessions_root / session_id
        pact_dir = session_dir / "pact"
        pact_dir.mkdir(parents=True)
        (pact_dir / "session.pact").write_text("placeholder")
        meta_cycle_by_session[session_id] = 90 + index
        (session_dir / "meta.json").write_text(
            json.dumps(
                {
                    "title": session_id,
                    "provider": "anthropic",
                    "scaffolds": [],
                    "created_at": index,
                    "updated_at": index,
                    "current_cycle": 90 + index,
                }
            )
        )

    monkeypatch.setattr(session_admin, "SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr(session_admin, "_read_session_ui", lambda sid: None)
    monkeypatch.setattr(session_admin, "_read_session_ui_map", lambda: {})
    monkeypatch.setattr(
        session_admin,
        "pact_stream_from_artifacts",
        lambda *a, **kw: {"rows": []},
    )
    calls: list[list[Path]] = []
    returned_by_session: dict[str, int] = {}

    def _batch_open_head_fast(paths: list[Path]) -> list[dict[str, Any]]:
        path_list = [Path(path) for path in paths]
        calls.append(path_list)
        out: list[dict[str, Any]] = []
        for idx, path in enumerate(path_list):
            session_id = path.parent.parent.name
            if idx == 1:
                out.append(
                    {"ok": False, "path": str(path.expanduser()), "error": "boom"}
                )
                continue
            cycle = 10 + idx
            returned_by_session[session_id] = cycle
            out.append(
                {
                    "ok": True,
                    "path": str(path.expanduser()),
                    "head": {
                        "schema": "pact.fast_head.v1",
                        "head": {"head_cycle": cycle},
                    },
                }
            )
        return out

    monkeypatch.setattr(pact_file, "batch_open_head_fast", _batch_open_head_fast)
    monkeypatch.setattr(
        pact_file,
        "open_head_fast",
        lambda path: pytest.fail("single open_head_fast must not be called"),
    )
    monkeypatch.setattr(
        pact_file,
        "open",
        lambda path: pytest.fail("single open fallback must not be called"),
    )

    result = _run(svc.list_sessions(_AppHandle()))

    assert len(calls) == 1
    assert len(calls[0]) == 3
    by_id = {session.id: session for session in result.sessions}
    errored_session_id = calls[0][1].parent.parent.name
    assert (
        by_id[errored_session_id].current_cycle
        == meta_cycle_by_session[errored_session_id]
    )
    for session_id, cycle in returned_by_session.items():
        assert by_id[session_id].current_cycle == cycle


def test_pact_current_cycle_uses_open_projection_when_fast_head_is_missing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Installed pactree exposes open(), not the older open_head_fast helper."""
    from lens.domains.sessions import session_admin
    from pactree import file as pact_file

    pact_dir = tmp_path / "session-with-pact" / "pact"
    pact_dir.mkdir(parents=True)
    pact_path = pact_dir / "session.pact"
    pact_path.write_text("placeholder")
    monkeypatch.setattr(session_admin, "SESSIONS_ROOT", tmp_path)
    monkeypatch.delattr(pact_file, "open_head_fast", raising=False)

    opened: list[Path] = []

    def _open(path):
        opened.append(Path(path))
        return {"schema": "pact.projection.v1", "revision": 7}

    monkeypatch.setattr(pact_file, "open", _open)

    assert session_admin._pact_current_cycle_for_session("session-with-pact") == 7
    assert opened == [pact_path]


def test_save_session_persists_runtime_counters_and_token_usage(
    svc: SessionsService,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Manual save must not reset runtime request counters or token totals."""
    from lens.schemas import SaveSessionArgs

    sessions_root = tmp_path / "sessions"
    session_id = "save-usage-session"
    session_dir = sessions_root / session_id
    session_dir.mkdir(parents=True)
    (session_dir / "meta.json").write_text(
        json.dumps(
            {
                "title": "Saved usage",
                "provider": "old",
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

    class _Agent:
        provider = "opencode-go:deepseek-v4-pro"
        scaffold_types: list[str] = []
        runtime = {"instructions": "saved instructions"}

        def provider_request_counters(self) -> dict[str, Any]:
            return {
                "provider_request_count": 3,
                "provider_request_counts_by_turn": {"turn-a": 2, "turn-b": 1},
                "outbound_ai_request_count": 3,
                "outbound_ai_request_counts_by_turn": {"turn-a": 2, "turn-b": 1},
                "outbound_ai_request_log": [{"turn_id": "turn-a"}],
            }

        def token_usage_counters(self) -> dict[str, Any]:
            return {
                "total_input_tokens": 30,
                "total_output_tokens": 12,
                "total_tokens": 42,
                "last_input_tokens": 8,
                "last_output_tokens": 4,
                "last_total_tokens": 12,
                "token_usage_by_turn": {"turn-b": {"total_tokens": 12}},
                "token_usage_log": [{"turn_id": "turn-b", "total_tokens": 12}],
            }

    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin.SESSIONS_ROOT",
        sessions_root,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.flush_session",
        lambda sid: None,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: _Agent(),
    )

    result = _run(svc.save_session(SaveSessionArgs(session_id=session_id), _AppHandle()))

    meta = json.loads((session_dir / "meta.json").read_text())
    assert meta["provider_request_count"] == 3
    assert meta["provider_request_counts_by_turn"] == {"turn-a": 2, "turn-b": 1}
    assert meta["total_input_tokens"] == 30
    assert meta["total_output_tokens"] == 12
    assert meta["total_tokens"] == 42
    assert result.meta.total_tokens == 42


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


# ---------------------------------------------------------------------------
# list_session_tools — live agent's tool registry; empty when no runtime
# ---------------------------------------------------------------------------

def test_list_session_tools_empty_without_runtime(svc: SessionsService, monkeypatch) -> None:
    """No live runtime → no declarable tool surface → empty list (guard)."""
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: None,
    )
    result = _run(svc.list_session_tools(SessionScopedArgs(session_id="s-tools"), handle))
    assert result.session_id == "s-tools"
    assert result.tools == []


def test_list_session_tools_projects_live_registry(svc: SessionsService, monkeypatch) -> None:
    """With a live agent, project its tool registry, attributing tools to scaffolds."""
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs

    class _Decl:
        def __init__(self, name: str, desc: str) -> None:
            self.name = name
            self.description = desc

    class _Tool:
        def __init__(self, name: str) -> None:
            self.name = name

    class _Scaffold:
        type = "shell"

        def get_tools(self):
            return [_Tool("run_command")]

    class _Registry:
        tools = {"run_command": _Decl("run_command", "run a shell command"),
                 "think": _Decl("think", "core reasoning")}

    class _Inner:
        tool_registry = _Registry()

    class _LensAgent:
        _agent = _Inner()
        runtime = {"scaffolds": [_Scaffold()]}

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: _LensAgent(),
    )
    result = _run(svc.list_session_tools(SessionScopedArgs(session_id="s-live"), handle))
    by_name = {t.name: t.source for t in result.tools}
    assert by_name == {"run_command": "shell", "think": "core"}
    assert result.system_control is None


def test_list_session_tools_projects_system_control_block(
    svc: SessionsService, monkeypatch
) -> None:
    """A live system_control scaffold projects its op surface (the grant) plus
    granted-by-reference lanes; sessions without one keep the fold hidden."""
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs

    class _Decl:
        def __init__(self, name: str, desc: str) -> None:
            self.name = name
            self.description = desc

    class _SystemControlScaffold:
        type = "system_control"
        # paging/rewind are by-reference grants; system_control is already on
        # the op surface and must NOT be re-listed under granted.
        _mounted_ops = {
            "paging": object(),
            "rewind": object(),
            "system_control": object(),
        }

        def get_tools(self):
            return []

        def get_agent_operations(self):
            return {"system_control": {}, "save_memory": {}, "recall": {}}

    class _Registry:
        tools = {"system_control": _Decl("system_control", "control ops")}

    class _Inner:
        tool_registry = _Registry()

    class _LensAgent:
        _agent = _Inner()
        runtime = {"scaffolds": [_SystemControlScaffold()]}

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: _LensAgent(),
    )
    result = _run(svc.list_session_tools(SessionScopedArgs(session_id="s-sc"), handle))
    assert result.system_control is not None
    assert result.system_control.ops == ["recall", "save_memory", "system_control"]
    assert result.system_control.granted == ["paging", "rewind"]


def test_list_session_tools_finds_system_control_on_the_inner_agent(
    svc: SessionsService, monkeypatch
) -> None:
    """egregore appends SystemControlScaffold to the AGENT's declared list at
    construction — it is not lens-mounted, so the block must be found there."""
    handle = _AppHandle()
    from lens.schemas import SessionScopedArgs

    class _SystemControlScaffold:
        type = "system_control"
        _mounted_ops: dict = {}

        def get_agent_operations(self):
            return {"system_control": {}}

    class _Registry:
        tools = {}

    class _Inner:
        tool_registry = _Registry()
        _declared_scaffolds = [_SystemControlScaffold()]

    class _LensAgent:
        _agent = _Inner()
        runtime = {"scaffolds": []}

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: _LensAgent(),
    )
    result = _run(svc.list_session_tools(SessionScopedArgs(session_id="s-sc2"), handle))
    assert result.system_control is not None
    assert result.system_control.ops == ["system_control"]
    assert result.system_control.granted == []


# ---------------------------------------------------------------------------
# get_pact_stream — branch-scoped Pact projection
# ---------------------------------------------------------------------------

def test_get_pact_stream_threads_agent_id_to_branch_projection(
    svc: SessionsService, monkeypatch
) -> None:
    handle = _AppHandle()
    calls: list[dict[str, object]] = []

    def fake_pact_stream_from_artifacts(session_id: str, **kwargs):
        calls.append({"session_id": session_id, **kwargs})
        return {
            "schema": "pact.stream.v1",
            "session_id": session_id,
            "branch_id": kwargs.get("agent_id"),
            "rows": [],
        }

    monkeypatch.setattr(
        "lens.domains.sessions.session_admin.pact_stream_from_artifacts",
        fake_pact_stream_from_artifacts,
    )

    result = _run(
        svc.get_pact_stream(
            PactStreamArgs(session_id="session-1", agent_id="sub-1234"),
            handle,
        )
    )

    assert result["branch_id"] == "sub-1234"
    assert calls[0]["session_id"] == "session-1"
    assert calls[0]["agent_id"] == "sub-1234"

# ---------------------------------------------------------------------------
# session lifecycle doors — reserve/rewind gates
# ---------------------------------------------------------------------------

def test_reserve_branch_session_requires_parent_session(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """L5 I1: branch reservation is scoped to an explicit parent session."""
    handle = _AppHandle()
    from lens.schemas import ReserveBranchSessionArgs

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)

    with pytest.raises(RuntimeError, match="parent_session_id is required"):
        _run(
            svc.reserve_branch_session(
                ReserveBranchSessionArgs(branch_session_id="branch-no-parent"),
                handle,
            )
        )


def test_reserve_branch_session_rejects_running_parent(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """L5 I2: backend mirrors the frontend branch guard when runtime state exists."""
    handle = _AppHandle()
    from lens.schemas import ReserveBranchSessionArgs

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-running"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(json.dumps({"provider": "anthropic", "scaffolds": []}))
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: object())

    with pytest.raises(RuntimeError, match="cannot reserve a branch while a turn is running"):
        _run(
            svc.reserve_branch_session(
                ReserveBranchSessionArgs(
                    branch_session_id="branch-running",
                    parent_session_id="parent-running",
                ),
                handle,
            )
        )


def test_reserve_branch_session_stamps_lifecycle_record(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """L5 I3: reservation metadata records the visible reserved-not-forked state."""
    handle = _AppHandle()
    from lens.schemas import ReserveBranchSessionArgs

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-reserve"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(
        json.dumps(
            {
                "provider": "anthropic",
                "scaffolds": ["shell"],
                "branch_id": "parent-branch",
            }
        )
    )
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin._read_session_ui",
        lambda sid: {"project_id": "proj-1", "title": "Parent"},
    )
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    project_links: list[tuple[str, str, str]] = []
    monkeypatch.setattr(
        "lens.domains.sessions.session_admin._set_session_project",
        lambda session_id, project_id, title: project_links.append((session_id, project_id, title)),
    )
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)

    _run(
        svc.reserve_branch_session(
            ReserveBranchSessionArgs(
                branch_session_id="branch-reserve",
                parent_session_id="parent-reserve",
                branch_kind="manual_fork",
                fork_ref={"kind": "manual_fork", "target": 3, "mode": "at"},
            ),
            handle,
        )
    )

    meta = json.loads((sessions_root / "branch-reserve" / "meta.json").read_text())
    assert meta["parent_id"] == "parent-reserve"
    assert meta["branch_id"] == "branch-reserve"
    assert meta["parent_branch_id"] == "parent-reserve"
    assert meta["branch_kind"] == "manual_fork"
    assert meta["history_path"] == "history.jsonl"
    assert (sessions_root / "branch-reserve" / "history.jsonl").exists()
    assert project_links == [("branch-reserve", "proj-1", "Branch of Parent")]
    assert meta["session_lifecycle"] == {
        "schema": "lens.session_lifecycle.v1",
        "parent_session_id": "parent-reserve",
        "session_id": "branch-reserve",
        "fork_session_id": "branch-reserve",
        "verb": "reserve_branch",
        "state": "reserved",
        "target": 3,
        "target_mode": "at",
        "fork_ref": {"kind": "manual_fork", "target": 3, "mode": "at"},
        "runtime_required": False,
        "runtime_record": None,
        "snapshot_ready": False,
        "failure": None,
    }


def test_rewind_session_refuses_without_live_runtime(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """No live runtime → refuse (don't silently no-op a fork the pact never did)."""
    handle = _AppHandle()
    from lens.schemas import RewindSessionArgs

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-1"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(json.dumps({"provider": "anthropic", "scaffolds": []}))

    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._read_session_ui", lambda sid: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin.pact_stream_from_artifacts", lambda *a, **kw: {"rows": []})
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)

    with pytest.raises(RuntimeError, match="needs a live runtime"):
        _run(
            svc.rewind_session(
                RewindSessionArgs(
                    session_id="parent-1",
                    target="u3",
                    fork_session_id="fork-headless",
                ),
                handle,
            )
        )

    fork_meta = json.loads((sessions_root / "fork-headless" / "meta.json").read_text())
    lifecycle = fork_meta["session_lifecycle"]
    assert lifecycle["schema"] == "lens.session_lifecycle.v1"
    assert lifecycle["state"] == "failed"
    assert lifecycle["runtime_required"] is True
    assert lifecycle["snapshot_ready"] is False
    assert lifecycle["failure"]["cleanup"] == "reserved_branch_retained"
    assert "reserved but not forked" in lifecycle["failure"]["reason"]


def test_rewind_session_rejects_runtime_record_for_wrong_fork(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """L5 I6/I9: materialized requires a runtime record for the reserved fork."""
    handle = _AppHandle()
    from lens.schemas import RewindSessionArgs

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-bad-record"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(json.dumps({"provider": "anthropic", "scaffolds": []}))

    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._read_session_ui", lambda sid: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._set_session_project", lambda *a, **k: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: object())
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.rewind_session",
        lambda *a, **k: {"fork_session_id": "different-fork"},
    )

    with pytest.raises(RuntimeError, match="runtime rewind returned a fork mismatch"):
        _run(
            svc.rewind_session(
                RewindSessionArgs(
                    session_id="parent-bad-record",
                    target=2,
                    fork_session_id="fork-bad-record",
                ),
                handle,
            )
        )

    fork_meta = json.loads((sessions_root / "fork-bad-record" / "meta.json").read_text())
    assert fork_meta["session_lifecycle"]["state"] == "failed"
    assert fork_meta["session_lifecycle"]["failure"]["cleanup"] == "reserved_branch_retained"


def test_rewind_session_stamps_failed_lifecycle_when_runtime_rewind_fails(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """L5 I7: runtime materialization exceptions leave loud failure metadata."""
    handle = _AppHandle()
    from lens.schemas import RewindSessionArgs

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-runtime-error"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(json.dumps({"provider": "anthropic", "scaffolds": []}))

    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._read_session_ui", lambda sid: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._set_session_project", lambda *a, **k: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: object())

    def _raise_rewind(*args, **kwargs):
        raise RuntimeError("engine boom")

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.rewind_session",
        _raise_rewind,
    )

    with pytest.raises(RuntimeError, match="engine boom"):
        _run(
            svc.rewind_session(
                RewindSessionArgs(
                    session_id="parent-runtime-error",
                    target=2,
                    fork_session_id="fork-runtime-error",
                ),
                handle,
            )
        )

    fork_meta = json.loads((sessions_root / "fork-runtime-error" / "meta.json").read_text())
    lifecycle = fork_meta["session_lifecycle"]
    assert lifecycle["state"] == "failed"
    assert lifecycle["runtime_required"] is True
    assert lifecycle["runtime_record"] is None
    assert lifecycle["snapshot_ready"] is False
    assert lifecycle["failure"]["cleanup"] == "reserved_branch_retained"
    assert "engine boom" in lifecycle["failure"]["reason"]


def test_rewind_session_drives_egregore_rewind_when_live(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """With a live agent, fork via egregore's rewind and return a RewindSessionResult."""
    handle = _AppHandle()
    from lens.schemas import RewindSessionArgs, RewindSessionResult

    sessions_root = tmp_path / "sessions"
    parent_dir = sessions_root / "parent-2"
    parent_dir.mkdir(parents=True)
    (parent_dir / "meta.json").write_text(json.dumps({"provider": "anthropic", "scaffolds": []}))

    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._read_session_ui", lambda sid: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin._set_session_project", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.session_admin.pact_stream_from_artifacts", lambda *a, **kw: {"rows": []})
    monkeypatch.setattr("lens.domains.sessions.session_admin.lens_ui_projection_from_artifacts", lambda sid, **kw: {"chat_rows": []})
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: object())

    captured: dict[str, Any] = {}

    def _fake_rewind(session_id, target, *, mode, fork_session_id):
        captured.update(session_id=session_id, target=target, mode=mode, fork_session_id=fork_session_id)
        return {"fork_session_id": fork_session_id, "mode": mode, "target": target}

    monkeypatch.setattr("lens.runtime.egregore_adapter.agent_factory.rewind_session", _fake_rewind)

    result = _run(
        svc.rewind_session(
            RewindSessionArgs(session_id="parent-2", target="u3", fork_session_id="fork-2", context_only=True),
            handle,
        )
    )
    assert isinstance(result, RewindSessionResult)
    assert result.fork_session_id == "fork-2"
    assert result.parent_session_id == "parent-2"
    assert captured["mode"] == "context_only"
    assert captured["target"] == "u3"
    fork_meta = json.loads((sessions_root / "fork-2" / "meta.json").read_text())
    lifecycle = fork_meta["session_lifecycle"]
    assert lifecycle["state"] == "materialized"
    assert lifecycle["runtime_required"] is True
    assert lifecycle["runtime_record"]["fork_session_id"] == "fork-2"
    assert lifecycle["snapshot_ready"] is True
    assert lifecycle["failure"] is None
    # current session moved to the fork
    assert svc._test_store["current_session_id"] == "fork-2"


# ---------------------------------------------------------------------------
# new_session bind_as_current guard
# ---------------------------------------------------------------------------

def test_new_session_default_binds_current(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """new_session() with default bind_as_current=True sets current_session_id."""
    handle = _AppHandle()
    from lens.schemas import InitArgs

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)

    result = _run(svc.new_session(InitArgs(provider="openai:gpt4o"), handle))
    minted_id = result.session_id
    assert minted_id is not None
    assert svc._test_store.get("current_session_id") == minted_id


def test_new_session_bind_as_current_false_does_not_update_current(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """new_session(bind_as_current=False) mints the session but does NOT replace current_session_id.

    This is the guard that prevents background/extension agents (e.g. the Action
    Board assistant) from hijacking the user's active session and overriding their
    model selection via get_active_profile → _overlay_live_config.
    """
    handle = _AppHandle()
    from lens.schemas import InitArgs

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)

    # Establish a user session first so current_session_id is already set.
    user_result = _run(svc.new_session(InitArgs(provider="anthropic:claude", bind_as_current=True), handle))
    user_session_id = user_result.session_id
    assert svc._test_store.get("current_session_id") == user_session_id

    # Background agent session: bind_as_current=False must NOT overwrite current.
    bg_result = _run(svc.new_session(InitArgs(provider="opencode-go:deepseek", bind_as_current=False), handle))
    bg_session_id = bg_result.session_id
    assert bg_session_id is not None
    assert bg_session_id != user_session_id
    # The user's session must still be current.
    assert svc._test_store.get("current_session_id") == user_session_id


# ---------------------------------------------------------------------------
# T-969: a detached first send never moves the backend's current session
# ---------------------------------------------------------------------------

def test_detached_first_send_delivers_by_id_and_leaves_current_session_alone(
    svc: SessionsService, tmp_path: Path, monkeypatch
) -> None:
    """The frontend's first-send paths, on the real service commands.

    Foreground: new_session(bind_as_current=False) then init_agent(session_id)
    binds the minted session. Detached (the user moved on to B while A was
    being created): new_session(bind_as_current=False) then
    send_message(session_id=A) only. send_message ensures A's agent itself and
    runs the turn for A; current_session_id stays B throughout.
    """
    from lens.schemas import InitArgs, SendArgs
    from lens.runtime.egregore_adapter import runtime_registry as rr

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir()
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr("lens.domains.sessions.session_admin._write_session_ui_title", lambda *a, **k: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.bus_relay.attach", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda *a, **k: None,
    )
    ensured: list[str] = []
    turns: list[dict[str, Any]] = []

    class _Turns:
        async def run(self, content, emit, **kwargs):
            turns.append({"content": content, "session_id": kwargs.get("session_id")})

    class _Agent:
        agent_id = "agent"
        provider = "anthropic:claude"
        scaffold_types: list[str] = []
        turns = _Turns()

    def _ensure(session_id, _store):
        ensured.append(session_id)
        return _Agent()

    monkeypatch.setattr("lens.domains.sessions.agent_boot.ensure_session_agent", _ensure)
    rr.reset()
    handle = _AppHandle()

    async def scenario():
        # A's first send: a non-binding mint (the user is still on A's draft).
        a = await svc.new_session(InitArgs(provider="anthropic:claude", bind_as_current=False), handle)
        assert svc._test_store.get("current_session_id") is None
        # The user moves on and B's first send runs in the foreground: its
        # non-binding mint, then its binding init.
        b = await svc.new_session(InitArgs(provider="anthropic:claude", bind_as_current=False), handle)
        await svc.init_agent(InitArgs(provider="anthropic:claude", session_id=b.session_id), handle)
        assert svc._test_store.get("current_session_id") == b.session_id
        # A settles late and is detached: exact-session send only.
        await svc.send_message(SendArgs(session_id=a.session_id, content="late A"), handle)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return a.session_id, b.session_id

    a_id, b_id = _run(scenario())
    assert a_id != b_id
    # B's active slot is unchanged by A's late delivery.
    assert svc._test_store.get("current_session_id") == b_id
    # A's message went to A only, and its agent was ensured by the send itself.
    assert [turn["session_id"] for turn in turns] == [a_id]
    assert ensured[-1] == a_id

    # Why the detached path must not call init_agent: it binds.
    _run(svc.init_agent(InitArgs(provider="anthropic:claude", session_id=a_id), handle))
    assert svc._test_store.get("current_session_id") == a_id


# ---------------------------------------------------------------------------
# T-969: a refusal before admission is provable; anything later is not
# ---------------------------------------------------------------------------

def test_send_and_inject_refusals_before_admission_are_typed_not_admitted(
    svc: SessionsService, monkeypatch
) -> None:
    """Only a failure raised before any turn or runtime queue entry exists is a
    SendNotAdmittedError (its type carries the not_admitted code the renderer
    offers Retry on). A failure inside the runtime enqueue itself is not."""
    from lens.domains.sessions.service import SendNotAdmittedError
    from lens.runtime.egregore_adapter import runtime_registry as rr
    from lens.schemas import InjectMessageArgs, SendArgs

    monkeypatch.setattr("lens.runtime.egregore_adapter.bus_relay.attach", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda *a, **k: None,
    )
    turns: list[Any] = []

    class _Turns:
        async def run(self, content, emit, **kwargs):
            turns.append(content)

    class _Agent:
        agent_id = "agent"
        turns = _Turns()

    ensure_fails = {"value": False}

    def _ensure(session_id, _store):
        if ensure_fails["value"]:
            raise RuntimeError("profile has no provider")
        return _Agent()

    monkeypatch.setattr("lens.domains.sessions.agent_boot.ensure_session_agent", _ensure)
    rr.reset()
    handle = _AppHandle()

    async def busy_send() -> BaseException:
        blocker = asyncio.create_task(asyncio.sleep(10))
        rr.set_active_task("sess-a", blocker)
        try:
            await svc.send_message(SendArgs(session_id="sess-a", content="q1"), handle)
        except BaseException as exc:  # noqa: BLE001
            return exc
        finally:
            blocker.cancel()
            rr.clear_active_task("sess-a")
        raise AssertionError("a busy session must refuse")

    refused = _run(busy_send())
    assert isinstance(refused, SendNotAdmittedError)
    assert str(refused).startswith("a turn is already in flight")
    assert type(refused).lens_error_code == "not_admitted"
    assert turns == []

    ensure_fails["value"] = True
    with pytest.raises(SendNotAdmittedError):
        _run(svc.send_message(SendArgs(session_id="sess-a", content="q1"), handle))
    with pytest.raises(SendNotAdmittedError):
        _run(svc.inject_message(InjectMessageArgs(text="q1", priority="now", session_id="sess-a"), handle))
    ensure_fails["value"] = False
    assert turns == []

    # No session at all: refused, nothing sent anywhere.
    with pytest.raises(SendNotAdmittedError):
        _run(svc.inject_message(InjectMessageArgs(text="q1", priority="now"), handle))

    # The runtime has no live session to enqueue into: refused.
    async def _no_live(*_a, **_k) -> bool:
        return False

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message", _no_live
    )
    with pytest.raises(SendNotAdmittedError):
        _run(svc.inject_message(InjectMessageArgs(text="q1", priority="now", session_id="sess-a"), handle))

    # The enqueue itself failed: no proof either way, so no marker.
    async def _enqueue_breaks(*_a, **_k) -> bool:
        raise RuntimeError("runner lost mid-impose")

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message", _enqueue_breaks
    )
    with pytest.raises(RuntimeError) as unknown:
        _run(svc.inject_message(InjectMessageArgs(text="q1", priority="now", session_id="sess-a"), handle))
    assert not isinstance(unknown.value, SendNotAdmittedError)
    assert getattr(type(unknown.value), "lens_error_code", None) is None

    # An admitted send returns its task id; a later failure is the turn's own.
    result = _run(svc.send_message(SendArgs(session_id="sess-b", content="ok"), handle))
    assert result.task_id
