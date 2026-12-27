"""Core comment threads: typed subjects, append-only comments, explicit
recipients, frozen per-comment recipient snapshots and receipts.

Nothing here sends, reads files or edits anything; tests run against a
tmp_path SQLite store with no live runtime.
"""
from __future__ import annotations

import asyncio
import json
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
    """Wire the store to tmp_path; record events with the committed comment count."""
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.action_tracks.emit_change", lambda *a, **k: None, raising=False)
    recorded: list[tuple[str, dict[str, Any], int]] = []

    def record(_handle: Any, name: str, payload: dict[str, Any]) -> None:
        conn = sqlite3.connect(db_path)
        try:
            count = conn.execute("SELECT COUNT(*) FROM comment_entries").fetchone()[0]
        finally:
            conn.close()
        recorded.append((name, payload, count))

    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", record, raising=False)
    monkeypatch.setattr("lens.domains.comments.threads.emit_change", record)
    sc_mod._connect_ui_cache_db().close()
    return recorded


def _thread_events(events: list[tuple[str, dict[str, Any], int]]) -> list[tuple[dict[str, Any], int]]:
    return [(payload, count) for name, payload, count in events if name == "comment_threads_changed"]


@pytest.fixture
def lane(tmp_path: Path, events: list[Any], board_lane_bus: Any) -> list[tuple[str, dict[str, Any], int]]:
    """B3: what the board lane delivers (ticket and decision discussion
    changes, board changes), as ``(type, payload, committed comment count)``."""
    from lens.domains.comments.tests.conftest import BOARD_LANE

    delivered: list[tuple[str, dict[str, Any], int]] = []

    def record(event: Any) -> None:
        conn = sqlite3.connect(tmp_path / "ui-cache.sqlite3")
        try:
            count = conn.execute("SELECT COUNT(*) FROM comment_entries").fetchone()[0]
        finally:
            conn.close()
        delivered.append((event.type, event.payload, count))

    board_lane_bus.subscribe("lens.core", BOARD_LANE, record)
    return delivered


def _lane_thread_events(lane: list[tuple[str, dict[str, Any], int]]) -> list[tuple[dict[str, Any], int]]:
    return [(payload, count) for kind, payload, count in lane if kind == "thread.changed"]


def _db(tmp_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


_TABLES = (
    "comment_threads",
    "comment_thread_recipients",
    "comment_entries",
    "comment_entry_recipients",
    "comment_entry_receipts",
)


def _tables(tmp_path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _db(tmp_path)
    try:
        return {table: conn.execute(f"SELECT * FROM {table} ORDER BY id").fetchall() for table in _TABLES}
    finally:
        conn.close()


def _project(name: str = "Project") -> Any:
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


def _task_subject(task_id: str) -> dict[str, Any]:
    return {"kind": "task", "v": 1, "taskId": task_id}


def _file_subject(**overrides: Any) -> dict[str, Any]:
    subject = {
        "kind": "file_range",
        "v": 1,
        "path": "docs/plan.md",
        "range": {"startLine": 3, "startColumn": 0, "endLine": 4, "endColumn": 12},
        "quote": "Build only the storage.",
    }
    subject.update(overrides)
    return subject


def _identity(target: str = "planner", **overrides: Any) -> dict[str, Any]:
    identity = {"project_id": "p1", "kind": "nexus-agent", "source": "http://127.0.0.1:8765", "target_id": target}
    identity.update(overrides)
    return identity


def _open(subject: dict[str, Any], title: str | None = None, recipients: list[dict[str, Any]] | None = None) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    args = CommentThreadOpenArgs(subject=subject, title=title, recipients=recipients or [])
    return _run(comment_thread_open_impl(args, _FakeHandle()))


def _open_task(task_id: str | None = None, **kwargs: Any) -> Any:
    return _open(_task_subject(task_id or _task().id), **kwargs)


def _linked(*targets: str, title: str = "Task", **task_fields: Any) -> tuple[Any, list[dict[str, Any]]]:
    """A task in a real project with ``targets`` linked as runtime links, and
    their identities: new admission resolves each recipient to a current
    link of the thread's project (C39)."""
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    project_id = task_fields.pop("egregoreProjectId", None) or _project(f"Linked {title}").id
    identities = [_identity(target, project_id=project_id) for target in targets]
    for item in identities:
        _run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
            project_id=project_id, kind=item["kind"], source=item["source"], target_id=item["target_id"],
        ), _FakeHandle()))
    return _task(title, egregoreProjectId=project_id, **task_fields), identities


def _append(thread_id: str, kind: str = "note", body: str = "hello", **extra: Any) -> Any:
    from lens.domains.comments.threads import comment_entry_append_impl
    from lens.schemas import CommentEntryAppendArgs

    args = CommentEntryAppendArgs(thread_id=thread_id, kind=kind, body=body, **extra)
    return _run(comment_entry_append_impl(args, _FakeHandle()))


def _close(thread_id: str) -> Any:
    from lens.domains.comments.threads import comment_thread_close_impl
    from lens.schemas import CommentThreadStateArgs

    return _run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=thread_id), _FakeHandle()))


def _reopen(thread_id: str) -> Any:
    from lens.domains.comments.threads import comment_thread_reopen_impl
    from lens.schemas import CommentThreadStateArgs

    return _run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=thread_id), _FakeHandle()))


def _list(**args: Any) -> Any:
    from lens.domains.comments.threads import comment_threads_list_impl
    from lens.schemas import CommentThreadsListArgs

    return _run(comment_threads_list_impl(CommentThreadsListArgs(**args), _FakeHandle()))


def _entries(thread_id: str, **args: Any) -> Any:
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return _run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread_id, **args), _FakeHandle()))


def _recipients(thread_id: str, include_removed: bool = False) -> list[Any]:
    from lens.domains.comments.threads import comment_recipients_list_impl
    from lens.schemas import CommentRecipientsListArgs

    args = CommentRecipientsListArgs(thread_id=thread_id, include_removed=include_removed)
    return _run(comment_recipients_list_impl(args, _FakeHandle())).recipients


def _add_recipient(thread_id: str, identity: dict[str, Any]) -> Any:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    return _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=thread_id, recipient=identity), _FakeHandle()))


def _remove_recipient(thread_id: str, recipient_id: str) -> Any:
    from lens.domains.comments.threads import comment_recipient_remove_impl
    from lens.schemas import CommentRecipientRemoveArgs

    args = CommentRecipientRemoveArgs(thread_id=thread_id, recipient_id=recipient_id)
    return _run(comment_recipient_remove_impl(args, _FakeHandle()))


def _admit(entry_id: str, recipients: list[dict[str, Any]]) -> Any:
    """Send a saved comment (``comments.entry_address``) to the identities of the given
    thread recipient rows, as the renderer resolves them; returns the comment's recipient rows."""
    import lens.stores.scaffold_cache as sc_mod
    from lens.domains.comments import threads
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    conn = sqlite3.connect(sc_mod.UI_CACHE_DB_PATH)
    try:
        chosen = []
        for item in recipients:
            row = conn.execute(
                "SELECT project_id, kind, source, target_id FROM comment_thread_recipients WHERE id = ?",
                (item["thread_recipient_id"],),
            ).fetchone()
            identity = dict(zip(("project_id", "kind", "source", "target_id"), row))
            chosen.append({"recipient": identity, "label": item.get("label", "Recipient"),
                           "agent_id": item.get("agent_id")})
    finally:
        conn.close()
    body = CommentEntryAddressArgs(entry_id=entry_id, recipients=chosen)
    _run(comment_entry_address_impl(body, _FakeHandle()))
    conn = sqlite3.connect(sc_mod.UI_CACHE_DB_PATH)
    try:
        return threads._snapshots(conn, [entry_id]).get(entry_id, [])
    finally:
        conn.close()


def _receipt(entry_recipient_id: str, state: str, **args: Any) -> Any:
    from lens.domains.comments.threads import record_comment_receipt
    from lens.schemas import CommentReceiptArgs

    body = CommentReceiptArgs(entry_recipient_id=entry_recipient_id, state=state, **args)
    return _run(record_comment_receipt(body, _FakeHandle()))


def _lookup(ref: str) -> Any:
    from lens.domains.projects.refs import ref_lookup_impl
    from lens.schemas import RefLookupArgs

    return _run(ref_lookup_impl(RefLookupArgs(ref=ref), _FakeHandle()))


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


# ---------------------------------------------------------------------------
# Registration: the wire surface is exactly the safe verbs
# ---------------------------------------------------------------------------

def test_comments_domain_registers_only_the_safe_verbs() -> None:
    from lens.domains.comments.service import CommentsService

    CommentsService()
    names = {name for name in _REGISTRY if name.startswith("comments.")}
    assert names == {
        "comments.threads_list",
        "comments.task_summaries",
        # Batch card summaries for decisions, as for tasks (read only).
        "comments.decision_summaries",
        "comments.latest_entry_id",
        "comments.reply_status",
        "comments.entries_list",
        "comments.thread_open",
        "comments.entry_append",
        "comments.thread_close",
        "comments.thread_reopen",
        "comments.recipients_list",
        "comments.recipient_add",
        "comments.recipient_remove",
        # The send side: who a Send went to, with each one's message,
        # and Nexus's returned evidence. No admission, retry, retarget or
        # batch verb; still no edit, delete or relay verb.
        "comments.entry_address",
        "comments.receipt_record",
        # (C39 Projects CLI prototype): the one agent-reply verb. The host
        # door for the existing same-user local script reply on a ticket's exact
        # discussion: profile-bound, keeps `local_script` provenance and the
        # script's lifecycle rules, grants no provider identity and sends nothing.
        "comments.agent_reply",
        "comments.thread_resolve",
        "comments.design_run_read",
        "comments.design_run_scope",
        "comments.design_run_branch",
        # File-reader comments: compare a commented file with its baseline
        # (relocating anchors, logging the change) and page its change log.
        # Neither edits or deletes a comment.
        "comments.review_open", "comments.review_content", "comments.review_note",
        "comments.review_edit", "comments.review_keep", "comments.review_remove", "comments.review_send_entry",
        "comments.review_record_save", "comments.review_suggestion_create",
        "comments.review_suggestion_set_status", "comments.review_restore_version",
        "comments.file_observe",
        "comments.file_changes_list",
        "comments.file_owner_get",
        "comments.file_owner_set",
        "comments.file_unsent_list",
    }, "no edit, delete or relay wire exists; the only agent-reply wire is T-1171's local-script door"


def test_task_summaries_count_across_threads_and_only_read_latest_preview(events):
    from lens.domains.comments.service import CommentsService
    from lens.schemas import CommentTaskSummariesArgs

    task = _task()
    first = _open_task(task.id)
    second = _open_task(task.id)
    _append(second.id)
    _close(second.id)
    last = _append(first.id, body="z" * 1000)
    _append(_open(_file_subject()).id)
    _append(_open_task().id)
    empty = _task()
    _open_task(empty.id)
    no_thread = _task()
    args = CommentTaskSummariesArgs(task_ids=[task.id, empty.id, no_thread.id, task.id])
    page = _run(CommentsService().task_summaries(args, _FakeHandle()))
    rows = {row.task_id: row for row in page.summaries}
    assert set(rows) == {task.id, empty.id}
    assert rows[empty.id].count == 0 and rows[empty.id].latest is None
    assert rows[task.id].count == 2
    assert rows[task.id].latest.id == last.id
    assert rows[task.id].latest.preview == "z" * 160
    assert rows[task.id].latest.author == last.author
    assert rows[task.id].latest.created_at == last.created_at
    with pytest.raises(pydantic.ValidationError):
        CommentTaskSummariesArgs(task_ids=["a"] * 201)


def test_task_summary_state_follows_displayed_entry_or_any_open_empty_thread(events):
    from lens.domains.comments.service import CommentsService
    from lens.schemas import CommentTaskSummariesArgs

    task = _task()
    older = _open_task(task.id)
    args = CommentTaskSummariesArgs(task_ids=[task.id])

    def mark():
        return _run(CommentsService().task_summaries(args, _FakeHandle())).model_dump()["summaries"][0]

    assert mark()["only_thread"] == {"id": older.id, "created_at": older.created_at}
    newer = _open_task(task.id)
    assert mark()["only_thread"] is None
    _close(newer.id)
    assert mark()["state"] == "open"
    _close(older.id)
    assert mark()["state"] == "closed"
    _reopen(older.id)
    latest = _append(older.id)
    _reopen(newer.id)
    _close(older.id)
    closed = mark()
    assert closed["state"] == "closed" and closed["latest"]["id"] == latest.id
    _reopen(older.id)
    assert mark()["state"] == "open"


# ---------------------------------------------------------------------------
# Subjects
# ---------------------------------------------------------------------------

def test_task_and_file_range_subjects_are_stored_with_keys_and_projects(tmp_path, events):
    project = _project("Nexus")
    task = _task("Ship", egregoreProjectId=project.id)
    loose = _task("Chore")

    on_task = _open(_task_subject(task.id), title="  Release  ")
    on_loose = _open(_task_subject(loose.id))
    on_file = _open(
        _file_subject(
            projectId=project.id,
            path="./docs//plan.md",
            resourceId="res-1",
            revision="8882dfb9",
            contentHash="sha256:abc123",
            before="intro",
            after="outro",
            headingPath=["Plan", "Shape"],
            language="markdown",
        )
    )

    assert (on_task.ref, on_task.subject_kind, on_task.subject_key) == ("TH-1", "task", task.id)
    assert (on_task.subject, on_task.subject_ref, on_task.project_id, on_task.title) == (
        _task_subject(task.id), task.ref, project.id, "Release",
    )
    assert (on_loose.project_id, on_loose.subject_ref) == (None, loose.ref)
    assert on_file.ref == "TH-3"
    assert on_file.subject_key == f"{project.id}:docs/plan.md"
    assert on_file.subject["path"] == "docs/plan.md"
    assert on_file.subject["range"] == {"startLine": 3, "startColumn": 0, "endLine": 4, "endColumn": 12}
    assert on_file.subject["headingPath"] == ["Plan", "Shape"]
    assert (on_file.project_id, on_file.subject_ref) == (project.id, None)

    assert [p.thread.id for p in _list(subject={"kind": "task", "taskId": task.id}).threads] == [on_task.id]
    by_file = _list(subject={"kind": "file_range", "projectId": project.id, "path": "docs/plan.md"})
    assert [p.thread.id for p in by_file.threads] == [on_file.id]
    assert [p.thread.id for p in _list(project_id=project.id).threads] == [on_file.id, on_task.id]
    both = _list(subject={"kind": "task", "taskId": task.id}, project_id=project.id)
    assert [p.thread.id for p in both.threads] == [on_task.id]


@pytest.mark.parametrize(
    ("subject", "message"),
    [
        ({"kind": "task", "v": 1, "taskId": "ghost"}, "action item not found: ghost"),
        ({"kind": "task", "v": 2, "taskId": "x"}, "unsupported task subject version"),
        ({"kind": "task", "taskId": "x"}, "unsupported task subject version"),
        ({"kind": "email", "v": 1}, "unsupported comment subject kind"),
        ({"kind": "task", "v": 1, "taskId": "x", "extra": 1}, "unknown fields: extra"),
        ({"kind": "task", "v": True, "taskId": "x"}, "unsupported task subject version"),
        (_file_subject(path="/etc/passwd"), "path must be relative"),
        (_file_subject(path="C:/x.md"), "path must be relative"),
        (_file_subject(path="docs/../../secret"), "cannot traverse"),
        (_file_subject(path="docs\\plan.md"), "backslashes"),
        (_file_subject(path="./"), "path cannot be empty"),
        (_file_subject(path="a" * 1025), "path exceeds 1024"),
        (_file_subject(range={"startLine": 0, "endLine": 1}), "range.startLine must be an integer from 1"),
        (_file_subject(range={"startLine": 5, "endLine": 4}), "end must not be before its start"),
        (_file_subject(range={"startLine": 4, "startColumn": 9, "endLine": 4, "endColumn": 2}), "end must not be before"),
        (_file_subject(range={"startLine": 1, "startColumn": 0, "endLine": 2}), "both startColumn and endColumn"),
        (_file_subject(range={"startLine": 1, "endLine": 2, "size": 3}), "unknown fields: size"),
        (_file_subject(quote="  "), "quote cannot be empty"),
        (_file_subject(quote="q" * 4001), "quote exceeds 4000"),
        (_file_subject(quote="bell\x07"), "quote contains control characters"),
        (_file_subject(contentHash="not a hash"), "invalid file_range contentHash"),
        (_file_subject(headingPath=["h"] * 13), "headingPath must be a list of at most 12"),
        (_file_subject(before="b" * 501), "before exceeds 500"),
        (_file_subject(projectId="ghost"), "project not found: ghost"),
        (_file_subject(projectId=7), "invalid project id"),
        (_file_subject(context={"anything": True}), "unknown fields: context"),
        ("not an object", "valid dictionary"),
    ],
)
def test_subjects_are_strictly_validated(tmp_path, events, subject, message):
    with pytest.raises((RuntimeError, pydantic.ValidationError), match=message):
        _open(subject)
    assert _tables(tmp_path)["comment_threads"] == []


@pytest.mark.parametrize(
    "path",
    [
        "./C:/secrets",
        ".//C:/secrets",
        "docs/./C:/x",
        ".\\C:\\x",
        "C:x",
        "c:/x",
        "a/../../x",
        "a/b/../c",
        "./../x",
        "//server/share",
        "/abs/path",
        "\\\\server\\share",
        "docs\\nested/plan.md",
        "docs/nested\\plan.md",
        "/./x",
    ],
)
def test_canonical_file_paths_stay_relative(path):
    """The canonical path is validated after normalisation, with no file I/O."""
    from lens.domains.comments.subjects import validate_subject

    with pytest.raises(RuntimeError, match="relative|traverse|backslash"):
        validate_subject(_file_subject(path=path))


@pytest.mark.parametrize(
    ("path", "canonical"),
    [
        ("docs/plan.md", "docs/plan.md"),
        ("./docs//nested/./plan.md", "docs/nested/plan.md"),
        ("a/b/c/d.md", "a/b/c/d.md"),
        ("notes:v2.md", "notes:v2.md"),
        ("dir.with.dots/file", "dir.with.dots/file"),
        ("docs/plan.md/", "docs/plan.md"),
    ],
)
def test_valid_relative_paths_normalise_unchanged_in_meaning(path, canonical):
    from lens.domains.comments.subjects import validate_subject

    subject = validate_subject(_file_subject(path=path))
    assert subject.value["path"] == canonical
    assert subject.key == f":{canonical}"


def test_encoded_subject_is_bounded(tmp_path, events, monkeypatch):
    import lens.domains.comments.subjects as subjects_mod

    monkeypatch.setattr(subjects_mod, "SUBJECT_MAX_BYTES", 200)
    with pytest.raises(RuntimeError, match="comment subject exceeds 200 bytes"):
        _open(_file_subject(quote="q" * 300))


def test_listing_needs_a_filter(tmp_path, events):
    with pytest.raises(RuntimeError, match="by subject, project_id or thread_id"):
        _list()
    with pytest.raises(RuntimeError, match="unsupported comment subject kind"):
        _list(subject={"kind": "email"})


# ---------------------------------------------------------------------------
# Comments: append-only, honest authorship
# ---------------------------------------------------------------------------

def test_append_comments_and_read_them_back(tmp_path, events):
    thread = _open_task()
    note = _append(thread.id, "note", "First\n\tindented")
    ask = _append(thread.id, "ask", "Check it?", author={"id": "operator", "label": "Operator"})
    system = _append(thread.id, "system", "Moved")

    assert (note.ref, ask.ref, system.ref) == ("TH-1#1", "TH-1#2", "TH-1#3")
    assert (note.source, note.author.type, note.author.id, note.author.label) == ("local_user", "user", "user", "User")
    assert (ask.author.id, ask.author.label) == ("operator", "Operator")
    assert note.relay is None and note.recipients == []
    page = _list(subject={"kind": "task", "taskId": thread.subject_key}).threads[0]
    assert page.thread.entry_count == 3
    assert [e.body for e in page.entries] == ["First\n\tindented", "Check it?", "Moved"]


def test_comments_cannot_be_edited_in_storage(tmp_path, events):
    task, linked = _linked("planner")
    thread = _open_task(task.id, recipients=linked)
    entry = _append(thread.id)
    (snapshot,) = _admit(entry.id, [{"thread_recipient_id": _recipients(thread.id)[0].id}])
    _receipt(snapshot.id, "not_sent")
    conn = _db(tmp_path)
    try:
        for sql, message in (
            ("UPDATE comment_entries SET body = 'edited'", "append-only"),
            ("UPDATE comment_entry_receipts SET state = 'failed'", "append-only"),
            ("UPDATE comment_entry_recipients SET agent_id = 'x'", "frozen"),
            ("UPDATE comment_thread_recipients SET target_id = 'x'", "tombstone"),
        ):
            with pytest.raises(sqlite3.IntegrityError, match=message):
                conn.execute(sql)
    finally:
        conn.close()


def test_local_append_cannot_record_agent_authorship_or_relay(tmp_path, events):
    thread = _open_task()
    with pytest.raises(RuntimeError, match="use the thread script for agent replies"):
        _append(thread.id, "reply", "I am an agent")
    with pytest.raises(RuntimeError, match="invalid comment kind"):
        _append(thread.id, "decision", "x")
    for extra in (
        {"author": {"id": "builder", "label": "Builder", "type": "agent"}},
        {"source": "relay"},
        {"relay_message_id": "m-1"},
    ):
        with pytest.raises(pydantic.ValidationError):
            _append(thread.id, **extra)
    assert _tables(tmp_path)["comment_entries"] == []


def test_closed_threads_take_only_system_comments(tmp_path, events):
    thread = _open_task()
    closed = _close(thread.id)
    assert closed.state == "closed" and closed.closed_at is not None
    for kind in ("note", "ask"):
        with pytest.raises(RuntimeError, match="comment thread is closed"):
            _append(thread.id, kind, "late")
    assert _append(thread.id, "system", "Closed").kind == "system"
    assert _close(thread.id).closed_at == closed.closed_at
    reopened = _reopen(thread.id)
    assert (reopened.state, reopened.closed_at) == ("open", None)
    assert _reopen(thread.id) == reopened


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("  \n", "comment body cannot be empty"),
        ("b" * 8001, "comment body exceeds 8000 characters"),
        ("cr\rlf", "comment body contains control characters"),
        ("esc\x1b[0m", "comment body contains control characters"),
        ("c1\x85", "comment body contains control characters"),
        ("bad \ud800", "comment body is not valid text"),
    ],
)
def test_comment_body_is_bounded_plain_text(tmp_path, events, body, message):
    thread = _open_task()
    with pytest.raises(RuntimeError, match=message):
        _append(thread.id, "note", body)


def test_boundaries_for_body_title_and_author(tmp_path, events):
    thread = _open_task()
    assert len(_append(thread.id, "note", "b" * 8000).body) == 8000
    with pytest.raises(RuntimeError, match="author label exceeds 120"):
        _append(thread.id, author={"id": "u", "label": "l" * 121})
    with pytest.raises(RuntimeError, match="author id contains control characters"):
        _append(thread.id, author={"id": "u\n", "label": "U"})
    with pytest.raises(RuntimeError, match="thread title exceeds 200"):
        _open_task(title="t" * 201)


# ---------------------------------------------------------------------------
# Pagination
# ---------------------------------------------------------------------------

def test_comments_and_threads_page_from_newest(tmp_path, events):
    task = _task()
    thread = _open_task(task.id)
    for index in range(1, 8):
        _append(thread.id, "note", f"c{index}")
    page = _list(subject={"kind": "task", "taskId": task.id}, entry_limit=3).threads[0]
    assert [e.number for e in page.entries] == [5, 6, 7] and page.entries_before == 5
    older = _entries(thread.id, before=5, limit=3)
    assert ([e.number for e in older.entries], older.before) == ([2, 3, 4], 2)
    assert ([e.number for e in _entries(thread.id, before=2).entries], _entries(thread.id, before=2).before) == ([1], None)

    for _ in range(4):
        _open_task(task.id)
    first = _list(subject={"kind": "task", "taskId": task.id}, thread_limit=2)
    assert [p.thread.ref for p in first.threads] == ["TH-5", "TH-4"] and first.threads_before == 4
    rest = _list(subject={"kind": "task", "taskId": task.id}, thread_limit=5, threads_before=4)
    assert [p.thread.ref for p in rest.threads] == ["TH-3", "TH-2", "TH-1"] and rest.threads_before is None
    for args in ({"entry_limit": 0}, {"entry_limit": 101}, {"thread_limit": 51}, {"threads_before": 0}):
        with pytest.raises(RuntimeError, match="must be"):
            _list(project_id="p1", **args)
    with pytest.raises(RuntimeError, match="limit must be between 1 and 200"):
        _entries(thread.id, limit=201)


def test_unknown_ids_are_refused(tmp_path, events):
    for call in (_append, _close, _reopen, _entries, _recipients):
        with pytest.raises(RuntimeError, match="comment thread not found: ghost"):
            call("ghost")
    with pytest.raises(RuntimeError, match="comment not found: ghost"):
        from lens.domains.comments.delivery import comment_entry_address_impl
        from lens.schemas import CommentEntryAddressArgs

        _run(comment_entry_address_impl(CommentEntryAddressArgs(
            entry_id="ghost", recipients=[{"recipient": _identity(), "label": "Planner"}]), _FakeHandle()))
    with pytest.raises(RuntimeError, match="comment recipient not found: ghost"):
        _receipt("ghost", "not_sent")
    thread = _open_task()
    with pytest.raises(RuntimeError, match="comment thread recipient not found: ghost"):
        _remove_recipient(thread.id, "ghost")


# ---------------------------------------------------------------------------
# Recipients: explicit selection, tombstones
# ---------------------------------------------------------------------------

def test_recipients_are_an_explicit_selection_with_tombstones(tmp_path, events):
    thread = _open_task(recipients=[_identity("planner"), _identity("planner"), _identity("builder")])
    active = _recipients(thread.id)
    assert [r.recipient.target_id for r in active] == ["planner", "builder"]

    again = _add_recipient(thread.id, _identity("planner"))
    assert again.id == active[0].id
    removed = _remove_recipient(thread.id, active[0].id)
    assert removed.removed_at is not None
    assert _remove_recipient(thread.id, active[0].id) == removed
    readded = _add_recipient(thread.id, _identity("planner"))
    assert readded.id != active[0].id

    assert [r.recipient.target_id for r in _recipients(thread.id)] == ["builder", "planner"]
    history = _recipients(thread.id, include_removed=True)
    assert [(r.recipient.target_id, r.removed_at is None) for r in history] == [
        ("planner", False), ("builder", True), ("planner", True),
    ]


@pytest.mark.parametrize(
    ("identity", "message"),
    [
        (_identity(project_id="bad id"), "invalid project id"),
        (_identity(kind="Nexus Agent"), "invalid recipient kind"),
        (_identity(source=" "), "recipient source cannot be empty"),
        (_identity(target_id="t" * 513), "recipient target_id exceeds 512"),
        (_identity(target_id="a\nb"), "recipient target_id contains control characters"),
    ],
)
def test_recipient_identities_are_bounded(tmp_path, events, identity, message):
    thread = _open_task()
    with pytest.raises(RuntimeError, match=message):
        _add_recipient(thread.id, identity)


def test_active_recipients_are_bounded(tmp_path, events, monkeypatch):
    import lens.domains.comments.threads as threads_mod

    monkeypatch.setattr(threads_mod, "_ACTIVE_RECIPIENTS_MAX", 2)
    thread = _open_task(recipients=[_identity("a"), _identity("b")])
    with pytest.raises(RuntimeError, match="at most 2 recipients"):
        _add_recipient(thread.id, _identity("c"))


# ---------------------------------------------------------------------------
# Delivery shape: frozen snapshot per comment, receipts per snapshot row
# ---------------------------------------------------------------------------

def test_a_send_records_rows_that_later_recipient_changes_never_touch(tmp_path, events):
    """Replaces 'admission freezes a snapshot': a Send's rows are history; a later Send of
    the same comment to someone else adds a row and is never refused."""
    task, linked = _linked("planner", "builder")
    thread = _open_task(task.id, recipients=linked)
    paul, bob = _recipients(thread.id)
    entry = _append(thread.id, "ask", "Review?")

    snapshot = _admit(entry.id, [
        {"thread_recipient_id": paul.id, "agent_id": "agent-planner"},
        {"thread_recipient_id": bob.id},
    ])
    assert [(s.recipient.target_id, s.agent_id, s.session_id) for s in snapshot] == [
        ("planner", "agent-planner", None), ("builder", None, None),
    ]
    sent = _tables(tmp_path)["comment_entry_recipients"]

    _remove_recipient(thread.id, paul.id)
    _add_recipient(thread.id, _identity("carol", project_id=paul.recipient.project_id))
    assert _tables(tmp_path)["comment_entry_recipients"] == sent
    assert [s.recipient.target_id for s in _entries(thread.id).entries[0].recipients] == ["planner", "builder"]
    carol = next(r for r in _recipients(thread.id) if r.recipient.target_id == "carol")
    again = _admit(entry.id, [{"thread_recipient_id": bob.id}, {"thread_recipient_id": carol.id}])
    assert [s.recipient.target_id for s in again] == ["planner", "builder", "carol"]
    # No later comment is affected until it is sent itself.
    later = _append(thread.id, "note", "Next")
    assert later.recipients == []


def test_a_send_refuses_undeliverable_comments_and_names_an_agent_once(tmp_path, events):
    """Replaces 'admission refuses foreign recipients and undeliverable comments'."""
    one = _open_task(recipients=[_identity("planner")])
    entry = _append(one.id)
    system = _append(one.id, "system", "closed")
    with pytest.raises(RuntimeError, match="only local note and ask comments are sent"):
        _admit(system.id, [{"thread_recipient_id": _recipients(one.id)[0].id}])
    (paul,) = _recipients(one.id)
    snapshot = _admit(entry.id, [
        {"thread_recipient_id": paul.id, "agent_id": "a"},
        {"thread_recipient_id": paul.id, "agent_id": "b"},
    ])
    assert [(s.recipient.target_id, s.agent_id) for s in snapshot] == [("planner", "a")]
    from pydantic import ValidationError

    from lens.schemas import CommentEntryAddressArgs

    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=entry.id, recipients=[])


def _one_snapshot() -> Any:
    task, linked = _linked("planner")
    thread = _open_task(task.id, recipients=linked)
    entry = _append(thread.id, "ask", "Review?")
    return thread, _admit(entry.id, [{"thread_recipient_id": _recipients(thread.id)[0].id}])[0]


def _receipt_events(lane: list[tuple[str, dict[str, Any], int]]) -> int:
    """Receipts on a ticket's discussion, queued on the board lane (B3)."""
    return sum(1 for payload, _count in _lane_thread_events(lane) if payload["change"] == "receipt")


@pytest.mark.parametrize(
    "evidence",
    [
        {"state": "not_sent", "detail": "no gateway"},
        {"state": "not_sent"},
        {"state": "failed", "provider_id": "lens.nexus", "message_id": "m-1", "detail": "boom"},
        {"state": "unknown", "message_id": "m-2"},
        {"state": "accepted_by_bus", "provider_id": "lens.nexus", "message_id": "m-3"},
    ],
)
def test_an_identical_repeat_returns_the_stored_receipt_without_an_event(tmp_path, events, lane, evidence):
    _thread, snapshot = _one_snapshot()
    first = _receipt(snapshot.id, **evidence)
    emitted = _receipt_events(lane)

    again = _receipt(snapshot.id, **evidence)

    assert again == first
    assert len(_tables(tmp_path)["comment_entry_receipts"]) == 1
    assert _receipt_events(lane) == emitted == 1


def test_changed_evidence_appends_a_receipt_and_keeps_both(tmp_path, events, lane):
    thread, snapshot = _one_snapshot()
    first = _receipt(snapshot.id, "failed", provider_id="lens.nexus", message_id="m-1", detail="first error")
    second = _receipt(snapshot.id, "failed", provider_id="lens.nexus", message_id="m-1", detail="different error")

    assert second.id != first.id
    assert (first.detail, second.detail) == ("first error", "different error")
    rows = _tables(tmp_path)["comment_entry_receipts"]
    assert sorted(row[6] for row in rows) == ["different error", "first error"]
    # The latest receipt (highest per-recipient number) is the delivery.
    assert _entries(thread.id).entries[0].recipients[0].delivery == second
    assert _receipt_events(lane) == 2


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ({"state": "unknown"}, {"state": "unknown", "provider_id": "lens.nexus"}),
        ({"state": "unknown", "provider_id": "lens.nexus"}, {"state": "unknown"}),
        ({"state": "unknown", "message_id": "m-1"}, {"state": "unknown", "provider_id": "lens.nexus", "message_id": "m-1"}),
        ({"state": "unknown"}, {"state": "unknown", "message_id": "m-2"}),
        ({"state": "not_sent"}, {"state": "not_sent", "detail": "x"}),
        ({"state": "not_sent"}, {"state": "failed"}),
    ],
)
def test_null_and_empty_fields_are_compared_exactly(tmp_path, events, first, second):
    thread, snapshot = _one_snapshot()
    a = _receipt(snapshot.id, **first)
    b = _receipt(snapshot.id, **second)
    assert a.id != b.id
    assert len(_tables(tmp_path)["comment_entry_receipts"]) == 2
    assert _entries(thread.id).entries[0].recipients[0].delivery == b


def test_a_repeat_after_different_evidence_is_new_evidence(tmp_path, events):
    """Only a repeat of the LATEST receipt is a duplicate; an older state seen
    again is a new observation and becomes the delivery."""
    thread, snapshot = _one_snapshot()
    _receipt(snapshot.id, "not_sent", detail="no gateway")
    _receipt(snapshot.id, "failed", detail="timeout")
    third = _receipt(snapshot.id, "not_sent", detail="no gateway")
    assert len(_tables(tmp_path)["comment_entry_receipts"]) == 3
    assert _entries(thread.id).entries[0].recipients[0].delivery == third


def test_receipts_are_per_recipient_evidence(tmp_path, events):
    task, linked = _linked("planner", "builder")
    thread = _open_task(task.id, recipients=linked)
    entry = _append(thread.id, "ask", "Review?")
    paul, bob = _admit(entry.id, [{"thread_recipient_id": r.id} for r in _recipients(thread.id)])
    entry_rows = _tables(tmp_path)["comment_entries"]

    _receipt(paul.id, "not_sent", detail="no gateway")
    accepted = _receipt(paul.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-1")
    failed = _receipt(bob.id, "failed", detail="unreachable")

    deliveries = {s.recipient.target_id: s.delivery for s in _entries(thread.id).entries[0].recipients}
    assert deliveries == {"planner": accepted, "builder": failed}
    assert _tables(tmp_path)["comment_entries"] == entry_rows
    assert _receipt(paul.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-1") == accepted
    with pytest.raises(RuntimeError, match="message m-1 already belongs to another comment recipient"):
        _receipt(bob.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-1")
    assert len(_tables(tmp_path)["comment_entry_receipts"]) == 3


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"state": "delivered"}, "invalid receipt state"),
        ({"state": "accepted_by_bus"}, "accepted_by_bus needs provider_id and message_id"),
        ({"state": "not_sent", "provider_id": "lens.nexus", "message_id": "m"}, "not_sent cannot carry a message_id"),
        ({"state": "failed", "provider_id": "Bad Provider"}, "invalid receipt provider_id"),
        ({"state": "failed", "detail": "d" * 1001}, "receipt detail exceeds 1000"),
    ],
)
def test_receipts_are_validated(tmp_path, events, kwargs, message):
    task, linked = _linked("planner")
    thread = _open_task(task.id, recipients=linked)
    (snapshot,) = _admit(_append(thread.id).id, [{"thread_recipient_id": _recipients(thread.id)[0].id}])
    state = kwargs.pop("state")
    with pytest.raises(RuntimeError, match=message):
        _receipt(snapshot.id, state, **kwargs)
    assert _tables(tmp_path)["comment_entry_receipts"] == []


# ---------------------------------------------------------------------------
# Relay storage shape (no local verb writes it)
# ---------------------------------------------------------------------------

def _insert_comment(tmp_path: Path, thread_id: str, number: int, **columns: Any) -> None:
    row = {
        "id": f"relay-{number}", "thread_id": thread_id, "number": number, "kind": "reply",
        "author_type": "agent", "author_id": "planner", "author_label": "Planner", "source": "relay",
        "relay_provider_id": "lens.nexus", "relay_message_id": f"m-{number}", "body": "Done.",
        "created_at": 5.0, **columns,
    }
    conn = _db(tmp_path)
    try:
        conn.execute(
            f"INSERT INTO comment_entries ({', '.join(row)}) VALUES ({', '.join('?' for _ in row)})",
            tuple(row.values()),
        )
        conn.commit()
    finally:
        conn.close()


def test_relay_reply_shape_is_stored_and_read_honestly(tmp_path, events):
    thread = _open_task()
    _insert_comment(tmp_path, thread.id, 1)
    reply = _entries(thread.id).entries[0]
    assert (reply.kind, reply.author.type, reply.source, reply.relay.message_id) == ("reply", "agent", "relay", "m-1")
    # A provider name alone cannot reclassify a pre-existing remote receipt.
    _insert_comment(tmp_path, thread.id, 2, relay_provider_id="lens.thread-script", relay_message_id="old-message")
    older_provider = _entries(thread.id).entries[1]
    assert (older_provider.source, older_provider.relay.message_id) == ("relay", "old-message")
    for columns in (
        {"source": "local_user", "relay_provider_id": None, "relay_message_id": None},
        {"relay_message_id": None},
        {"relay_message_id": "m-1"},
    ):
        with pytest.raises(sqlite3.IntegrityError):
            _insert_comment(tmp_path, thread.id, 3, **columns)


# ---------------------------------------------------------------------------
# Subject task: delete and move
# ---------------------------------------------------------------------------

def test_deleting_a_task_with_threads_is_refused_without_the_flag(tmp_path, events):
    from lens.domains.comments.threads import CommentSubjectHasThreadsError

    task = _task()
    for _ in range(2):
        _append(_open_task(task.id).id)
    before = _tables(tmp_path)
    emitted = len(events)
    with pytest.raises(CommentSubjectHasThreadsError, match="has 2 comment threads; pass delete_threads") as refused:
        _delete_task(task.id)
    assert (refused.value.thread_count, refused.value.code) == (2, "subject_has_comment_threads")
    assert _tables(tmp_path) == before
    assert len(events) == emitted


def test_deleting_a_task_with_the_flag_removes_only_its_threads(tmp_path, events, lane):
    (doomed, doomed_ids), (kept, kept_ids) = _linked("Doomed", title="Doomed"), _linked("Kept", title="Kept")
    for task, linked in ((doomed, doomed_ids), (kept, kept_ids)):
        thread = _open_task(task.id, recipients=linked)
        (snapshot,) = _admit(_append(thread.id).id, [{"thread_recipient_id": _recipients(thread.id)[0].id}])
        _receipt(snapshot.id, "not_sent")
    file_thread = _open(_file_subject())
    kept_counts = {table: len(rows) // 2 for table, rows in _tables(tmp_path).items() if table != "comment_threads"}

    assert _delete_task(doomed.id, delete_threads=True) is True

    after = _tables(tmp_path)
    assert {table: len(rows) for table, rows in after.items() if table != "comment_threads"} == kept_counts
    assert sorted(row[0] for row in after["comment_threads"]) == sorted(
        [file_thread.id, _list(subject={"kind": "task", "taskId": kept.id}).threads[0].thread.id]
    )
    bare = _task("No threads")
    assert _delete_task(bare.id) is True
    # B3 + Board revision 2: delete commits board.changed followed by canonical item.deleted on the board lane.
    assert [entry[:2] for entry in lane[-2:]] == [
        ("board.changed", {"id": bare.id, "deleted": True}),
        ("item.deleted", {"itemId": bare.id, "actor": "user"}),
    ]


def test_moving_a_task_never_changes_its_threads(tmp_path, events):
    old, new = _project("Old"), _project("New")
    old_track, new_track = _track(old.id), _track(new.id)
    task, linked = _linked("planner", title="Mover", egregoreProjectId=old.id, trackId=old_track.id)
    thread = _open_task(task.id, recipients=linked)
    (snapshot,) = _admit(_append(thread.id, "ask").id, [{"thread_recipient_id": _recipients(thread.id)[0].id}])
    _receipt(snapshot.id, "accepted_by_bus", provider_id="lens.nexus", message_id="m-1")
    before = _tables(tmp_path)

    _update_task(task.id, {"egregoreProjectId": new.id, "trackId": new_track.id})
    _update_task(task.id, {"egregoreProjectId": "", "trackId": None})

    assert _tables(tmp_path) == before
    assert _list(subject={"kind": "task", "taskId": task.id}).threads[0].thread.project_id == old.id


# ---------------------------------------------------------------------------
# Display aliases and lookup
# ---------------------------------------------------------------------------

def test_thread_aliases_are_global_and_never_recycled(tmp_path, events):
    first_task = _task()
    a = _open_task(first_task.id)
    b = _open(_file_subject())
    _delete_task(first_task.id, delete_threads=True)
    c = _open_task()
    assert (a.ref, b.ref, c.ref) == ("TH-1", "TH-2", "TH-3")
    assert len(a.id) == 32


def test_lookup_resolves_threads_and_comments(tmp_path, events):
    thread = _open(_file_subject())
    _append(thread.id, "note", "one")
    second = _append(thread.id, "note", "two")

    found = _lookup("TH-1")
    assert (found.kind, found.thread.id, found.comment) == ("comment_thread", thread.id, None)
    found = _lookup("TH-1#2")
    assert (found.kind, found.thread.id, found.comment.id, found.comment.body) == ("comment", thread.id, second.id, "two")
    for ref in ("TH-2", "TH-1#3"):
        with pytest.raises(RuntimeError, match=f"reference not found: {ref}"):
            _lookup(ref)
    for ref in ("T-1#1", "TR-1#2", "th-1", "TH-1#0", "TH-1#"):
        with pytest.raises(RuntimeError, match="invalid reference"):
            _lookup(ref)


# ---------------------------------------------------------------------------
# Concurrency
# ---------------------------------------------------------------------------

def test_concurrent_writes_get_unique_numbers(tmp_path, events):
    task = _task()
    thread = _open_task(task.id)
    assert _race(8, lambda i: _append(thread.id, "note", f"n{i}")) == []
    assert [e.number for e in _entries(thread.id).entries] == list(range(1, 9))
    assert _race(6, lambda i: _open(_file_subject(path=f"f{i}.md"))) == []
    conn = _db(tmp_path)
    try:
        numbers = sorted(row[0] for row in conn.execute("SELECT ref_number FROM comment_threads"))
    finally:
        conn.close()
    assert numbers == list(range(1, 8))
    assert _race(6, lambda i: _add_recipient(thread.id, _identity("same"))) == []
    assert len(_recipients(thread.id)) == 1


def test_concurrent_task_delete_and_thread_open_leave_no_orphans(tmp_path, events):
    for _round in range(4):
        task = _task()

        def act(index: int) -> None:
            try:
                if index == 0:
                    _delete_task(task.id, delete_threads=True)
                else:
                    _open_task(task.id)
            except RuntimeError as exc:
                if "action item not found" not in str(exc):
                    raise

        assert _race(5, act) == []
        conn = _db(tmp_path)
        try:
            orphans = conn.execute(
                "SELECT COUNT(*) FROM comment_threads t WHERE t.subject_kind = 'task'"
                " AND NOT EXISTS (SELECT 1 FROM action_items i WHERE i.id = t.subject_key)"
            ).fetchone()[0]
        finally:
            conn.close()
        assert orphans == 0


# ---------------------------------------------------------------------------
# Events
# ---------------------------------------------------------------------------

def test_writes_queue_thread_changed_on_the_board_lane_after_commit(tmp_path, events, lane):
    """B3: a ticket's discussion changes are delivered on the board
    lane only once committed (the count is the committed comments at
    delivery), and send no ``comment_threads_changed`` notice."""
    task, linked = _linked("planner")
    thread = _open_task(task.id)
    key = {"threadId": thread.id, "subjectKind": "task", "subjectKey": task.id}
    entry = _append(thread.id)
    recipient = _add_recipient(thread.id, linked[0])
    _add_recipient(thread.id, linked[0])  # already active: no event
    (snapshot,) = _admit(entry.id, [{"thread_recipient_id": recipient.id}])
    _receipt(snapshot.id, "not_sent")
    _remove_recipient(thread.id, recipient.id)
    _close(thread.id)
    _close(thread.id)
    _reopen(thread.id)

    assert _lane_thread_events(lane) == [
        ({**key, "change": "opened"}, 0),
        ({**key, "change": "appended", "entryId": entry.id}, 1),
        ({**key, "change": "recipient_added", "recipientId": recipient.id}, 1),
        ({**key, "change": "addressed", "entryId": entry.id}, 1),
        ({**key, "change": "receipt", "entryId": entry.id, "recipientId": snapshot.id}, 1),
        ({**key, "change": "recipient_removed", "recipientId": recipient.id}, 1),
        ({**key, "change": "closed"}, 1),
        ({**key, "change": "reopened"}, 1),
    ]
    assert _thread_events(events) == []
    emitted = len(lane)
    with pytest.raises(RuntimeError):
        _append(thread.id, "note", " ")
    with pytest.raises(RuntimeError):
        _delete_task(task.id)
    assert len(lane) == emitted

    _delete_task(task.id, delete_threads=True)
    assert lane[-3:] == [
        ("board.changed", {"id": task.id, "deleted": True, "threadsDeleted": 1}, 0),
        ("item.deleted", {"itemId": task.id, "actor": "user"}, 0),
        (
            "thread.changed",
            {"threadId": None, "subjectKind": "task", "subjectKey": task.id, "change": "subject_deleted", "threadCount": 1},
            0,
        ),
    ]
    assert _thread_events(events) == []


def test_storing_and_listing_reads_no_files(tmp_path, events, monkeypatch):
    """A file_range thread is a captured reference: nothing opens the path."""
    import builtins

    opened: list[str] = []
    real_open = builtins.open

    def spy(file: Any, *args: Any, **kwargs: Any) -> Any:
        opened.append(str(file))
        return real_open(file, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", spy)
    thread = _open(_file_subject(path="secret/notes.md"))
    _append(thread.id)
    _list(subject={"kind": "file_range", "path": "secret/notes.md"})
    assert not any("notes.md" in path for path in opened)
    assert json.loads(_tables(tmp_path)["comment_threads"][0][5])["path"] == "secret/notes.md"


def test_batched_threads_list_inlines_recipients_repliers_and_skips_last_sent_on_pagination(tmp_path, events):
    task, linked = _linked("planner", "builder")
    t1 = _open_task(task.id, title="Older")
    t2 = _open_task(task.id, title="Newer")
    _append(t1.id, "note", "first")
    _append(t1.id, "note", "second")
    e2 = _append(t2.id, "ask", "question")
    first_recipient = _add_recipient(t2.id, linked[0])
    second_recipient = _add_recipient(t2.id, linked[1])
    _remove_recipient(t2.id, second_recipient.id)
    (snap,) = _admit(e2.id, [{"thread_recipient_id": first_recipient.id}])
    _receipt(snap.id, "accepted_by_bus", provider_id="nexus", message_id="m_1")

    # Full page (entry_limit > 1): inline recipients (including removed) & repliers match recipients_list.
    page = _list(subject={"kind": "task", "taskId": task.id}, entry_limit=2, thread_limit=1)
    assert len(page.threads) == 1
    assert page.threads[0].thread.id == t2.id
    assert page.last_sent is not None
    from lens.domains.comments.threads import comment_recipients_list_impl
    from lens.schemas import CommentRecipientsListArgs

    expected_ctx = _run(
        comment_recipients_list_impl(
            CommentRecipientsListArgs(thread_id=t2.id, include_removed=True), _FakeHandle()
        )
    )
    assert page.threads[0].recipients == expected_ctx.recipients
    assert page.threads[0].repliers == expected_ctx.repliers

    # Paginated page (threads_before set): skips last_sent and preserves entries_before cursor.
    older = _list(
        subject={"kind": "task", "taskId": task.id},
        entry_limit=1,
        thread_limit=10,
        threads_before=page.threads_before,
    )
    assert older.last_sent is None
    assert len(older.threads) == 1
    assert older.threads[0].thread.id == t1.id
    assert [e.body for e in older.threads[0].entries] == ["second"]
    assert older.threads[0].entries_before == 2
    # Probe-sized read (entry_limit == 1) leaves inline recipient context omitted (None).
    assert older.threads[0].recipients is None
    assert older.threads[0].repliers is None


def test_project_surface_previews_are_bounded_scoped_and_pageable(tmp_path, events):
    project = _project().id
    captured = _open(_file_subject(projectId=project))
    _append(captured.id, body="Earlier")
    path = tmp_path / "projects" / project / "plans" / "release.md"
    page = _open({"kind": "file", "v": 1, "path": str(path), "startLine": 2,
                  "endLine": 2, "block": "paragraph", "anchor": "Review"})
    _open(_file_subject(projectId=_project("Other").id))
    _open(_file_subject())
    _open_task(_task(egregoreProjectId=project).id)
    reply = _append(captured.id, body="🎯" * 200)
    first = _list(project_id=project, surface_previews=True, thread_limit=1)
    assert len(first.threads) == 1
    assert first.threads[0].thread.id == page.id and first.threads[0].is_project_page
    assert first.threads[0].latest is None and first.threads_before
    last = _list(project_id=project, surface_previews=True, threads_before=first.threads_before)
    assert last.threads_before is None
    (result,) = last.threads
    assert not result.is_project_page and result.thread.id == captured.id
    assert result.thread.entry_count == 2 and result.entries == []
    assert result.latest.id == reply.id and result.latest.preview == "🎯" * 160
    assert result.latest.author.label == "User" and result.latest.created_at == reply.created_at
    assert _entries(captured.id).entries[-1].body == "🎯" * 200
    with pytest.raises(RuntimeError, match="require a project filter"):
        _list(surface_previews=True, subject={"kind": "file", "path": str(path)})


def test_file_thread_resolve_and_agent_reply_via_sdk_commands(events):
    from lens.domains.comments import authority
    from lens.domains.comments.service import CommentsService
    from lens.schemas import CommentAgentReplyArgs, CommentThreadResolveArgs

    service = CommentsService()
    file_thread = _open({
        "kind": "file", "v": 1, "path": "/repo/docs/spec.md",
        "startLine": 10, "endLine": 12, "block": "paragraph", "anchor": "Sample block",
    })
    _append(file_thread.id, body="Initial file comment")
    range_thread = _open(_file_subject())
    _append(range_thread.id, body="Range comment")

    resolved = _run(
        service.thread_resolve(CommentThreadResolveArgs(ref=file_thread.ref), _FakeHandle())
    )
    assert resolved.thread.id == file_thread.id
    assert resolved.thread.ref == file_thread.ref
    assert resolved.location is not None
    assert resolved.location["path"] == "/repo/docs/spec.md"

    resolved_range = _run(
        service.thread_resolve(CommentThreadResolveArgs(ref=range_thread.ref), _FakeHandle())
    )
    assert resolved_range.thread.id == range_thread.id
    assert resolved_range.location is not None
    assert resolved_range.location["path"] == "docs/plan.md"

    replied = _run(
        service.agent_reply(
            CommentAgentReplyArgs(
                ref=file_thread.ref,
                body="Replied directly through Lens SDK command API.",
                who="manager",
                expected_profile_binding=authority.profile_binding(),
            ),
            _FakeHandle(),
        )
    )
    assert replied.body == "Replied directly through Lens SDK command API."
    assert replied.author.label == "manager"
    entries = _entries(file_thread.id).entries
    assert [e.body for e in entries] == [
        "Initial file comment",
        "Replied directly through Lens SDK command API.",
    ]
