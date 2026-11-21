"""Local comment threads on action items: threads, append-only entries, receipts.

Rules under test: entries are append-only with immutable body and
authorship; the local append verb records only user-authored note/ask and
system entries; agent replies exist only as a relay storage shape; delivery
is a separate append-only receipt record; deleting a task with threads is
refused unless explicitly requested; moving a task never touches its threads.
"""
from __future__ import annotations

import asyncio
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

import pydantic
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
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any], int]]:
    """Wire the store to tmp_path; record events with the committed entry count."""
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    recorded: list[tuple[str, dict[str, Any], int]] = []

    def record(_handle: Any, name: str, payload: dict[str, Any]) -> None:
        conn = sqlite3.connect(db_path)
        try:
            count = conn.execute("SELECT COUNT(*) FROM action_item_thread_entries").fetchone()[0]
        finally:
            conn.close()
        recorded.append((name, payload, count))

    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", record)
    monkeypatch.setattr("lens.domains.projects.action_tracks.emit_change", record)
    monkeypatch.setattr("lens.domains.projects.action_item_threads.emit_change", record, raising=False)
    return recorded


def _thread_events(events: list[tuple[str, dict[str, Any], int]]) -> list[tuple[dict[str, Any], int]]:
    return [(payload, count) for name, payload, count in events if name == "action_item_threads_changed"]


def _db(tmp_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


def _table(tmp_path: Path, table: str) -> list[tuple[Any, ...]]:
    conn = _db(tmp_path)
    try:
        return conn.execute(f"SELECT * FROM {table} ORDER BY id").fetchall()
    finally:
        conn.close()


def _thread_tables(tmp_path: Path) -> dict[str, list[tuple[Any, ...]]]:
    return {
        table: _table(tmp_path, table)
        for table in ("action_item_threads", "action_item_thread_entries", "action_item_thread_receipts")
    }


def _project(name: str) -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _task(title: str = "Task", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(id="", title=title, createdAt=now, updatedAt=now, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _update_task(task_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=task_id, patch=patch), _FakeHandle()))


def _delete_task(task_id: str, **flags: Any) -> Any:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=task_id, **flags), _FakeHandle()))


def _track(project_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_create_impl
    from lens.schemas import ActionTrackCreateArgs

    return _run(action_track_create_impl(ActionTrackCreateArgs(project_id=project_id, name="T"), _FakeHandle()))


def _open(task_id: str, title: str | None = None) -> Any:
    from lens.domains.projects.action_item_threads import action_item_thread_open_impl
    from lens.schemas import ActionItemThreadOpenArgs

    return _run(action_item_thread_open_impl(ActionItemThreadOpenArgs(task_id=task_id, title=title), _FakeHandle()))


def _append(thread_id: str, kind: str = "note", body: str = "hello", **extra: Any) -> Any:
    from lens.domains.projects.action_item_threads import action_item_thread_append_impl
    from lens.schemas import ActionItemThreadAppendArgs

    args = ActionItemThreadAppendArgs(thread_id=thread_id, kind=kind, body=body, **extra)
    return _run(action_item_thread_append_impl(args, _FakeHandle()))


def _close(thread_id: str) -> Any:
    from lens.domains.projects.action_item_threads import action_item_thread_close_impl
    from lens.schemas import ActionItemThreadStateArgs

    return _run(action_item_thread_close_impl(ActionItemThreadStateArgs(thread_id=thread_id), _FakeHandle()))


def _reopen(thread_id: str) -> Any:
    from lens.domains.projects.action_item_threads import action_item_thread_reopen_impl
    from lens.schemas import ActionItemThreadStateArgs

    return _run(action_item_thread_reopen_impl(ActionItemThreadStateArgs(thread_id=thread_id), _FakeHandle()))


def _list(task_id: str, **args: Any) -> Any:
    from lens.domains.projects.action_item_threads import action_item_threads_list_impl
    from lens.schemas import ActionItemThreadsListArgs

    return _run(action_item_threads_list_impl(ActionItemThreadsListArgs(task_id=task_id, **args), _FakeHandle()))


def _entries(thread_id: str, **args: Any) -> Any:
    from lens.domains.projects.action_item_threads import action_item_thread_entries_list_impl
    from lens.schemas import ActionItemThreadEntriesListArgs

    body = ActionItemThreadEntriesListArgs(thread_id=thread_id, **args)
    return _run(action_item_thread_entries_list_impl(body, _FakeHandle()))


def _receipt(entry_id: str, state: str, **args: Any) -> Any:
    from lens.domains.projects.action_item_threads import record_thread_entry_receipt
    from lens.schemas import ActionItemThreadReceiptArgs

    body = ActionItemThreadReceiptArgs(entry_id=entry_id, state=state, **args)
    return _run(record_thread_entry_receipt(body, _FakeHandle()))


# ---------------------------------------------------------------------------
# Registration and the append-only surface
# ---------------------------------------------------------------------------

def test_service_registers_thread_wires_and_no_entry_mutation_wires() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    names = {
        "projects.action_item_threads_list",
        "projects.action_item_thread_entries_list",
        "projects.action_item_thread_open",
        "projects.action_item_thread_append",
        "projects.action_item_thread_close",
        "projects.action_item_thread_reopen",
    }
    assert names <= set(_REGISTRY), f"missing: {names - set(_REGISTRY)}"
    thread_wires = {name for name in _REGISTRY if "thread" in name and name.startswith("projects.action")}
    assert thread_wires == names, "no edit, delete, receipt or relay wire exists"


def test_entries_and_receipts_cannot_be_updated_in_storage(tmp_path, events):
    thread = _open(_task().id)
    entry = _append(thread.id)
    _receipt(entry.id, "not_sent")
    conn = _db(tmp_path)
    try:
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            conn.execute("UPDATE action_item_thread_entries SET body = 'edited'")
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            conn.execute("UPDATE action_item_thread_receipts SET state = 'failed'")
    finally:
        conn.close()
    assert _entries(thread.id).entries[0].body == "hello"


# ---------------------------------------------------------------------------
# Open, append, list
# ---------------------------------------------------------------------------

def test_open_threads_append_entries_and_list(tmp_path, events):
    task = _task("Ship 0.1.7")
    first = _open(task.id, "  Release checklist  ")
    second = _open(task.id)

    assert (first.task_id, first.number, first.title, first.state, first.closed_at) == (
        task.id, 1, "Release checklist", "open", None,
    )
    assert (second.number, second.title) == (2, None)

    note = _append(first.id, "note", "First line\n\tindented")
    ask = _append(first.id, "ask", "Can you check the tarball?", author={"id": "earl", "label": "Earl"})
    system = _append(first.id, "system", "Moved to Daemon")

    assert (note.number, ask.number, system.number) == (1, 2, 3)
    assert note.body == "First line\n\tindented"
    assert (note.source, note.author.type, note.author.id, note.author.label) == ("local_user", "user", "user", "User")
    assert (ask.author.id, ask.author.label, ask.kind) == ("earl", "Earl", "ask")
    assert note.relay is None and note.delivery is None

    listing = _list(task.id)
    assert listing.task_id == task.id
    assert [page.thread.id for page in listing.threads] == [second.id, first.id]
    page = listing.threads[1]
    assert page.thread.entry_count == 3
    assert [e.id for e in page.entries] == [note.id, ask.id, system.id]
    assert page.entries_before is None
    assert listing.threads_before is None


def test_threads_work_on_a_loose_task(tmp_path, events):
    task = _task("Buy milk")
    thread = _open(task.id, "")
    assert thread.title is None
    assert _append(thread.id).thread_id == thread.id


def test_local_append_cannot_record_agent_authorship_or_relay(tmp_path, events):
    thread = _open(_task().id)
    with pytest.raises(RuntimeError, match="reply entries come only from a relay"):
        _append(thread.id, "reply", "I am an agent")
    with pytest.raises(RuntimeError, match="invalid entry kind"):
        _append(thread.id, "decision", "x")
    with pytest.raises(pydantic.ValidationError):
        _append(thread.id, author={"id": "bob", "label": "Bob", "type": "agent"})
    with pytest.raises(pydantic.ValidationError):
        _append(thread.id, source="relay")
    with pytest.raises(pydantic.ValidationError):
        _append(thread.id, relay_message_id="m-1")
    assert _table(tmp_path, "action_item_thread_entries") == []


def test_closed_threads_refuse_entries_except_system(tmp_path, events):
    thread = _open(_task().id)
    _append(thread.id, "note", "before")

    closed = _close(thread.id)
    assert closed.state == "closed" and closed.closed_at is not None
    with pytest.raises(RuntimeError, match="thread is closed"):
        _append(thread.id, "note", "after")
    with pytest.raises(RuntimeError, match="thread is closed"):
        _append(thread.id, "ask", "after")
    assert _append(thread.id, "system", "Thread closed").kind == "system"

    again = _close(thread.id)
    assert (again.state, again.closed_at) == ("closed", closed.closed_at)

    reopened = _reopen(thread.id)
    assert (reopened.state, reopened.closed_at) == ("open", None)
    assert _reopen(thread.id) == reopened
    assert _append(thread.id, "note", "after reopen").number == 3


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("   \n\t", "entry body cannot be empty"),
        ("b" * 8001, "entry body exceeds 8000 characters"),
        ("carriage\rreturn", "entry body contains control characters"),
        ("nul\x00", "entry body contains control characters"),
        ("escape\x1b[31m", "entry body contains control characters"),
        ("c1\x85", "entry body contains control characters"),
        ("bad \ud800", "entry body is not valid text"),
    ],
)
def test_append_bounds_the_body(tmp_path, events, body, message):
    thread = _open(_task().id)
    with pytest.raises(RuntimeError, match=message):
        _append(thread.id, "note", body)
    assert _table(tmp_path, "action_item_thread_entries") == []


def test_append_accepts_boundary_body_and_bounds_the_author(tmp_path, events):
    thread = _open(_task().id)
    assert len(_append(thread.id, "note", "b" * 8000).body) == 8000
    with pytest.raises(RuntimeError, match="author label exceeds 120 characters"):
        _append(thread.id, author={"id": "u", "label": "l" * 121})
    with pytest.raises(RuntimeError, match="author id contains control characters"):
        _append(thread.id, author={"id": "u\n", "label": "U"})
    with pytest.raises(RuntimeError, match="author label cannot be empty"):
        _append(thread.id, author={"id": "u", "label": " "})


def test_open_bounds_the_title(tmp_path, events):
    task = _task()
    assert len(_open(task.id, "t" * 200).title) == 200
    with pytest.raises(RuntimeError, match="thread title exceeds 200 characters"):
        _open(task.id, "t" * 201)
    with pytest.raises(RuntimeError, match="thread title contains control characters"):
        _open(task.id, "two\nlines")


# ---------------------------------------------------------------------------
# Pagination
# ---------------------------------------------------------------------------

def test_entries_page_from_newest_with_a_before_cursor(tmp_path, events):
    task = _task()
    thread = _open(task.id)
    for index in range(1, 8):
        _append(thread.id, "note", f"entry {index}")

    page = _list(task.id, entry_limit=3).threads[0]
    assert [e.number for e in page.entries] == [5, 6, 7]
    assert page.entries_before == 5

    older = _entries(thread.id, before=page.entries_before, limit=3)
    assert [e.number for e in older.entries] == [2, 3, 4]
    assert older.before == 2
    oldest = _entries(thread.id, before=older.before, limit=3)
    assert [e.body for e in oldest.entries] == ["entry 1"]
    assert oldest.before is None
    assert [e.number for e in _entries(thread.id).entries] == list(range(1, 8))


def test_threads_page_from_newest_with_a_before_cursor(tmp_path, events):
    task = _task()
    for _ in range(5):
        _open(task.id)

    first = _list(task.id, thread_limit=2, entry_limit=1)
    assert [p.thread.number for p in first.threads] == [5, 4]
    assert first.threads_before == 4
    second = _list(task.id, thread_limit=2, threads_before=first.threads_before)
    assert [p.thread.number for p in second.threads] == [3, 2]
    third = _list(task.id, thread_limit=2, threads_before=second.threads_before)
    assert [p.thread.number for p in third.threads] == [1]
    assert third.threads_before is None


@pytest.mark.parametrize(
    ("call", "message"),
    [
        ("entry_limit_low", "entry_limit must be between 1 and 100"),
        ("entry_limit_high", "entry_limit must be between 1 and 100"),
        ("thread_limit_high", "thread_limit must be between 1 and 50"),
        ("entries_limit_high", "limit must be between 1 and 200"),
        ("entries_before_low", "before must be a positive entry number"),
    ],
)
def test_page_sizes_are_bounded(tmp_path, events, call, message):
    task = _task()
    thread = _open(task.id)
    with pytest.raises(RuntimeError, match=message):
        {
            "entry_limit_low": lambda: _list(task.id, entry_limit=0),
            "entry_limit_high": lambda: _list(task.id, entry_limit=101),
            "thread_limit_high": lambda: _list(task.id, thread_limit=51),
            "entries_limit_high": lambda: _entries(thread.id, limit=201),
            "entries_before_low": lambda: _entries(thread.id, before=0),
        }[call]()


# ---------------------------------------------------------------------------
# Unknown ids
# ---------------------------------------------------------------------------

def test_unknown_ids_are_refused(tmp_path, events):
    with pytest.raises(RuntimeError, match="action item not found: ghost"):
        _open("ghost")
    with pytest.raises(RuntimeError, match="action item not found: ghost"):
        _list("ghost")
    for call in (_append, _close, _reopen, _entries):
        with pytest.raises(RuntimeError, match="action item thread not found: ghost"):
            call("ghost")
    with pytest.raises(RuntimeError, match="action item thread entry not found: ghost"):
        _receipt("ghost", "not_sent")
    with pytest.raises(RuntimeError, match="thread id cannot be empty"):
        _append(" ")
    assert _thread_tables(tmp_path) == {
        "action_item_threads": [],
        "action_item_thread_entries": [],
        "action_item_thread_receipts": [],
    }


# ---------------------------------------------------------------------------
# Receipts: separate, evidence-backed, never a rewrite of the entry
# ---------------------------------------------------------------------------

def test_receipts_are_separate_records_and_project_as_delivery(tmp_path, events):
    thread = _open(_task().id)
    entry = _append(thread.id, "ask", "Please review")
    entry_rows = _table(tmp_path, "action_item_thread_entries")
    target = {"gatewayUrl": "http://127.0.0.1:8765", "agentId": "paul", "nested": {"k": [1, 2]}}

    not_sent = _receipt(entry.id, "not_sent", target=target, detail="no gateway connected")
    accepted = _receipt(entry.id, "accepted_by_bus", target=target, provider_id="lens.nexus", message_id="m-1")

    assert (not_sent.state, not_sent.message_id) == ("not_sent", None)
    assert (accepted.state, accepted.provider_id, accepted.message_id) == ("accepted_by_bus", "lens.nexus", "m-1")
    assert accepted.target == target
    delivered = _entries(thread.id).entries[0]
    assert delivered.delivery == accepted
    assert (delivered.body, delivered.author, delivered.source) == (entry.body, entry.author, entry.source)
    assert _table(tmp_path, "action_item_thread_entries") == entry_rows
    assert len(_table(tmp_path, "action_item_thread_receipts")) == 2

    unknown = _receipt(entry.id, "unknown", provider_id="lens.nexus", message_id="m-1")
    assert _list(thread.task_id).threads[0].entries[0].delivery == unknown


def test_receipt_duplicates_are_idempotent_and_message_ids_belong_to_one_entry(tmp_path, events):
    thread = _open(_task().id)
    a, b = _append(thread.id, "note", "a"), _append(thread.id, "note", "b")

    first = _receipt(a.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-9")
    again = _receipt(a.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-9")
    assert again == first
    assert len(_table(tmp_path, "action_item_thread_receipts")) == 1

    with pytest.raises(RuntimeError, match="message m-9 already belongs to another entry"):
        _receipt(b.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-9")
    assert _receipt(b.id, "accepted_by_bus", provider_id="other.bus", message_id="m-9").entry_id == b.id


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"state": "delivered"}, "invalid receipt state"),
        ({"state": "accepted_by_bus"}, "accepted_by_bus needs provider_id and message_id"),
        ({"state": "accepted_by_bus", "provider_id": "lens.nexus"}, "accepted_by_bus needs provider_id and message_id"),
        ({"state": "not_sent", "provider_id": "lens.nexus", "message_id": "m"}, "not_sent cannot carry a message_id"),
        ({"state": "failed", "provider_id": "Bad Provider"}, "invalid receipt provider_id"),
        ({"state": "failed", "provider_id": "lens.nexus", "message_id": "m\n1"}, "receipt message_id contains control characters"),
        ({"state": "failed", "detail": "d" * 1001}, "receipt detail exceeds 1000 characters"),
        ({"state": "unknown", "target": {"blob": "x" * 5000}}, "receipt target exceeds 4096 bytes"),
        ({"state": "unknown", "target": {"n": float("nan")}}, "receipt target must be finite JSON"),
    ],
)
def test_receipts_are_validated(tmp_path, events, kwargs, message):
    thread = _open(_task().id)
    entry = _append(thread.id)
    state = kwargs.pop("state")
    with pytest.raises(RuntimeError, match=message):
        _receipt(entry.id, state, **kwargs)
    assert _table(tmp_path, "action_item_thread_receipts") == []


def test_only_local_notes_and_asks_take_receipts(tmp_path, events):
    thread = _open(_task().id)
    system = _append(thread.id, "system", "closed")
    with pytest.raises(RuntimeError, match="only note and ask entries have delivery receipts"):
        _receipt(system.id, "not_sent")


# ---------------------------------------------------------------------------
# Relay storage shape (no local verb writes it)
# ---------------------------------------------------------------------------

def _insert_entry(tmp_path: Path, thread_id: str, number: int, **columns: Any) -> None:
    row = {
        "id": f"relay-{number}",
        "thread_id": thread_id,
        "number": number,
        "kind": "reply",
        "author_type": "agent",
        "author_id": "paul",
        "author_label": "Paul",
        "source": "relay",
        "relay_provider_id": "lens.nexus",
        "relay_message_id": f"m-{number}",
        "body": "Done.",
        "created_at": 5.0,
        **columns,
    }
    conn = _db(tmp_path)
    try:
        conn.execute(
            f"INSERT INTO action_item_thread_entries ({', '.join(row)}) VALUES ({', '.join('?' for _ in row)})",
            tuple(row.values()),
        )
        conn.commit()
    finally:
        conn.close()


def test_relay_reply_shape_is_stored_and_read_honestly(tmp_path, events):
    thread = _open(_task().id)
    _insert_entry(tmp_path, thread.id, 1)

    reply = _entries(thread.id).entries[0]
    assert (reply.kind, reply.author.type, reply.author.id, reply.source) == ("reply", "agent", "paul", "relay")
    assert (reply.relay.provider_id, reply.relay.message_id) == ("lens.nexus", "m-1")

    with pytest.raises(sqlite3.IntegrityError):
        _insert_entry(tmp_path, thread.id, 2, source="local_user", relay_provider_id=None, relay_message_id=None)
    with pytest.raises(sqlite3.IntegrityError):
        _insert_entry(tmp_path, thread.id, 3, relay_message_id=None)
    with pytest.raises(sqlite3.IntegrityError):
        _insert_entry(tmp_path, thread.id, 4, relay_message_id="m-1")  # same provider message twice
    assert _append(thread.id).number == 2


# ---------------------------------------------------------------------------
# Task delete and task moves
# ---------------------------------------------------------------------------

def test_deleting_a_task_with_threads_is_refused_without_the_flag(tmp_path, events):
    from lens.domains.projects.action_items import ActionItemHasThreadsError

    task = _task()
    for _ in range(2):
        _append(_open(task.id).id)
    before = _thread_tables(tmp_path)
    emitted = len(events)

    with pytest.raises(ActionItemHasThreadsError, match="has 2 threads; pass delete_threads") as refused:
        _delete_task(task.id)

    assert refused.value.thread_count == 2
    assert refused.value.code == "action_item_has_threads"
    assert _thread_tables(tmp_path) == before
    assert len(events) == emitted
    assert _list(task.id).threads


def test_deleting_a_task_with_the_flag_removes_its_threads_entries_and_receipts(tmp_path, events):
    doomed, kept = _task("Doomed"), _task("Kept")
    doomed_entry = _append(_open(doomed.id).id)
    _receipt(doomed_entry.id, "not_sent")
    kept_thread = _open(kept.id)
    kept_entry = _append(kept_thread.id)
    _receipt(kept_entry.id, "not_sent")
    kept_rows = {
        table: [row for row in rows if kept_thread.id in row or kept_entry.id in row or kept.id in row]
        for table, rows in _thread_tables(tmp_path).items()
    }

    assert _delete_task(doomed.id, delete_threads=True) is True

    after = _thread_tables(tmp_path)
    assert after == kept_rows
    with pytest.raises(RuntimeError, match=f"action item not found: {doomed.id}"):
        _list(doomed.id)
    assert _delete_task(_task("No threads").id) is True


def test_moving_a_task_never_changes_its_threads_or_receipts(tmp_path, events):
    old, new = _project("Old"), _project("New")
    old_track, new_track = _track(old.id), _track(new.id)
    task = _task("Mover", egregoreProjectId=old.id, trackId=old_track.id)
    entry = _append(_open(task.id).id, "ask", "where?")
    _receipt(entry.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-1", target={"agentId": "a"})
    before = _thread_tables(tmp_path)

    _update_task(task.id, {"egregoreProjectId": new.id, "trackId": new_track.id})
    _update_task(task.id, {"egregoreProjectId": "", "trackId": None})

    assert _thread_tables(tmp_path) == before


# ---------------------------------------------------------------------------
# Concurrency
# ---------------------------------------------------------------------------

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


def test_concurrent_appends_and_opens_get_unique_ordinals(tmp_path, events):
    task = _task()
    thread = _open(task.id)
    assert _race(8, lambda i: _append(thread.id, "note", f"n{i}")) == []
    assert [e.number for e in _entries(thread.id).entries] == list(range(1, 9))
    assert _race(6, lambda i: _open(task.id)) == []
    assert sorted(p.thread.number for p in _list(task.id).threads) == list(range(1, 8))


def test_concurrent_task_delete_and_thread_open_leave_no_orphans(tmp_path, events):
    for _round in range(4):
        task = _task()

        def act(index: int) -> None:
            try:
                if index == 0:
                    _delete_task(task.id, delete_threads=True)
                else:
                    _open(task.id)
            except RuntimeError as exc:
                if "action item not found" not in str(exc):
                    raise

        assert _race(5, act) == []
        conn = _db(tmp_path)
        try:
            orphans = conn.execute(
                "SELECT COUNT(*) FROM action_item_threads t"
                " WHERE NOT EXISTS (SELECT 1 FROM action_items i WHERE i.id = t.task_id)"
            ).fetchone()[0]
        finally:
            conn.close()
        assert orphans == 0


# ---------------------------------------------------------------------------
# Events
# ---------------------------------------------------------------------------

def test_thread_writes_emit_action_item_threads_changed_after_commit(tmp_path, events):
    task = _task()
    thread = _open(task.id)
    entry = _append(thread.id)
    _close(thread.id)
    _close(thread.id)  # no change, no event
    _reopen(thread.id)
    _receipt(entry.id, "not_sent")

    assert _thread_events(events) == [
        ({"taskId": task.id, "threadId": thread.id, "change": "opened"}, 0),
        ({"taskId": task.id, "threadId": thread.id, "change": "appended", "entryId": entry.id}, 1),
        ({"taskId": task.id, "threadId": thread.id, "change": "closed"}, 1),
        ({"taskId": task.id, "threadId": thread.id, "change": "reopened"}, 1),
        ({"taskId": task.id, "threadId": thread.id, "change": "receipt", "entryId": entry.id}, 1),
    ]

    emitted = len(events)
    with pytest.raises(RuntimeError):
        _append(thread.id, "note", " ")
    with pytest.raises(RuntimeError):
        _delete_task(task.id)
    assert len(events) == emitted

    _delete_task(task.id, delete_threads=True)
    assert events[-2:] == [
        ("action_items_changed", {"id": task.id, "deleted": True, "threadsDeleted": 1}, 0),
        (
            "action_item_threads_changed",
            {"taskId": task.id, "threadId": None, "change": "task_deleted", "threadCount": 1},
            0,
        ),
    ]
