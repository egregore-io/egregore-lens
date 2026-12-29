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
        "lens.domains.projects.crud.emit_change",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_items.emit_change",
        lambda *a, **k: None,
        raising=False,  # action_items no longer imports emit_change (audit D9)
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
        "projects.add_project_runtime_link",
        "projects.remove_project_runtime_link",
        "projects.add_scoped_project_runtime_link",
        "projects.remove_scoped_project_runtime_link",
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


def test_list_projects_includes_appearance_only(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import (
        create_project_impl,
        list_projects_impl,
        update_project_impl,
    )
    from lens.schemas import CreateProjectArgs, UpdateProjectArgs

    handle = _FakeHandle()
    deco_project = _run(create_project_impl(CreateProjectArgs(name="DecoProj"), handle))
    plain_project = _run(create_project_impl(CreateProjectArgs(name="PlainProj"), handle))

    appearance = {
        "defaults": {"design": "deco", "accent": "Gold", "finish": "Glass"},
        "control": {"layout": "spotlight", "accent": "Inherit", "finish": "Inherit"},
    }
    _run(
        update_project_impl(
            UpdateProjectArgs(
                project_id=deco_project.id,
                metadata={"appearance": appearance, "secret_extra": "should-not-leak"},
            ),
            handle,
        )
    )

    listed = _run(list_projects_impl(handle))
    by_id = {p.id: p for p in listed.projects}
    assert by_id[deco_project.id].appearance == appearance
    assert by_id[plain_project.id].appearance is None
    assert "secret_extra" not in by_id[deco_project.id].model_dump()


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


# ---------------------------------------------------------------------------
# 5. Project runtime links: generic core storage, trusted and scoped paths
# ---------------------------------------------------------------------------

_GW = "http://127.0.0.1:8765"  # gateway-URL-shaped source; core stores it verbatim
_OWNER = {"provider_id": "lens.example", "integration_id": "threads"}
_OTHER_OWNER = {"provider_id": "lens.other", "integration_id": "threads"}
_LINK_ROW_SQL = """
SELECT id, project_id, kind, source, target_id, role, metadata_json,
       created_at, updated_at, provider_id, integration_id
FROM project_runtime_links
ORDER BY id
"""
_LEGACY_RUNTIME_LINKS_DDL = """
CREATE TABLE project_runtime_links (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'related',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
)
"""


class _Clock:
    def __init__(self, start: float = 1_000.0) -> None:
        self.now = start

    def time(self) -> float:
        return self.now


def _project(name: str) -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _link_args(project_id: str, **overrides: Any) -> dict[str, Any]:
    args: dict[str, Any] = {
        "project_id": project_id,
        "kind": "example.thread",
        "source": _GW,
        "target_id": "ops",
    }
    args.update(overrides)
    return args


def _add(project_id: str, **overrides: Any) -> Any:
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    body = AddProjectRuntimeLinkArgs(**_link_args(project_id, **overrides))
    return _run(add_project_runtime_link_impl(body, _FakeHandle()))


def _remove(project_id: str, link_id: str) -> Any:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    body = RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id)
    return _run(remove_project_runtime_link_impl(body, _FakeHandle()))


def _add_scoped(project_id: str, owner: dict[str, str] | None = None, **overrides: Any) -> Any:
    from lens.domains.projects.crud import add_scoped_project_runtime_link_impl
    from lens.schemas import AddScopedProjectRuntimeLinkArgs

    body = AddScopedProjectRuntimeLinkArgs(
        **_link_args(project_id, **overrides),
        owner=owner or _OWNER,
    )
    return _run(add_scoped_project_runtime_link_impl(body, _FakeHandle()))


def _remove_scoped(project_id: str, link_id: str, owner: dict[str, str] | None = None) -> Any:
    from lens.domains.projects.crud import remove_scoped_project_runtime_link_impl
    from lens.schemas import RemoveScopedProjectRuntimeLinkArgs

    body = RemoveScopedProjectRuntimeLinkArgs(
        project_id=project_id,
        link_id=link_id,
        owner=owner or _OWNER,
    )
    return _run(remove_scoped_project_runtime_link_impl(body, _FakeHandle()))


def _get(project_id: str) -> Any:
    from lens.domains.projects.crud import get_project_impl
    from lens.schemas import GetProjectArgs

    return _run(get_project_impl(GetProjectArgs(project_id=project_id), _FakeHandle()))


def _db(tmp_path: Path) -> Any:
    import sqlite3

    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


def _db_rows(tmp_path: Path) -> list[tuple[Any, ...]]:
    conn = _db(tmp_path)
    try:
        return conn.execute(_LINK_ROW_SQL).fetchall()
    finally:
        conn.close()


def _project_updated_at(tmp_path: Path, project_id: str) -> Any:
    conn = _db(tmp_path)
    try:
        return conn.execute(
            "SELECT updated_at FROM projects WHERE id = ?", (project_id,)
        ).fetchone()[0]
    finally:
        conn.close()


def _seed_legacy_links(tmp_path: Path, project_id: str) -> None:
    """Rewrite project_runtime_links into the OLD shape with legacy rows."""
    conn = _db(tmp_path)
    try:
        conn.execute("DROP TABLE project_runtime_links")
        conn.execute(_LEGACY_RUNTIME_LINKS_DDL)
        conn.executemany(
            "INSERT INTO project_runtime_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("legacy-a", project_id, "nexus-thread", "ops", "related", "{}", 1.0, 2.0),
                (
                    "legacy-b",
                    project_id,
                    "nexus-thread",
                    "ops",
                    "related",
                    '{"nested":{"deep":[1,2]}}',
                    3.0,
                    4.0,
                ),
            ],
        )
        conn.commit()
    finally:
        conn.close()


def _link_by_id(detail: Any, link_id: str) -> Any:
    return next(link for link in detail.runtime_links if link.id == link_id)


def test_add_runtime_link_appears_in_get_project(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Links")

    detail = _add(project.id)

    assert [
        (l.kind, l.source, l.target_id, l.role, l.metadata, l.provider_id, l.integration_id)
        for l in detail.runtime_links
    ] == [("example.thread", _GW, "ops", "related", {}, None, None)]
    link = detail.runtime_links[0]
    assert len(link.id) == 32
    assert link.project_id == project.id
    assert _get(project.id).runtime_links == detail.runtime_links


def test_runtime_link_values_are_stored_verbatim(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Verbatim")
    sources = [
        "http://localhost:8765",
        "http://127.0.0.1:8765",
        "http://127.0.0.1:8766",
        "HTTP://Example.COM:443/Path/",
        " padded source ",
    ]

    for source in sources:
        detail = _add(project.id, source=source, target_id="#Ops ")

    assert sorted(l.source for l in detail.runtime_links) == sorted(sources)
    assert {l.target_id for l in detail.runtime_links} == {"#Ops "}


def test_runtime_links_are_isolated_per_project(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    alpha = _project("Alpha")
    beta = _project("Beta")
    link_id = _add(alpha.id).runtime_links[0].id

    assert _get(beta.id).runtime_links == []
    with pytest.raises(RuntimeError, match=f"project runtime link not found: {link_id}"):
        _remove(beta.id, link_id)
    assert [l.id for l in _get(alpha.id).runtime_links] == [link_id]


def test_trusted_remove_is_scoped_and_reports_not_found(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Removal")
    link_id = _add(project.id).runtime_links[0].id

    detail = _remove(project.id, link_id)
    assert detail.runtime_links == []
    assert _db_rows(tmp_path) == []

    with pytest.raises(RuntimeError, match=f"project runtime link not found: {link_id}"):
        _remove(project.id, link_id)
    with pytest.raises(RuntimeError, match="project runtime link not found: 0+$"):
        _remove(project.id, "0" * 32)
    with pytest.raises(RuntimeError, match="link_id cannot be empty"):
        _remove(project.id, "   ")
    with pytest.raises(RuntimeError, match="project not found"):
        _remove("doesnotexist123", link_id)


def test_duplicate_add_keeps_id_and_created_at_and_replaces_only_supplied_fields(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Duplicates")
    import lens.domains.projects.crud as crud_mod

    clock = _Clock()
    monkeypatch.setattr(crud_mod, "time", clock)

    first = _add(project.id, role="primary", metadata={"a": 1}).runtime_links[0]

    clock.now += 5
    omitted = _add(project.id).runtime_links
    assert len(omitted) == 1
    assert omitted[0].id == first.id
    assert omitted[0].created_at == first.created_at
    assert omitted[0].updated_at == first.updated_at + 5000
    assert (omitted[0].role, omitted[0].metadata) == ("primary", {"a": 1})

    clock.now += 5
    replaced = _add(project.id, role="secondary", metadata={"b": True}).runtime_links
    assert [(l.id, l.created_at, l.role, l.metadata) for l in replaced] == [
        (first.id, first.created_at, "secondary", {"b": True})
    ]

    clock.now += 5
    emptied = _add(project.id, metadata={}).runtime_links
    assert [(l.id, l.role, l.metadata) for l in emptied] == [(first.id, "secondary", {})]
    assert len(_db_rows(tmp_path)) == 1


def test_concurrent_duplicate_adds_leave_one_row(tmp_path, monkeypatch):
    import threading

    _wire_db(tmp_path, monkeypatch)
    project = _project("Concurrent")
    workers = 8
    barrier = threading.Barrier(workers)
    link_ids: list[str] = []
    errors: list[BaseException] = []

    def add_once() -> None:
        try:
            barrier.wait(timeout=10)
            detail = _add(project.id)
            link_ids.extend(l.id for l in detail.runtime_links)
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=add_once) for _ in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    rows = _db_rows(tmp_path)
    assert len(rows) == 1
    assert set(link_ids) == {rows[0][0]}


def test_same_target_under_two_sources_is_two_links(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Two sources")

    _add(project.id, source="http://gw-a:1")
    detail = _add(project.id, source="http://gw-b:1")

    assert sorted((l.source, l.target_id) for l in detail.runtime_links) == [
        ("http://gw-a:1", "ops"),
        ("http://gw-b:1", "ops"),
    ]
    assert len({l.id for l in detail.runtime_links}) == 2


def test_new_source_does_not_retarget_existing_link(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Retarget")
    original = _add(project.id, source="http://gw-a:1").runtime_links[0]

    detail = _add(project.id, source="http://gw-b:1")

    kept = _link_by_id(detail, original.id)
    assert (kept.source, kept.target_id, kept.created_at) == (
        "http://gw-a:1",
        "ops",
        original.created_at,
    )
    assert len(detail.runtime_links) == 2


_LOCATOR_REJECTIONS = [
    ("", "cannot be empty"),
    ("   ", "cannot be empty"),
    ("s" * 513, "exceeds 512 characters"),
    ("\U0001F642" * 513, "exceeds 512 characters"),
    ("gw\x00", "contains control characters"),
    ("gw\nx", "contains control characters"),
    ("\x7fgw", "contains control characters"),
    ("gw\x85", "contains control characters"),
    ("gw\x1f", "contains control characters"),
]

_REJECTIONS = (
    [({"kind": value}, "invalid runtime link kind") for value in (
        "", "Nexus-Thread", "-lead", ".lead", "has space", "a/b", "a" * 65, "ü",
    )]
    + [({"source": value}, f"runtime link source {msg}") for value, msg in _LOCATOR_REJECTIONS]
    + [({"target_id": value}, f"runtime link target_id {msg}") for value, msg in _LOCATOR_REJECTIONS]
    + [({"role": value}, "invalid runtime link role") for value in (
        "", "Primary", "a" * 65, "with space",
    )]
    + [
        ({"metadata": {"nested": {"a": 1}}}, "runtime link metadata values must be primitive"),
        ({"metadata": {"list": [1]}}, "runtime link metadata values must be primitive"),
        ({"metadata": {f"k{i}": i for i in range(33)}}, "runtime link metadata exceeds 32 keys"),
        ({"metadata": {"k" * 65: 1}}, "runtime link metadata keys must be"),
        ({"metadata": {"": 1}}, "runtime link metadata keys must be"),
        ({"metadata": {"bad\nkey": 1}}, "runtime link metadata keys must be"),
        ({"metadata": {"k": "x" * 4089}}, "runtime link metadata exceeds 4096 bytes"),
        ({"metadata": {"nan": float("nan")}}, "runtime link metadata numbers must be finite"),
        ({"metadata": {"inf": float("inf")}}, "runtime link metadata numbers must be finite"),
        ({"metadata": {"provider_id": "lens.x"}}, "runtime link metadata cannot carry owner fields"),
        ({"metadata": {"integration_id": "x"}}, "runtime link metadata cannot carry owner fields"),
        ({"metadata": {"providerId": "x"}}, "runtime link metadata cannot carry owner fields"),
        ({"metadata": {"integrationId": "x"}}, "runtime link metadata cannot carry owner fields"),
    ]
)


@pytest.mark.parametrize(("overrides", "message"), _REJECTIONS)
def test_add_runtime_link_rejects_out_of_bounds_input(tmp_path, monkeypatch, overrides, message):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Bounds")

    with pytest.raises(RuntimeError, match=message):
        _add(project.id, **overrides)
    with pytest.raises(RuntimeError, match=message):
        _add_scoped(project.id, **overrides)
    assert _db_rows(tmp_path) == []


def test_add_runtime_link_accepts_boundary_values(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Edges")
    wide_metadata = {f"{i:02d}" + "k" * 62: True for i in range(32)}
    exact_metadata = {"k": "x" * 4088}  # {"k":"..."} encodes to exactly 4096 bytes
    mixed_metadata = {"s": "v", "i": 3, "f": 1.5, "b": False, "n": None}

    _add(project.id, kind="a" * 64, target_id="t1")
    _add(project.id, kind="0", target_id="t2")
    _add(project.id, source="s" * 512, target_id="t3")
    _add(project.id, source="\U0001F642" * 512, target_id="t4")
    _add(project.id, target_id="t" * 512)
    _add(project.id, role="a" * 64, target_id="t5")
    _add(project.id, metadata=wide_metadata, target_id="t6")
    _add(project.id, metadata=exact_metadata, target_id="t7")
    detail = _add(project.id, metadata=mixed_metadata, target_id="t8")

    by_target = {l.target_id: l for l in detail.runtime_links}
    assert by_target["t1"].kind == "a" * 64
    assert by_target["t4"].source == "\U0001F642" * 512
    assert "t" * 512 in by_target
    assert by_target["t5"].role == "a" * 64
    assert by_target["t6"].metadata == wide_metadata
    assert by_target["t7"].metadata == exact_metadata
    assert by_target["t8"].metadata == mixed_metadata


def test_add_runtime_link_requires_source(tmp_path, monkeypatch):
    from pydantic import ValidationError

    from lens.schemas import AddProjectRuntimeLinkArgs, AddScopedProjectRuntimeLinkArgs

    with pytest.raises(ValidationError):
        AddProjectRuntimeLinkArgs(project_id="p1", kind="k", target_id="t")
    with pytest.raises(ValidationError):
        AddScopedProjectRuntimeLinkArgs(project_id="p1", kind="k", target_id="t", owner=_OWNER)
    with pytest.raises(ValidationError):
        AddScopedProjectRuntimeLinkArgs(project_id="p1", kind="k", source="s", target_id="t")


def test_add_runtime_link_rejects_unknown_or_invalid_project(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)

    with pytest.raises(RuntimeError, match="project not found: doesnotexist123"):
        _add("doesnotexist123")
    with pytest.raises(RuntimeError, match="project not found: doesnotexist123"):
        _add_scoped("doesnotexist123")
    with pytest.raises(RuntimeError, match="invalid project id"):
        _add("bad id!")
    assert _db_rows(tmp_path) == []


def test_runtime_link_persists_across_store_reopen(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Persist")
    link = _add(project.id, metadata={"k": "v"}).runtime_links[0]

    from lens.stores.scaffold_cache import _connect_ui_cache_db

    _connect_ui_cache_db().close()  # re-runs store initialisation
    assert _get(project.id).runtime_links == [link]
    assert [row[0] for row in _db_rows(tmp_path)] == [link.id]


def test_projects_changed_emitted_only_after_commit(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Signals")
    events: list[tuple[str, dict[str, Any], list[str]]] = []

    def record(_handle: Any, name: str, payload: dict[str, Any]) -> None:
        # A separate connection only sees committed rows.
        events.append((name, payload, [row[0] for row in _db_rows(tmp_path)]))

    monkeypatch.setattr("lens.domains.projects.crud.emit_change", record)

    link_id = _add(project.id).runtime_links[0].id
    assert events[-1] == (
        "projects_changed",
        {"id": project.id, "runtime_link_added": link_id},
        [link_id],
    )

    _remove(project.id, link_id)
    assert events[-1] == (
        "projects_changed",
        {"id": project.id, "runtime_link_removed": link_id},
        [],
    )

    receipt = _add_scoped(project.id)
    assert events[-1] == (
        "projects_changed",
        {"id": project.id, "runtime_link_added": receipt.id},
        [receipt.id],
    )

    _remove_scoped(project.id, receipt.id)
    assert events[-1] == (
        "projects_changed",
        {"id": project.id, "runtime_link_removed": receipt.id},
        [],
    )

    emitted = len(events)
    with pytest.raises(RuntimeError):
        _add(project.id, kind="Bad Kind")
    with pytest.raises(RuntimeError):
        _remove(project.id, link_id)
    assert len(events) == emitted


def test_legacy_rows_serialise_with_null_source_and_owner(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Legacy")
    _seed_legacy_links(tmp_path, project.id)

    detail = _get(project.id)  # opens the store, which migrates it

    legacy = sorted(detail.runtime_links, key=lambda l: l.id)
    assert [
        (l.id, l.kind, l.source, l.target_id, l.provider_id, l.integration_id, l.metadata)
        for l in legacy
    ] == [
        ("legacy-a", "nexus-thread", None, "ops", None, None, {}),
        ("legacy-b", "nexus-thread", None, "ops", None, None, {"nested": {"deep": [1, 2]}}),
    ]

    # A scoped identity with the same (project, kind, target) is a new link.
    detail = _add(project.id, kind="nexus-thread", source=_GW, target_id="ops")
    assert len(detail.runtime_links) == 3
    raw = {row[0]: row for row in _db_rows(tmp_path)}
    assert raw["legacy-b"][6] == '{"nested":{"deep":[1,2]}}'

    # Legacy rows are not removable through a scoped owner, but are through Projects.
    with pytest.raises(RuntimeError, match="project runtime link not found: legacy-a"):
        _remove_scoped(project.id, "legacy-a")
    detail = _remove(project.id, "legacy-a")
    assert sorted(l.id for l in detail.runtime_links if l.source is None) == ["legacy-b"]


def test_scoped_add_stamps_owner_and_returns_bounded_receipt(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Scoped")

    receipt = _add_scoped(project.id, role="primary", metadata={"x": 1})

    assert set(receipt.model_dump()) == {
        "id", "kind", "source", "targetId", "role", "createdAt", "updatedAt",
    }
    assert (receipt.kind, receipt.source, receipt.targetId, receipt.role) == (
        "example.thread",
        _GW,
        "ops",
        "primary",
    )
    assert receipt.createdAt == receipt.updatedAt
    link = _link_by_id(_get(project.id), receipt.id)
    assert (link.provider_id, link.integration_id, link.metadata) == (
        "lens.example",
        "threads",
        {"x": 1},
    )


def test_scoped_same_owner_duplicate_follows_duplicate_rule(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Scoped duplicate")
    import lens.domains.projects.crud as crud_mod

    clock = _Clock()
    monkeypatch.setattr(crud_mod, "time", clock)

    first = _add_scoped(project.id, role="primary", metadata={"x": 1})
    clock.now += 7
    again = _add_scoped(project.id)

    assert (again.id, again.createdAt, again.role) == (first.id, first.createdAt, "primary")
    assert again.updatedAt == first.updatedAt + 7000
    assert _link_by_id(_get(project.id), first.id).metadata == {"x": 1}

    clock.now += 7
    replaced = _add_scoped(project.id, role="secondary", metadata={"y": 2})
    assert (replaced.id, replaced.role) == (first.id, "secondary")
    link = _link_by_id(_get(project.id), first.id)
    assert (link.metadata, link.provider_id, link.integration_id) == (
        {"y": 2},
        "lens.example",
        "threads",
    )
    assert len(_db_rows(tmp_path)) == 1


@pytest.mark.parametrize("existing", ["other-owner", "unstamped"])
def test_scoped_add_refuses_rows_it_does_not_own_without_writing(tmp_path, monkeypatch, existing):
    from lens.domains.projects.crud import ProjectRuntimeLinkConflictError

    _wire_db(tmp_path, monkeypatch)
    project = _project("Conflict")
    if existing == "other-owner":
        _add_scoped(project.id, owner=_OTHER_OWNER, metadata={"theirs": True})
    else:
        _add(project.id, metadata={"theirs": True})
    rows_before = _db_rows(tmp_path)
    project_updated_before = _project_updated_at(tmp_path, project.id)
    events: list[Any] = []
    monkeypatch.setattr(
        "lens.domains.projects.crud.emit_change",
        lambda *args, **kwargs: events.append(args),
    )

    with pytest.raises(ProjectRuntimeLinkConflictError) as raised:
        _add_scoped(project.id, role="primary", metadata={"mine": True})

    assert raised.value.code == "runtime_link_owner_conflict"
    assert isinstance(raised.value, RuntimeError)
    assert "lens.other" not in str(raised.value)
    assert _db_rows(tmp_path) == rows_before
    assert _project_updated_at(tmp_path, project.id) == project_updated_before
    assert events == []


def test_scoped_remove_not_found_cases_are_indistinguishable(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    alpha = _project("Alpha scoped")
    beta = _project("Beta scoped")
    mine = _add_scoped(alpha.id, target_id="mine")
    theirs = _add_scoped(alpha.id, owner=_OTHER_OWNER, target_id="theirs")
    unstamped = _add(alpha.id, target_id="unstamped").runtime_links[0]
    conn = _db(tmp_path)
    try:
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, target_id, created_at, updated_at)"
            " VALUES ('legacy-x', ?, 'nexus-thread', 'ops', 1, 1)",
            (alpha.id,),
        )
        conn.commit()
    finally:
        conn.close()
    rows_before = _db_rows(tmp_path)

    attempts = {
        "wrong project": (beta.id, mine.id),
        "unknown project": ("nosuchproject1", mine.id),
        "wrong owner": (alpha.id, theirs.id),
        "unstamped": (alpha.id, unstamped.id),
        "legacy": (alpha.id, "legacy-x"),
        "unknown id": (alpha.id, "0" * 32),
    }
    outcomes = set()
    for project_id, link_id in attempts.values():
        with pytest.raises(RuntimeError) as raised:
            _remove_scoped(project_id, link_id)
        outcomes.add((type(raised.value), str(raised.value).replace(link_id, "<id>")))

    assert outcomes == {(RuntimeError, "project runtime link not found: <id>")}
    assert _db_rows(tmp_path) == rows_before

    receipt = _remove_scoped(alpha.id, mine.id)
    assert (receipt.id, receipt.targetId) == (mine.id, "mine")
    assert mine.id not in {row[0] for row in _db_rows(tmp_path)}


def test_trusted_remove_can_remove_stamped_row(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Trusted remove")
    receipt = _add_scoped(project.id, owner=_OTHER_OWNER)

    detail = _remove(project.id, receipt.id)

    assert detail.runtime_links == []
    assert _db_rows(tmp_path) == []


def test_owner_fields_cannot_be_injected_through_the_trusted_path(tmp_path, monkeypatch):
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    _wire_db(tmp_path, monkeypatch)
    project = _project("Injection")

    body = AddProjectRuntimeLinkArgs(
        **_link_args(project.id),
        provider_id="lens.example",
        integration_id="threads",
        owner=_OWNER,
    )
    detail = _run(add_project_runtime_link_impl(body, _FakeHandle()))
    link = detail.runtime_links[0]
    assert (link.provider_id, link.integration_id) == (None, None)
    assert [row[9:] for row in _db_rows(tmp_path)] == [(None, None)]

    # The unstamped row cannot be claimed by a provider afterwards.
    from lens.domains.projects.crud import ProjectRuntimeLinkConflictError

    with pytest.raises(ProjectRuntimeLinkConflictError):
        _add_scoped(project.id)


def test_trusted_duplicate_add_never_changes_an_owner_stamp(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Stamp kept")
    receipt = _add_scoped(project.id, role="primary")

    detail = _add(project.id, role="secondary")

    link = _link_by_id(detail, receipt.id)
    assert (link.role, link.provider_id, link.integration_id) == (
        "secondary",
        "lens.example",
        "threads",
    )
    assert len(detail.runtime_links) == 1


@pytest.mark.parametrize(
    ("owner", "message"),
    [
        ({"provider_id": "", "integration_id": "threads"}, "invalid runtime link owner provider_id"),
        ({"provider_id": "Lens.Example", "integration_id": "threads"}, "invalid runtime link owner provider_id"),
        ({"provider_id": "p" * 65, "integration_id": "threads"}, "invalid runtime link owner provider_id"),
        ({"provider_id": "lens.example", "integration_id": ""}, "invalid runtime link owner integration_id"),
        ({"provider_id": "lens.example", "integration_id": "has space"}, "invalid runtime link owner integration_id"),
    ],
)
def test_scoped_paths_validate_owner(tmp_path, monkeypatch, owner, message):
    _wire_db(tmp_path, monkeypatch)
    project = _project("Owner bounds")
    receipt = _add_scoped(project.id)

    with pytest.raises(RuntimeError, match=message):
        _add_scoped(project.id, owner=owner, target_id="other")
    with pytest.raises(RuntimeError, match=message):
        _remove_scoped(project.id, receipt.id, owner=owner)
    assert len(_db_rows(tmp_path)) == 1


@pytest.mark.parametrize("intervening", [("active", "archived"), ("paused",)])
def test_old_archive_receipt_cannot_overwrite_a_newer_project_status(tmp_path, monkeypatch, intervening):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects import crud
    from lens.schemas import CreateProjectArgs, UpdateProjectArgs
    handle = _FakeHandle()
    project = _run(crud.create_project_impl(CreateProjectArgs(name="Alpha"), handle))

    def update(**patch):
        return _run(crud.update_project_impl(UpdateProjectArgs(project_id=project.id, **patch), handle))

    # Every write can occur in the same millisecond.
    monkeypatch.setattr(crud.time, "time", lambda: 1_850_000_000.0)
    archive = update(status="archived", expected_status_revision=0)
    for status in intervening:
        update(status=status)
    with pytest.raises(RuntimeError, match="status changed"):
        update(status="active", expected_status_revision=archive.status_revision)
    persisted = _run(crud.list_projects_impl(handle)).projects[0]
    assert persisted.status == intervening[-1]
    assert persisted.status_revision == archive.status_revision + len(intervening)


def test_project_status_receipt_survives_an_unrelated_edit_and_is_single_use(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects import crud
    from lens.schemas import CreateProjectArgs, UpdateProjectArgs
    handle = _FakeHandle()
    project = _run(crud.create_project_impl(CreateProjectArgs(name="Alpha"), handle))
    def update(**patch):
        return _run(crud.update_project_impl(UpdateProjectArgs(project_id=project.id, **patch), handle))
    receipt = update(status="archived", expected_status_revision=0)
    update(description="updated from another view")
    restored = update(status="active", expected_status_revision=receipt.status_revision)
    assert restored.description == "updated from another view"
    assert restored.status_revision == receipt.status_revision + 1
    with pytest.raises(RuntimeError, match="status changed"):
        update(status="active", expected_status_revision=receipt.status_revision)


def test_project_setup_creation_rejects_duplicate_normalized_names(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import create_project_impl, list_projects_impl
    from lens.schemas import CreateProjectArgs

    handle = _FakeHandle()
    first = _run(create_project_impl(CreateProjectArgs(
        name="Étoile du Nord", purpose="  Find north  ", cover="Relay",
        icon="star", color="blue",
    ), handle))
    assert first.purpose == "Find north"
    assert first.metadata == {"cover": "Relay"}
    assert (first.icon, first.color) == ("star", "blue")
    with pytest.raises(RuntimeError, match="already exists"):
        _run(create_project_impl(CreateProjectArgs(name="  ÉTOILE   DU nORd "), handle))
    result = _run(list_projects_impl(handle))
    assert [project.id for project in result.projects] == [first.id]


def test_project_setup_is_shallow_and_does_not_launch_or_link(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.service import ProjectsService
    from lens.domains.projects.crud import list_projects_impl

    service = ProjectsService()
    assert "projects.discover_project_setup" in _REGISTRY
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", str(tmp_path))
    tools = tmp_path / "codex"
    ran = tmp_path / "unexpected"
    tools.write_text(f"#!/bin/sh\necho called > '{ran}'\n")
    tools.chmod(0o755)
    projects = tmp_path / "Projects"
    (projects / "Overview" / "Nested").mkdir(parents=True)
    (projects / ".private").mkdir()
    (projects / "symlink").symlink_to(tmp_path, target_is_directory=True)
    (projects / "note.md").touch()
    handle = _FakeHandle()
    result = _run(service.discover_project_setup(handle))
    assert result.harnesses == ["codex"]
    assert result.folders == [str(projects / "Overview")]
    assert not ran.exists()
    assert not _run(list_projects_impl(handle)).projects

def test_project_theme_save_cannot_overwrite_concurrent_cover_change(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.projects.crud import create_project_impl, update_project_impl
    from lens.schemas import CreateProjectArgs, UpdateProjectArgs

    handle = _FakeHandle()
    project = _run(create_project_impl(CreateProjectArgs(name="Atlas"), handle))

    def save(view, **values):
        return _run(update_project_impl(UpdateProjectArgs(
            project_id=project.id,
            metadata={**view.metadata, **values},
            expected_metadata=view.metadata,
        ), handle))

    initial = save(project, cover="Relay")
    other_window = save(initial, cover="Forest")
    with pytest.raises(RuntimeError, match="project settings changed"):
        save(initial, appearance={"layout": "library"})
    saved = save(other_window, appearance={"layout": "library"})
    assert saved.metadata["cover"] == "Forest"


def test_search_access_tracks_team_ticket_owner_and_current_reviewer(tmp_path, monkeypatch):
    _wire_db(tmp_path, monkeypatch)
    from lens.domains.board import store
    from lens.domains.projects.crud import add_project_runtime_link_impl, create_project_impl
    from lens.domains.projects.search_access import readable_project_ids
    from lens.schemas import AddProjectRuntimeLinkArgs, CreateProjectArgs

    handle = _FakeHandle()
    team, work, other = [
        _run(create_project_impl(CreateProjectArgs(name=title), handle)).id
        for title in ("Team", "Work", "Other")
    ]
    gateway = "bridge://local"
    member = "agt_member"
    reviewer = "agt_reviewer"
    for project_id, source in ((team, gateway), (other, "http://127.0.0.1:4100")):
        _run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
            project_id=project_id, source=source, kind="nexus-agent", target_id=member,
        ), handle))
    ticket = store.create_item(title="Update project guide", project_id=work, owner=member)
    store.start_review_round(item_id=ticket["id"], reviewer_id=reviewer)
    store.create_item(title="General reminder", project_id=other, owner=member,
                      metadata={"workShape": "general"})

    origin = "http://127.0.0.1:4200"
    _run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=other, source=origin, kind="nexus-agent", target_id=member,
    ), handle))
    roster = {"members": [{"agentId": member}], "localGatewayOrigin": origin}

    async def members(method, args, app):
        if method != "nexus.members" or args != {"expectedGatewayUrl": "bridge://local"}:
            raise ValueError("wrong source")
        if not roster:
            raise RuntimeError("offline")
        return roster

    monkeypatch.setattr("lens.runtime.command.dispatch", members)

    def visible(kind, actor):
        return _run(readable_project_ids(kind, actor, handle))

    assert visible("user", "operator") == {team, work, other}
    assert visible("agent", member) == {team, work, other}
    roster["members"][0]["remote"] = True
    assert visible("agent", member) == {work}
    roster.clear()
    assert visible("agent", member) == {work}
    assert visible("agent", reviewer) == {work}
    for kind in ("script", "foreign", "unknown"):
        assert not visible(kind, member)

    store.start_review_round(item_id=ticket["id"], reviewer_id="agt_peer")
    assert not visible("agent", reviewer)
    assert visible("agent", "agt_peer") == {work}
