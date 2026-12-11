"""Time in status: ``statusChangedAt``, one stored time per ticket.

The store owns it: stamped when a ticket is created and on every write that
changes the column the ticket shows (an update, a column delete that moves
its tickets); any other edit, a project move that keeps the column, or a
caller's value never changes it. It is mirrored in the
``status_changed_at`` column. A row stored before the field existed reads it
from its best stored time (when it was done, else its last write) and keeps
that value from its next write on.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest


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
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", lambda *a, **k: None, raising=False)
    monkeypatch.setattr("lens.domains.projects.action_columns.emit_change", lambda *a, **k: None, raising=False)
    return db_path


class _Clock:
    """The store's clock (``time.time``), moved by hand."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, start_ms: int) -> None:
        self.ms = start_ms
        monkeypatch.setattr(time, "time", lambda: self.ms / 1000)

    def advance(self, minutes: int) -> int:
        self.ms += minutes * 60_000
        return self.ms


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _create(at_ms: int, **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    item = ActionItem(id="", title=fields.pop("title", "Task"), createdAt=at_ms, updatedAt=at_ms, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _update(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def _list() -> dict[str, Any]:
    from lens.domains.projects.action_items import action_items_list_impl

    return {item.id: item for item in _run(action_items_list_impl(_FakeHandle())).items}


def _stored(db: Path, item_id: str) -> tuple[Any, Any]:
    """(SQL status_changed_at in seconds, item_json statusChangedAt in ms) as stored."""
    conn = sqlite3.connect(db)
    try:
        row = conn.execute("SELECT status_changed_at, item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
    finally:
        conn.close()
    return row[0], json.loads(row[1]).get("statusChangedAt")


def test_create_stamps_the_time_and_ignores_a_callers_value(store: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = _Clock(monkeypatch, 1_800_000_000_000)
    created = _create(clock.ms, status="todo", statusChangedAt=5)
    assert created.statusChangedAt == clock.ms
    assert _stored(store, created.id) == (clock.ms / 1000, clock.ms)
    assert _list()[created.id].statusChangedAt == clock.ms


def test_every_status_change_restarts_it_and_nothing_else_does(store: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = _Clock(monkeypatch, 1_800_000_000_000)
    created = _create(clock.ms, status="todo")
    start = clock.ms

    clock.advance(30)
    edited = _update(created.id, {"title": "Renamed", "priority": "high"})
    assert edited.updatedAt == clock.ms
    assert edited.statusChangedAt == start, "an edit that keeps the column keeps the time in status"

    clock.advance(30)
    echo = _update(created.id, {**edited.model_dump(), "description": "x", "statusChangedAt": 1})
    assert echo.statusChangedAt == start, "the board's whole-item echo (same status, a caller's value) changes nothing"

    for status in ("in_progress", "in_review", "blocked", "done", "todo"):
        moved_at = clock.advance(45)
        moved = _update(created.id, {"status": status})
        assert moved.status == status
        assert moved.statusChangedAt == moved_at, status
        assert _stored(store, created.id) == (moved_at / 1000, moved_at), status
        clock.advance(10)
        kept = _update(created.id, {"status": status, "title": f"Still {status}"})
        assert kept.statusChangedAt == moved_at, f"{status}: the same status again is not a change"


def test_a_project_move_that_keeps_the_column_keeps_the_time(store: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = _Clock(monkeypatch, 1_800_000_000_000)
    first, second = _project("First"), _project("Second")
    created = _create(clock.ms, status="in_progress", egregoreProjectId=first)
    clock.advance(60)
    moved = _update(created.id, {"egregoreProjectId": second})
    assert moved.status == "in_progress"
    assert moved.statusChangedAt == created.statusChangedAt


def test_a_column_delete_that_moves_tickets_restarts_their_time(store: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects.action_columns import action_column_delete_impl
    from lens.schemas import ActionColumnDeleteArgs

    clock = _Clock(monkeypatch, 1_800_000_000_000)
    project = _project("Board")
    blocked = _create(clock.ms, status="blocked", egregoreProjectId=project)
    todo = _create(clock.ms, status="todo", egregoreProjectId=project)
    moved_at = clock.advance(90)
    _run(action_column_delete_impl(
        ActionColumnDeleteArgs(project_scope=project, id="blocked", destination_id="in_progress"), _FakeHandle(),
    ))
    rows = _list()
    assert rows[blocked.id].status == "in_progress"
    assert rows[blocked.id].statusChangedAt == moved_at
    assert _stored(store, blocked.id) == (moved_at / 1000, moved_at)
    assert rows[todo.id].statusChangedAt == todo.statusChangedAt, "a ticket the delete did not move keeps its time"


def test_a_row_from_before_the_field_reads_its_best_time_and_keeps_it(store: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = _Clock(monkeypatch, 1_800_000_000_000)
    open_item = _create(clock.ms, status="in_review")
    done_item = _create(clock.ms, status="todo")
    done_at = clock.advance(20)
    _update(done_item.id, {"status": "done"})
    last_write = clock.advance(20)
    _update(open_item.id, {"title": "Edited before the field existed"})

    # Strip the field from both rows, as rows written by an older Lens.
    conn = sqlite3.connect(store)
    try:
        for item_id in (open_item.id, done_item.id):
            (raw,) = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
            payload = json.loads(raw)
            payload.pop("statusChangedAt", None)
            conn.execute(
                "UPDATE action_items SET item_json = ?, status_changed_at = NULL WHERE id = ?",
                (json.dumps(payload), item_id),
            )
        conn.commit()
    finally:
        conn.close()

    rows = _list()
    assert rows[done_item.id].statusChangedAt == done_at, "a finished ticket: when it was done"
    assert rows[open_item.id].statusChangedAt == last_write, "an open ticket: its last write, never earlier"

    clock.advance(30)
    edited = _update(open_item.id, {"priority": "urgent"})
    assert edited.statusChangedAt == last_write, "the next write stores the value it read, not its own time"
    assert _stored(store, open_item.id) == (last_write / 1000, last_write)


def test_the_schema_adds_the_column_to_an_existing_store(store: Path) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    conn = _connect_ui_cache_db()
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(action_items)")}
    finally:
        conn.close()
    assert "status_changed_at" in columns
