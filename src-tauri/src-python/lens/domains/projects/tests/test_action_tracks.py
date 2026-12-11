"""Action Board tracks: storage and verbs.

A track belongs to exactly one existing project, has a bounded name and
summary, an order within its project and an active/archived state. Tests run
against a tmp_path SQLite store; no live runtime.
"""
from __future__ import annotations

import asyncio
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests import board_lane_support as lane_support
from lens.runtime.command import _REGISTRY


class _FakeHandle:
    pass


class _Clock:
    def __init__(self, start: float = 1_000.0) -> None:
        self.now = start

    def time(self) -> float:
        return self.now


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any], int]]:
    """Wire the store to tmp_path and record the board's lane events.

    T-1170 B3: track writes go on ``lens.action-board/items`` (the old
    ``action_items_changed`` notice is gone). Each record is (key, payload,
    committed track count seen by a separate connection at delivery), so
    delivery-after-commit stays observable.
    """
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", lambda *a, **k: None, raising=False)
    recorded: list[tuple[str, dict[str, Any], int]] = []

    def record(event: Any) -> None:
        conn = sqlite3.connect(db_path)
        try:
            count = conn.execute("SELECT COUNT(*) FROM action_tracks").fetchone()[0]
        finally:
            conn.close()
        recorded.append((event.key, event.payload, count))

    lane_support.attach(db_path)
    lane_support.subscribe(record)
    yield recorded
    lane_support.detach()


def _db(tmp_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


def _track_rows(tmp_path: Path) -> list[tuple[Any, ...]]:
    conn = _db(tmp_path)
    try:
        return conn.execute("SELECT * FROM action_tracks ORDER BY id").fetchall()
    finally:
        conn.close()


def _project(name: str) -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _create(project_id: str, name: str = "Daemon", summary: str = "") -> Any:
    from lens.domains.projects.action_tracks import action_track_create_impl
    from lens.schemas import ActionTrackCreateArgs

    body = ActionTrackCreateArgs(project_id=project_id, name=name, summary=summary)
    return _run(action_track_create_impl(body, _FakeHandle()))


def _list(project_id: str | None = None) -> list[Any]:
    from lens.domains.projects.action_tracks import action_tracks_list_impl
    from lens.schemas import ActionTracksListArgs

    return _run(action_tracks_list_impl(ActionTracksListArgs(project_id=project_id), _FakeHandle())).tracks


def _update(track_id: str, **fields: Any) -> Any:
    from lens.domains.projects.action_tracks import action_track_update_impl
    from lens.schemas import ActionTrackUpdateArgs

    return _run(action_track_update_impl(ActionTrackUpdateArgs(id=track_id, **fields), _FakeHandle()))


def _reorder(project_id: str, track_ids: list[str]) -> list[Any]:
    from lens.domains.projects.action_tracks import action_tracks_reorder_impl
    from lens.schemas import ActionTracksReorderArgs

    body = ActionTracksReorderArgs(project_id=project_id, track_ids=track_ids)
    return _run(action_tracks_reorder_impl(body, _FakeHandle())).tracks


def _delete(track_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_delete_impl
    from lens.schemas import ActionTrackDeleteArgs

    return _run(action_track_delete_impl(ActionTrackDeleteArgs(id=track_id), _FakeHandle()))


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------

def test_service_registers_track_wire_names() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    names = {
        "projects.action_tracks_list",
        "projects.action_track_create",
        "projects.action_track_update",
        "projects.action_tracks_reorder",
        "projects.action_track_delete",
    }
    assert names <= set(_REGISTRY), f"missing: {names - set(_REGISTRY)}"


# ---------------------------------------------------------------------------
# Create / list
# ---------------------------------------------------------------------------

def test_create_and_list_tracks_by_project_and_all(tmp_path, events, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr("lens.domains.projects.action_tracks.time", clock, raising=False)
    nexus = _project("Nexus")
    lens = _project("Lens")

    first = _create(nexus.id, "  SDK hooks  ", "Kernel + userland\n\tsplit")
    clock.now += 1
    second = _create(nexus.id, "Daemon")
    clock.now += 1
    other = _create(lens.id, "Action Board")

    assert first.name == "SDK hooks"
    assert first.summary == "Kernel + userland\n\tsplit"
    assert (first.project_id, first.position, first.state) == (nexus.id, 0, "active")
    assert (second.position, other.position) == (1, 0)
    assert first.created_at == first.updated_at == 1_000_000
    assert len({first.id, second.id, other.id}) == 3

    assert [t.id for t in _list(nexus.id)] == [first.id, second.id]
    assert [t.id for t in _list(lens.id)] == [other.id]
    assert {t.id for t in _list()} == {first.id, second.id, other.id}
    assert _list(None) == sorted(_list(), key=lambda t: (t.project_id, t.position, t.created_at, t.id))


def test_track_names_need_not_be_unique(tmp_path, events):
    project = _project("Dup")
    a = _create(project.id, "Same")
    b = _create(project.id, "Same")
    assert a.id != b.id
    assert [t.name for t in _list(project.id)] == ["Same", "Same"]


def test_create_requires_an_existing_valid_project(tmp_path, events):
    with pytest.raises(RuntimeError, match="project not found: nope"):
        _create("nope")
    with pytest.raises(RuntimeError, match="invalid project id"):
        _create("bad id!")
    with pytest.raises(RuntimeError, match="invalid project id"):
        _list("bad id!")
    assert _track_rows(tmp_path) == []
    assert events == []


@pytest.mark.parametrize(
    ("name", "summary", "message"),
    [
        ("   ", "", "track name cannot be empty"),
        ("x" * 121, "", "track name exceeds 120 characters"),
        ("two\nlines", "", "track name contains control characters"),
        ("bell\x07", "", "track name contains control characters"),
        ("ok", "s" * 2001, "track summary exceeds 2000 characters"),
        ("ok", "carriage\rreturn", "track summary contains control characters"),
        ("ok", "nul\x00", "track summary contains control characters"),
        ("ok", "c1\x85", "track summary contains control characters"),
        ("bad \ud800 surrogate", "", "track name is not valid text"),
    ],
)
def test_create_rejects_out_of_bounds_text(tmp_path, events, name, summary, message):
    project = _project("Bounds")
    with pytest.raises(RuntimeError, match=message):
        _create(project.id, name, summary)
    assert _track_rows(tmp_path) == []


def test_create_accepts_boundary_text(tmp_path, events):
    project = _project("Edges")
    track = _create(project.id, "n" * 120, "s" * 1999 + "\n")
    assert len(track.name) == 120
    assert len(track.summary) == 2000


def test_tracks_per_project_are_bounded(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_tracks as tracks_mod

    monkeypatch.setattr(tracks_mod, "_MAX_TRACKS_PER_PROJECT", 3)
    project = _project("Full")
    other = _project("Other")
    for index in range(3):
        _create(project.id, f"t{index}")
    with pytest.raises(RuntimeError, match="project already has 3 tracks"):
        _create(project.id, "one too many")
    _create(other.id, "still fine")
    assert len(_list(project.id)) == 3


def test_concurrent_creates_get_distinct_positions(tmp_path, events):
    project = _project("Concurrent")
    workers = 8
    barrier = threading.Barrier(workers)
    errors: list[BaseException] = []

    def create_once(index: int) -> None:
        try:
            barrier.wait(timeout=10)
            _create(project.id, f"t{index}")
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=create_once, args=(i,)) for i in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert sorted(t.position for t in _list(project.id)) == list(range(workers))


# ---------------------------------------------------------------------------
# Update
# ---------------------------------------------------------------------------

def test_update_changes_only_supplied_fields(tmp_path, events, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr("lens.domains.projects.action_tracks.time", clock, raising=False)
    project = _project("Upd")
    track = _create(project.id, "Old", "Keep me")

    clock.now += 5
    renamed = _update(track.id, name=" New ")
    assert (renamed.name, renamed.summary, renamed.state) == ("New", "Keep me", "active")
    assert renamed.created_at == track.created_at
    assert renamed.updated_at == 1_005_000

    archived = _update(track.id, state="archived", summary="")
    assert (archived.name, archived.summary, archived.state) == ("New", "", "archived")
    assert _update(track.id, state="active").state == "active"
    assert archived.position == track.position
    assert archived.project_id == project.id


def test_update_without_fields_writes_nothing(tmp_path, events):
    project = _project("Noop")
    track = _create(project.id)
    rows = _track_rows(tmp_path)
    emitted = len(events)
    assert _update(track.id) == track
    assert _track_rows(tmp_path) == rows
    assert len(events) == emitted


def test_update_rejects_unknown_track_and_bad_input(tmp_path, events):
    project = _project("Bad")
    track = _create(project.id)
    rows = _track_rows(tmp_path)
    with pytest.raises(RuntimeError, match="action track not found: missing"):
        _update("missing", name="x")
    with pytest.raises(RuntimeError, match="invalid track state"):
        _update(track.id, state="deleted")
    with pytest.raises(RuntimeError, match="track name cannot be empty"):
        _update(track.id, name=" ")
    with pytest.raises(RuntimeError, match="track id cannot be empty"):
        _update(" ", name="x")
    assert _track_rows(tmp_path) == rows


# ---------------------------------------------------------------------------
# Reorder
# ---------------------------------------------------------------------------

def test_reorder_sets_positions_atomically(tmp_path, events):
    project = _project("Order")
    a, b, c = (_create(project.id, name) for name in ("a", "b", "c"))

    tracks = _reorder(project.id, [c.id, a.id, b.id])

    assert [(t.id, t.position) for t in tracks] == [(c.id, 0), (a.id, 1), (b.id, 2)]
    assert [t.id for t in _list(project.id)] == [c.id, a.id, b.id]


@pytest.mark.parametrize(
    ("shape", "message"),
    [
        ("missing", "must list every track of the project exactly once"),
        ("extra", "must list every track of the project exactly once"),
        ("duplicate", "must list every track of the project exactly once"),
        ("foreign", "must list every track of the project exactly once"),
        ("empty_id", "track id cannot be empty"),
    ],
)
def test_reorder_rejects_bad_input_without_writing(tmp_path, events, shape, message):
    project = _project("Order")
    other = _project("Elsewhere")
    a, b = _create(project.id, "a"), _create(project.id, "b")
    foreign = _create(other.id, "f")
    rows = _track_rows(tmp_path)
    emitted = len(events)
    ids = {
        "missing": [b.id],
        "extra": [b.id, a.id, "ghost"],
        "duplicate": [b.id, a.id, a.id],
        "foreign": [b.id, foreign.id],
        "empty_id": [b.id, ""],
    }[shape]

    with pytest.raises(RuntimeError, match=message):
        _reorder(project.id, ids)

    assert _track_rows(tmp_path) == rows
    assert len(events) == emitted


def test_reorder_requires_an_existing_project_and_bounds_the_list(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_tracks as tracks_mod

    with pytest.raises(RuntimeError, match="project not found: nope"):
        _reorder("nope", [])
    project = _project("Empty")
    assert _reorder(project.id, []) == []
    monkeypatch.setattr(tracks_mod, "_MAX_TRACKS_PER_PROJECT", 2)
    with pytest.raises(RuntimeError, match="track_ids exceeds 2 entries"):
        _reorder(project.id, ["a", "b", "c"])


# ---------------------------------------------------------------------------
# Delete
# ---------------------------------------------------------------------------

def test_delete_removes_only_that_track(tmp_path, events):
    project = _project("Del")
    a, b = _create(project.id, "a"), _create(project.id, "b")

    result = _delete(a.id)

    assert (result.id, result.project_id, result.cleared_task_count) == (a.id, project.id, 0)
    assert [t.id for t in _list(project.id)] == [b.id]
    with pytest.raises(RuntimeError, match=f"action track not found: {a.id}"):
        _delete(a.id)
    with pytest.raises(RuntimeError, match=f"action track not found: {a.id}"):
        _update(a.id, name="back")


def _decision(project_id: str, track_id: str | None, title: str = "Decide") -> Any:
    from lens.domains.projects.action_decisions import action_decision_create_impl
    from lens.schemas import ActionDecisionCreateArgs

    body = ActionDecisionCreateArgs(project_id=project_id, track_id=track_id, title=title)
    return _run(action_decision_create_impl(body, _FakeHandle()))


def _task_in(project_id: str, track_id: str) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    item = ActionItem(id="", title="Task", egregoreProjectId=project_id, trackId=track_id, createdAt=1, updatedAt=1)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _all_rows(tmp_path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _db(tmp_path)
    try:
        return {
            table: conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            for table in ("action_tracks", "action_items", "action_decisions", "action_decision_events")
        }
    finally:
        conn.close()


def test_delete_refuses_a_track_used_by_any_decision_before_any_write(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_tracks as tracks_mod

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)
    project = _project("Decided")
    used, free = _create(project.id, "used"), _create(project.id, "free")
    task = _task_in(project.id, used.id)
    decision = _decision(project.id, used.id)
    _decision(project.id, None)
    detached: list[str] = []
    real_clear = tracks_mod._clear_track_from_items

    def clear_spy(conn: Any, track_id: str, now_ms: int) -> int:
        detached.append(track_id)
        return real_clear(conn, track_id, now_ms)

    monkeypatch.setattr(tracks_mod, "_clear_track_from_items", clear_spy)
    before = _all_rows(tmp_path)
    emitted = len(events)

    with pytest.raises(RuntimeError) as refused:
        _delete(used.id)
    assert str(refused.value) == (
        f"action track {used.ref} cannot be deleted: 1 decision refers to it; archive the track instead"
    )
    # Refused before task detachment, any write or any event.
    assert detached == []
    assert _all_rows(tmp_path) == before
    assert len(events) == emitted
    assert task.trackId == used.id

    # The refusal counts decisions in any state, and says so in the plural.
    from lens.domains.projects.action_decisions import action_decision_withdraw_impl
    from lens.schemas import ActionDecisionWithdrawArgs

    _run(action_decision_withdraw_impl(ActionDecisionWithdrawArgs(id=decision.id, expected_revision=1), _FakeHandle()))
    _decision(project.id, used.id, "Another")
    with pytest.raises(RuntimeError, match="^action track TR-1 cannot be deleted: 2 decisions refer to it; archive the track instead$"):
        _delete(used.id)

    # Archiving remains available, and a track no decision names still deletes.
    assert _update(used.id, state="archived").state == "archived"
    assert _delete(free.id).cleared_task_count == 0
    assert detached == [free.id]


def test_tracks_persist_across_store_reopen(tmp_path, events):
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    project = _project("Persist")
    track = _create(project.id, "Kept", "summary")
    _connect_ui_cache_db().close()
    assert _list(project.id) == [track]


# ---------------------------------------------------------------------------
# Events
# ---------------------------------------------------------------------------

def test_track_writes_go_on_the_board_lane_after_commit(tmp_path, events):
    project = _project("Events")
    a = _create(project.id, "a")
    assert events[-1] == (
        f"track:{a.id}",
        {"kind": "track", "change": "created", "trackId": a.id, "projectId": project.id},
        1,
    )
    b = _create(project.id, "b")

    _update(a.id, name="renamed")
    assert events[-1] == (
        f"track:{a.id}",
        {"kind": "track", "change": "updated", "trackId": a.id, "projectId": project.id},
        2,
    )

    _reorder(project.id, [b.id, a.id])
    assert events[-1] == (
        f"track:order:{project.id}",
        {"kind": "track", "change": "reordered", "projectId": project.id, "trackIds": [b.id, a.id]},
        2,
    )

    _delete(a.id)
    assert events[-1] == (
        f"track:{a.id}",
        {
            "kind": "track",
            "change": "deleted",
            "trackId": a.id,
            "projectId": project.id,
            "clearedTaskCount": 0,
        },
        1,
    )

    emitted = len(events)
    with pytest.raises(RuntimeError):
        _create(project.id, " ")
    with pytest.raises(RuntimeError):
        _delete(a.id)
    with pytest.raises(RuntimeError):
        _reorder(project.id, [])
    assert len(events) == emitted


# ---------------------------------------------------------------------------
# T-1170 B3: lens.action-board/items
# ---------------------------------------------------------------------------

@pytest.fixture
def lane(tmp_path, events):
    raw: list[Any] = []
    lane_support.subscribe(raw.append)
    return {"events": raw, "db": tmp_path / "ui-cache.sqlite3"}


def test_the_old_track_notice_is_gone():
    import lens.domains.projects.action_tracks as tracks_mod

    assert "emit_change" not in vars(tracks_mod)


def test_create_and_update_queue_one_board_event_and_set_last_seq(lane):
    project = _project("Lane")
    track = _create(project.id, "a")
    assert lane_support.board_events(lane["events"]) == [
        ("board.changed", f"track:{track.id}",
         {"kind": "track", "change": "created", "trackId": track.id, "projectId": project.id}),
    ]
    created = lane["events"][-1]
    assert lane_support.last_seq(lane["db"], "action_tracks", track.id) == created.seq

    _update(track.id, name="renamed")
    assert len(lane["events"]) == 2
    updated = lane["events"][-1]
    assert (updated.type, updated.key, updated.payload["change"]) == ("board.changed", f"track:{track.id}", "updated")
    assert updated.seq > created.seq
    assert lane_support.last_seq(lane["db"], "action_tracks", track.id) == updated.seq


def test_reorder_queues_one_event_and_stamps_every_track_of_the_project(lane):
    project = _project("Order")
    a, b, c = (_create(project.id, name) for name in ("a", "b", "c"))
    before = len(lane["events"])
    _reorder(project.id, [c.id, a.id, b.id])
    assert len(lane["events"]) == before + 1
    event = lane["events"][-1]
    assert (event.type, event.key) == ("board.changed", f"track:order:{project.id}")
    assert event.payload == {"kind": "track", "change": "reordered", "projectId": project.id,
                             "trackIds": [c.id, a.id, b.id]}
    for track in (a, b, c):
        assert lane_support.last_seq(lane["db"], "action_tracks", track.id) == event.seq


def test_delete_leaves_a_tombstone_and_stamps_the_cleared_tasks(lane, monkeypatch):
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    project = _project("Gone")
    track, kept = _create(project.id, "gone"), _create(project.id, "kept")
    tasks = [
        _run(action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
            id="", title=f"T{n}", egregoreProjectId=project.id, trackId=track.id, createdAt=1, updatedAt=1)),
            _FakeHandle()))
        for n in range(2)
    ]
    other = _run(action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
        id="", title="Other", egregoreProjectId=project.id, trackId=kept.id, createdAt=1, updatedAt=1)), _FakeHandle()))
    cursor = lane["events"][-1].seq
    other_seq = lane_support.last_seq(lane["db"], "action_items", other.id)
    before = len(lane["events"])

    _delete(track.id)

    assert len(lane["events"]) == before + 1
    event = lane["events"][-1]
    assert (event.type, event.key) == ("board.changed", f"track:{track.id}")
    assert event.payload == {"kind": "track", "change": "deleted", "trackId": track.id,
                             "projectId": project.id, "clearedTaskCount": 2}
    from lens.bus import default_bus

    assert lane_support.tombstone_keys(default_bus(), cursor) == [f"track:{track.id}"]
    for task in tasks:
        assert lane_support.last_seq(lane["db"], "action_items", task.id) == event.seq
    assert lane_support.last_seq(lane["db"], "action_items", other.id) == other_seq


def test_a_rolled_back_track_write_queues_nothing(lane, monkeypatch):
    project = _project("Rollback")
    track = _create(project.id, "a")
    seq, head = lane["events"][-1].seq, lane_support.head_seq(lane["db"])
    rows = _track_rows(lane["db"].parent)
    staged = lane_support.fail_after_stage(monkeypatch)
    before = len(lane["events"])
    for write in (lambda: _update(track.id, name="never"), lambda: _delete(track.id),
                  lambda: _create(project.id, "never")):
        with pytest.raises(lane_support.StagedThenFailed):
            write()
    assert len(staged) == 3 and all(isinstance(s, int) for s in staged)
    assert len(lane["events"]) == before
    assert lane_support.head_seq(lane["db"]) == head
    assert _track_rows(lane["db"].parent) == rows
    assert lane_support.last_seq(lane["db"], "action_tracks", track.id) == seq
