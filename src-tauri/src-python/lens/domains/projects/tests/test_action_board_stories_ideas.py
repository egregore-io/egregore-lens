"""Stories, Ideas and "count in metrics" on the Action Board (iteration 2).

- A column has ``counts_in_metrics`` (default on; rows from before the flag
  read on). Off keeps its tickets on the board, counted nowhere.
- Epic, story and ticket are one record with a ``kind`` (ruling 2).
- Ideas (ruling 3): a record with ``idea`` set is off the board; it has no
  story, a story with subtasks cannot become one, and it cannot hold subtasks.
- "Group into a story" creates a story and re-parents the picked tickets in
  one write, or refuses as a whole and writes nothing.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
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
    # T-1170 B3: item and column writes go on lens.action-board/items (the
    # action_items_changed notice is gone); record (key, payload) per event.
    recorded: list[tuple[str, dict[str, Any]]] = []
    lane_support.attach(db_path)
    lane_support.subscribe(lambda event: recorded.append((event.key, event.payload)))
    yield recorded
    lane_support.detach()


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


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


def _columns(scope: str) -> Any:
    from lens.domains.projects.action_columns import action_columns_list_impl
    from lens.schemas import ActionColumnsListArgs

    return _run(action_columns_list_impl(ActionColumnsListArgs(project_scope=scope), _FakeHandle()))


def _ids(scope: str) -> list[str]:
    return [column.id for column in _columns(scope).columns]


def _add(scope: str, name: str, kind: str, colour: str = "") -> Any:
    from lens.domains.projects.action_columns import action_column_create_impl
    from lens.schemas import ActionColumnCreateArgs

    body = ActionColumnCreateArgs(project_scope=scope, name=name, kind=kind, colour=colour)
    return _run(action_column_create_impl(body, _FakeHandle()))


def _edit(scope: str, column_id: str, **fields: Any) -> Any:
    from lens.domains.projects.action_columns import action_column_update_impl
    from lens.schemas import ActionColumnUpdateArgs

    return _run(action_column_update_impl(ActionColumnUpdateArgs(project_scope=scope, id=column_id, **fields), _FakeHandle()))


def _reorder(scope: str, ids: list[str]) -> Any:
    from lens.domains.projects.action_columns import action_columns_reorder_impl
    from lens.schemas import ActionColumnsReorderArgs

    return _run(action_columns_reorder_impl(ActionColumnsReorderArgs(project_scope=scope, column_ids=ids), _FakeHandle()))


def _remove(scope: str, column_id: str, destination: str) -> Any:
    from lens.domains.projects.action_columns import action_column_delete_impl
    from lens.schemas import ActionColumnDeleteArgs

    body = ActionColumnDeleteArgs(project_scope=scope, id=column_id, destination_id=destination)
    return _run(action_column_delete_impl(body, _FakeHandle()))


def _fallback(scope: str, column_id: str) -> Any:
    from lens.domains.projects.action_columns import action_column_set_fallback_impl
    from lens.schemas import ActionColumnFallbackArgs

    return _run(action_column_set_fallback_impl(ActionColumnFallbackArgs(project_scope=scope, id=column_id), _FakeHandle()))


def _raw(tmp_path: Path, item_id: str) -> tuple[str, str, Any]:
    """(SQL status, item_json status, SQL completed_at) as stored."""
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        status, item_json, completed = conn.execute(
            "SELECT status, item_json, completed_at FROM action_items WHERE id = ?", (item_id,)
        ).fetchone()
    finally:
        conn.close()
    return str(status), str(json.loads(item_json)["status"]), completed


def _store_raw_status(tmp_path: Path, item_id: str, status: str) -> None:
    """What an older Lens, or another writer, may have left in the row."""
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        (item_json,) = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
        item = json.loads(item_json)
        item["status"] = status
        conn.execute(
            "UPDATE action_items SET status = ?, item_json = ? WHERE id = ?",
            (status, json.dumps(item), item_id),
        )
        conn.commit()
    finally:
        conn.close()


BUILT_INS = [
    ("backlog", "not_started"),
    ("todo", "not_started"),
    ("in_progress", "active"),
    ("in_review", "review"),
    ("blocked", "waiting"),
    ("done", "done"),
    ("cancelled", "dropped"),
]



def _group(project: str, title: str, ids: list[str], status: str = "", **fences: Any) -> Any:
    from lens.domains.projects.action_items import action_items_group_into_story_impl
    from lens.schemas import ActionItemsGroupIntoStoryArgs

    body = ActionItemsGroupIntoStoryArgs(project_id=project, title=title, item_ids=ids, status=status, **fences)
    return _run(action_items_group_into_story_impl(body, _FakeHandle()))


def test_columns_count_in_metrics_by_default_and_the_flag_persists(events: list) -> None:
    p = _project("Metrics")
    assert all(column.counts_in_metrics for column in _columns(p).columns)
    # The first write on a built-in board stores the built-ins and the flag.
    result = _edit(p, "backlog", counts_in_metrics=False)
    flags = {column.id: column.counts_in_metrics for column in result.columns}
    assert flags["backlog"] is False and flags["todo"] is True
    assert {c.id: c.counts_in_metrics for c in _columns(p).columns} == flags
    assert events[-1][1]["countsInMetrics"] is False
    # Other edits keep it.
    _edit(p, "backlog", name="Someday")
    assert next(c for c in _columns(p).columns if c.id == "backlog").counts_in_metrics is False
    _edit(p, "backlog", counts_in_metrics=True)
    assert next(c for c in _columns(p).columns if c.id == "backlog").counts_in_metrics is True


def test_a_new_column_can_start_uncounted(events: list) -> None:
    from lens.domains.projects.action_columns import action_column_create_impl
    from lens.schemas import ActionColumnCreateArgs

    p = _project("New col")
    body = ActionColumnCreateArgs(project_scope=p, name="Parking", kind="not_started", counts_in_metrics=False)
    result = _run(action_column_create_impl(body, _FakeHandle()))
    assert [c.counts_in_metrics for c in result.columns if c.name == "Parking"] == [False]


def test_kind_defaults_to_ticket_and_an_unknown_kind_is_refused(events: list) -> None:
    p = _project("Kinds")
    item = _create("One", egregoreProjectId=p)
    assert item.kind == "ticket" and item.idea is False
    epic = _create("Big", egregoreProjectId=p, kind="epic")
    assert epic.kind == "epic"
    with pytest.raises(RuntimeError, match="invalid kind"):
        _create("Bad", egregoreProjectId=p, kind="saga")
    with pytest.raises(RuntimeError, match="invalid kind"):
        _update(item.id, {"kind": "saga"})
    assert _update(item.id, {"kind": "story"}).kind == "story"


def test_moving_to_ideas_detaches_a_subtask_and_promote_restores_it(events: list) -> None:
    p = _project("Ideas")
    story = _create("Story", egregoreProjectId=p, kind="story")
    sub = _create("Sub", egregoreProjectId=p, parent_id=story.id)
    moved = _update(sub.id, {"idea": True})
    assert moved.idea is True and moved.parent_id is None and moved.ref == sub.ref
    # The board sends whole items: an echoed parent is not a request either.
    sub2 = _create("Sub2", egregoreProjectId=p, parent_id=story.id)
    assert _update(sub2.id, {"idea": True, "parent_id": story.id}).parent_id is None
    promoted = _update(sub.id, {"idea": False, "kind": "story", "status": "in_progress"})
    assert (promoted.idea, promoted.kind, promoted.status, promoted.ref) == (False, "story", "in_progress", sub.ref)


def test_ideas_hold_no_stories(events: list) -> None:
    p = _project("Idea rules")
    story = _create("Story", egregoreProjectId=p)
    _create("Sub", egregoreProjectId=p, parent_id=story.id)
    with pytest.raises(RuntimeError, match="cannot move to Ideas"):
        _update(story.id, {"idea": True})
    idea = _create("Jotted", egregoreProjectId=p, idea=True)
    with pytest.raises(RuntimeError, match="in Ideas"):
        _create("Under idea", egregoreProjectId=p, parent_id=idea.id)
    with pytest.raises(RuntimeError, match="not part of a story"):
        _create("Idea sub", egregoreProjectId=p, idea=True, parent_id=story.id)
    loose = _create("Loose", egregoreProjectId=p)
    with pytest.raises(RuntimeError, match="not part of a story"):
        _update(loose.id, {"idea": True, "parent_id": story.id})


def test_group_into_a_story_creates_the_story_and_reparents_in_one_write(events: list) -> None:
    p = _project("Group")
    a = _create("A", egregoreProjectId=p, status="in_progress")
    b = _create("B", egregoreProjectId=p)
    old_story = _create("Old", egregoreProjectId=p, kind="story")
    c = _create("C", egregoreProjectId=p, parent_id=old_story.id)
    # Moving C out of its story is explicit intent: the write names its current story.
    result = _group(p, "  New story  ", [a.id, b.id, c.id], expected_parent_ids={c.id: old_story.id})
    story = result.story
    assert (story.kind, story.title, story.status, story.egregoreProjectId) == ("story", "New story", "todo", p)
    assert story.ref and story.ref not in {a.ref, b.ref, c.ref}
    stored = _list()
    for item in (a, b, c):
        assert stored[item.id].parent_id == story.id
        assert stored[item.id].ref == item.ref
    assert stored[a.id].status == "in_progress"
    assert events[-1][1] == {"id": story.id, "created": True, "grouped": [a.id, b.id, c.id]}
    # A chosen column is a column of the board.
    assert _group(p, "In flight", [_create("D", egregoreProjectId=p).id], status="in_progress").story.status == "in_progress"


def test_grouping_advances_each_tickets_write_clock_at_same_millisecond(events: list, monkeypatch: pytest.MonkeyPatch) -> None:
    p = _project("Group write ordering")
    ticket = _create("A", egregoreProjectId=p)
    monkeypatch.setattr("lens.domains.projects.action_items.time.time", lambda: ticket.updatedAt / 1000)
    result = _group(p, "New story", [ticket.id])
    assert result.items[0].updatedAt > ticket.updatedAt


def test_group_into_a_story_refuses_as_a_whole(events: list) -> None:
    p = _project("Refuse")
    other = _project("Other")
    a = _create("A", egregoreProjectId=p)
    foreign = _create("F", egregoreProjectId=other)
    idea = _create("I", egregoreProjectId=p, idea=True)
    parent = _create("P", egregoreProjectId=p)
    _create("Child", egregoreProjectId=p, parent_id=parent.id)
    epic = _create("E", egregoreProjectId=p, kind="epic")
    before = {item.id: (item.parent_id, item.updatedAt) for item in _list().values()}
    for ids, match in (
        ([a.id, foreign.id], "another project"),
        ([a.id, idea.id], "in Ideas"),
        ([a.id, parent.id], "subtasks of its own"),
        ([a.id, epic.id], "is a epic"),
        ([a.id, a.id], "picked once"),
        ([], "at least one"),
        ([a.id, "missing"], "not found"),
    ):
        with pytest.raises(RuntimeError, match=match):
            _group(p, "Story", ids)
    with pytest.raises(RuntimeError, match="cannot be empty"):
        _group(p, "   ", [a.id])
    with pytest.raises(RuntimeError, match="unknown column"):
        _group(p, "Story", [a.id], status="nope")
    after = {item.id: (item.parent_id, item.updatedAt) for item in _list().values()}
    assert after == before


def test_a_repeat_group_never_makes_a_second_story_or_moves_the_tickets(events: list) -> None:
    p = _project("Repeat")
    a = _create("A", egregoreProjectId=p)
    b = _create("B", egregoreProjectId=p)
    seen = {a.id: a.updatedAt, b.id: b.updatedAt}
    first = _group(p, "Story", [a.id, b.id], expected_updated_at=seen)
    before = {item.id: (item.parent_id, item.updatedAt) for item in _list().values()}
    # The same submit again (the snapshot it was picked from is stale now).
    with pytest.raises(RuntimeError, match="changed since you picked it"):
        _group(p, "Story", [a.id, b.id], expected_updated_at=seen)
    # Without the snapshot, a ticket already in a story is still refused.
    with pytest.raises(RuntimeError, match="already in a story"):
        _group(p, "Story", [a.id, b.id])
    after = _list()
    assert {item.id: (item.parent_id, item.updatedAt) for item in after.values()} == before
    assert [item for item in after.values() if item.kind == "story"] == [after[first.story.id]]


def test_grouping_refuses_a_ticket_changed_since_it_was_picked(events: list) -> None:
    p = _project("Stale")
    a = _create("A", egregoreProjectId=p)
    picked = a.updatedAt
    _update(a.id, {"title": "A, edited"})
    with pytest.raises(RuntimeError, match="changed since you picked it"):
        _group(p, "Story", [a.id], expected_updated_at={a.id: picked})
    assert _list()[a.id].parent_id is None


def test_reparenting_needs_the_current_story_as_intent(events: list) -> None:
    p = _project("Reparent")
    old = _create("Old", egregoreProjectId=p, kind="story")
    sub = _create("Sub", egregoreProjectId=p, parent_id=old.id)
    other = _create("Other", egregoreProjectId=p, kind="story")
    with pytest.raises(RuntimeError, match="already in a story"):
        _group(p, "New", [sub.id], expected_parent_ids={sub.id: other.id})
    moved = _group(p, "New", [sub.id], expected_parent_ids={sub.id: old.id})
    assert _list()[sub.id].parent_id == moved.story.id
