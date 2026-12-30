"""B3: the Action Board on lens.action-board/items.

Every board write queues its lane event in the SAME SQLite transaction as the
data (ui-cache.sqlite3), the changed row's ``last_seq`` is the event's seq, a
delete leaves a tombstone, and the old ``action_items_changed`` notice is gone.
Tests run against tmp_path stores and a sync-delivery bus; no live runtime.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest

MANIFEST = Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board" / "lens-plugin.json"
LANE = "lens.action-board/items"


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def board(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True)
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    notices: list[tuple[str, dict]] = []
    record = lambda _h, name, payload: notices.append((name, payload))  # noqa: E731
    for module in ("crud", "action_items"):
        monkeypatch.setattr(f"lens.domains.projects.{module}.emit_change", record, raising=False)

    from lens.bus import default_bus, reset_default_bus
    from lens.bus.declarations import parse_manifest_lanes

    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")
    manifest = json.loads(MANIFEST.read_text())
    lanes, uses = parse_manifest_lanes("lens.action-board", manifest.get("lanes"), manifest.get("laneUses"))
    bus.registry.register("lens.action-board", lanes, uses)
    bus.bind_store(LANE, db_path)          # what the plugin's register() does, before any subscriber
    events: list[Any] = []
    bus.subscribe("lens.core", LANE, events.append)
    yield {"bus": bus, "events": events, "notices": notices, "db": db_path}
    reset_default_bus()


def _item(title: str = "Task", **fields: Any) -> Any:
    from lens.schemas import ActionItem

    now = int(time.time() * 1000)
    return ActionItem(id="", title=title, createdAt=now, updatedAt=now, **fields)


def _create(title: str = "Task") -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItemCreateArgs

    return _run(action_item_create_impl(ActionItemCreateArgs(item=_item(title)), _FakeHandle()))


def _update(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def _delete(item_id: str) -> Any:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=item_id), _FakeHandle()))


def _last_seq(db: Path, table: str, row_id: str) -> Any:
    conn = sqlite3.connect(db)
    try:
        row = conn.execute(f"SELECT last_seq FROM {table} WHERE id = ?", (row_id,)).fetchone()
        return None if row is None else row[0]
    finally:
        conn.close()


def test_manifest_declares_the_board_lane():
    manifest = json.loads(MANIFEST.read_text())
    lane = {entry["name"]: entry for entry in manifest["lanes"]}["items"]
    assert lane["kind"] == "event"
    assert set(lane["types"]) == {
        "board.changed",
        "thread.changed",
        "item.created",
        "item.updated",
        "item.assigned",
        "item.reassigned",
        "item.status_changed",
        "item.priority_changed",
        "item.note",
        "item.commented",
        "item.deleted",
        "item.planning_moved",
        "todo.reordered",
        "link.added",
        "link.updated",
        "link.removed",
        "link.pruned",
        "link.reattributed",
        "audit.reattributed",
        "review.started",
        "review.verdict",
        "decision.answered",
        "decision.reopened",
        "decision.withdrawn",
        "close_policy.updated",
        "ticket.switch_requested",
        "inbox.changed",
        "inbox.queued",
    }


def test_create_queues_one_event_in_the_same_transaction_and_sets_last_seq(board):
    item = _create("First")
    events = board["events"]
    assert [(e.type, e.key) for e in events] == [
        ("board.changed", f"item:{item.id}"),
        ("item.created", f"item:{item.id}"),
    ]
    assert events[0].payload == {"id": item.id, "created": True}
    assert events[1].payload["itemId"] == item.id
    assert isinstance(events[1].payload.get("item"), dict)
    assert events[1].payload["item"]["id"] == item.id
    assert events[1].payload["item"]["title"] == "First"
    assert _last_seq(board["db"], "action_items", item.id) == events[0].seq
    assert [n for n, _ in board["notices"] if n == "action_items_changed"] == []   # the old notice is gone


def test_update_and_delete_move_last_seq_and_leave_a_tombstone(board):
    item = _create("Second")
    after_create = len(board["events"])
    _update(item.id, {"title": "Second, renamed"})
    update_events = board["events"][after_create:]
    assert [(e.type, e.key) for e in update_events] == [
        ("board.changed", f"item:{item.id}"),
        ("item.updated", f"item:{item.id}"),
    ]
    updated = update_events[0]
    assert updated.payload["updated"] is True
    assert isinstance(update_events[1].payload.get("item"), dict)
    assert update_events[1].payload["item"]["title"] == "Second, renamed"
    assert _last_seq(board["db"], "action_items", item.id) == updated.seq
    after_update = len(board["events"])
    _delete(item.id)
    delete_events = board["events"][after_update:]
    assert [(e.type, e.key) for e in delete_events] == [
        ("board.changed", f"item:{item.id}"),
        ("item.deleted", f"item:{item.id}"),
    ]
    deleted = delete_events[0]
    assert deleted.payload == {"id": item.id, "deleted": True}
    tombstones = board["bus"].tombstones_since(LANE, updated.seq)
    assert [t["key"] for t in tombstones["items"]] == [f"item:{item.id}"]


def test_status_change_bus_event_carries_hydrated_item_without_bloating_audit_log(board):
    item = _create("Status check")
    after_create = len(board["events"])
    _update(item.id, {"status": "done"})
    status_events = [e for e in board["events"][after_create:] if e.type == "item.status_changed"]
    assert len(status_events) == 1
    assert status_events[0].payload["itemId"] == item.id
    assert isinstance(status_events[0].payload.get("item"), dict)
    assert status_events[0].payload["item"]["id"] == item.id
    assert status_events[0].payload["item"]["status"] == "done"
    conn = sqlite3.connect(board["db"])
    try:
        row = conn.execute(
            "SELECT payload_json FROM board_events WHERE item_key = ? AND event_type = 'item.status_changed' ORDER BY created_at DESC LIMIT 1",
            (item.id,),
        ).fetchone()
    finally:
        conn.close()
    assert row is not None
    persisted = json.loads(row[0])
    assert "item" not in persisted


def test_planning_move_bus_event_carries_hydrated_item(board):
    from lens.domains.board.store import move_item_planning

    item = _create("Planning check")
    _update(item.id, {"status": "todo"})
    after = len(board["events"])
    move_item_planning(item.id, "backlog")
    moved = [e for e in board["events"][after:] if e.type == "item.planning_moved"]
    assert len(moved) == 1
    assert moved[0].payload["itemId"] == item.id
    assert isinstance(moved[0].payload.get("item"), dict)
    assert moved[0].payload["item"]["id"] == item.id
    assert moved[0].payload["item"]["status"] == "backlog"


def test_a_rolled_back_write_queues_nothing(board):
    item = _create("Third")
    before = len(board["events"])
    seq_before = _last_seq(board["db"], "action_items", item.id)
    assert seq_before == board["events"][0].seq
    with pytest.raises(Exception):
        _update(item.id, {"status": "no-such-status"})
    assert len(board["events"]) == before
    assert _last_seq(board["db"], "action_items", item.id) == seq_before


def test_changes_since_returns_changed_records_and_tombstones(board):
    from lens.domains.projects.board_lane import changes_since

    first = _create("Kept")
    cursor = board["events"][-1].seq
    second = _create("Changed")
    gone = _create("Gone")
    _delete(gone.id)
    result = changes_since(cursor)
    assert result["headSeq"] == board["events"][-1].seq
    assert {(c["kind"], c["id"]) for c in result["changed"]} == {("item", second.id)}
    assert [t["key"] for t in result["tombstones"]] == [f"item:{gone.id}"]
    assert result["fullReload"] is False
    assert first.id not in {c["id"] for c in result["changed"]}


def test_without_the_lane_registered_the_write_still_commits(board, caplog):
    from lens.bus import reset_default_bus

    reset_default_bus()        # a fresh bus with no lens.action-board lanes
    item = _create("Unregistered")
    assert _last_seq(board["db"], "action_items", item.id) is None
    assert "lens.action-board/items is not registered" in caplog.text


def test_the_plugin_binds_the_lane_to_the_board_store_at_register(board, tmp_path):
    """A window may subscribe before the first write (B2 lesson): the lane must
    already be bound to ui-cache.sqlite3, or the first write is refused."""
    import sys
    from types import SimpleNamespace
    from lens.plugin.host import PluginLanes

    sys.path.insert(0, str(MANIFEST.parent))
    from lens_action_board.backend import register

    bound = []
    lanes = PluginLanes("lens.action-board", board["bus"])
    host = SimpleNamespace(tool=lambda *a, **k: None,
                           lanes=SimpleNamespace(bind_store=lambda lane, path: bound.append((lane, Path(path)))))
    register(host)
    assert bound == [(LANE, board["db"])]
    lanes.bind_store(LANE, board["db"])           # and binding it for real is accepted


def test_a_thread_change_falls_back_to_its_notice_when_the_lane_is_not_registered(board):
    """stage_thread must return False when nothing was queued, so the caller
    keeps the old notice instead of dropping the change (comments agent note)."""
    from lens.bus import reset_default_bus
    from lens.domains.projects import board_lane
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    reset_default_bus()                  # no lens.action-board lanes registered
    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        taken = board_lane.stage_thread(conn, {"threadId": "t1", "subjectKind": "task", "subjectKey": "a1", "change": "opened"})
        conn.execute("ROLLBACK")
    finally:
        conn.close()
    assert taken is False


def test_a_column_change_is_keyed_and_stamped_within_its_scope(board):
    """Column ids are unique per project scope (built-ins like `todo` repeat), so
    the key and last_seq must name the scope (projects agent note)."""
    from lens.domains.projects import board_lane
    from lens.domains.projects.board_lane import changes_since
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        for scope in ("p_a", "p_b"):
            conn.execute("INSERT INTO action_columns (project_scope, id, name, kind, position, created_at, updated_at)"
                         " VALUES (?, 'todo', 'To do', 'not_started', 0, 1, 1)", (scope,))
        seq = board_lane.stage(conn, "column", "p_a|todo", {"kind": "column", "change": "updated", "projectScope": "p_a"})
        conn.execute("COMMIT")
        rows = dict(conn.execute("SELECT project_scope, last_seq FROM action_columns WHERE id = 'todo'").fetchall())
    finally:
        conn.close()
    board_lane.committed()
    assert board["events"][-1].key == "column:p_a|todo"
    assert rows == {"p_a": seq, "p_b": None}
    assert {"kind": "column", "id": "p_a|todo", "lastSeq": seq} in changes_since(seq - 1)["changed"]


def test_discussion_mode_changes_once_after_commit_and_never_on_rollback(board):
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.projects.action_items import _write_transaction

    def enabled():
        return _run(BoardService().shared_discussions_enabled(_AnyArgs(), _FakeHandle()))

    assert enabled() is False
    with pytest.raises(RuntimeError, match="abort"):
        with _write_transaction() as conn:
            enable_shared_discussions(conn)
            raise RuntimeError("abort")
    assert enabled() is False and board["events"] == []
    with _write_transaction() as conn:
        enable_shared_discussions(conn)
        assert board["events"] == []
        enable_shared_discussions(conn)
    assert enabled() is True
    assert [(e.type, e.payload) for e in board["events"]] == [("board.changed", {"sharedDiscussions": True})]
