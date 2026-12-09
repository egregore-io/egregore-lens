"""An action item's optional track, and the track/project invariant.

Invariant, enforced inside the same write transaction: a task with a track
has the track's project; moving a task to another project clears its track
unless a track of the new project is given in the same write; unknown
(including deleted) tracks are refused. A task with no project and no track
stays valid. Deleting a track leaves its tasks, track-less, in their project.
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

from lens.domains.projects.tests import board_lane_support as lane_support


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    # T-1170 B3: item and track writes go on lens.action-board/items (the
    # action_items_changed notice is gone); record (key, payload) per event.
    recorded: list[tuple[str, dict[str, Any]]] = []
    lane_support.attach(db_path)
    lane_support.subscribe(lambda event: recorded.append((event.key, event.payload)))
    yield recorded
    lane_support.detach()


def _db(tmp_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


def _rows(tmp_path: Path) -> dict[str, tuple[Any, ...]]:
    """Raw action_items rows by id: (project_id, track_id, item_json, updated_at)."""
    conn = _db(tmp_path)
    try:
        return {
            str(row[0]): tuple(row[1:])
            for row in conn.execute(
                "SELECT id, project_id, track_id, item_json, updated_at FROM action_items"
            )
        }
    finally:
        conn.close()


def _assert_store_consistent(tmp_path: Path) -> None:
    """Columns mirror item_json, and every track reference is valid."""
    conn = _db(tmp_path)
    try:
        tracks = {
            str(row[0]): str(row[1])
            for row in conn.execute("SELECT id, project_id FROM action_tracks")
        }
        for project_id, track_id, item_json in conn.execute(
            "SELECT project_id, track_id, item_json FROM action_items"
        ):
            item = json.loads(item_json)
            assert item.get("trackId") == track_id
            assert (item.get("egregoreProjectId") or None) == project_id
            if track_id is not None:
                assert track_id in tracks, f"dangling track {track_id}"
                assert tracks[track_id] == project_id
    finally:
        conn.close()


def _project(name: str) -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _track(project_id: str, name: str = "Track") -> Any:
    from lens.domains.projects.action_tracks import action_track_create_impl
    from lens.schemas import ActionTrackCreateArgs

    body = ActionTrackCreateArgs(project_id=project_id, name=name)
    return _run(action_track_create_impl(body, _FakeHandle()))


def _item(title: str = "Task", **fields: Any) -> Any:
    from lens.schemas import ActionItem

    now = int(time.time() * 1000)
    return ActionItem(id="", title=title, createdAt=now, updatedAt=now, **fields)


def _create(title: str = "Task", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItemCreateArgs

    return _run(action_item_create_impl(ActionItemCreateArgs(item=_item(title, **fields)), _FakeHandle()))


def _update(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def _list() -> dict[str, Any]:
    from lens.domains.projects.action_items import action_items_list_impl

    return {item.id: item for item in _run(action_items_list_impl(_FakeHandle())).items}


def _delete_track(track_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_delete_impl
    from lens.schemas import ActionTrackDeleteArgs

    return _run(action_track_delete_impl(ActionTrackDeleteArgs(id=track_id), _FakeHandle()))


def _archive_track(track_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_update_impl
    from lens.schemas import ActionTrackUpdateArgs

    return _run(action_track_update_impl(ActionTrackUpdateArgs(id=track_id, state="archived"), _FakeHandle()))


# ---------------------------------------------------------------------------
# Loose tasks
# ---------------------------------------------------------------------------

def test_loose_task_round_trips_without_project_or_track(tmp_path, events):
    created = _create("Take out the bins")
    assert (created.egregoreProjectId, created.trackId) == ("", None)

    updated = _update(created.id, {"title": "Take out the bins tonight"})
    assert (updated.egregoreProjectId, updated.trackId) == ("", None)
    assert _list()[created.id].trackId is None

    # Empty-string project on the wire, SQL NULL in the columns.
    project_id, track_id, item_json, _updated = _rows(tmp_path)[created.id]
    assert (project_id, track_id) == (None, None)
    assert json.loads(item_json)["egregoreProjectId"] == ""
    assert json.loads(item_json)["trackId"] is None
    _assert_store_consistent(tmp_path)


def test_loose_task_moves_into_a_project_and_track_and_back(tmp_path, events):
    project = _project("Home")
    track = _track(project.id, "Chores")
    task = _create("Fix the tap")

    placed = _update(task.id, {"egregoreProjectId": project.id, "trackId": track.id})
    assert (placed.egregoreProjectId, placed.trackId) == (project.id, track.id)

    loose = _update(task.id, {"egregoreProjectId": "", "trackId": None})
    assert (loose.egregoreProjectId, loose.trackId) == ("", None)
    _assert_store_consistent(tmp_path)


# ---------------------------------------------------------------------------
# Create
# ---------------------------------------------------------------------------

def test_create_with_a_track_of_the_items_project(tmp_path, events):
    project = _project("Nexus")
    track = _track(project.id, "Daemon")

    created = _create("Ship it", egregoreProjectId=project.id, trackId=track.id)

    assert created.trackId == track.id
    assert _list()[created.id].trackId == track.id
    assert _rows(tmp_path)[created.id][:2] == (project.id, track.id)
    _assert_store_consistent(tmp_path)


def test_create_with_an_archived_track_is_allowed(tmp_path, events):
    project = _project("Nexus")
    track = _track(project.id, "Old")
    _archive_track(track.id)
    assert _create("Filed late", egregoreProjectId=project.id, trackId=track.id).trackId == track.id


@pytest.mark.parametrize(
    ("case", "message"),
    [
        ("no_project", "an action item needs a project to have a track"),
        ("other_project", "belongs to another project"),
        ("unknown", "action track not found: ghost"),
    ],
)
def test_create_refuses_a_track_that_breaks_the_invariant(tmp_path, events, case, message):
    project = _project("Mine")
    other = _project("Theirs")
    foreign = _track(other.id, "Foreign")
    fields = {
        "no_project": {"trackId": foreign.id},
        "other_project": {"egregoreProjectId": project.id, "trackId": foreign.id},
        "unknown": {"egregoreProjectId": project.id, "trackId": "ghost"},
    }[case]
    emitted = len(events)

    with pytest.raises(RuntimeError, match=message):
        _create("Nope", **fields)

    assert _rows(tmp_path) == {}
    assert len(events) == emitted


def test_create_refuses_a_malformed_track_id(tmp_path, events):
    project = _project("Mine")
    with pytest.raises(RuntimeError, match="invalid trackId"):
        _create("Nope", egregoreProjectId=project.id, trackId="bad\nid")
    with pytest.raises(RuntimeError, match="invalid trackId"):
        _create("Nope", egregoreProjectId=project.id, trackId="x" * 129)
    assert _rows(tmp_path) == {}


# ---------------------------------------------------------------------------
# Update within a project
# ---------------------------------------------------------------------------

def test_update_sets_changes_and_clears_a_track(tmp_path, events):
    project = _project("Nexus")
    first, second = _track(project.id, "One"), _track(project.id, "Two")
    task = _create("Task", egregoreProjectId=project.id)

    assert _update(task.id, {"trackId": first.id}).trackId == first.id
    assert _update(task.id, {"trackId": second.id}).trackId == second.id
    assert _update(task.id, {"title": "Renamed"}).trackId == second.id
    assert _update(task.id, {"trackId": None}).trackId is None
    assert _update(task.id, {"trackId": second.id}).trackId == second.id
    assert _update(task.id, {"trackId": ""}).trackId is None
    _assert_store_consistent(tmp_path)


def test_full_item_echo_keeps_the_track(tmp_path, events):
    """The board store sends the whole normalised item as the patch."""
    project = _project("Nexus")
    track = _track(project.id)
    task = _create("Task", egregoreProjectId=project.id, trackId=track.id)

    patch = {**task.model_dump(), "title": "Edited"}
    updated = _update(task.id, patch)

    assert (updated.title, updated.trackId) == ("Edited", track.id)


@pytest.mark.parametrize(
    ("case", "message"),
    [
        ("other_project", "belongs to another project"),
        ("unknown", "action track not found: ghost"),
        ("malformed", "invalid trackId"),
    ],
)
def test_update_refuses_a_bad_track_without_writing(tmp_path, events, case, message):
    project = _project("Mine")
    other = _project("Theirs")
    mine, foreign = _track(project.id, "Mine"), _track(other.id, "Foreign")
    task = _create("Task", egregoreProjectId=project.id, trackId=mine.id)
    before = _rows(tmp_path)
    emitted = len(events)
    value = {"other_project": foreign.id, "unknown": "ghost", "malformed": 42}[case]

    with pytest.raises(RuntimeError, match=message):
        _update(task.id, {"title": "Changed", "trackId": value})

    assert _rows(tmp_path) == before
    assert len(events) == emitted


def test_a_deleted_track_cannot_be_assigned(tmp_path, events):
    project = _project("Nexus")
    track = _track(project.id)
    _archive_track(track.id)
    _delete_track(track.id)
    task = _create("Task", egregoreProjectId=project.id)

    with pytest.raises(RuntimeError, match=f"action track not found: {track.id}"):
        _update(task.id, {"trackId": track.id})
    with pytest.raises(RuntimeError, match=f"action track not found: {track.id}"):
        _create("Again", egregoreProjectId=project.id, trackId=track.id)


# ---------------------------------------------------------------------------
# Moving a task between projects
# ---------------------------------------------------------------------------

def _moved_task(tmp_path: Path) -> tuple[Any, Any, Any, Any, Any]:
    old, new, third = _project("Old"), _project("New"), _project("Third")
    old_track = _track(old.id, "Old track")
    task = _create("Mover", egregoreProjectId=old.id, trackId=old_track.id)
    return old, new, third, old_track, task


def test_moving_without_a_track_clears_it(tmp_path, events):
    _old, new, _third, _old_track, task = _moved_task(tmp_path)
    moved = _update(task.id, {"egregoreProjectId": new.id})
    assert (moved.egregoreProjectId, moved.trackId) == (new.id, None)
    _assert_store_consistent(tmp_path)


def test_moving_with_the_old_track_echoed_clears_it(tmp_path, events):
    _old, new, _third, _old_track, task = _moved_task(tmp_path)
    moved = _update(task.id, {**task.model_dump(), "egregoreProjectId": new.id})
    assert (moved.egregoreProjectId, moved.trackId) == (new.id, None)


def test_moving_with_a_track_of_the_new_project_sets_it(tmp_path, events):
    _old, new, _third, _old_track, task = _moved_task(tmp_path)
    new_track = _track(new.id, "New track")
    moved = _update(task.id, {"egregoreProjectId": new.id, "trackId": new_track.id})
    assert (moved.egregoreProjectId, moved.trackId) == (new.id, new_track.id)
    _assert_store_consistent(tmp_path)


def test_moving_to_no_project_clears_the_track(tmp_path, events):
    _old, _new, _third, old_track, task = _moved_task(tmp_path)
    moved = _update(task.id, {"egregoreProjectId": "", "trackId": old_track.id})
    assert (moved.egregoreProjectId, moved.trackId) == ("", None)


@pytest.mark.parametrize("target", ["third", "old_sibling", "loose_with_new_track"])
def test_moving_with_a_track_of_another_project_is_refused(tmp_path, events, target):
    old, new, third, _old_track, task = _moved_task(tmp_path)
    old_sibling = _track(old.id, "Old sibling")
    third_track = _track(third.id, "Third track")
    patch = {
        "third": {"egregoreProjectId": new.id, "trackId": third_track.id},
        "old_sibling": {"egregoreProjectId": new.id, "trackId": old_sibling.id},
        "loose_with_new_track": {"egregoreProjectId": "", "trackId": old_sibling.id},
    }[target]
    before = _rows(tmp_path)

    with pytest.raises(RuntimeError, match="belongs to another project|needs a project"):
        _update(task.id, patch)

    assert _rows(tmp_path) == before


# ---------------------------------------------------------------------------
# Deleting a track leaves its tasks
# ---------------------------------------------------------------------------

def test_deleting_a_track_leaves_its_tasks_trackless_in_their_project(tmp_path, events):
    project = _project("Nexus")
    doomed, kept = _track(project.id, "Doomed"), _track(project.id, "Kept")
    a = _create("A", egregoreProjectId=project.id, trackId=doomed.id)
    b = _create("B", egregoreProjectId=project.id, trackId=doomed.id)
    c = _create("C", egregoreProjectId=project.id, trackId=kept.id)
    d = _create("D")
    before = _rows(tmp_path)

    result = _delete_track(doomed.id)

    assert (result.id, result.project_id, result.cleared_task_count) == (doomed.id, project.id, 2)
    items = _list()
    assert set(items) == {a.id, b.id, c.id, d.id}
    for item_id in (a.id, b.id):
        assert (items[item_id].egregoreProjectId, items[item_id].trackId) == (project.id, None)
        assert items[item_id].title in {"A", "B"}
    assert items[c.id].trackId == kept.id
    after = _rows(tmp_path)
    # Untouched rows keep their exact bytes.
    assert after[c.id] == before[c.id]
    assert after[d.id] == before[d.id]
    _assert_store_consistent(tmp_path)


def test_track_delete_and_task_clearing_are_one_transaction(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_items as items_mod

    project = _project("Nexus")
    track = _track(project.id)
    a = _create("A", egregoreProjectId=project.id, trackId=track.id)
    _create("B", egregoreProjectId=project.id, trackId=track.id)
    before = _rows(tmp_path)
    # Clearing writes each task through the owned-fields patch (C37: other bytes kept).
    real_upsert = items_mod._patch_stored_item
    calls = {"n": 0}

    def failing_upsert(conn: Any, *args: Any) -> None:
        calls["n"] += 1
        if calls["n"] == 2:
            raise sqlite3.OperationalError("disk I/O error")
        real_upsert(conn, *args)

    monkeypatch.setattr(items_mod, "_patch_stored_item", failing_upsert)
    emitted = len(events)
    with pytest.raises(sqlite3.OperationalError, match="disk I/O error"):
        _delete_track(track.id)
    monkeypatch.setattr(items_mod, "_patch_stored_item", real_upsert)

    assert calls["n"] == 2
    assert _rows(tmp_path) == before
    assert _list()[a.id].trackId == track.id
    assert len(events) == emitted
    _assert_store_consistent(tmp_path)


def test_concurrent_assignments_and_track_delete_keep_the_invariant(tmp_path, events):
    project = _project("Race")
    track = _track(project.id)
    tasks = [_create(f"T{i}", egregoreProjectId=project.id) for i in range(6)]
    barrier = threading.Barrier(len(tasks) + 1)
    errors: list[BaseException] = []

    def assign(task_id: str) -> None:
        try:
            barrier.wait(timeout=10)
            _update(task_id, {"trackId": track.id})
        except RuntimeError as exc:
            if "action track not found" not in str(exc):
                errors.append(exc)
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    def delete() -> None:
        try:
            barrier.wait(timeout=10)
            _delete_track(track.id)
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=assign, args=(t.id,)) for t in tasks]
    threads.append(threading.Thread(target=delete))
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert all(item.trackId is None for item in _list().values())
    _assert_store_consistent(tmp_path)


# ---------------------------------------------------------------------------
# Events
# ---------------------------------------------------------------------------

def test_task_track_writes_queue_discriminated_board_events(tmp_path, events):
    project = _project("Events")
    other = _project("Elsewhere")
    first, second = _track(project.id, "One"), _track(project.id, "Two")

    plain = _create("Plain")
    assert events[-1] == (f"item:{plain.id}", {"id": plain.id, "created": True})

    tracked = _create("Tracked", egregoreProjectId=project.id, trackId=first.id)
    assert events[-1] == (
        f"item:{tracked.id}",
        {"id": tracked.id, "created": True, "trackId": first.id},
    )

    _update(tracked.id, {"title": "No track change"})
    assert events[-1] == (f"item:{tracked.id}", {"id": tracked.id, "updated": True})

    _update(tracked.id, {"trackId": second.id})
    assert events[-1] == (
        f"item:{tracked.id}",
        {
            "id": tracked.id,
            "updated": True,
            "trackChanged": True,
            "trackId": second.id,
            "previousTrackId": first.id,
        },
    )

    _update(tracked.id, {"egregoreProjectId": other.id})
    assert events[-1] == (
        f"item:{tracked.id}",
        {
            "id": tracked.id,
            "updated": True,
            "trackChanged": True,
            "trackId": None,
            "previousTrackId": second.id,
        },
    )

    _update(tracked.id, {"egregoreProjectId": project.id, "trackId": second.id})
    _delete_track(second.id)
    assert events[-1] == (
        f"track:{second.id}",
        {
            "kind": "track",
            "change": "deleted",
            "trackId": second.id,
            "projectId": project.id,
            "clearedTaskCount": 1,
        },
    )


# ---------------------------------------------------------------------------
# Task deletion proves the comment invariant inside its own transaction
# ---------------------------------------------------------------------------

def _delete_item(item_id: str, **flags: Any) -> Any:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=item_id, **flags), _FakeHandle()))


def _open_thread(task_id: str) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    body = CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id})
    return _run(comment_thread_open_impl(body, _FakeHandle()))


def _break_comment_table(tmp_path: Path, table: str) -> None:
    """Make one comment table's schema unrecognised (an unknown index)."""
    from lens.domains.comments import availability

    conn = _db(tmp_path)
    try:
        conn.execute(f"CREATE INDEX idx_stranger_{table} ON {table} (id)")
        conn.commit()
    finally:
        conn.close()
    availability.reset_for_tests()


@pytest.fixture
def quiet_comments(monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.comments import availability

    monkeypatch.setattr("lens.domains.comments.threads.emit_change", lambda *a, **k: None)
    availability.reset_for_tests()
    yield
    availability.reset_for_tests()


def test_task_delete_while_comments_are_unavailable_counts_through_a_validated_table(
    tmp_path, events, quiet_comments
):
    from lens.domains.comments.availability import CommentStoreUnavailable
    from lens.domains.comments.threads import CommentSubjectHasThreadsError

    plain, threaded = _create("Plain"), _create("Threaded")
    _open_thread(threaded.id)
    _break_comment_table(tmp_path, "comment_entries")
    with pytest.raises(CommentStoreUnavailable):
        _open_thread(plain.id)

    emitted = len(events)
    with pytest.raises(CommentSubjectHasThreadsError, match="has 1 comment thread"):
        _delete_item(threaded.id)
    with pytest.raises(CommentStoreUnavailable, match="comment store unavailable"):
        _delete_item(threaded.id, delete_threads=True)
    assert threaded.id in _rows(tmp_path)
    assert len(events) == emitted

    assert _delete_item(plain.id) is True
    assert plain.id not in _rows(tmp_path)
    assert events[-1] == (f"item:{plain.id}", {"id": plain.id, "deleted": True})


def test_task_delete_is_refused_when_comment_threads_is_unrecognised(tmp_path, events, quiet_comments):
    from lens.domains.comments.availability import CommentStoreUnavailable

    task = _create("Untouched")
    _break_comment_table(tmp_path, "comment_threads")
    emitted = len(events)
    with pytest.raises(CommentStoreUnavailable, match="cannot prove"):
        _delete_item(task.id)
    assert task.id in _rows(tmp_path)
    assert len(events) == emitted


def test_task_delete_needs_no_proof_on_a_store_without_comment_tables(
    tmp_path, events, quiet_comments, monkeypatch
):
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "ensure_comment_threads_schema", lambda conn: None)
    task = _create("No comments yet")
    assert _delete_item(task.id) is True
    assert task.id not in _rows(tmp_path)
