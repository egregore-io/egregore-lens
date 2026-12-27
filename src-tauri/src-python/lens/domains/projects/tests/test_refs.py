"""Display aliases for tasks (``T-12``), tracks (``TR-3``) and decisions (``D-4``).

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
        monkeypatch.setattr(f"lens.domains.projects.{module}.emit_change", lambda *a, **k: None, raising=False)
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


@pytest.fixture
def decisions(store: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)
    return store


def _decision(title: str = "Decide", **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_create_impl
    from lens.schemas import ActionDecisionCreateArgs

    return _run(action_decision_create_impl(ActionDecisionCreateArgs(title=title, **fields), _FakeHandle()))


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
    # A create with an existing id is refused (C37): it never replaces the row or its alias.
    with pytest.raises(RuntimeError, match="already exists"):
        _task("Same id, new body", item_id=task.id)
    replaced = _tasks()[task.id]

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
     "T-" + "9" * 17, "X" * 65, "T-1\n",
     "d-1", "D-0", "D-01", "D1", "D-1#1", "DR-1", " D-1", "D-1 ", "D-" + "9" * 17],
)
def test_lookup_refuses_malformed_references(store, ref):
    with pytest.raises(RuntimeError, match="invalid reference"):
        _lookup(ref)


def test_lookup_is_registered() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert "projects.ref_lookup" in _REGISTRY


# ---------------------------------------------------------------------------
# Decisions: D-<n> from their own counter
# ---------------------------------------------------------------------------

def test_lookup_resolves_decisions(decisions):
    project = _project()
    _task("A task first")
    decision = _decision(project_id=project.id, options=[{"label": "Yes"}], recommended_key="a")

    found = _lookup("D-1")
    assert (found.kind, found.ref) == ("decision", "D-1")
    assert found.decision == decision
    assert (found.decision.id, found.decision.ref, found.decision.project_id) == (decision.id, "D-1", project.id)
    assert (found.task, found.track, found.thread, found.comment) == (None, None, None, None)
    # The task alias space is separate: T-1 is still the task.
    assert _lookup("T-1").kind == "task"


@pytest.mark.parametrize("ref", ["D-1", "D-2", "D-123456"])
def test_lookup_reports_unknown_decisions_as_not_found(decisions, ref):
    if ref != "D-1":
        _decision()
    with pytest.raises(RuntimeError, match=f"^reference not found: {ref}$"):
        _lookup(ref)


def test_the_invalid_reference_refusal_names_every_alias_form(store):
    with pytest.raises(RuntimeError) as refused:
        _lookup("Q-1")
    assert str(refused.value) == (
        "invalid reference: expected T-<n>, TR-<n>, TH-<n>, TH-<n>#<m> or D-<n>"
    )


def test_both_lookup_result_shapes_carry_a_decision() -> None:
    from lens.schemas import RefLookupResult

    assert "decision" in RefLookupResult.model_fields
    assert RefLookupResult(ref="D-1", kind="decision").decision is None


def test_lookup_attaches_latest_update_and_count(store) -> None:
    from lens.domains.projects.action_item_updates import action_item_update_add_impl
    from lens.schemas import ActionItemUpdateAddArgs

    task = _task("Pop-out task with update")
    _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=task.id,
                kind="started",
                body="Started implementing T-510 pop-out card",
                author="validator",
            ),
            _FakeHandle(),
        )
    )
    found = _lookup("T-1")
    assert found.task is not None
    assert found.task.updateCount == 1
    assert found.task.latestUpdate is not None
    assert found.task.latestUpdate.kind == "started"
    assert found.task.latestUpdate.author == "validator"
    assert found.task.latestUpdate.body == "Started implementing T-510 pop-out card"
    assert found.task.latestUpdate.auto is False


def test_shared_ticket_delete_undo_and_delete_again(store):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    task = _task("Keep this", item_id="wiki-key")
    svc = BoardService()

    def remove():
        return _run(svc.item_delete(_AnyArgs(id=task.id, requireUndo=True), _FakeHandle()))

    def undo(key):
        return _run(svc.item_undo_delete(_AnyArgs(id=task.id, deletion=key), _FakeHandle()))

    with pytest.raises(RuntimeError, match="unavailable"):
        remove()
    assert _tasks()[task.id].ref == task.ref
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
    assert undo("unknown")["code"] == "NOT_FOUND"
    first = remove()["deletion"]
    assert task.id not in _tasks()
    with pytest.raises(sqlite3.IntegrityError, match="reserved"):
        _task("Replacement", item_id=task.id)
    with _db(store) as conn, pytest.raises(sqlite3.IntegrityError, match="reserved"):
        conn.execute("INSERT INTO board_items(id,type,title,created_at,updated_at) VALUES(?, 'ticket','Other',1,1)", (task.id,))
    assert undo(first)["restored"]
    assert undo(first)["restored"]
    assert _tasks()[task.id].ref == task.ref
    assert _tasks()[task.id].title == "Keep this"
    second = remove()["deletion"]
    assert second != first
    assert undo(first)["code"] == "DELETED_AGAIN"
    assert task.id not in _tasks()
    assert undo(second)["restored"]
    assert undo(first)["code"] == "CHANGED"


def test_shared_board_only_delete_reserves_identity_until_undo(store):
    from lens.domains.board import store as board_store
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    item_id = "board-only"
    board_store.create_item(title="Only on the Board", item_id=item_id)
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
    svc = BoardService()
    saved = _run(svc.item_delete(_AnyArgs(id=item_id, requireUndo=True), _FakeHandle()))
    with pytest.raises(sqlite3.IntegrityError, match="reserved"):
        board_store.create_item(title="Different ticket", item_id=item_id)
    with pytest.raises(sqlite3.IntegrityError, match="reserved"):
        _task("Legacy replacement", item_id=item_id)
    assert _run(svc.item_undo_delete(_AnyArgs(id=item_id, deletion=saved["deletion"]), _FakeHandle()))["restored"]
    assert board_store.get_item(item_id)["title"] == "Only on the Board"


@pytest.mark.parametrize("first", [0, 1])
def test_undo_with_a_related_ticket_still_deleted(store, first):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    a, b = _task("A", item_id="a-key"), _task("B", item_id="b-key")
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
        conn.execute("INSERT INTO action_item_links(id,source_item_id,target_item_id,kind,created_at) "
                     "VALUES('l1',?,?,'relates_to',1)", (a.id, b.id))
        conn.execute("INSERT INTO board_links(id,from_id,to_type,to_ref,kind,created_at,updated_at) "
                     "VALUES('l2',?,'item',?,'supersedes',1,1)", (b.id, a.id))
    svc = BoardService()
    deleted = [_run(svc.item_delete(_AnyArgs(id=t.id, requireUndo=True), _FakeHandle())) for t in (a, b)]
    for index in (first, 1-first):
        result = _run(svc.item_undo_delete(_AnyArgs(**deleted[index]), _FakeHandle()))
        assert result["restored"] and result["skippedLinks"] == []
        with _db(store) as conn:
            expected = int(index != first)
            assert conn.execute("SELECT COUNT(*) FROM action_item_links WHERE id='l1'").fetchone()[0] == expected
            assert conn.execute("SELECT COUNT(*) FROM board_links WHERE id='l2' AND state='active'").fetchone()[0] == expected


def test_shared_undo_requires_parent_first(store):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    parent = _task("Parent")
    child = _task("Child", parent_id=parent.id)
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
    svc = BoardService()
    def remove(item):
        return _AnyArgs(**_run(svc.item_delete(_AnyArgs(id=item.id, requireUndo=True), _FakeHandle())))
    sub, story = remove(child), remove(parent)
    refused = _run(svc.item_undo_delete(sub, _FakeHandle()))
    assert refused["code"] == "CHANGED" and refused["parentRef"] == parent.ref
    assert _run(svc.item_undo_delete(story, _FakeHandle()))["restored"]
    assert _run(svc.item_undo_delete(sub, _FakeHandle()))["restored"]


@pytest.mark.parametrize("fault", ["missing", "changed", "collision"])
def test_undo_skips_lost_links_and_replays_the_same_receipt(store, fault):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    a, b, c = _task("A"), _task("B"), _task("C")
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
        conn.execute("INSERT INTO action_item_links(id,source_item_id,target_item_id,kind,created_at) "
                     "VALUES('legacy',?,?,'relates_to',1),('keep',?,?,'blocks',1)", (a.id, b.id, a.id, c.id))
        conn.execute("INSERT INTO board_links(id,from_id,to_type,to_ref,kind,created_at,updated_at) "
                     "VALUES('edge',?,'item',?,'supersedes',1,1)", (b.id, a.id))
    svc = BoardService()
    request = _AnyArgs(**_run(svc.item_delete(_AnyArgs(id=a.id, requireUndo=True), _FakeHandle())))
    with _db(store) as conn:
        if fault == "missing":
            conn.execute("DELETE FROM action_items WHERE id=?", (b.id,))
            conn.execute("DELETE FROM board_items WHERE id=?", (b.id,))
            conn.execute("DELETE FROM board_aliases WHERE item_id=?", (b.id,))
            conn.execute("DELETE FROM board_links WHERE id='edge'")
        elif fault == "changed":
            conn.execute("UPDATE board_links SET revision=revision+1 WHERE id='edge'")
        else:
            conn.execute("INSERT INTO action_item_links(id,source_item_id,target_item_id,kind,created_at) "
                         "VALUES('legacy',?,?,'blocks',2)", (b.id, c.id))
            conn.execute("INSERT INTO board_links(id,from_id,to_type,to_ref,kind,created_at,updated_at) "
                         "VALUES('newer',?,'item',?,'supersedes',2,2)", (b.id, a.id))
    result = _run(svc.item_undo_delete(request, _FakeHandle()))
    assert result["restored"] and result["skippedLinks"] == [b.ref]
    with _db(store) as conn:
        assert conn.execute("SELECT target_item_id FROM action_item_links WHERE id='keep'").fetchone() == (c.id,)
        assert not conn.execute("SELECT 1 FROM board_links WHERE id='edge' AND state='active'").fetchone()
        if fault == "collision":
            assert conn.execute("SELECT target_item_id FROM action_item_links WHERE id='legacy'").fetchone() == (c.id,)
        if fault == "missing":
            assert not conn.execute("SELECT 1 FROM action_item_links WHERE id='legacy'").fetchone()
    _update(a.id, {"title": "After Undo"})
    assert _run(svc.item_undo_delete(request, _FakeHandle())) == result
    assert _tasks()[a.id].title == "After Undo"


def test_shared_undo_still_requires_the_original_track(store):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs

    project = _project()
    track = _track(project.id)
    task = _task("Tracked", egregoreProjectId=project.id, trackId=track.id)
    with _db(store) as conn:
        conn.execute("BEGIN IMMEDIATE")
        enable_shared_discussions(conn)
    svc = BoardService()
    request = _AnyArgs(**_run(svc.item_delete(_AnyArgs(id=task.id, requireUndo=True), _FakeHandle())))
    _delete_track(track.id)
    assert _run(svc.item_undo_delete(request, _FakeHandle()))["code"] == "CHANGED"
    assert task.id not in _tasks()
