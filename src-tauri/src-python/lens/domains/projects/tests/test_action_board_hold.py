"""Bravo's hold on the board (columns and stories), as the behaviour it requires.

Adapted from his repros (bravo-repros-20261124/test_review.py), which pinned
the faulty behaviour: create was an upsert that bypassed the story, status
and completion checks; stored status bytes were clipped and persisted; a
column re-kind or delete rebuilt item_json and dropped keys it does not
own; a new column after deletes landed before the last; the digest counted
subtasks; an explicitly submitted legacy alias was taken for an echo; a
move rewrote a stored raw value silently; and a list could mix an item read
before a column write with columns read after it.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests.test_action_columns import (  # noqa: F401  (fixture)
    _add,
    _create,
    _edit,
    _ids,
    _list,
    _project,
    _raw,
    _remove,
    _store_raw_status,
    _update,
    events,
)


def _replace(item: Any, **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItemCreateArgs

    return asyncio.run(action_item_create_impl(ActionItemCreateArgs(item=item.model_copy(update=fields)), None))


def _item_json(tmp_path: Path, item_id: str) -> dict[str, Any]:
    with sqlite3.connect(tmp_path / "ui-cache.sqlite3") as db:
        return json.loads(db.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()[0])


def _rows(tmp_path: Path) -> list[tuple[Any, ...]]:
    with sqlite3.connect(tmp_path / "ui-cache.sqlite3") as db:
        return db.execute("SELECT * FROM action_items ORDER BY id").fetchall()


def test_create_with_an_existing_id_is_refused_with_no_write_or_event(tmp_path: Path, events: Any) -> None:
    a, b = _project("Alpha"), _project("Beta")
    story = _create(egregoreProjectId=a)
    _create(egregoreProjectId=a, parent_id=story.id)
    done = _create(egregoreProjectId=a, status="done", completedAt=12345)
    before = _rows(tmp_path)
    events.clear()
    with pytest.raises(RuntimeError, match="already exists"):
        _replace(story, egregoreProjectId=b)
    with pytest.raises(RuntimeError, match="already exists"):
        _replace(done, completedAt=None)
    assert _rows(tmp_path) == before
    assert events == []


def test_stored_status_bytes_are_never_trimmed_or_clipped(tmp_path: Path, events: Any) -> None:
    a = _project("Alpha")
    ticket = _create(egregoreProjectId=a)
    raw = " legacy" + ("!" * 130) + " "
    _store_raw_status(tmp_path, ticket.id, raw)
    served = _list()[ticket.id]
    assert (served.status, served.statusRaw) == ("todo", raw)
    _update(ticket.id, {"title": "edit"})
    _update(ticket.id, {**served.model_dump(), "title": "echo of the served item"})
    assert _raw(tmp_path, ticket.id)[:2] == (raw, raw)


def test_a_new_column_goes_last_after_deletes(events: Any) -> None:
    a = _project("Alpha")
    _remove(a, "backlog", "todo")
    _remove(a, "in_review", "todo")
    after = _add(a, "Must be last", "done")
    assert [c.id for c in after.columns][-2:] == ["cancelled", after.columns[-1].id]
    assert after.columns[-1].name == "Must be last"
    assert [c.position for c in after.columns] == list(range(len(after.columns)))


def test_the_digest_counts_top_level_tickets_and_keeps_a_waiting_subtask(events: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects import concierge

    monkeypatch.setattr(concierge, "_read_project_sessions", lambda *_: [])
    a = _project("Alpha")
    story = _create(egregoreProjectId=a, status="in_progress")
    _create(egregoreProjectId=a, status="in_progress", parent_id=story.id)
    _create(egregoreProjectId=a, status="blocked", parent_id=story.id, metadata={"waiting_on": "user"})
    digest = concierge._project_status_digest_payload(a)
    assert (digest.open_actions, digest.in_progress_actions, digest.waiting_on_user) == (1, 1, 1)


def test_column_writes_patch_only_the_fields_they_own(tmp_path: Path, events: Any) -> None:
    a = _project("Alpha")
    ticket = _create(egregoreProjectId=a, status="in_review")
    _update(ticket.id, {"futureIntegrationKey": "keep"})
    _update(ticket.id, {"title": "an unrelated edit"})
    assert _item_json(tmp_path, ticket.id)["futureIntegrationKey"] == "keep"
    _edit(a, "in_review", kind="done")
    after_rekind = _item_json(tmp_path, ticket.id)
    assert after_rekind["futureIntegrationKey"] == "keep"
    assert isinstance(after_rekind["completedAt"], int)
    _remove(a, "in_review", "in_progress")
    after_delete = _item_json(tmp_path, ticket.id)
    assert (after_delete["futureIntegrationKey"], after_delete["status"], after_delete["completedAt"]) == ("keep", "in_progress", None)


def test_an_explicit_alias_is_refused_and_a_served_echo_keeps_the_stored_value(tmp_path: Path, events: Any) -> None:
    a = _project("Alpha")
    ticket = _create(egregoreProjectId=a, status="todo")
    _store_raw_status(tmp_path, ticket.id, "doing")
    events.clear()
    with pytest.raises(RuntimeError, match="choose one of"):
        _update(ticket.id, {"status": "doing"})
    assert events == []
    echoed = _update(ticket.id, {"status": "in_progress", "title": "echo"})
    assert (echoed.status, echoed.statusRaw) == ("in_progress", "doing")
    assert _raw(tmp_path, ticket.id)[:2] == ("doing", "doing")


def test_a_move_resolves_the_actual_stored_id_in_the_destination(tmp_path: Path, events: Any) -> None:
    # The stored id is unknown in Alpha (shown there as its start column) but
    # is a real done column of Beta: moved to Beta it IS that column, with
    # completion stamped and the change reported across the two kinds.
    a, b = _project("Alpha"), _project("Beta")
    real = _add(b, "Complete", "done").columns[-1].id
    ticket = _create(egregoreProjectId=a)
    _store_raw_status(tmp_path, ticket.id, real)
    assert (_list()[ticket.id].status, _list()[ticket.id].statusRaw) == ("todo", real)
    events.clear()
    moved = _update(ticket.id, {"egregoreProjectId": b})
    assert (moved.status, moved.statusRaw, _raw(tmp_path, ticket.id)[0]) == (real, None, real)
    assert isinstance(moved.completedAt, int)
    assert events[-1][1]["statusChanged"] == {
        "from": "todo", "to": real, "fromKind": "not_started", "toKind": "done", "fromRaw": real,
    }


def test_a_move_that_must_rewrite_a_stored_raw_value_reports_it(tmp_path: Path, events: Any) -> None:
    a, b = _project("Alpha"), _project("Beta")
    ticket = _create(egregoreProjectId=a)
    _store_raw_status(tmp_path, ticket.id, "nowhere")
    events.clear()
    moved = _update(ticket.id, {"egregoreProjectId": b})
    assert (moved.status, _raw(tmp_path, ticket.id)[0]) == ("todo", "todo")
    assert events[-1][1]["statusChanged"] == {
        "from": "todo", "to": "todo", "fromKind": "not_started", "toKind": "not_started", "fromRaw": "nowhere",
    }


def test_a_list_reads_items_and_columns_from_one_snapshot(events: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects import action_items

    p = _project("P")
    col = _add(p, "Processing", "active").columns[-1].id
    ticket = _create(egregoreProjectId=p, status=col)
    real = action_items.ColumnsCache

    class WriterBetweenTheReads(real):  # type: ignore[misc, valid-type]
        def __init__(self, conn: Any) -> None:
            with ThreadPoolExecutor(max_workers=1) as pool:
                pool.submit(_remove, p, col, "done").result()
            super().__init__(conn)

    monkeypatch.setattr(action_items, "ColumnsCache", WriterBetweenTheReads)
    seen = _list()[ticket.id]
    # Both from before the column delete, or both from after: never mixed.
    assert (seen.status, seen.statusRaw, seen.completedAt) == (col, None, None)


def test_a_column_delete_is_one_transaction(tmp_path: Path, events: Any) -> None:
    a = _project("Alpha")
    first = _create(egregoreProjectId=a, status="in_review")
    last = _create(egregoreProjectId=a, status="in_review")
    last_id = max(first.id, last.id)
    with sqlite3.connect(tmp_path / "ui-cache.sqlite3") as db:
        db.execute(
            f"CREATE TRIGGER stop_second BEFORE UPDATE ON action_items WHEN new.id = '{last_id}' "
            "BEGIN SELECT RAISE(ABORT, 'check rollback'); END"
        )
    events.clear()
    with pytest.raises(sqlite3.IntegrityError, match="check rollback"):
        _remove(a, "in_review", "done")
    assert "in_review" in _ids(a)
    for item in (first, last):
        assert _raw(tmp_path, item.id) == ("in_review", "in_review", None)
    assert events == []
