"""T-1170 B3: ticket and decision discussions change on the board lane.

A comment-thread write whose subject is a ticket or decision queues one
``thread.changed`` event on ``lens.action-board/items`` inside its own write
transaction (it commits with the data or not at all) and sends no
``comment_threads_changed`` notice. Any other subject (a file, a review mark)
keeps its notice after commit and queues nothing on the lane.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import MANIFEST, thread_changes
from lens.domains.comments.tests.test_comment_threads import (
    _FakeHandle,
    _add_recipient,
    _append,
    _close,
    _file_subject,
    _linked,
    _open,
    _open_task,
    _reopen,
    _run,
    _task,
    _update_task,
)

CHANNEL = "comment_threads_changed"


@pytest.fixture
def notices(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    """A tmp store; every agui notice the comment and board writers send is recorded."""
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    recorded: list[tuple[str, dict[str, Any]]] = []
    record = lambda _h, name, payload: recorded.append((name, payload))  # noqa: E731
    for module in (
        "lens.domains.projects.crud",
        "lens.domains.projects.action_items",
        "lens.domains.projects.action_tracks",
        "lens.domains.comments.threads",
        "lens.domains.comments.lifecycle",
        "lens.domains.comments.capabilities",
        "lens.domains.comments.review",
    ):
        monkeypatch.setattr(f"{module}.emit_change", record, raising=False)
    monkeypatch.syspath_prepend(str(MANIFEST.parent))
    import lens_action_board.backend as backend

    monkeypatch.setattr(backend, "emit_change", record, raising=False)   # it no longer emits the notice
    sc_mod._connect_ui_cache_db().close()
    return recorded


@pytest.fixture
def board(notices, board_lane_events):
    return {"notices": notices, "events": board_lane_events}


def _thread_notices(board: dict[str, Any]) -> list[dict[str, Any]]:
    return [payload for name, payload in board["notices"] if name == CHANNEL]


def _entry_count(tmp_path: Path, thread_id: str) -> int:
    conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
    try:
        return conn.execute("SELECT COUNT(*) FROM comment_entries WHERE thread_id = ?", (thread_id,)).fetchone()[0]
    finally:
        conn.close()


def test_ticket_thread_writes_queue_thread_changed_and_send_no_notice(board):
    task, linked = _linked("prism")
    thread = _open_task(task.id)
    key = {"threadId": thread.id, "subjectKind": "task", "subjectKey": task.id}
    entry = _append(thread.id)
    recipient = _add_recipient(thread.id, linked[0])
    _close(thread.id)
    _reopen(thread.id)

    assert thread_changes(board["events"]) == [
        (f"thread:{thread.id}", {**key, "change": "opened"}),
        (f"thread:{thread.id}", {**key, "change": "appended", "entryId": entry.id}),
        (f"thread:{thread.id}", {**key, "change": "recipient_added", "recipientId": recipient.id}),
        (f"thread:{thread.id}", {**key, "change": "closed"}),
        (f"thread:{thread.id}", {**key, "change": "reopened"}),
    ]
    assert _thread_notices(board) == []


def test_each_ticket_thread_write_queues_exactly_one_event(board):
    thread = _open_task()
    for write in (lambda: _append(thread.id), lambda: _close(thread.id), lambda: _reopen(thread.id)):
        before = len(board["events"])
        write()
        assert len(board["events"]) == before + 1


def test_a_rolled_back_thread_write_queues_nothing(board, tmp_path, monkeypatch):
    from lens.domains.projects import board_lane

    thread = _open_task()
    before = len(board["events"])
    real = board_lane.stage_thread

    def stage_then_fail(conn: Any, payload: dict[str, Any]) -> bool:
        real(conn, payload)
        raise RuntimeError("write failed after staging")

    monkeypatch.setattr(board_lane, "stage_thread", stage_then_fail)
    with pytest.raises(RuntimeError, match="write failed after staging"):
        _append(thread.id)
    assert len(board["events"]) == before
    assert _entry_count(tmp_path, thread.id) == 0
    assert _thread_notices(board) == []

    monkeypatch.setattr(board_lane, "stage_thread", real)
    entry = _append(thread.id)
    assert [payload.get("entryId") for _key, payload in thread_changes(board["events"][before:])] == [entry.id]


def test_a_file_thread_keeps_its_notice_and_queues_nothing_on_the_lane(board):
    thread = _open(_file_subject())
    entry = _append(thread.id)
    _close(thread.id)
    _reopen(thread.id)

    key = {"threadId": thread.id, "subjectKind": "file_range", "subjectKey": thread.subject_key}
    assert _thread_notices(board) == [
        {**key, "change": "opened"},
        {**key, "change": "appended", "entryId": entry.id},
        {**key, "change": "closed"},
        {**key, "change": "reopened"},
    ]
    assert thread_changes(board["events"]) == []


def test_a_ticket_done_stages_its_discussion_closures_on_the_lane(board):
    task = _task("Work")
    thread = _open_task(task.id)
    before = len(board["events"])
    _update_task(task.id, {"status": "done"})

    changes = thread_changes(board["events"][before:])
    assert (f"thread:{thread.id}", {
        "threadId": thread.id, "subjectKind": "task", "subjectKey": task.id, "change": "closed",
    }) in changes
    assert (f"thread:task:{task.id}", {
        "threadId": None, "subjectKind": "task", "subjectKey": task.id, "change": "subject_state",
    }) in changes
    assert _thread_notices(board) == []


def test_the_comment_item_tool_stages_its_ticket_thread_on_the_lane(board):
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens_action_board.backend import _comment_item

    task = _task("Agent ticket")
    caller = PluginToolCaller(agent_id="agent-nel", name="Nel", session_id="s", origin="local", project_id=None)
    opened = _run(_comment_item({"itemId": task.id, "body": "First."}, caller, _FakeHandle()))
    replied = _run(_comment_item(
        {"itemId": task.id, "threadRef": opened["threadId"], "body": "Second."}, caller, _FakeHandle(),
    ))

    key = {"threadId": opened["threadId"], "subjectKind": "task", "subjectKey": task.id}
    assert thread_changes(board["events"]) == [
        (f"thread:{opened['threadId']}", {**key, "change": "thread_opened", "entryId": opened["entryId"]}),
        (f"thread:{opened['threadId']}", {**key, "change": "entry_appended", "entryId": replied["entryId"]}),
    ]
    assert _thread_notices(board) == []
