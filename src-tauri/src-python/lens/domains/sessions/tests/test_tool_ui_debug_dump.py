"""Guard test for sessions.get_tool_ui_debug_dump.

The dump joins the durable tool-timeline event store with the live agent's
declarable tool projection. With no runtime up, ``list_session_tools`` yields no
rows (so no duplicate groups); the timeline events still come through from the
event store. A faked live agent exercises the projected_rows + duplicate_groups
legs without egregore.
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from lens.domains.sessions import SessionsService, ui_hydration
from lens.runtime.command import CommandService, _REGISTRY
from lens.schemas import AppendSessionEventArgs, ToolUiDebugDumpArgs
from lens.stores.event_store import SessionEventStore
from lens.stores.ui_cache import SessionUiCache


class _AppHandle:
    pass


def _run(coro: Any) -> Any:
    return asyncio.new_event_loop().run_until_complete(coro)


@pytest.fixture
def svc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SessionsService:
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler",
        lambda *a, **k: None,
    )
    _store: dict[str, Any] = {}
    monkeypatch.setattr(CommandService, "store", property(lambda self: _store))
    return SessionsService(
        event_store=SessionEventStore(tmp_path / "events.sqlite3"),
        ui_cache=SessionUiCache(tmp_path / "ui.sqlite3"),
    )


def test_registers_wire_name() -> None:
    SessionsService(
        event_store=SessionEventStore(":memory:"),
        ui_cache=SessionUiCache(":memory:"),
    )
    assert "sessions.get_tool_ui_debug_dump" in _REGISTRY


def test_empty_session_id_returns_empty_shape(svc: SessionsService) -> None:
    result = _run(svc.get_tool_ui_debug_dump(ToolUiDebugDumpArgs(session_id=None), _AppHandle()))
    assert result.session_id == ""
    assert result.events == []
    assert result.projected_rows == []
    assert result.duplicate_groups == []


def test_dump_surfaces_timeline_events_no_runtime(svc: SessionsService, monkeypatch: pytest.MonkeyPatch) -> None:
    # No live runtime → empty tool projection (cold store records invocations, not
    # the declarable surface), but the timeline events still flow through.
    class _NoRegistry:
        @staticmethod
        def agent_for(session_id: str | None) -> None:
            return None

    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry", _NoRegistry, raising=False)

    handle = _AppHandle()
    session_id = "tooluidbg00000000000000000000001"
    for kind in ("tool_start", "tool_end"):
        _run(svc.append_session_event(
            AppendSessionEventArgs(session_id=session_id, kind=kind, payload={"name": "read_file"}),
            handle,
        ))

    result = _run(svc.get_tool_ui_debug_dump(ToolUiDebugDumpArgs(session_id=session_id), handle))
    assert result.session_id == session_id
    assert {event["kind"] for event in result.events} == {"tool_start", "tool_end"}
    assert result.projected_rows == []
    assert result.duplicate_groups == []


def test_duplicate_groups_from_live_projection(svc: SessionsService, monkeypatch: pytest.MonkeyPatch) -> None:
    # Fake a live agent whose tool registry exposes a name claimed by two scaffolds
    # → it must show up as a duplicate group, attributed to both sources.
    from lens.schemas import SessionToolInfo, SessionToolsResult

    def _fake_list_tools(session_id: str | None) -> SessionToolsResult:
        return SessionToolsResult(
            session_id=str(session_id),
            tools=[
                SessionToolInfo(name="search", description="a", source="notes"),
                SessionToolInfo(name="search", description="b", source="files"),
                SessionToolInfo(name="run", description="c", source="core"),
            ],
        )

    monkeypatch.setattr(ui_hydration, "list_session_tools", _fake_list_tools)

    result = _run(svc.get_tool_ui_debug_dump(
        ToolUiDebugDumpArgs(session_id="tooluidbg00000000000000000000002"), _AppHandle()
    ))
    assert len(result.projected_rows) == 3
    assert len(result.duplicate_groups) == 1
    group = result.duplicate_groups[0]
    assert group["name"] == "search"
    assert group["sources"] == ["files", "notes"]
    assert group["count"] == 2
