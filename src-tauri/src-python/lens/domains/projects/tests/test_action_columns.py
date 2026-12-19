"""User-defined Action Board columns (C37 "Columns").

Columns are project data keyed by (project scope, column id); the scope is a
project id, or "" for tickets with no project. A scope with no stored columns
reads the seven built-ins (pinned kinds below) with fallback ``todo``; the
first column write materialises them. Lens meaning comes from a column's
KIND, never its name. Stored status values are never rewritten silently: an
unknown or legacy value is served projected, with the original exposed as
``statusRaw``, and kept on unrelated edits and on echoes of the projection.
Writes refuse unknown or foreign ids before normalisation. Entering a done
column stamps ``completedAt``; moving between two done columns keeps it;
leaving done clears it.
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
    ("paused", "waiting"),
    ("in_review", "review"),
    ("ready", "review"),
    ("blocked", "waiting"),
    ("done", "done"),
    ("cancelled", "dropped"),
]


def test_every_scope_reads_the_seven_built_ins_with_pinned_kinds(events: Any) -> None:
    project = _project("P")
    for scope in (project, ""):
        result = _columns(scope)
        assert result.project_scope == scope
        assert [(c.id, c.kind) for c in result.columns] == BUILT_INS
        assert result.fallback_id == "todo"
    assert events == []  # reading writes nothing


def test_a_column_is_project_data_keyed_by_scope(events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    added = _add(alpha, "Waiting on QA", "waiting", "amber")
    column = added.columns[-1]
    assert (column.name, column.kind, column.colour) == ("Waiting on QA", "waiting", "amber")
    assert column.id.startswith("col_")
    assert column.id in _ids(alpha)
    assert column.id not in _ids(beta)
    assert column.id not in _ids("")
    assert events[-1] == (f"column:{alpha}|{column.id}", {"kind": "column", "change": "created", "projectScope": alpha, "columnId": column.id})
    # Unprojected tickets have their own set.
    loose = _add("", "Someday", "not_started").columns[-1]
    assert loose.id in _ids("") and loose.id not in _ids(alpha)


@pytest.mark.parametrize(
    "fields",
    [
        {"name": "", "kind": "active"},
        {"name": "x" * 65, "kind": "active"},
        {"name": "Bad\u0007", "kind": "active"},
        {"name": "Fine", "kind": "finished"},
        {"name": "Fine", "kind": "active", "colour": "chartreuse"},
    ],
)
def test_invalid_columns_are_refused_and_nothing_is_written(events: Any, fields: dict[str, Any]) -> None:
    project = _project("P")
    with pytest.raises(Exception):
        _add(project, **fields)
    assert _ids(project) == [c for c, _ in BUILT_INS]
    assert events == []


def test_unknown_scope_is_refused(events: Any) -> None:
    with pytest.raises(RuntimeError, match="project not found"):
        _add("no-such-project", "X", "active")


def test_rename_recolour_and_reorder(events: Any) -> None:
    project = _project("P")
    _edit(project, "in_review", name="Checking", colour="purple")
    by_id = {c.id: c for c in _columns(project).columns}
    assert (by_id["in_review"].name, by_id["in_review"].colour, by_id["in_review"].kind) == ("Checking", "purple", "review")
    order = list(reversed(_ids(project)))
    assert [c.id for c in _reorder(project, order).columns] == order
    for bad in (order[:-1], order + ["todo"], order[:-1] + ["col_missing"]):
        with pytest.raises(RuntimeError, match="every column"):
            _reorder(project, bad)
    assert _ids(project) == order


def test_status_writes_accept_only_this_scopes_columns(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    qa = _add(alpha, "QA", "review").columns[-1].id
    item = _create(egregoreProjectId=alpha, status=qa)
    assert item.status == qa
    assert _raw(tmp_path, item.id)[:2] == (qa, qa)
    with pytest.raises(RuntimeError) as refused:
        _create(egregoreProjectId=beta, status=qa)
    message = str(refused.value)
    assert qa in message or "choose one of" in message
    assert "choose one of: backlog, todo, in_progress, paused, in_review, ready, blocked, done, cancelled" in message
    with pytest.raises(RuntimeError, match="choose one of"):
        _update(item.id, {"status": "finished"})
    assert _raw(tmp_path, item.id)[:2] == (qa, qa)


def test_a_new_item_without_status_takes_the_scope_fallback(events: Any) -> None:
    project = _project("P")
    assert _create(egregoreProjectId=project, status="").status == "todo"
    _fallback(project, "backlog")
    assert _create(egregoreProjectId=project, status="").status == "backlog"
    with pytest.raises(RuntimeError, match="not started"):
        _fallback(project, "in_progress")
    assert _columns(project).fallback_id == "backlog"


def test_unknown_and_legacy_stored_values_are_projected_never_rewritten(tmp_path: Path, events: Any) -> None:
    project = _project("P")
    odd = _create("Odd", egregoreProjectId=project, status="todo")
    legacy = _create("Legacy", egregoreProjectId=project, status="todo")
    _store_raw_status(tmp_path, odd.id, "weird")
    _store_raw_status(tmp_path, legacy.id, "doing")
    listed = _list()
    assert (listed[odd.id].status, listed[odd.id].statusRaw) == ("todo", "weird")
    assert (listed[legacy.id].status, listed[legacy.id].statusRaw) == ("in_progress", "doing")
    # An unrelated edit, and an echo of the projection (the board sends whole items), keep the stored value.
    _update(odd.id, {"title": "Odd, renamed"})
    _update(legacy.id, {**listed[legacy.id].model_dump(), "title": "Legacy, renamed"})
    assert _raw(tmp_path, odd.id)[:2] == ("weird", "weird")
    assert _raw(tmp_path, legacy.id)[:2] == ("doing", "doing")
    # An explicit change writes the new id.
    _update(odd.id, {"status": "in_progress"})
    assert _raw(tmp_path, odd.id)[:2] == ("in_progress", "in_progress")
    assert _list()[odd.id].statusRaw is None


def test_completion_follows_the_kind_done_is_not_dropped(tmp_path: Path, events: Any) -> None:
    project = _project("P")
    shipped = _add(project, "Shipped", "done").columns[-1].id
    item = _create(egregoreProjectId=project, status="in_progress")
    assert item.completedAt is None
    done = _update(item.id, {"status": "done"})
    assert isinstance(done.completedAt, int)
    # Between two done columns the completion time stays.
    time.sleep(0.01)
    moved = _update(item.id, {"status": shipped})
    assert moved.completedAt == done.completedAt
    assert _raw(tmp_path, item.id)[2] is not None
    # Dropped is not done.
    dropped = _update(item.id, {"status": "cancelled"})
    assert dropped.completedAt is None
    assert _raw(tmp_path, item.id)[2] is None


def test_delete_moves_cards_atomically_to_a_validated_same_scope_destination(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    shipped = _add(alpha, "Shipped", "done").columns[-1].id
    beta_col = _add(beta, "Elsewhere", "active").columns[-1].id
    cards = [_create(f"Card {n}", egregoreProjectId=alpha, status=shipped) for n in range(3)]
    for bad in ("col_missing", beta_col, shipped):
        with pytest.raises(RuntimeError):
            _remove(alpha, shipped, bad)
    assert shipped in _ids(alpha)
    assert {_list()[c.id].status for c in cards} == {shipped}
    events.clear()
    result = _remove(alpha, shipped, "in_progress")
    assert shipped not in [c.id for c in result.columns]
    listed = _list()
    for card in cards:
        assert listed[card.id].status == "in_progress"
        assert listed[card.id].completedAt is None  # left done
        assert _raw(tmp_path, card.id)[:2] == ("in_progress", "in_progress")
    assert events == [(
        f"column:{alpha}|{shipped}",
        {"kind": "column", "change": "deleted", "projectScope": alpha, "columnId": shipped, "destinationId": "in_progress", "movedTaskCount": 3},
    )]


def test_the_fallback_cannot_be_deleted_or_leave_not_started(events: Any) -> None:
    project = _project("P")
    with pytest.raises(RuntimeError, match="fallback"):
        _remove(project, "todo", "backlog")
    with pytest.raises(RuntimeError, match="fallback"):
        _edit(project, "todo", kind="active")
    _fallback(project, "backlog")
    _remove(project, "todo", "backlog")
    assert "todo" not in _ids(project)


def test_a_kind_change_applies_completion_to_the_columns_cards(events: Any) -> None:
    project = _project("P")
    item = _create(egregoreProjectId=project, status="in_review")
    assert _edit(project, "in_review", kind="done").columns
    assert isinstance(_list()[item.id].completedAt, int)
    _edit(project, "in_review", kind="review")
    assert _list()[item.id].completedAt is None


def test_a_project_move_keeps_the_id_it_has_else_the_fallback_and_reports_kind_changes(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    kept = _create("Kept", egregoreProjectId=alpha, status="in_review")
    moved = _update(kept.id, {"egregoreProjectId": beta})
    assert moved.status == "in_review"
    custom = _add(alpha, "Shipped", "done").columns[-1].id
    item = _create("Custom", egregoreProjectId=alpha, status=custom)
    assert isinstance(item.completedAt, int)
    events.clear()
    moved = _update(item.id, {"egregoreProjectId": beta})
    assert moved.status == "todo"
    assert moved.completedAt is None
    assert _raw(tmp_path, item.id)[:2] == ("todo", "todo")
    assert events[-1][1]["statusChanged"] == {"from": custom, "to": "todo", "fromKind": "done", "toKind": "not_started"}


def test_identical_custom_ids_with_different_kinds_report_the_effective_kind_change(tmp_path: Path, events: Any) -> None:
    alpha, beta = _project("Alpha"), _project("Beta")
    # Same built-in id, different kinds in two scopes.
    _edit(beta, "in_review", kind="done")
    item = _create(egregoreProjectId=alpha, status="in_review")
    assert item.completedAt is None
    events.clear()
    moved = _update(item.id, {"egregoreProjectId": beta})
    assert moved.status == "in_review"
    assert isinstance(moved.completedAt, int)
    assert events[-1][1]["statusChanged"] == {"from": "in_review", "to": "in_review", "fromKind": "review", "toKind": "done"}
    back = _update(item.id, {"egregoreProjectId": alpha})
    assert back.completedAt is None  # leaving done


def test_failed_column_writes_emit_nothing(events: Any) -> None:
    project = _project("P")
    for attempt in (
        lambda: _add(project, "", "active"),
        lambda: _edit(project, "col_missing", name="X"),
        lambda: _reorder(project, ["todo"]),
        lambda: _remove(project, "todo", "done"),
        lambda: _fallback(project, "done"),
    ):
        with pytest.raises(Exception):
            attempt()
    assert events == []


# ---------------------------------------------------------------------------
# T-1170 B3: lens.action-board/items
# ---------------------------------------------------------------------------

@pytest.fixture
def lane(tmp_path: Path, events: Any) -> dict[str, Any]:
    raw: list[Any] = []
    lane_support.subscribe(raw.append)
    return {"events": raw, "db": tmp_path / "ui-cache.sqlite3"}


def _column_seq(lane: dict[str, Any], scope: str, column_id: str) -> Any:
    return lane_support.last_seq(lane["db"], "action_columns", column_id, project_scope=scope)


def test_the_old_column_notice_is_gone() -> None:
    import lens.domains.projects.action_columns as columns_mod

    assert "emit_change" not in vars(columns_mod)


def test_create_update_and_fallback_queue_one_board_event_each_and_set_last_seq(lane: dict[str, Any]) -> None:
    project = _project("Lane")
    column = _add(project, "QA", "review").columns[-1].id
    assert lane_support.board_events(lane["events"]) == [
        ("board.changed", f"column:{project}|{column}",
         {"kind": "column", "change": "created", "projectScope": project, "columnId": column}),
    ]
    assert _column_seq(lane, project, column) == lane["events"][-1].seq

    _edit(project, column, name="Checking")
    assert len(lane["events"]) == 2
    updated = lane["events"][-1]
    assert (updated.key, updated.payload) == (
        f"column:{project}|{column}", {"kind": "column", "change": "updated", "projectScope": project, "columnId": column})
    assert _column_seq(lane, project, column) == updated.seq

    _fallback(project, "backlog")
    assert len(lane["events"]) == 3
    fallback = lane["events"][-1]
    assert (fallback.key, fallback.payload) == (
        f"column:{project}|backlog", {"kind": "column", "change": "fallback", "projectScope": project, "columnId": "backlog"})
    assert _column_seq(lane, project, "backlog") == fallback.seq


def test_a_kind_change_stamps_every_rewritten_ticket(lane: dict[str, Any]) -> None:
    project = _project("Kinds")
    rewritten = [_create(f"R{n}", egregoreProjectId=project, status="in_review") for n in range(2)]
    untouched = _create("U", egregoreProjectId=project, status="todo")
    untouched_seq = lane_support.last_seq(lane["db"], "action_items", untouched.id)
    before = len(lane["events"])
    _edit(project, "in_review", kind="done")
    assert len(lane["events"]) == before + 1
    event = lane["events"][-1]
    assert (event.key, event.payload) == (f"column:{project}|in_review", {
        "kind": "column", "change": "updated", "projectScope": project, "columnId": "in_review",
        "rewrittenTaskCount": 2})
    assert _column_seq(lane, project, "in_review") == event.seq
    for item in rewritten:
        assert lane_support.last_seq(lane["db"], "action_items", item.id) == event.seq
    assert lane_support.last_seq(lane["db"], "action_items", untouched.id) == untouched_seq


def test_reorder_queues_one_event_and_stamps_the_scopes_columns(lane: dict[str, Any]) -> None:
    project = _project("Order")
    order = list(reversed(_ids(project)))
    _reorder(project, order)
    assert len(lane["events"]) == 1
    event = lane["events"][-1]
    assert (event.type, event.key) == ("board.changed", f"column:order:{project}")
    assert event.payload == {"kind": "column", "change": "reordered", "projectScope": project, "columnIds": order}
    for column_id in order:
        assert _column_seq(lane, project, column_id) == event.seq


def test_delete_leaves_a_tombstone_and_stamps_the_moved_tickets(lane: dict[str, Any]) -> None:
    from lens.bus import default_bus

    project = _project("Delete")
    shipped = _add(project, "Shipped", "done").columns[-1].id
    cards = [_create(f"C{n}", egregoreProjectId=project, status=shipped) for n in range(2)]
    cursor = lane["events"][-1].seq
    before = len(lane["events"])
    _remove(project, shipped, "in_progress")
    assert len(lane["events"]) == before + 1
    event = lane["events"][-1]
    assert (event.type, event.key) == ("board.changed", f"column:{project}|{shipped}")
    assert event.payload == {"kind": "column", "change": "deleted", "projectScope": project, "columnId": shipped,
                             "destinationId": "in_progress", "movedTaskCount": 2}
    assert lane_support.tombstone_keys(default_bus(), cursor) == [f"column:{project}|{shipped}"]
    for card in cards:
        assert lane_support.last_seq(lane["db"], "action_items", card.id) == event.seq


def test_a_rolled_back_column_write_queues_nothing(lane: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    project = _project("Rollback")
    column = _add(project, "QA", "review").columns[-1].id
    card = _create("Card", egregoreProjectId=project, status=column)
    seq, head = _column_seq(lane, project, column), lane_support.head_seq(lane["db"])
    card_seq = lane_support.last_seq(lane["db"], "action_items", card.id)
    staged = lane_support.fail_after_stage(monkeypatch)
    before = len(lane["events"])
    for write in (
        lambda: _add(project, "Never", "active"),
        lambda: _edit(project, column, kind="done"),
        lambda: _reorder(project, list(reversed(_ids(project)))),
        lambda: _remove(project, column, "todo"),
        lambda: _fallback(project, "backlog"),
    ):
        with pytest.raises(lane_support.StagedThenFailed):
            write()
    assert len(staged) == 5 and all(isinstance(s, int) for s in staged)
    assert len(lane["events"]) == before
    assert lane_support.head_seq(lane["db"]) == head
    assert _column_seq(lane, project, column) == seq
    assert lane_support.last_seq(lane["db"], "action_items", card.id) == card_seq
    assert column in _ids(project) and _columns(project).fallback_id == "todo"


def test_columns_list_resolves_unique_project_name_and_logs(
    tmp_path: Path, events: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr(
        "lens.domains.projects.action_columns.emit_lens_nexus_event",
        lambda **kw: emitted.append(kw),
    )
    nexus_id = _project("Nexus")
    qa_col = _add(nexus_id, "QA", "review").columns[-1].id

    res = _columns("Nexus")
    assert res.project_scope == nexus_id
    assert qa_col in [c.id for c in res.columns]
    # Case-insensitive lookup also resolves cleanly.
    res_lower = _columns("nexus")
    assert res_lower.project_scope == nexus_id
    assert any(
        kw.get("event") == "action_columns.scope_resolved_by_name"
        and kw.get("data", {}).get("resolved_project_id") == nexus_id
        for kw in emitted
    )

    # Ambiguous whitespace-colliding duplicate active project names still refuse cleanly.
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, 1, 1, 'active')",
            ("dup-1", "DuplicateName"),
        )
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, 1, 1, 'active')",
            ("dup-2", " DuplicateName "),
        )
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(RuntimeError, match="project not found: DuplicateName"):
        _columns("DuplicateName")
    assert any(kw.get("event") == "action_columns.scope_not_found" for kw in emitted)


def test_action_items_normalize_and_repair_named_project_ids(
    tmp_path: Path, events: Any
) -> None:
    nexus_id = _project("Nexus")

    # 1. Creating a ticket with project name in egregoreProjectId stores the canonical UUID.
    created = _create("Normalize project name on create", egregoreProjectId="Nexus")
    assert created.egregoreProjectId == nexus_id
    assert created.project == "Nexus"

    # 2. Legacy poisoned row directly in SQLite (project_id = 'Nexus') is served
    # with the canonical UUID and repaired in place on action_items_list.
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        raw_payload = json.loads(
            conn.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        raw_payload["egregoreProjectId"] = "Nexus"
        conn.execute(
            "UPDATE action_items SET project_id = 'Nexus', item_json = ? WHERE id = ?",
            (json.dumps(raw_payload), created.id),
        )
        conn.commit()
    finally:
        conn.close()

    listed = _list()
    assert listed[created.id].egregoreProjectId == nexus_id
    assert listed[created.id].project == "Nexus"

    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        stored_pid, stored_json = conn.execute(
            "SELECT project_id, item_json FROM action_items WHERE id = ?",
            (created.id,),
        ).fetchone()
    finally:
        conn.close()
    assert stored_pid == nexus_id
    assert json.loads(stored_json)["egregoreProjectId"] == nexus_id


def test_create_and_update_reject_ambiguous_and_unknown_projects(
    tmp_path: Path, events: Any
) -> None:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    valid_id = _project("ValidOne")
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES ('dup-a', 'Nexus', 1, 1, 'active')"
        )
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES ('dup-b', ' Nexus ', 1, 1, 'active')"
        )
        conn.commit()
    finally:
        conn.close()

    with pytest.raises(RuntimeError, match="ambiguous project name"):
        _create("Should refuse ambiguous", egregoreProjectId="Nexus")
    with pytest.raises(RuntimeError, match="project not found"):
        _create("Should refuse unknown", egregoreProjectId="DoesNotExist")

    item = _create("Valid item", egregoreProjectId=valid_id)
    with pytest.raises(RuntimeError, match="ambiguous project name"):
        _run(action_item_update_impl(ActionItemUpdateArgs(id=item.id, patch={"egregoreProjectId": "Nexus"}), _FakeHandle()))
    with pytest.raises(RuntimeError, match="project not found"):
        _run(action_item_update_impl(ActionItemUpdateArgs(id=item.id, patch={"egregoreProjectId": "Ghost"}), _FakeHandle()))
    assert _list()[item.id].egregoreProjectId == valid_id


def test_repair_preserves_corrupt_json_syncs_mirrors_publishes_after_commit_and_updates_head_seq(
    tmp_path: Path, events: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.projects import board_lane
    from lens.domains.projects.action_items import _action_items_list_sync
    from lens.domains.projects.project_scope import repair_named_project_ids_in_conn

    # 1. Timber's repro: corrupt action_items JSON preserved verbatim; valid board_items JSON updated;
    #    bounded scan skips valid rows cleanly; log emits strictly after COMMIT.
    mem = sqlite3.connect(":memory:")
    mem.executescript(
        """
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, status TEXT);
        INSERT INTO projects VALUES ('A', 'Nexus', 'active');
        CREATE TABLE action_items (id TEXT PRIMARY KEY, project_id TEXT, item_json TEXT);
        CREATE TABLE board_items (id TEXT PRIMARY KEY, project_id TEXT, item_json TEXT);
        INSERT INTO action_items VALUES ('corrupt-0', 'Nexus', '{broken');
        INSERT INTO board_items VALUES ('corrupt-0', 'Nexus', '{"egregoreProjectId":"Nexus"}');
        INSERT INTO action_items VALUES ('valid-1', 'Nexus', '{"id":"valid-1","egregoreProjectId":"Nexus"}');
        INSERT INTO board_items VALUES ('valid-1', 'Nexus', '{"id":"valid-1","egregoreProjectId":"Nexus"}');
        """
    )
    mem.executemany(
        "INSERT INTO action_items VALUES (?, ?, ?)",
        [(f"ok-{i}", "A", json.dumps({"id": f"ok-{i}", "egregoreProjectId": "A"})) for i in range(500)],
    )
    mem.commit()

    log_events: list[tuple[bool, dict[str, Any]]] = []
    with monkeypatch.context() as mp:
        mp.setattr(
            "lens.domains.projects.project_scope.emit_lens_nexus_event",
            lambda **kw: log_events.append((bool(mem.in_transaction), kw)),
        )
        res = repair_named_project_ids_in_conn(mem, batch_size=50)
    assert res["action_items"] == 1
    assert res["board_items"] == 2
    assert res["malformed_skipped"] == 1
    # Corrupt action_items record preserved untouched (NOT overwritten with two-field JSON!).
    assert mem.execute("SELECT project_id, item_json FROM action_items WHERE id = 'corrupt-0'").fetchone() == (
        "Nexus",
        "{broken",
    )
    # Valid board_items mirror updated (both project_id AND item_json!).
    b0_pid, b0_json = mem.execute("SELECT project_id, item_json FROM board_items WHERE id = 'corrupt-0'").fetchone()
    assert b0_pid == "A"
    assert json.loads(b0_json)["egregoreProjectId"] == "A"
    # Valid action_items + board_items updated together.
    a1_pid, a1_json = mem.execute("SELECT project_id, item_json FROM action_items WHERE id = 'valid-1'").fetchone()
    b1_pid, b1_json = mem.execute("SELECT project_id, item_json FROM board_items WHERE id = 'valid-1'").fetchone()
    assert (a1_pid, b1_pid) == ("A", "A")
    assert json.loads(a1_json)["egregoreProjectId"] == "A"
    assert json.loads(b1_json)["egregoreProjectId"] == "A"
    # Every log event fired strictly AFTER commit (in_transaction == False).
    assert all(in_tx is False for in_tx, _ in log_events)
    assert any(ev.get("event") == "action_items.named_project_id_malformed_json" for _, ev in log_events)
    assert any(ev.get("event") == "action_items.named_project_ids_repaired" for _, ev in log_events)
    mem.close()

    # 2. Verify rollback emits NO event and NO board_lane.committed() call.
    log_events.clear()
    committed_calls: list[int] = []
    rollback_db = sqlite3.connect(":memory:")
    rollback_db.executescript(
        """
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, status TEXT);
        INSERT INTO projects VALUES ('A', 'Nexus', 'active');
        CREATE TABLE action_items (id TEXT PRIMARY KEY, project_id TEXT, item_json TEXT);
        INSERT INTO action_items VALUES ('rb-1', 'Nexus', '{"id":"rb-1","egregoreProjectId":"Nexus"}');
        CREATE TRIGGER fail_update BEFORE UPDATE ON action_items BEGIN SELECT RAISE(ABORT, 'boom'); END;
        """
    )
    rollback_db.commit()
    with monkeypatch.context() as mp:
        mp.setattr(
            "lens.domains.projects.project_scope.emit_lens_nexus_event",
            lambda **kw: log_events.append((bool(rollback_db.in_transaction), kw)),
        )
        mp.setattr(board_lane, "committed", lambda: committed_calls.append(1))
        with pytest.raises(sqlite3.IntegrityError, match="boom"):
            repair_named_project_ids_in_conn(rollback_db)
    assert committed_calls == []
    assert log_events == []
    assert rollback_db.execute("SELECT project_id FROM action_items WHERE id = 'rb-1'").fetchone()[0] == "Nexus"
    rollback_db.close()

    # 3. Verify _action_items_list_sync publishes board_lane changes + last_seq and returns post-repair headSeq.
    nexus_id = _project("Nexus")
    created = _create("HeadSeq post-repair check", egregoreProjectId=nexus_id)
    db_file = tmp_path / "ui-cache.sqlite3"
    conn = sqlite3.connect(db_file)
    try:
        raw_payload = json.loads(
            conn.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        raw_payload["egregoreProjectId"] = "Nexus"
        conn.execute(
            "UPDATE action_items SET project_id = 'Nexus', item_json = ? WHERE id = ?",
            (json.dumps(raw_payload), created.id),
        )
        conn.execute(
            "UPDATE board_items SET project_id = 'Nexus' WHERE id = ?",
            (created.id,),
        )
        conn.commit()
        head_before_row = conn.execute(
            "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
            (board_lane.LANE,),
        ).fetchone()
        head_before = int(head_before_row[0]) if head_before_row else 0
    finally:
        conn.close()

    result = _action_items_list_sync(include_archived=False)
    conn = sqlite3.connect(db_file)
    try:
        head_after_row = conn.execute(
            "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
            (board_lane.LANE,),
        ).fetchone()
        head_after = int(head_after_row[0]) if head_after_row else 0
        row_seq = conn.execute("SELECT last_seq FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
    finally:
        conn.close()
    # T-1879 r3: _action_items_list_sync keeps the original snapshot headSeq
    # watermark (not the post-repair head_after), so any concurrent insert
    # between the snapshot read and repair is never skipped by subscribers.
    assert result.headSeq == head_before
    if head_before > 0:
        assert head_after > head_before
        assert row_seq == head_after


def test_list_keeps_snapshot_watermark_across_concurrent_insert(
    tmp_path: Path, events: Any, monkeypatch: pytest.MonkeyPatch
):
    """T-1879 r3 race #1 (Timber): a ticket inserted between the snapshot read and
    the post-snapshot repair must NOT be hidden behind a later headSeq."""
    from lens.domains.projects import action_items, board_lane, project_scope

    nexus_id = _project("Nexus")
    created = _create("Legacy named row", egregoreProjectId=nexus_id)
    db_file = tmp_path / "ui-cache.sqlite3"
    conn = sqlite3.connect(db_file)
    try:
        raw_payload = json.loads(
            conn.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        raw_payload["egregoreProjectId"] = "Nexus"
        conn.execute(
            "UPDATE action_items SET project_id = 'Nexus', item_json = ? WHERE id = ?",
            (json.dumps(raw_payload), created.id),
        )
        conn.commit()
    finally:
        conn.close()

    orig_repair = project_scope.repair_named_project_ids_in_conn
    inserted_id: list[str] = []

    def _repair_after_concurrent_insert(rconn, *args, **kwargs):
        concurrent = _create("Concurrent ticket", egregoreProjectId=nexus_id)
        inserted_id.append(concurrent.id)
        return orig_repair(rconn, *args, **kwargs)

    monkeypatch.setattr(project_scope, "repair_named_project_ids_in_conn", _repair_after_concurrent_insert)
    result = action_items._action_items_list_sync(include_archived=False)

    assert len(inserted_id) == 1
    returned_ids = {item.id for item in result.items}
    assert inserted_id[0] not in returned_ids
    conn = sqlite3.connect(db_file)
    try:
        concurrent_seq = conn.execute(
            "SELECT last_seq FROM action_items WHERE id = ?", (inserted_id[0],)
        ).fetchone()[0]
        head_now = conn.execute(
            "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?", (board_lane.LANE,)
        ).fetchone()[0]
    finally:
        conn.close()
    assert result.headSeq < int(concurrent_seq) <= int(head_now)


def test_repair_revalidates_project_ambiguity_under_write_lock(tmp_path):
    """T-1879 r3 race #2 (Timber): if a second active project with the same name is
    inserted between candidate scan and BEGIN IMMEDIATE, repair must skip the row
    under the write lock instead of writing a wrong canonical ID."""
    from lens.domains.projects.project_scope import repair_named_project_ids_in_conn

    db_file = tmp_path / "ambig-race.sqlite3"
    conn = sqlite3.connect(db_file)
    conn.execute("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, status TEXT)")
    conn.execute("CREATE TABLE action_items (id TEXT PRIMARY KEY, project_id TEXT, item_json TEXT, last_seq INTEGER)")
    conn.execute("INSERT INTO projects VALUES ('proj_a', 'Nexus', 'active')")
    conn.execute(
        "INSERT INTO action_items VALUES ('item-race', 'Nexus', ?, 0)",
        (json.dumps({"id": "item-race", "egregoreProjectId": "Nexus"}),),
    )
    conn.commit()

    # Intercept BEGIN IMMEDIATE to simulate another writer adding a second 'Nexus'
    # project after candidate discovery but before the write transaction acquires the lock.
    class _RaceConn:
        def __init__(self, inner: sqlite3.Connection) -> None:
            self._inner = inner
            self._injected = False

        @property
        def in_transaction(self) -> bool:
            return self._inner.in_transaction

        def execute(self, sql: str, params=()):
            if not self._injected and sql.strip().upper() == "BEGIN IMMEDIATE":
                self._injected = True
                other = sqlite3.connect(db_file)
                try:
                    other.execute("INSERT INTO projects VALUES ('proj_b', 'Nexus', 'active')")
                    other.commit()
                finally:
                    other.close()
            return self._inner.execute(sql, params)

        def commit(self) -> None:
            self._inner.commit()

        def rollback(self) -> None:
            self._inner.rollback()

    counts = repair_named_project_ids_in_conn(_RaceConn(conn))
    assert counts["action_items"] == 0
    row = conn.execute("SELECT project_id, item_json FROM action_items WHERE id = 'item-race'").fetchone()
    conn.close()
    assert row[0] == "Nexus"
    assert json.loads(row[1])["egregoreProjectId"] == "Nexus"
