"""Stories and subtasks: ``parent_id``, one level (C37 "Stories and subtasks").

Checked inside every write transaction: a parent is an existing ticket of
the same project (or both have none), never the ticket itself, never itself
a subtask, and a ticket with subtasks never becomes one. A story with
subtasks cannot move to another project or be deleted until they are
detached or moved; a subtask moved to another project is detached
(reported), unless the same write names a valid parent there. An unchanged
``parent_id`` is an echo: an unrelated edit never re-validates or rewrites a
stored edge. Child progress never changes the story.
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
    # B3 (stale: the action_items_changed notice became the lane event
    # with the same payload): record the board lane's events, (type, payload).
    from lens.domains.projects.tests import board_lane_support as lane_support

    lane_support.attach(db_path)
    recorded: list[tuple[str, dict[str, Any]]] = []
    lane_support.subscribe(lambda env: recorded.append((env.type, env.payload)))
    yield recorded
    lane_support.detach()


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _create(title: str = "Task", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(id="", title=title, createdAt=now, updatedAt=now, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _update(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def _delete(item_id: str) -> Any:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=item_id), _FakeHandle()))


def _parents(tmp_path: Path) -> dict[str, tuple[Any, Any]]:
    """(SQL parent_id, item_json parent_id) by id."""
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        return {
            str(row[0]): (row[1], json.loads(row[2]).get("parent_id"))
            for row in conn.execute("SELECT id, parent_id, item_json FROM action_items")
        }
    finally:
        conn.close()


def test_a_subtask_belongs_to_a_story_of_the_same_project(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    story = _create("Story", egregoreProjectId=alpha)
    child = _create("Slice", egregoreProjectId=alpha, parent_id=story.id)
    assert child.parent_id == story.id
    assert _parents(tmp_path)[child.id] == (story.id, story.id)
    with pytest.raises(RuntimeError, match="same project"):
        _create("Elsewhere", egregoreProjectId=beta, parent_id=story.id)
    with pytest.raises(RuntimeError, match="not found"):
        _create("Orphan", egregoreProjectId=alpha, parent_id="no-such-ticket")
    # Tickets with no project may form a story too.
    loose = _create("Loose story")
    assert _create("Loose slice", parent_id=loose.id).parent_id == loose.id


def test_one_level_no_self_no_cycle(events: Any) -> None:
    project = _project("P")
    story = _create("Story", egregoreProjectId=project)
    child = _create("Slice", egregoreProjectId=project, parent_id=story.id)
    other = _create("Other", egregoreProjectId=project)
    with pytest.raises(RuntimeError, match="own"):
        _update(other.id, {"parent_id": other.id})
    with pytest.raises(RuntimeError, match="one level"):
        _create("Grandchild", egregoreProjectId=project, parent_id=child.id)
    with pytest.raises(RuntimeError, match="has subtasks"):
        _update(story.id, {"parent_id": other.id})
    # Re-parenting a subtask under another story, and detaching it, are fine.
    assert _update(child.id, {"parent_id": other.id}).parent_id == other.id
    assert _update(child.id, {"parent_id": None}).parent_id is None


def test_a_story_with_subtasks_cannot_move_or_be_deleted(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    story = _create("Story", egregoreProjectId=alpha)
    child = _create("Slice", egregoreProjectId=alpha, parent_id=story.id)
    events.clear()
    with pytest.raises(RuntimeError, match="subtasks"):
        _update(story.id, {"egregoreProjectId": beta})
    with pytest.raises(RuntimeError, match="subtasks"):
        _delete(story.id)
    assert events == []
    assert story.id in _parents(tmp_path)
    _update(child.id, {"parent_id": None})
    assert _update(story.id, {"egregoreProjectId": beta}).egregoreProjectId == beta
    assert _delete(story.id) is True


def test_a_subtask_moved_to_another_project_is_detached_and_reported(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    story = _create("Story", egregoreProjectId=alpha)
    child = _create("Slice", egregoreProjectId=alpha, parent_id=story.id)
    events.clear()
    moved = _update(child.id, {"egregoreProjectId": beta})
    assert moved.parent_id is None
    assert _parents(tmp_path)[child.id] == (None, None)
    assert events[-1][1]["parentChanged"] == {"parentId": None, "previousParentId": story.id, "detached": True}
    # The same write may name a story of the new project.
    beta_story = _create("Beta story", egregoreProjectId=beta)
    back = _create("Slice 2", egregoreProjectId=alpha, parent_id=story.id)
    rehomed = _update(back.id, {"egregoreProjectId": beta, "parent_id": beta_story.id})
    assert rehomed.parent_id == beta_story.id


def test_an_unchanged_parent_is_an_echo_and_a_stored_edge_is_never_rewritten(tmp_path: Path, events: Any) -> None:
    project = _project("P")
    story = _create("Story", egregoreProjectId=project)
    child = _create("Slice", egregoreProjectId=project, parent_id=story.id)
    echoed = _update(child.id, {**child.model_dump(), "title": "Slice, renamed"})
    assert echoed.parent_id == story.id
    # A legacy edge that breaks the rules (here: to a missing ticket) is kept on an unrelated edit.
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        (item_json,) = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (child.id,)).fetchone()
        item = json.loads(item_json)
        item["parent_id"] = "gone"
        conn.execute("UPDATE action_items SET parent_id = 'gone', item_json = ? WHERE id = ?", (json.dumps(item), child.id))
        conn.commit()
    finally:
        conn.close()
    _update(child.id, {"title": "Unrelated"})
    assert _parents(tmp_path)[child.id] == ("gone", "gone")


def test_subtask_progress_never_changes_the_story(events: Any) -> None:
    project = _project("P")
    story = _create("Story", egregoreProjectId=project, status="in_progress")
    for n in range(2):
        child = _create(f"Slice {n}", egregoreProjectId=project, parent_id=story.id)
        _update(child.id, {"status": "done"})
    from lens.domains.projects.action_items import action_items_list_impl

    listed = {item.id: item for item in _run(action_items_list_impl(_FakeHandle())).items}
    assert (listed[story.id].status, listed[story.id].completedAt) == ("in_progress", None)


@pytest.mark.parametrize("general_parent", [False, True])
def test_cross_shape_parent_refused_inside_transaction(events, general_parent):
    general = {"workShape": "general"}
    parent = _create("Parent", metadata=general if general_parent else {})
    child_shape = {} if general_parent else general
    child = _create("Child", metadata=child_shape)
    hint = "lens-cmd task-board" if general_parent else "lens-cmd projects ticket"
    with pytest.raises(ValueError, match=hint):
        _create("Another", parent_id=parent.id, metadata=child_shape)
    with pytest.raises(ValueError, match=hint):
        _update(child.id, {"parent_id": parent.id})


def test_board_reads_reflect_detached_reparented_moved_and_grouped_subtasks(
    tmp_path: Path, events: Any
) -> None:
    from lens.domains.board.service import (
        _list_lens_items_direct_conn,
        _project_single_lens_item,
    )
    from lens.domains.projects.action_items import action_items_group_into_story_impl
    from lens.schemas import ActionItemsGroupIntoStoryArgs

    def read_parent(item_id: str) -> str | None:
        got = _project_single_lens_item(item_id)
        conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
        try:
            listed, _ = _list_lens_items_direct_conn(conn)
        finally:
            conn.close()
        from_list = next(item for item in listed if item["id"] == item_id)
        assert got["parent_id"] == from_list["parent_id"]
        return got["parent_id"]

    alpha = _project("Alpha")
    beta = _project("Beta")
    story_a = _create("Story A", egregoreProjectId=alpha)
    story_b = _create("Story B", egregoreProjectId=alpha)
    child = _create("Child task", egregoreProjectId=alpha, parent_id=story_a.id)
    assert read_parent(child.id) == story_a.id

    # Re-parent child from Story A -> Story B
    _update(child.id, {"parent_id": story_b.id})
    assert read_parent(child.id) == story_b.id

    # Detach child completely
    _update(child.id, {"parent_id": None})
    assert read_parent(child.id) is None

    # Attach to Story A, then move to project Beta (must stay detached on board read)
    _update(child.id, {"parent_id": story_a.id})
    assert read_parent(child.id) == story_a.id
    _update(child.id, {"egregoreProjectId": beta})
    assert read_parent(child.id) is None

    # Move back to Alpha under Story A, then move to Ideas (must stay detached on board read)
    _update(child.id, {"egregoreProjectId": alpha, "parent_id": story_a.id})
    assert read_parent(child.id) == story_a.id
    _update(child.id, {"idea": True})
    assert read_parent(child.id) is None

    # Group standalone ticket into a new story (board read must show the new story as parent)
    solo = _create("Solo ticket", egregoreProjectId=alpha)
    grouped = _run(
        action_items_group_into_story_impl(
            ActionItemsGroupIntoStoryArgs(
                title="Grouped story",
                item_ids=[solo.id],
                project_id=alpha,
                expected_updated_at={solo.id: solo.updatedAt},
            ),
            _FakeHandle(),
        )
    )
    assert read_parent(solo.id) == grouped.story.id
