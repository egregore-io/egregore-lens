"""Tests for the Phase 5 backfill: project CRUD, resources, action items.

Roundtrip tests operate against a tmp_path SQLite db; no live runtime required.
"""
from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import pytest

from lens.runtime.command import _REGISTRY


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _wire_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the UI-cache DB and data home at tmp_path for the duration of the test."""
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.stores.scaffold_cache as sc_mod
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)

    import lens.appspace as appspace_mod
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")

    import lens.domains.projects._helpers as helpers_mod
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)

    monkeypatch.setattr(
        "lens.domains.projects.crud.install_frontend_log_handler",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.projects.crud.emit_change",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_items.install_frontend_log_handler",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_items.emit_change",
        lambda *a, **k: None,
    )


# ---------------------------------------------------------------------------
# 1. Registration: new wire names are present
# ---------------------------------------------------------------------------

def test_service_registers_crud_and_action_item_wire_names():
    from lens.domains.projects.service import ProjectsService
    ProjectsService()
    new_names = {
        "projects.list_projects",
        "projects.create_project",
        "projects.get_project",
        "projects.update_project",
        "projects.add_project_resource",
        "projects.update_project_resource",
        "projects.remove_project_resource",
        "projects.set_session_project",
        "projects.action_items_list",
        "projects.action_item_create",
        "projects.action_item_update",
        "projects.action_item_delete",
    }
    assert new_names <= set(_REGISTRY), (
        f"missing: {new_names - set(_REGISTRY)}"
    )


def test_total_projects_command_count():
    from lens.domains.projects.service import ProjectsService
    ProjectsService()
    count = len([k for k in _REGISTRY if k.startswith("projects.")])
    assert count >= 25


# ---------------------------------------------------------------------------
# 2. Project create → get → list roundtrip
# ---------------------------------------------------------------------------

def test_project_create_get_list_roundtrip(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)

    from lens.domains.projects.crud import (
        create_project_impl,
        get_project_impl,
        list_projects_impl,
    )
    from lens.schemas import CreateProjectArgs, GetProjectArgs

    handle = _FakeHandle()

    # create
    created = _run(create_project_impl(CreateProjectArgs(name="Test Project"), handle))
    assert created.name == "Test Project"
    assert created.id
    assert created.status == "active"

    # get
    detail = _run(get_project_impl(GetProjectArgs(project_id=created.id), handle))
    assert detail.project.id == created.id
    assert detail.project.name == "Test Project"
    assert isinstance(detail.resources, list)

    # list
    result = _run(list_projects_impl(handle))
    ids = [p.id for p in result.projects]
    assert created.id in ids


def test_project_create_rejects_empty_name(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    with pytest.raises(RuntimeError, match="cannot be empty"):
        _run(create_project_impl(CreateProjectArgs(name="   "), _FakeHandle()))


def test_project_update(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import create_project_impl, update_project_impl
    from lens.schemas import CreateProjectArgs, UpdateProjectArgs

    handle = _FakeHandle()
    created = _run(create_project_impl(CreateProjectArgs(name="Alpha"), handle))
    updated = _run(
        update_project_impl(
            UpdateProjectArgs(project_id=created.id, description="new desc"),
            handle,
        )
    )
    assert updated.description == "new desc"
    assert updated.id == created.id


def test_project_update_missing_project(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import update_project_impl
    from lens.schemas import UpdateProjectArgs

    with pytest.raises(RuntimeError, match="not found"):
        _run(
            update_project_impl(
                UpdateProjectArgs(project_id="doesnotexist123", name="X"),
                _FakeHandle(),
            )
        )


# ---------------------------------------------------------------------------
# 3. Project resources roundtrip
# ---------------------------------------------------------------------------

def test_add_update_remove_project_resource(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import (
        add_project_resource_impl,
        create_project_impl,
        remove_project_resource_impl,
        update_project_resource_impl,
    )
    from lens.schemas import (
        AddProjectResourceArgs,
        CreateProjectArgs,
        RemoveProjectResourceArgs,
        UpdateProjectResourceArgs,
    )

    handle = _FakeHandle()
    project = _run(create_project_impl(CreateProjectArgs(name="ResourceTest"), handle))

    # add
    detail = _run(
        add_project_resource_impl(
            AddProjectResourceArgs(
                project_id=project.id,
                kind="folder",
                label="My Folder",
                uri="file:///tmp/myfolder",
                path="/tmp/myfolder",
            ),
            handle,
        )
    )
    user_resources = [r for r in detail.resources if r.role != "internal"]
    assert len(user_resources) == 1
    resource_id = user_resources[0].id

    # update label
    detail2 = _run(
        update_project_resource_impl(
            UpdateProjectResourceArgs(resource_id=resource_id, label="Updated Folder"),
            handle,
        )
    )
    labels = {r.label for r in detail2.resources}
    assert "Updated Folder" in labels

    # remove
    detail3 = _run(
        remove_project_resource_impl(
            RemoveProjectResourceArgs(resource_id=resource_id),
            handle,
        )
    )
    remaining_user = [r for r in detail3.resources if r.id == resource_id]
    assert remaining_user == []


def test_set_session_project(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import create_project_impl, set_session_project_impl
    from lens.schemas import CreateProjectArgs, SetSessionProjectArgs

    handle = _FakeHandle()
    project = _run(create_project_impl(CreateProjectArgs(name="SessionProj"), handle))

    # create a fake session_id (32 hex chars)
    session_id = "a" * 32
    ok = _run(
        set_session_project_impl(
            SetSessionProjectArgs(
                session_id=session_id,
                project_id=project.id,
                project_name="SessionProj",
            ),
            handle,
        )
    )
    assert ok is True


# ---------------------------------------------------------------------------
# 4. Action items create → list → update → delete roundtrip
# ---------------------------------------------------------------------------

def _make_action_item(title: str = "Do the thing") -> Any:
    from lens.schemas import ActionItem
    now = int(time.time() * 1000)
    return ActionItem(
        id="",
        title=title,
        status="todo",
        priority="medium",
        createdAt=now,
        updatedAt=now,
    )


def test_action_item_create_list_update_delete(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.action_items import (
        action_item_create_impl,
        action_item_delete_impl,
        action_item_update_impl,
        action_items_list_impl,
    )
    from lens.schemas import ActionItemCreateArgs, ActionItemDeleteArgs, ActionItemUpdateArgs

    handle = _FakeHandle()

    # create
    created = _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_make_action_item("Write tests")),
            handle,
        )
    )
    assert created.title == "Write tests"
    assert created.id
    action_id = created.id

    # list — item appears
    listing = _run(action_items_list_impl(handle))
    ids = [i.id for i in listing.items]
    assert action_id in ids

    # update
    updated = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(id=action_id, patch={"status": "done"}),
            handle,
        )
    )
    assert updated.status == "done"
    assert updated.completedAt is not None

    # delete
    deleted = _run(
        action_item_delete_impl(
            ActionItemDeleteArgs(id=action_id),
            handle,
        )
    )
    assert deleted is True

    listing2 = _run(action_items_list_impl(handle))
    ids2 = [i.id for i in listing2.items]
    assert action_id not in ids2


def test_action_item_update_missing(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    with pytest.raises(RuntimeError, match="not found"):
        _run(
            action_item_update_impl(
                ActionItemUpdateArgs(id="nonexistent000000000000000000000", patch={}),
                _FakeHandle(),
            )
        )


def test_action_item_create_empty_id_gets_generated(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItemCreateArgs

    handle = _FakeHandle()
    item = _make_action_item("Auto ID test")
    result = _run(action_item_create_impl(ActionItemCreateArgs(item=item), handle))
    assert result.id  # must be non-empty
    assert len(result.id) == 32  # uuid4().hex


def test_action_items_list_multiple(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.action_items import (
        action_item_create_impl,
        action_items_list_impl,
    )
    from lens.schemas import ActionItemCreateArgs

    handle = _FakeHandle()
    for title in ("Task A", "Task B", "Task C"):
        _run(action_item_create_impl(ActionItemCreateArgs(item=_make_action_item(title)), handle))

    listing = _run(action_items_list_impl(handle))
    titles = {i.title for i in listing.items}
    assert {"Task A", "Task B", "Task C"} <= titles
