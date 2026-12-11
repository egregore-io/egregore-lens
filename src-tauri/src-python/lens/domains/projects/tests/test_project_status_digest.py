"""Guard test for projects.project_status_digest.

Exercises the digest against a tmp SQLite DB + tmp sessions dir. The live
running flag is consumed from a faked ``runtime_registry.active_task`` — no
egregore / real runtime required.
"""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import pytest

from lens.runtime.command import _REGISTRY


class _FakeHandle:
    pass


class _FakeTask:
    def __init__(self, name: str) -> None:
        self._name = name

    def get_name(self) -> str:
        return self._name


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _wire(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, running: dict[str, str] | None = None) -> Path:
    """Point the UI-cache DB, data home, and sessions root at tmp_path.

    ``running`` maps session_id -> task name for sessions that should report as
    live; everything else has no active task.
    """
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.stores.scaffold_cache as sc_mod
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(appspace_mod, "SESSIONS_ROOT", sessions_root)

    import lens.domains.projects._helpers as helpers_mod
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)

    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", lambda *a, **k: None, raising=False)

    # Fake the runtime: only sessions in ``running`` have an active task.
    running = running or {}

    class _FakeRegistry:
        @staticmethod
        def active_task(session_id: str | None) -> _FakeTask | None:
            name = running.get(str(session_id))
            return _FakeTask(name) if name else None

    import lens.runtime.egregore_adapter as adapter_mod
    monkeypatch.setattr(adapter_mod, "runtime_registry", _FakeRegistry, raising=False)

    return sessions_root


def _write_session(sessions_root: Path, session_id: str, *, provider: str = "anthropic") -> None:
    session_dir = sessions_root / session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    (session_dir / "meta.json").write_text(json.dumps({
        "title": f"Session {session_id}",
        "provider": provider,
        "scaffolds": [],
        "created_at": now,
        "updated_at": now,
    }))


def _make_action(title: str, *, project_id: str, status: str = "todo", waiting_on: str | None = None) -> Any:
    from lens.schemas import ActionItem
    now = int(time.time() * 1000)
    metadata = {"waiting_on": waiting_on} if waiting_on else {}
    return ActionItem(
        id="",
        title=title,
        status=status,
        priority="medium",
        egregoreProjectId=project_id,
        metadata=metadata,
        createdAt=now,
        updatedAt=now,
    )


def test_registers_digest_wire_name() -> None:
    from lens.domains.projects.service import ProjectsService
    ProjectsService()
    assert "projects.project_status_digest" in _REGISTRY


def test_digest_missing_project_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _wire(tmp_path, monkeypatch)
    from lens.domains.projects.concierge import project_status_digest_impl
    from lens.schemas import ProjectStatusDigestArgs

    with pytest.raises(RuntimeError, match="project not found"):
        _run(project_status_digest_impl(ProjectStatusDigestArgs(project_id="ghost"), _FakeHandle()))


def test_digest_counts_sessions_actions_running(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    handle = _FakeHandle()
    # Decide the running session id up front so the fake registry knows it.
    running_session = "sessrunaaaaaaaaaaaaaaaaaaaaaaaa1"
    idle_session = "sessidlebbbbbbbbbbbbbbbbbbbbbbb2"
    sessions_root = _wire(tmp_path, monkeypatch, running={running_session: "send:abc"})

    from lens.domains.projects.crud import create_project_impl, set_session_project_impl
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.domains.projects.concierge import project_status_digest_impl
    from lens.schemas import (
        ActionItemCreateArgs,
        CreateProjectArgs,
        ProjectStatusDigestArgs,
        SetSessionProjectArgs,
    )

    project = _run(create_project_impl(CreateProjectArgs(name="Digest Project"), handle))

    # Two project sessions on disk + UI link.
    for sid in (running_session, idle_session):
        _write_session(sessions_root, sid)
        _run(set_session_project_impl(
            SetSessionProjectArgs(session_id=sid, project_id=project.id, project_name="Digest Project"),
            handle,
        ))

    # Action items: one open (waiting on user), one in_progress, one done.
    _run(action_item_create_impl(ActionItemCreateArgs(
        item=_make_action("Need decision", project_id=project.id, status="todo", waiting_on="user")), handle))
    _run(action_item_create_impl(ActionItemCreateArgs(
        item=_make_action("Building", project_id=project.id, status="in_progress")), handle))
    _run(action_item_create_impl(ActionItemCreateArgs(
        item=_make_action("Shipped", project_id=project.id, status="done")), handle))

    digest = _run(project_status_digest_impl(ProjectStatusDigestArgs(project_id=project.id), handle))

    assert digest.project_id == project.id
    assert digest.project_name == "Digest Project"
    # Running flag is consumed from the (faked) runtime, not re-derived from meta.
    assert digest.running_sessions == 1
    assert digest.idle_sessions == 1
    # Open = todo + in_progress (done excluded).
    assert digest.open_actions == 2
    assert digest.in_progress_actions == 1
    assert digest.waiting_on_user == 1
    # Payload mirrors counts.
    assert len(digest.sessions) == 2
    assert {s["status"] for s in digest.sessions} == {"running", "idle"}
    assert len(digest.actions) == 2
    assert "1 running" in digest.summary
    assert "1 waiting on you" in digest.summary


def test_digest_excludes_concierge_sessions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    handle = _FakeHandle()
    sessions_root = _wire(tmp_path, monkeypatch)

    from lens.domains.projects.crud import create_project_impl, set_session_project_impl
    from lens.domains.projects.concierge import project_status_digest_impl
    from lens.schemas import CreateProjectArgs, ProjectStatusDigestArgs, SetSessionProjectArgs

    project = _run(create_project_impl(CreateProjectArgs(name="Concierge Proj"), handle))

    concierge_session = "concsessccccccccccccccccccccccc3"
    session_dir = sessions_root / concierge_session
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    # profile_id flags it as the project concierge → must be filtered out.
    (session_dir / "meta.json").write_text(json.dumps({
        "title": "Concierge",
        "provider": "anthropic",
        "scaffolds": [],
        "profile_id": f"project-concierge:{project.id}",
        "created_at": now,
        "updated_at": now,
    }))
    _run(set_session_project_impl(
        SetSessionProjectArgs(session_id=concierge_session, project_id=project.id, project_name="Concierge Proj"),
        handle,
    ))

    digest = _run(project_status_digest_impl(ProjectStatusDigestArgs(project_id=project.id), handle))
    assert digest.running_sessions == 0
    assert digest.idle_sessions == 0
    assert digest.sessions == []


def test_digest_sample_rows_carry_their_column_kind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Board feature successor (Bravo 2026-11-24, optional): a sample row in a
    # custom column says which KIND of column it is in, beside its id, so a
    # reader never has to guess what "col_..." means.
    handle = _FakeHandle()
    _wire(tmp_path, monkeypatch)
    monkeypatch.setattr("lens.domains.projects.action_columns.emit_change", lambda *a, **k: None, raising=False)

    from lens.domains.projects.crud import create_project_impl
    from lens.domains.projects.action_columns import action_column_create_impl
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.domains.projects.concierge import project_status_digest_impl
    from lens.schemas import ActionColumnCreateArgs, ActionItemCreateArgs, CreateProjectArgs, ProjectStatusDigestArgs

    project = _run(create_project_impl(CreateProjectArgs(name="Kinds Project"), handle))
    columns = _run(action_column_create_impl(
        ActionColumnCreateArgs(project_scope=project.id, name="Review", kind="active"), handle))
    review = next(column.id for column in columns.columns if column.name == "Review")
    _run(action_item_create_impl(ActionItemCreateArgs(
        item=_make_action("Reviewing", project_id=project.id, status=review)), handle))
    _run(action_item_create_impl(ActionItemCreateArgs(
        item=_make_action("Queued", project_id=project.id, status="todo")), handle))

    digest = _run(project_status_digest_impl(ProjectStatusDigestArgs(project_id=project.id), handle))

    rows = {row["title"]: row for row in digest.actions}
    assert rows["Reviewing"]["status"] == review
    assert rows["Reviewing"]["kind"] == "active"
    assert rows["Queued"]["kind"] == "not_started"
    assert digest.in_progress_actions == 1


def test_catalog_and_project_summary_read_the_same_registered_turn(tmp_path, monkeypatch):
    from lens.domains.projects.concierge import _read_project_sessions
    from lens.domains.projects.crud import create_project_impl, set_session_project_impl
    from lens.domains.sessions import session_admin
    from lens.schemas import CreateProjectArgs, SetSessionProjectArgs

    sid = "working-session"
    running = {sid: "send:current"}
    root = _wire(tmp_path, monkeypatch, running=running)
    monkeypatch.setattr(session_admin, "SESSIONS_ROOT", root)
    handle = _FakeHandle()
    project = _run(create_project_impl(CreateProjectArgs(name="Lens"), handle))
    _write_session(root, sid)
    path = root / sid / "meta.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "chat_head": {"kind": "message", "role": "user"}}))
    _run(set_session_project_impl(SetSessionProjectArgs(session_id=sid, project_id=project.id), handle))

    def catalog():
        return session_admin.list_sessions(None).sessions[0]

    for row in [catalog(), _read_project_sessions(project.id)[0]]:
        assert (row.id, row.project_id, row.is_running, row.active_task_id) == (sid, project.id, True, "send:current")
    assert catalog().awaiting_assistant
    running.clear()
    assert (catalog().is_running, catalog().active_task_id) == (False, None)
