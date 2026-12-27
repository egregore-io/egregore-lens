"""Tests for synthetic file ownership, the all-unsent listing, and sending file comments
: each comment goes to the agents the renderer resolved at Send, one
ordinary message per agent; no batch, dispatch claim, frozen envelope or replay."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl, direct_agent_identity
from lens.domains.comments.file_ownership import (
    comment_file_owner_get_impl,
    comment_file_owner_set_impl,
    comment_file_unsent_list_impl,
)
from lens.domains.comments.threads import (
    comment_entry_append_impl,
    comment_recipient_add_impl,
    comment_thread_open_impl,
)
from lens.domains.comments.tests.test_comment_admission import (
    GATEWAY, db_rows, identity, link as add_project_link, project, thread_recipients,
)
from lens.domains.comments.tests.test_file_reviews import call as review, note as review_note
from lens.domains.comments.tests.test_file_threads import (  # noqa: F401 - fixture
    anchor_of, file_subject, link_folder, observe, open_file_thread, store, write,
)
from lens.schemas import (
    CommentEntryAddressArgs,
    CommentEntryAppendArgs,
    CommentFileOwner,
    CommentFileOwnerEndpoint,
    CommentFileOwnerGetArgs,
    CommentFileOwnerSetArgs,
    CommentFileUnsentListArgs,
    CommentReceiptArgs,
    CommentRecipientAddArgs,
    CommentRecipientIdentity,
    CommentThreadOpenArgs,
)

def _run(coro):
    return asyncio.run(coro)


def _record(store_dict):
    return lambda _app, channel, payload: store_dict["events"].append((channel, payload))


def get_owner(path: Path):
    return _run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(path)), None))


def set_owner(path: Path, owner: CommentFileOwner | None):
    return _run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(path), owner=owner), None))


def test_review_change_owner_never_mutates_markdown_or_nested_yaml(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "brief.md"
    bare = "---\nmetadata:\n  owner: upstream-team\n---\n\n# Brief\n"
    write(md, bare, 1_000_000_000)

    initial = get_owner(md)
    assert initial.storage_kind == "record"
    assert initial.source == "none"
    assert initial.owner is None

    saved = set_owner(md, CommentFileOwner(kind="human", id="operator", label="Operator"))
    assert saved.storage_kind == "record"
    assert saved.source == "record"
    assert saved.owner is not None and saved.owner.id == "operator"
    # Synthetic owner NEVER modifies the file on disk!
    assert md.read_text(encoding="utf-8") == bare

    cleared = set_owner(md, None)
    assert cleared.owner is None
    assert cleared.source == "none"
    assert md.read_text(encoding="utf-8") == bare


def test_review_owner_chip_never_mutates_readonly_workspace_document(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "readonly.md"
    md.write_text("---\nowner: nel\n---\n\n# Brief\n", encoding="utf-8")
    md.chmod(0o444)
    original = md.read_bytes()

    saved = set_owner(md, CommentFileOwner(kind="human", id="operator", label="Operator"))
    assert saved.owner is not None and saved.owner.id == "operator"
    assert md.read_bytes() == original
    assert (md.stat().st_mode & 0o777) == 0o444


def test_synthetic_owner_persists_exact_recipient_and_tombstones_mockup_owner(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    mockup_dir = store["tmp"] / "mockups"
    mockup_dir.mkdir()
    (mockup_dir / ".mockup-owner").write_text("nel\n", encoding="utf-8")
    html = mockup_dir / "v1.html"
    html.write_text("<h1>Mockup</h1>", encoding="utf-8")

    # Legacy .mockup-owner fallback is read-only before any Lens record exists.
    initial = get_owner(html)
    assert initial.storage_kind == "record"
    assert initial.source == "mockup_owner"
    assert initial.owner is not None
    assert initial.owner.id == "nel"
    assert initial.owner.recipient is None

    # Assigning an agent persists exact recipient metadata in Lens SQLite.
    proj = project("Mockups")
    rec = CommentRecipientIdentity(
        project_id=proj.id,
        kind="nexus_agent",
        source=GATEWAY,
        target_id="a_builder",
    )
    saved = set_owner(html, CommentFileOwner(kind="agent", id="builder", label="Builder", recipient=rec))
    assert saved.source == "record"
    assert saved.owner is not None and saved.owner.recipient == rec
    assert (mockup_dir / ".mockup-owner").read_text(encoding="utf-8") == "nel\n"

    # Clearing stores an explicit tombstone so .mockup-owner does NOT resurrect!
    cleared = set_owner(html, None)
    assert cleared.owner is None
    assert cleared.source == "none"
    after_clear = get_owner(html)
    assert after_clear.owner is None
    assert after_clear.source == "none"


def _send(entry_id: str, *who: tuple[dict, str]):
    """``comments.entry_address``: the Send of a saved comment to resolved (identity, label) pairs."""
    return _run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id, recipients=[{"recipient": r, "label": label} for r, label in who],
    ), None))


def _owner_identity(owner: CommentFileOwner) -> dict:
    """A standalone file's owner as the renderer sends it: a direct roster agent."""
    project_id, kind, source, target_id = direct_agent_identity(owner.direct)
    return {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}


def _send_to_owner(entry_id: str, owner: CommentFileOwner):
    return _send(entry_id, (_owner_identity(owner), owner.label))


def _accept(snapshot_id: str, message_id: str):
    return _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot_id, state="accepted_by_bus", provider_id="lens.nexus", message_id=message_id,
    ), None))


def test_each_file_comment_is_its_own_message_to_each_agent(store, monkeypatch):
    """Replaces the batch idempotency key test: no batch body or key; one envelope per comment."""
    md, _, rec, t1, t2, e1a, _, e2 = _setup_file_with_saved_entries(store, monkeypatch)
    first = _send(e1a.id, (rec, "Triager")).recipients[0]
    second = _send(e2.id, (rec, "Triager")).recipients[0]
    assert first.snapshot_id != second.snapshot_id
    one, two = (json.loads(r.message)["payload"] for r in (first, second))
    assert (one["id"], one["content"]) == (t1.ref, "Earlier draft on T1")
    assert (two["id"], two["content"]) == (t2.ref, "Draft on T2")
    assert db_rows(store["db"], "comment_delivery_batches") == []


def _setup_file_with_saved_entries(store_dict, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.threads.emit_change", _record(store_dict))
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store_dict))
    proj = project("Plan")
    pid = proj.id
    link_folder(pid, store_dict["tmp"])
    link = add_project_link(pid, "a_triager")
    rec = identity(pid, "a_triager")
    md = store_dict["tmp"] / "plan.md"
    write(md, "# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n", 1_000_000_000)

    t1 = _run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={"kind": "file", "v": 1, "path": str(md), "startLine": 3, "endLine": 3, "block": "paragraph", "anchor": "First paragraph."},
            ),
            None,
        )
    )
    t2 = _run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={"kind": "file", "v": 1, "path": str(md), "startLine": 5, "endLine": 5, "block": "paragraph", "anchor": "Second paragraph."},
            ),
            None,
        )
    )
    e1a = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t1.id, kind="note", body="Earlier draft on T1"), None))
    e1b = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t1.id, kind="note", body="Later draft on T1"), None))
    e2 = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t2.id, kind="note", body="Draft on T2"), None))
    return md, link, rec, t1, t2, e1a, e1b, e2


@pytest.mark.parametrize("answer", ["unknown", "failed"])
def test_an_unconfirmed_or_failed_send_stays_unsent_and_a_later_send_reuses_the_row(store, monkeypatch, answer):
    """Replaces 'an uncertain batch keeps its dispatch identity': Nexus's answer is recorded as is."""
    md, _, rec, _, _, entry_a, _, _ = _setup_file_with_saved_entries(store, monkeypatch)
    row = _send(entry_a.id, (rec, "Triager")).recipients[0]
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=row.snapshot_id, state=answer, detail="Provider did not confirm",
    ), None))
    unsent = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert entry_a.id in [item.entry.id for item in unsent.items]
    again = _send(entry_a.id, (rec, "Triager")).recipients[0]
    assert (again.snapshot_id, again.delivery_state) == (row.snapshot_id, answer)


def test_a_send_writes_no_dispatch_claim_batch_or_saved_envelope(store, monkeypatch):
    """Replaces the pre-dispatch claim guards: Lens keeps no delivery queue of its own."""
    _, _, rec, _, _, entry_a, entry_1b, entry_b = _setup_file_with_saved_entries(store, monkeypatch)
    for entry in (entry_a, entry_1b, entry_b):
        _send(entry.id, (rec, "Triager"))
    for table in ("comment_dispatch_claims", "comment_delivery_batches", "comment_delivery_batch_members",
                  "comment_file_owner_envelopes", "comment_entry_admissions", "comment_superseded_snapshots"):
        assert db_rows(store["db"], table) == [], table
    assert len(db_rows(store["db"], "comment_entry_recipients")) == 3


def test_a_comment_whose_send_failed_is_sent_again_with_the_others(store, monkeypatch):
    """Replaces 'an individual refusal blocks a mixed file-bar payload': no refusal; every
    waiting comment is sent with the plain per-comment send."""
    md, _, rec, _, _, entry_a, _, entry_b = _setup_file_with_saved_entries(store, monkeypatch)
    refused = _send(entry_a.id, (rec, "Triager")).recipients[0]
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=refused.snapshot_id, state="failed", detail="Gateway disconnected before send",
    ), None))
    unsent = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert {entry_a.id, entry_b.id}.issubset(row.entry.id for row in unsent.items)
    for entry in (entry_a, entry_b):
        row = _send(entry.id, (rec, "Triager")).recipients[0]
        _accept(row.snapshot_id, f"m_{entry.id}")
    remaining = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert {entry_a.id, entry_b.id}.isdisjoint(row.entry.id for row in remaining.items)


def test_file_unsent_list_returns_all_earlier_unsent_entries_and_an_accepted_answer_marks_sent(store, monkeypatch):
    md, link, rec, t1, t2, e1a, e1b, e2 = _setup_file_with_saved_entries(store, monkeypatch)

    # All 3 open local user drafts are enumerated (including earlier e1a on t1!).
    unsent = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert [item.entry.id for item in unsent.items] == [e1a.id, e1b.id, e2.id]

    # Send e1b and accept it: e1a on the same thread MUST still remain unsent.
    sent_1b = _send(e1b.id, (rec, "Triager")).recipients[0]
    _accept(sent_1b.snapshot_id, "m_single_1b")
    unsent_after = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert [item.entry.id for item in unsent_after.items] == [e1a.id, e2.id]

    # A later Send of e1b that Nexus refuses does not unsend it: it was accepted once.
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=_send(e1b.id, (rec, "Triager")).recipients[0].snapshot_id,
        state="failed", detail="offline",
    ), None))
    assert [i.entry.id for i in _run(comment_file_unsent_list_impl(
        CommentFileUnsentListArgs(path=str(md)), None)).items] == [e1a.id, e2.id]

    # The Send of the waiting notes: one plain send per note, each answer recorded on its row.
    for entry, message_id in ((e1a, "m_1a"), (e2, "m_2")):
        _accept(_send(entry.id, (rec, "Triager")).recipients[0].snapshot_id, message_id)
    assert _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None)).items == []

    # A third comment still cannot claim a provider message id another row holds (C39).
    e3 = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t2.id, kind="note", body="Later note"), None))
    third = _send(e3.id, (rec, "Triager")).recipients[0]
    with pytest.raises(RuntimeError, match="already belongs"):
        _accept(third.snapshot_id, "m_2")


def test_explicitly_cleared_distinguishes_missing_from_tombstone(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "notes.md"
    write(md, "# Notes\n", 1_000_000_000)

    initial = get_owner(md)
    assert initial.owner is None
    assert initial.source == "none"
    assert initial.explicitly_cleared is False

    assigned = set_owner(md, CommentFileOwner(kind="human", id="operator", label="Operator"))
    assert assigned.owner is not None
    assert assigned.source == "record"
    assert assigned.explicitly_cleared is False

    cleared = set_owner(md, None)
    assert cleared.owner is None
    assert cleared.source == "none"
    assert cleared.explicitly_cleared is True

    after_clear = get_owner(md)
    assert after_clear.owner is None
    assert after_clear.source == "none"
    assert after_clear.explicitly_cleared is True


def test_last_writer_ignores_a_newer_failed_write_and_its_start_event(store):
    from lens.domains.comments.file_ownership import _last_file_writer
    from lens.domains.comments.threads import _comment_read
    from lens.stores.event_store import SessionEventStore

    target = store["tmp"] / "script.py"
    write(target, "print('saved')\n", 1_000_000_000)
    events = SessionEventStore(store["home"] / "cache" / "session-events.sqlite3")
    for kind, sid, agent, token, stamp, result in [
        ("tool_end", "s_saved", "a_saved", "write1", 1000, {"ok": True}),
        ("tool_start", "s_failed", "a_failed", "write2", 2000, {}),
        ("tool_end", "s_failed", "a_failed", "write2", 2100, {"ok": False}),
    ]:
        events.append(
            session_id=sid,
            kind=kind,
            timestamp_ms=stamp,
            payload={
                "tool_call_id": token,
                "agent_id": agent,
                "name": "write_file",
                "params": {"path": str(target)},
                **result,
            },
        )
    # Auto-pick is gated OFF: get_owner never returns an inferred last_writer.
    owner = get_owner(target)
    assert owner.last_writer is None

    # Even when queried directly, _last_file_writer ignores the failed tool_end
    # and its tool_start, selecting only the positively completed writer.
    with _comment_read() as conn:
        lw = _last_file_writer(conn, str(target))
    assert lw is not None
    assert lw["agent_id"] == "a_saved"

    # A bare tool_start (no completed tool_end) or tool_end without ok=True never qualifies.
    unverified = store["tmp"] / "unverified.py"
    write(unverified, "x = 1\n", 1_000_000_000)
    events.append(
        session_id="s_running",
        kind="tool_start",
        timestamp_ms=3000,
        payload={"tool_call_id": "write3", "agent_id": "a_running", "name": "write_file", "params": {"path": str(unverified)}},
    )
    events.append(
        session_id="s_unknown",
        kind="tool_end",
        timestamp_ms=3100,
        payload={"tool_call_id": "write4", "agent_id": "a_unknown", "name": "write_file", "params": {"path": str(unverified)}},
    )
    with _comment_read() as conn:
        assert _last_file_writer(conn, str(unverified)) is None

    # Joining path/name from tool_start when tool_end only carries tool_call_id + ok=True works.
    joined = store["tmp"] / "joined.py"
    write(joined, "y = 2\n", 1_000_000_000)
    events.append(
        session_id="s_joined",
        kind="tool_start",
        timestamp_ms=4000,
        payload={"call_id": "call_join_1", "agent_id": "a_joined", "name": "edit_file", "params": {"path": str(joined)}},
    )
    events.append(
        session_id="s_joined",
        kind="tool_end",
        timestamp_ms=4100,
        payload={"call_id": "call_join_1", "ok": True},
    )
    with _comment_read() as conn:
        joined_lw = _last_file_writer(conn, str(joined))
    assert joined_lw is not None
    assert joined_lw["agent_id"] == "a_joined"


def test_last_writer_resolves_latest_write_ignoring_reads(store, monkeypatch):
    import sqlite3
    from lens.domains.comments.file_ownership import _last_file_writer
    from lens.domains.comments.threads import _comment_read
    from lens.session_meta import SessionMetaStore
    from lens.stores.event_store import SessionEventStore

    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    target = store["tmp"] / "sub" / "script.py"
    target.parent.mkdir(parents=True)
    write(target, "print('hi')\n", 1_000_000_000)
    other = store["tmp"] / "sub" / "other.py"
    write(other, "print('other')\n", 1_000_000_000)

    # No session-events DB yet -> returns None cleanly without error.
    empty = get_owner(target)
    assert empty.last_writer is None
    assert empty.explicitly_cleared is False

    events_db = store["home"] / "cache" / "session-events.sqlite3"
    event_store = SessionEventStore(events_db)
    proj = project("Writers")

    # Session 1 wrote the file earlier; Session 2 edited it later (using unnormalized Path);
    # Session 3 only read the file (read_file / view_file) and wrote a different file.
    event_store.append(
        session_id="sess-writer-1",
        kind="tool_end",
        payload={"name": "write_file", "params": {"file_path": str(target)}, "agent_id": "a_old", "ok": True},
        timestamp_ms=1000,
    )
    event_store.append(
        session_id="sess-writer-2",
        kind="tool_start",
        payload={
            "tool_call_id": "tc-w2",
            "name": "edit_file",
            "params": {"target_path": f"{target.parent}/./{target.name}"},
        },
        timestamp_ms=2000,
    )
    event_store.append(
        session_id="sess-writer-2",
        kind="tool_end",
        payload={"tool_call_id": "tc-w2", "ok": True},
        timestamp_ms=2100,
    )
    event_store.append(
        session_id="sess-reader-3",
        kind="tool_start",
        payload={"name": "read_file", "params": {"path": str(target)}, "agent_id": "a_reader"},
        timestamp_ms=3000,
    )
    event_store.append(
        session_id="sess-reader-3",
        kind="tool_end",
        payload={"name": "view_file", "params": {"Path": str(target)}, "agent_id": "a_reader", "ok": True},
        timestamp_ms=3500,
    )
    event_store.append(
        session_id="sess-other-4",
        kind="tool_end",
        payload={"name": "file_manager_write", "params": {"file": str(other)}, "agent_id": "a_other", "ok": True},
        timestamp_ms=4000,
    )

    SessionMetaStore(store["home"] / "sessions").write(
        "sess-writer-2",
        {"agent_id": "a_nel", "agent_name": "nel", "project_id": proj.id},
    )

    # Auto-pick is gated OFF: get_owner returns last_writer=None.
    res = get_owner(target)
    assert res.owner is None
    assert res.explicitly_cleared is False
    assert res.last_writer is None

    with _comment_read() as conn:
        lw = _last_file_writer(conn, str(target))
    assert lw is not None
    assert lw["session_id"] == "sess-writer-2"
    assert lw["agent_id"] == "a_nel"
    assert lw["agent_name"] == "nel"
    assert lw["project_id"] == proj.id

    # Explicitly clearing suppresses last_writer lookup.
    set_owner(target, None)
    cleared = get_owner(target)
    assert cleared.explicitly_cleared is True
    assert cleared.last_writer is None

    # Also verify a path with only read events has last_writer=None.
    unread_write = store["tmp"] / "sub" / "readonly.py"
    write(unread_write, "x = 1\n", 1_000_000_000)
    event_store.append(
        session_id="sess-reader-only",
        kind="tool_end",
        payload={"name": "read_file", "params": {"path": str(unread_write)}, "agent_id": "a_reader", "ok": True},
        timestamp_ms=5000,
    )
    assert get_owner(unread_write).last_writer is None
    with _comment_read() as conn:
        assert _last_file_writer(conn, str(unread_write)) is None

    # Verify fallback to local session_events + sessions tables in ui-cache DB if present.
    local_target = store["tmp"] / "sub" / "local.py"
    write(local_target, "y = 2\n", 1_000_000_000)
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                session_id TEXT PRIMARY KEY,
                agent_id TEXT,
                agent_name TEXT,
                project_id TEXT
            )
            """
        )
        conn.execute(
            "INSERT INTO sessions (session_id, agent_id, agent_name, project_id) VALUES (?, ?, ?, ?)",
            ("sess-local", "a_publisher", "publisher", proj.id),
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT NOT NULL UNIQUE,
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                turn_id TEXT,
                cycle_id TEXT,
                timestamp_ms INTEGER NOT NULL,
                payload_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            INSERT INTO session_events (event_id, session_id, seq, kind, timestamp_ms, payload_json)
            VALUES ('ev-1', 'sess-local', 1, 'tool_end', 6000, ?)
            """,
            (f'{{"name":"NotebookEdit","params":{{"Path":"{local_target}"}},"ok":true}}',),
        )
    local_res = get_owner(local_target)
    assert local_res.last_writer is None
    with _comment_read() as conn:
        local_lw = _last_file_writer(conn, str(local_target))
    assert local_lw is not None
    assert local_lw["session_id"] == "sess-local"
    assert local_lw["agent_id"] == "a_publisher"
    assert local_lw["agent_name"] == "publisher"
    assert local_lw["project_id"] == proj.id


def test_projectless_file_save_owner_set_send_and_receipt(store, monkeypatch):
    from lens.domains.comments.file_threads import project_for_path
    from lens.domains.comments.threads import _comment_read

    monkeypatch.setattr("lens.domains.comments.threads.emit_change", _record(store))
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))

    proj = project("ScratchHost")
    add_project_link(proj.id, "a_nel")
    rec_dict = identity(proj.id, "a_nel")
    rec = CommentRecipientIdentity(**rec_dict)

    # Unlinked file outside any project folder.
    loose_dir = store["tmp"] / "downloads" / "temp"
    loose_dir.mkdir(parents=True)
    py_file = loose_dir / "python-refresher.py"
    write(py_file, "def greet():\n    return 'hello'\n", 1_000_000_000)

    with _comment_read() as conn:
        assert project_for_path(conn, str(py_file)) is None
        link_id = str(
            conn.execute(
                "SELECT id FROM project_runtime_links WHERE project_id = ? AND target_id = ?",
                (proj.id, "a_nel"),
            ).fetchone()[0]
        )

    # 1. Save draft thread (thread.project_id starts as None) and append note.
    thread = _run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={
                    "kind": "file",
                    "v": 1,
                    "path": str(py_file),
                    "startLine": 1,
                    "endLine": 2,
                    "block": "code",
                    "anchor": "def greet():\n    return 'hello'",
                },
            ),
            None,
        )
    )
    assert thread.project_id is None
    draft = _run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Add a docstring"),
            None,
        )
    )

    # 2. Assign owner backed by a real linked (project_id, kind, source, target_id).
    owner_res = set_owner(
        py_file,
        CommentFileOwner(kind="agent", id="nel", label="nel", recipient=rec),
    )
    assert owner_res.project_id is None
    assert owner_res.owner is not None and owner_res.owner.recipient == rec
    assert owner_res.explicitly_cleared is False

    # 3. Add recipient with expected_links -> _adopt_recipient_project binds thread.project_id.
    proof = [{"link_id": link_id, "recipient": rec_dict}]
    thread_rec = _run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=thread.id, recipient=rec, expected_links=proof),
            None,
        )
    )
    assert thread_rec.recipient == rec

    # 4. Send to the owner and record Nexus's answer (stale verdict: batch prepare + batch receipt).
    sent = _send(draft.id, (rec_dict, "nel")).recipients
    assert len(sent) == 1
    assert _accept(sent[0].snapshot_id, "m_projectless_1").state == "accepted_by_bus"

    # A second draft on the same project-less file: the same plain send and receipt.
    draft2 = _run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(thread_id=thread.id, kind="ask", body="Type hints too?"),
            None,
        )
    )
    receipt2 = _accept(_send(draft2.id, (rec_dict, "nel")).recipients[0].snapshot_id, "m_projectless_single_2")
    assert receipt2.state == "accepted_by_bus"
    assert receipt2.message_id == "m_projectless_single_2"
    assert _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(py_file)), None)).items == []


def _standalone_owner(node: str | None = None) -> CommentFileOwner:
    label = f"box@{node}" if node else "box"
    return CommentFileOwner(
        kind="agent", id=label, label=label,
        direct=CommentFileOwnerEndpoint(
            provider_id="lens.nexus", gateway_url=GATEWAY, agent_id="a_box", node=node,
        ),
    )


def test_standalone_pdf_review_is_sent_to_the_resolved_owner_and_never_frozen(store):
    """Replaces 'uses the exact file owner and freezes delivery': the renderer resolves the
    owner at Send; a later Send to the current owner is never refused."""
    doc = store["tmp"] / "resume.pdf"
    pdf = b"%PDF-1.4\n%v1\n"
    doc.write_bytes(pdf)
    mark = review_note(doc, key="pdf:0.0", body="Tighten the introduction").marks[0]
    thread = mark.thread
    entry_id = mark.entries[0].id
    peer = _standalone_owner("studio")
    local = _standalone_owner()

    assert thread.project_id is None
    assert get_owner(doc).owner is None
    assert set_owner(doc, peer).owner == peer
    assert get_owner(doc).owner == peer
    assert doc.read_bytes() == pdf
    assert get_owner(doc.with_name("other.pdf")).owner is None

    first = _send_to_owner(entry_id, peer)
    (recipient,) = first.recipients
    assert recipient.delivery_state is None
    assert recipient.label == "box@studio"
    assert recipient.recipient == CommentRecipientIdentity(
        project_id="", kind="direct-agent:lens.nexus", source=GATEWAY, target_id='["a_box","studio"]',
    )
    payload = json.loads(recipient.message)["payload"]
    assert payload["type"] == "file_mark" and payload["id"] == thread.ref
    assert payload["content"] == "Tighten the introduction"
    assert str(doc) in payload["at"]
    assert not thread_recipients(thread.id)  # The owner is not a C40 membership row.
    assert db_rows(store["db"], "project_runtime_links") == []

    receipt = CommentReceiptArgs(
        entry_recipient_id=recipient.snapshot_id, state="accepted_by_bus",
        provider_id="lens.nexus", message_id="m_standalone_pdf",
    )
    with pytest.raises(RuntimeError, match="provider does not match"):
        _run(comment_receipt_record_impl(receipt.model_copy(update={"provider_id": "other"}), None))
    assert _run(comment_receipt_record_impl(receipt, None)).state == "accepted_by_bus"
    assert review("open", path=str(doc)).marks[0].sent

    # The owner changes; a later Send goes to the current owner, the earlier row stays history.
    set_owner(doc, local)
    again = _send_to_owner(entry_id, local)
    assert again.recipients[0].snapshot_id != recipient.snapshot_id
    assert again.recipients[0].recipient.target_id == '["a_box",null]'
    rows = {r[0] for r in db_rows(store["db"], "comment_entry_recipients")}
    assert rows == {recipient.snapshot_id, again.recipients[0].snapshot_id}


def test_a_later_send_names_the_moved_anchor_and_goes_to_the_current_owner(store):
    """Replaces 'standalone retry replays original bytes after the anchor moves and the owner
    changes': each Send builds the message from current data."""
    doc = store["tmp"] / "moving.md"
    anchor = "Keep this paragraph together.\nThe details belong here."
    original = f"# Brief\n\n{anchor}\n\nAnother paragraph.\n"
    write(doc, original, 1_000_000_000)
    thread = open_file_thread(file_subject(doc, 3, 4, anchor, "paragraph"))
    assert thread.project_id is None
    original_owner = _standalone_owner("other-computer")
    next_owner = _standalone_owner()  # A local namesake with the same stable agent ID.
    set_owner(doc, original_owner)
    entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="ask", body='Tighten this — keep "details".',
    ), None))
    (initial,) = _send_to_owner(entry.id, original_owner).recipients
    assert json.loads(initial.message)["payload"]["at"] == f"{doc}:3-4"
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=initial.snapshot_id, state="unknown", detail="Gateway reply lost",
    ), None))

    write(doc, "# Added context\nMore context here.\n\n" + original, 2_000_000_000)
    observe(doc)
    moved = anchor_of(doc, thread.id)
    assert (moved.start_line, moved.end_line, moved.state) == (6, 7, "placed")
    assert set_owner(doc, next_owner).owner == next_owner

    (fresh,) = _send_to_owner(entry.id, next_owner).recipients
    assert fresh.snapshot_id != initial.snapshot_id
    assert fresh.recipient.target_id == '["a_box",null]'
    assert json.loads(fresh.message)["payload"]["at"] == f"{doc}:6-7"
    # The first owner's row keeps its answer as history.
    rows = {r.recipient.target_id: r for r in _send_to_owner(entry.id, original_owner).recipients}
    assert rows['["a_box","other-computer"]'].delivery_state == "unknown"


def test_a_legacy_row_with_no_saved_envelope_is_sent_with_a_fresh_one(store):
    """Replaces 'standalone replay never regenerates missing legacy bytes'."""
    from lens.domains.comments.threads import _comment_write

    doc = store["tmp"] / "old-preview.md"
    write(doc, "Draft paragraph.\n", 1_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, "Draft paragraph.", "paragraph"))
    owner = _standalone_owner()
    set_owner(doc, owner)
    entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="note", body="Previous preview send",
    ), None))
    ident = _owner_identity(owner)
    with _comment_write(after_move="refused") as conn:
        conn.execute(
            "INSERT INTO comment_entry_recipients (id, entry_id, origin, thread_recipient_id, project_id, kind,"
            " source, target_id, agent_id, admitted_at, label, admission_version)"
            " VALUES ('legacy-row', ?, 'thread', 'legacy', ?, ?, ?, ?, 'a_box', 1.0, 'box', 2)",
            (entry.id, ident["project_id"], ident["kind"], ident["source"], ident["target_id"]),
        )
    (row,) = _send_to_owner(entry.id, owner).recipients
    assert row.snapshot_id == "legacy-row"
    assert json.loads(row.message)["payload"]["content"] == "Previous preview send"
    assert db_rows(store["db"], "comment_file_owner_envelopes") == []


def test_standalone_file_owner_refuses_project_assignment_and_a_send_is_never_refused(store):
    """Kept: a project file cannot take a standalone owner. Replaced: the 'stale delivery'
    refusal; the Send goes to whoever the renderer resolved."""
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = review_note(doc).marks[0]
    owner = _standalone_owner()
    set_owner(doc, owner)
    proj = project("Docs")
    link_folder(proj.id, doc.parent)
    with pytest.raises(ValueError, match="must use a project file owner"):
        set_owner(doc, _standalone_owner("studio"))
    (row,) = _send_to_owner(mark.entries[0].id, owner).recipients
    assert row.recipient.kind == "direct-agent:lens.nexus"


def test_linked_folder_alias_excludes_both_pdf_views_from_standalone_assignment(store):
    from lens.domains.workspace.files import read_workspace_file

    root = store["tmp"] / "workspace"
    root.mkdir()
    alias = store["tmp"] / "linked-alias"
    alias.symlink_to(root, target_is_directory=True)
    pdf = root / "brief.pdf"
    pdf.write_bytes(b"%PDF-1.4\n%v1\n")
    project_id = project("Docs").id
    link_folder(project_id, alias)
    selected = alias / pdf.name
    displayed = Path(read_workspace_file(str(selected), max_bytes=0).path)
    assert displayed == pdf
    owner = _standalone_owner()

    for path in (selected, displayed):
        assert get_owner(path).project_id == project_id
        with pytest.raises(ValueError, match="must use a project file owner"):
            set_owner(path, owner)
    assert review("open", path=str(selected)).project_id == project_id
    assert review_note(selected, key="pdf:0.0").marks[0].thread.project_id == project_id
    assert db_rows(store["db"], "file_owners") == []

    # A real sibling with a name sharing the root prefix is still standalone.
    loose = root.with_name("workspace_archive") / pdf.name
    loose.parent.mkdir()
    loose.write_bytes(pdf.read_bytes())
    mark = review_note(loose, key="pdf:0.0").marks[0]
    assert mark.thread.project_id is None and get_owner(loose).project_id is None
    assert set_owner(loose, owner).owner == owner
    assert _send_to_owner(mark.entries[0].id, owner).recipients[0].label == owner.label


@pytest.mark.parametrize("view_from_alias", [False, True], ids=["resolved-path", "alias-path"])
def test_folder_alias_added_later_keeps_the_stored_owner_and_a_send_is_not_refused(store, view_from_alias):
    """Replaces 'a folder alias added later refuses a fresh replay and batch'."""
    root = store["tmp"] / "repo"
    root.mkdir()
    alias = store["tmp"] / "linked-repo"
    alias.symlink_to(root, target_is_directory=True)
    physical = root / "brief.md"
    physical.write_text("# Introduction\n", encoding="utf-8")
    aliased = alias / physical.name
    selected, alternate = (aliased, physical) if view_from_alias else (physical, aliased)
    thread = open_file_thread(file_subject(selected, 1, 1, "# Introduction", "heading"))
    assert thread.project_id is None and thread.subject_key == str(selected)
    owner = _standalone_owner()
    assert set_owner(selected, owner).path == str(selected)
    assert get_owner(alternate).owner is None

    entry, fresh = (
        _run(comment_entry_append_impl(CommentEntryAppendArgs(
            thread_id=thread.id, kind="ask", body=text,
        ), None))
        for text in ("Review the introduction.", "Now tighten the summary.")
    )
    (recipient,) = _send_to_owner(entry.id, owner).recipients

    project_id = project("Docs").id
    link_folder(project_id, alias)
    stored = get_owner(selected)
    assert stored.project_id == project_id and stored.path == str(selected) and stored.owner == owner
    other = get_owner(alternate)
    assert other.project_id == project_id and other.path == str(alternate) and other.owner is None
    assert [row[0] for row in db_rows(store["db"], "file_owners")] == [str(selected)]
    assert _send_to_owner(entry.id, owner).recipients[0].snapshot_id == recipient.snapshot_id
    assert len(_send_to_owner(fresh.id, owner).recipients) == 1
    assert db_rows(store["db"], "comment_delivery_batches") == []


def test_standalone_file_owner_send_keeps_its_receipts(store):
    """Replaces 'standalone file-owner batches match the file and keep receipts'."""
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = review_note(doc).marks[0]
    owner = _standalone_owner()
    set_owner(doc, owner)
    entry = mark.entries[0]
    (recipient,) = _send_to_owner(entry.id, owner).recipients
    assert _accept(recipient.snapshot_id, "m_standalone").state == "accepted_by_bus"
    assert _send_to_owner(entry.id, owner).recipients[0].delivery_state == "accepted_by_bus"
    assert review("open", path=str(doc)).marks[0].sent


def test_projectless_file_thread_sends_to_owner_and_mention_as_direct_recipients(store):
    """RCA (real-app C), simplified 12-10: a comment on a file outside any project,
    sent to its owner (ray) and a mentioned agent (reviewer), records BOTH rows in request order,
    each with the direct-agent identity of its endpoint; a second Send reuses them."""
    loose_dir = store["tmp"] / "loose"
    loose_dir.mkdir(parents=True)
    md = loose_dir / "loose.md"
    write(md, "# Loose\n\nline three\nline four\n", 1_000_000_000)
    thread = _run(comment_thread_open_impl(CommentThreadOpenArgs(subject={
        "kind": "file", "v": 1, "path": str(md), "startLine": 3, "endLine": 4,
        "block": "paragraph", "anchor": "line three\nline four",
    }), None))
    assert thread.project_id is None
    entry = _run(comment_entry_append_impl(
        CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="@ray @builder loose file check"), None,
    ))

    def endpoint(agent_id: str) -> CommentFileOwnerEndpoint:
        return CommentFileOwnerEndpoint(provider_id="lens.nexus", gateway_url=GATEWAY, agent_id=agent_id, node=None)

    def ident(agent_id: str) -> dict:
        return dict(zip(("project_id", "kind", "source", "target_id"), direct_agent_identity(endpoint(agent_id))))

    first = _send(entry.id, (ident("a_ray"), "ray"), (ident("a_builder"), "builder"))
    got = [(item.label, (item.recipient.project_id, item.recipient.kind, item.recipient.source, item.recipient.target_id))
           for item in first.recipients]
    assert got == [
        ("ray", direct_agent_identity(endpoint("a_ray"))),
        ("builder", direct_agent_identity(endpoint("a_builder"))),
    ]
    again = _send(entry.id, (ident("a_ray"), "ray"), (ident("a_builder"), "builder"))
    assert [item.snapshot_id for item in again.recipients] == [item.snapshot_id for item in first.recipients]
