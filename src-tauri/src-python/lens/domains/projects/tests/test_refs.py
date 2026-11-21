"""Display aliases for tasks (``T-12``) and tracks (``TR-3``).

Aliases come from dedicated per-kind counters, are allocated inside the
insert's write transaction, survive every later write, are never recycled
after a delete, and resolve back to their record through one bounded lookup.
The immutable primary ``id`` is unchanged by all of this.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens.runtime.command import _REGISTRY


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    for module in ("crud", "action_items", "action_tracks"):
        monkeypatch.setattr(f"lens.domains.projects.{module}.emit_change", lambda *a, **k: None)
    return db_path


def _db(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path)


def _project(name: str = "Project") -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _task(title: str = "Task", item_id: str = "", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(id=item_id, title=title, createdAt=now, updatedAt=now, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _update(task_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=task_id, patch=patch), _FakeHandle()))


def _delete_task(task_id: str, **flags: Any) -> Any:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=task_id, **flags), _FakeHandle()))


def _tasks() -> dict[str, Any]:
    from lens.domains.projects.action_items import action_items_list_impl

    return {item.id: item for item in _run(action_items_list_impl(_FakeHandle())).items}


def _track(project_id: str, name: str = "Track") -> Any:
    from lens.domains.projects.action_tracks import action_track_create_impl
    from lens.schemas import ActionTrackCreateArgs

    return _run(action_track_create_impl(ActionTrackCreateArgs(project_id=project_id, name=name), _FakeHandle()))


def _tracks(project_id: str) -> list[Any]:
    from lens.domains.projects.action_tracks import action_tracks_list_impl
    from lens.schemas import ActionTracksListArgs

    return _run(action_tracks_list_impl(ActionTracksListArgs(project_id=project_id), _FakeHandle())).tracks


def _delete_track(track_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_delete_impl
    from lens.schemas import ActionTrackDeleteArgs

    return _run(action_track_delete_impl(ActionTrackDeleteArgs(id=track_id), _FakeHandle()))


def _lookup(ref: str) -> Any:
    from lens.domains.projects.refs import ref_lookup_impl
    from lens.schemas import RefLookupArgs

    return _run(ref_lookup_impl(RefLookupArgs(ref=ref), _FakeHandle()))


def _race(workers: int, target: Any) -> list[BaseException]:
    barrier = threading.Barrier(workers)
    errors: list[BaseException] = []

    def run(index: int) -> None:
        try:
            barrier.wait(timeout=10)
            target(index)
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    return errors


# ---------------------------------------------------------------------------
# Allocation and read shapes
# ---------------------------------------------------------------------------

def test_every_task_and_track_carries_its_alias(store):
    project = _project()
    track = _track(project.id)
    task = _task("Ship", egregoreProjectId=project.id, trackId=track.id)

    assert (task.ref, track.ref) == ("T-1", "TR-1")
    assert len(task.id) == 32 and task.id != task.ref
    assert _tasks()[task.id].ref == "T-1"
    assert _tracks(project.id)[0].ref == "TR-1"
    assert _task("Second").ref == "T-2"


def test_references_never_change_on_later_writes(store):
    project, other = _project("A"), _project("B")
    track = _track(project.id)
    task = _task("Mover", egregoreProjectId=project.id, trackId=track.id)

    patch = {**task.model_dump(), "ref": "T-999", "title": "Edited"}
    edited = _update(task.id, patch)
    moved = _update(task.id, {"egregoreProjectId": other.id})
    replaced = _task("Same id, new body", item_id=task.id)

    assert edited.ref == moved.ref == replaced.ref == "T-1"
    conn = _db(store)
    try:
        (item_json,) = conn.execute("SELECT item_json FROM action_items").fetchone()
    finally:
        conn.close()
    assert "ref" not in json.loads(item_json), "the alias lives in its column only"


def test_a_given_reference_is_ignored_on_create(store):
    first = _task("A", ref="T-50")
    assert first.ref == "T-1"


def test_references_are_never_reused_after_delete(store):
    project = _project()
    t1, t2 = _task("one"), _task("two")
    _delete_task(t2.id)
    assert _task("three").ref == "T-3"
    _delete_task(t1.id)
    assert _task("four").ref == "T-4"

    tr1 = _track(project.id)
    _delete_track(tr1.id)
    assert _track(project.id).ref == "TR-2"


def test_concurrent_creates_get_unique_references(store):
    project = _project()
    assert _race(8, lambda i: _task(f"t{i}")) == []
    assert sorted(int(t.ref[2:]) for t in _tasks().values()) == list(range(1, 9))
    assert _race(6, lambda i: _track(project.id, f"tr{i}")) == []
    assert sorted(int(t.ref[3:]) for t in _tracks(project.id)) == list(range(1, 7))


# ---------------------------------------------------------------------------
# Lookup
# ---------------------------------------------------------------------------

def test_lookup_resolves_tasks_and_tracks(store):
    project = _project()
    track = _track(project.id, "Daemon")
    task = _task("Ship", egregoreProjectId=project.id, trackId=track.id)

    found_task = _lookup("T-1")
    assert (found_task.kind, found_task.ref, found_task.task.id, found_task.task.ref) == ("task", "T-1", task.id, "T-1")
    assert found_task.track is None

    found_track = _lookup("TR-1")
    assert (found_track.kind, found_track.track.id, found_track.track.name) == ("track", track.id, "Daemon")
    assert found_track.task is None


@pytest.mark.parametrize("ref", ["T-2", "TR-9", "T-123456"])
def test_lookup_reports_not_found(store, ref):
    _task()
    with pytest.raises(RuntimeError, match=f"reference not found: {ref}"):
        _lookup(ref)


def test_lookup_does_not_find_deleted_records(store):
    project = _project()
    task, track = _task(), _track(project.id)
    _delete_task(task.id)
    _delete_track(track.id)
    for ref in ("T-1", "TR-1"):
        with pytest.raises(RuntimeError, match="not found"):
            _lookup(ref)


@pytest.mark.parametrize(
    "ref",
    ["", "t-1", "T-0", "T-01", "T1", "TR-1/1", "T-1#1", " T-1", "T-1 ", "TRX-1",
     "T-" + "9" * 17, "X" * 65, "T-1\n"],
)
def test_lookup_refuses_malformed_references(store, ref):
    with pytest.raises(RuntimeError, match="invalid reference"):
        _lookup(ref)


def test_lookup_is_registered() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert "projects.ref_lookup" in _REGISTRY
