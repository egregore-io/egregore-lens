"""Tests for synthetic file ownership, all-unsent listing, and durable batch delivery (T-660)."""
from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path

import pytest

from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
from lens.domains.comments.file_ownership import (
    comment_batch_prepare_impl,
    comment_batch_record_receipt_impl,
    comment_file_owner_get_impl,
    comment_file_owner_set_impl,
    comment_file_unsent_list_impl,
    compute_batch_idempotency_key,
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
    CommentDeliveryBatchMemberInput,
    CommentDeliveryBatchPrepareArgs,
    CommentDeliveryBatchReceiptArgs,
    CommentEntryAdmitArgs,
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

_C35_KEY = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def _run(coro):
    return asyncio.run(coro)


def _record(store_dict):
    return lambda _app, channel, payload: store_dict["events"].append((channel, payload))


def get_owner(path: Path):
    return _run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(path)), None))


def set_owner(path: Path, owner: CommentFileOwner | None):
    return _run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(path), owner=owner), None))


def test_t660_review_change_owner_never_mutates_markdown_or_nested_yaml(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "brief.md"
    bare = "---\nmetadata:\n  owner: upstream-team\n---\n\n# Brief\n"
    write(md, bare, 1_000_000_000)

    initial = get_owner(md)
    assert initial.storage_kind == "record"
    assert initial.source == "none"
    assert initial.owner is None

    saved = set_owner(md, CommentFileOwner(kind="human", id="earl", label="Earl"))
    assert saved.storage_kind == "record"
    assert saved.source == "record"
    assert saved.owner is not None and saved.owner.id == "earl"
    # Synthetic owner NEVER modifies the file on disk!
    assert md.read_text(encoding="utf-8") == bare

    cleared = set_owner(md, None)
    assert cleared.owner is None
    assert cleared.source == "none"
    assert md.read_text(encoding="utf-8") == bare


def test_t660_review_owner_chip_never_mutates_readonly_workspace_document(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "readonly.md"
    md.write_text("---\nowner: nel\n---\n\n# Brief\n", encoding="utf-8")
    md.chmod(0o444)
    original = md.read_bytes()

    saved = set_owner(md, CommentFileOwner(kind="human", id="earl", label="Earl"))
    assert saved.owner is not None and saved.owner.id == "earl"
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
        target_id="a_bob",
    )
    saved = set_owner(html, CommentFileOwner(kind="agent", id="bob", label="Bob", recipient=rec))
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


def test_compute_batch_idempotency_key_satisfies_c35_and_nexus_bounds():
    assert _C35_KEY.fullmatch(compute_batch_idempotency_key(["snap-1"]))
    assert compute_batch_idempotency_key(["snap-1"]) == "lens-comment:snap-1"
    two = compute_batch_idempotency_key(["snap-2", "snap-1"])
    assert two == compute_batch_idempotency_key(["snap-1", "snap-2"])
    assert _C35_KEY.fullmatch(two)
    five = compute_batch_idempotency_key([str(i) * 32 for i in range(5)])
    assert _C35_KEY.fullmatch(five)
    fifty = compute_batch_idempotency_key([f"snap-{i:04d}-{'a' * 24}" for i in range(50)])
    assert _C35_KEY.fullmatch(fifty)


def _setup_file_with_admitted_entries(store_dict, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.threads.emit_change", _record(store_dict))
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store_dict))
    proj = project("Plan")
    pid = proj.id
    link_folder(pid, store_dict["tmp"])
    link = add_project_link(pid, "a_trisha")
    rec = identity(pid, "a_trisha")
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


@pytest.mark.parametrize("recovery", ["individual_retry", "refused_retry"])
def test_t660_r2_uncertain_batch_keeps_its_dispatch_identity(store, monkeypatch, recovery):
    md, _, rec, first, second, entry_a, _, entry_b = _setup_file_with_admitted_entries(store, monkeypatch)
    members = []
    ordinary_args = []
    for thread, entry in ((first, entry_a), (second, entry_b)):
        row = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=thread.id, recipient=rec), None))
        ordinary_args.append(CommentEntryAdmitArgs(
            entry_id=entry.id, recipients=[{"thread_recipient_id": row.id, "label": "Trisha"}],
        ))
        admission = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry.id, recipients=[{"thread_recipient_id": row.id, "label": "Trisha"}], for_batch=True,
        ), None))
        members.append(CommentDeliveryBatchMemberInput(
            entry_recipient_id=admission.recipients[0].snapshot_id, thread_id=thread.id, entry_id=entry.id,
        ))
    batch = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
        path=str(md), recipient=rec, recipient_label="Trisha", message_body="Both comments", members=members,
    ), None)).batch
    assert batch is not None
    assert batch.idempotency_key.startswith("lens-comment-batch:")
    _run(comment_batch_record_receipt_impl(CommentDeliveryBatchReceiptArgs(
        batch_id=batch.id, state="unknown", detail="Provider did not confirm",
    ), None))

    if recovery == "refused_retry":
        # Local pre-dispatch refusal says nothing about the first send; unknown stays sticky.
        retried = _run(comment_batch_record_receipt_impl(CommentDeliveryBatchReceiptArgs(
            batch_id=batch.id, state="failed", detail="Gateway disconnected before dispatch",
        ), None))
        assert retried.state == "unknown"
        # Re-preparing via replay_only or normal prepare still replays the original immutable batch.
        replayed_batch = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
            path=str(md), recipient=rec, recipient_label="Trisha", message_body="", members=[members[1]], replay_only=True,
        ), None))
        assert replayed_batch.replayed is True
        assert replayed_batch.batch is not None
        assert replayed_batch.batch.id == batch.id
        assert replayed_batch.batch.idempotency_key == batch.idempotency_key
        return

    # A thread Retry after unknown cannot receive a standalone dispatch grant.
    with pytest.raises(RuntimeError, match="batch"):
        _run(comment_entry_admit_impl(ordinary_args[0], None))


def test_t660_r4_pre_dispatch_claims_guard_receipt_lost_standalone_and_pending_batches(store, monkeypatch):
    md, _, rec, first, second, entry_a, _, entry_b = _setup_file_with_admitted_entries(store, monkeypatch)
    r1 = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=first.id, recipient=rec), None))
    r2 = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=second.id, recipient=rec), None))

    # Standalone send of entry_a claims lens-comment:<snap> BEFORE any receipt is saved.
    # Simulate upstream acceptance whose local receipt write failed (zero receipts stored).
    a1 = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry_a.id, recipients=[{"thread_recipient_id": r1.id, "label": "Trisha"}],
    ), None))
    a2 = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry_b.id, recipients=[{"thread_recipient_id": r2.id, "label": "Trisha"}], for_batch=True,
    ), None))

    # File-bar batch_prepare must refuse bundling the receipt-lost standalone snapshot into a new key!
    with pytest.raises(RuntimeError, match="claimed individual send"):
        _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
            path=str(md),
            recipient=rec,
            recipient_label="Trisha",
            message_body="Bundled comments",
            members=[
                CommentDeliveryBatchMemberInput(
                    entry_recipient_id=a1.recipients[0].snapshot_id, thread_id=first.id, entry_id=entry_a.id,
                ),
                CommentDeliveryBatchMemberInput(
                    entry_recipient_id=a2.recipients[0].snapshot_id, thread_id=second.id, entry_id=entry_b.id,
                ),
            ],
        ), None))

    # Standalone thread Retry of entry_a STILL succeeds under its own claimed key.
    retried_standalone = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry_a.id, recipients=[{"thread_recipient_id": r1.id, "label": "Trisha"}],
    ), None))
    assert retried_standalone.recipients[0].snapshot_id == a1.recipients[0].snapshot_id

    # Now test the symmetric pending-batch -> receipt-lost -> disconnected-retry -> replay flow.
    e3 = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=second.id, kind="note", body="Third note"), None))
    a3 = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=e3.id, recipients=[{"thread_recipient_id": r2.id, "label": "Trisha"}], for_batch=True,
    ), None))
    batch_members = [
        CommentDeliveryBatchMemberInput(
            entry_recipient_id=a2.recipients[0].snapshot_id, thread_id=second.id, entry_id=entry_b.id,
        ),
        CommentDeliveryBatchMemberInput(
            entry_recipient_id=a3.recipients[0].snapshot_id, thread_id=second.id, entry_id=e3.id,
        ),
    ]
    pending_batch = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
        path=str(md), recipient=rec, recipient_label="Trisha", message_body="Pending batch body", members=batch_members,
    ), None)).batch
    assert pending_batch is not None
    assert pending_batch.state == "pending"

    # Receipt write failed (batch remains pending); standalone thread Retry is refused.
    with pytest.raises(RuntimeError, match="batch"):
        _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry_b.id, recipients=[{"thread_recipient_id": r2.id, "label": "Trisha"}],
        ), None))

    # A disconnected Retry records failed -> must preserve uncertainty (`unknown`), never downgrade to `failed`.
    after_disconnect = _run(comment_batch_record_receipt_impl(CommentDeliveryBatchReceiptArgs(
        batch_id=pending_batch.id, state="failed", detail="Gateway disconnected before retry",
    ), None))
    assert after_disconnect.state == "unknown"

    # File-bar replay_only lookup recovers the exact pending/unknown batch without calling entry_admit.
    replayed = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
        path=str(md), recipient=rec, recipient_label="Trisha", message_body="", members=[batch_members[1]], replay_only=True,
    ), None))
    assert replayed.replayed is True
    assert replayed.batch is not None
    assert replayed.batch.id == pending_batch.id
    assert replayed.batch.idempotency_key == pending_batch.idempotency_key
    assert replayed.batch.message_body == "Pending batch body"


def test_r4_review_known_individual_refusal_still_blocks_mixed_file_bar_payload(store, monkeypatch):
    md, _, rec, first, second, entry_a, _, entry_b = _setup_file_with_admitted_entries(store, monkeypatch)

    def claim(entry, thread, *, for_batch):
        row = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=thread.id, recipient=rec), None))
        admitted = _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry.id, recipients=[{"thread_recipient_id": row.id, "label": "Trisha"}], for_batch=for_batch,
        ), None))
        return CommentDeliveryBatchMemberInput(
            entry_recipient_id=admitted.recipients[0].snapshot_id, thread_id=thread.id, entry_id=entry.id,
        )

    refused = claim(entry_a, first, for_batch=False)
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=refused.entry_recipient_id, state="failed", detail="Gateway disconnected before send",
    ), None))
    unsent = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert {entry_a.id, entry_b.id}.issubset(row.entry.id for row in unsent.items)
    fresh = claim(entry_b, second, for_batch=True)
    existing = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
        path=str(md), recipient=rec, recipient_label="Trisha", message_body="",
        members=[refused], replay_only=True,
    ), None))
    assert existing.batch is None
    with pytest.raises(RuntimeError, match="claimed individual send"):
        _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
            path=str(md), recipient=rec, recipient_label="Trisha", message_body="Both notes", members=[refused, fresh],
        ), None))
    only_fresh = _run(comment_batch_prepare_impl(CommentDeliveryBatchPrepareArgs(
        path=str(md), recipient=rec, recipient_label="Trisha", message_body="Only fresh note", members=[fresh],
    ), None))
    assert [row.entry_id for row in only_fresh.batch.members] == [entry_b.id]


def test_file_unsent_list_returns_all_earlier_unsent_entries_and_batch_receipt_atomic(store, monkeypatch):
    md, link, rec, t1, t2, e1a, e1b, e2 = _setup_file_with_admitted_entries(store, monkeypatch)

    # All 3 open local user drafts are enumerated (including earlier e1a on t1!).
    unsent = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert [item.entry.id for item in unsent.items] == [e1a.id, e1b.id, e2.id]

    # Admit e1b individually and accept it — e1a on the same thread MUST still remain unsent!
    r1 = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=t1.id, recipient=rec), None))
    r2 = _run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=t2.id, recipient=rec), None))
    admit_1b = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(entry_id=e1b.id, recipients=[{"thread_recipient_id": r1.id, "label": "Trisha"}]),
            None,
        )
    )
    _run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admit_1b.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_single_1b",
            ),
            None,
        )
    )
    unsent_after = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert [item.entry.id for item in unsent_after.items] == [e1a.id, e2.id]

    # Now admit e1a and e2 for batching and prepare ONE durable batch for both.
    admit_1a = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1a.id, recipients=[{"thread_recipient_id": r1.id, "label": "Trisha"}], for_batch=True,
            ),
            None,
        )
    )
    admit_2 = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2.id, recipients=[{"thread_recipient_id": r2.id, "label": "Trisha"}], for_batch=True,
            ),
            None,
        )
    )
    snap_1a = admit_1a.recipients[0].snapshot_id
    snap_2 = admit_2.recipients[0].snapshot_id

    # >20,000-char body is refused before persisting a batch.
    with pytest.raises(ValueError, match="20,000"):
        _run(
            comment_batch_prepare_impl(
                CommentDeliveryBatchPrepareArgs(
                    path=str(md),
                    recipient=rec,
                    recipient_label="Trisha",
                    message_body="x" * 20_001,
                    members=[
                        CommentDeliveryBatchMemberInput(entry_recipient_id=snap_1a, thread_id=t1.id, entry_id=e1a.id),
                        CommentDeliveryBatchMemberInput(entry_recipient_id=snap_2, thread_id=t2.id, entry_id=e2.id),
                    ],
                ),
                None,
            )
        )

    prepared = _run(
        comment_batch_prepare_impl(
            CommentDeliveryBatchPrepareArgs(
                path=str(md),
                recipient=rec,
                recipient_label="Trisha",
                message_body="2 comments on plan.md",
                members=[
                    CommentDeliveryBatchMemberInput(entry_recipient_id=snap_1a, thread_id=t1.id, entry_id=e1a.id),
                    CommentDeliveryBatchMemberInput(entry_recipient_id=snap_2, thread_id=t2.id, entry_id=e2.id),
                ],
            ),
            None,
        )
    )
    assert prepared.replayed is False
    assert prepared.batch.state == "pending"
    assert _C35_KEY.fullmatch(prepared.batch.idempotency_key)

    # Replaying with ONLY a single overlapping member returns the EXACT same immutable batch & key!
    replayed = _run(
        comment_batch_prepare_impl(
            CommentDeliveryBatchPrepareArgs(
                path=str(md),
                recipient=rec,
                recipient_label="Trisha",
                message_body="different singleton body must be ignored",
                members=[
                    CommentDeliveryBatchMemberInput(entry_recipient_id=snap_2, thread_id=t2.id, entry_id=e2.id),
                ],
            ),
            None,
        )
    )
    assert replayed.replayed is True
    assert replayed.batch.id == prepared.batch.id
    assert replayed.batch.idempotency_key == prepared.batch.idempotency_key
    assert replayed.batch.message_body == "2 comments on plan.md"
    assert len(replayed.batch.members) == 2

    # Attempting to claim an existing single-recipient message_id is still refused under C39!
    with pytest.raises(RuntimeError, match="already belongs"):
        _run(
            comment_batch_record_receipt_impl(
                CommentDeliveryBatchReceiptArgs(
                    batch_id=prepared.batch.id,
                    state="accepted_by_bus",
                    provider_id="lens.nexus",
                    message_id="m_single_1b",
                ),
                None,
            )
        )

    # Recording ONE accepted batch receipt atomically links m_batch_1 to BOTH members!
    accepted = _run(
        comment_batch_record_receipt_impl(
            CommentDeliveryBatchReceiptArgs(
                batch_id=prepared.batch.id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_batch_1",
            ),
            None,
        )
    )
    assert accepted.state == "accepted_by_bus"
    assert accepted.message_id == "m_batch_1"

    # Both entries are now accepted — unsent list is empty!
    unsent_final = _run(comment_file_unsent_list_impl(CommentFileUnsentListArgs(path=str(md)), None))
    assert unsent_final.items == []

    # Replaying batch_prepare after acceptance returns the accepted batch so no resend can occur.
    replayed_accepted = _run(
        comment_batch_prepare_impl(
            CommentDeliveryBatchPrepareArgs(
                path=str(md),
                recipient=rec,
                recipient_label="Trisha",
                message_body="retry body",
                members=[
                    CommentDeliveryBatchMemberInput(entry_recipient_id=snap_2, thread_id=t2.id, entry_id=e2.id),
                ],
            ),
            None,
        )
    )
    assert replayed_accepted.replayed is True
    assert replayed_accepted.batch.state == "accepted_by_bus"

    # An unrelated third comment still cannot steal m_batch_1 under C39!
    e3 = _run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t2.id, kind="note", body="Later note"), None))
    admit_3 = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(entry_id=e3.id, recipients=[{"thread_recipient_id": r2.id, "label": "Trisha"}]),
            None,
        )
    )
    with pytest.raises(RuntimeError, match="already belongs"):
        _run(
            comment_receipt_record_impl(
                CommentReceiptArgs(
                    entry_recipient_id=admit_3.recipients[0].snapshot_id,
                    state="accepted_by_bus",
                    provider_id="lens.nexus",
                    message_id="m_batch_1",
                ),
                None,
            )
        )


def test_explicitly_cleared_distinguishes_missing_from_tombstone(store, monkeypatch):
    monkeypatch.setattr("lens.domains.comments.file_ownership.emit_change", _record(store))
    md = store["tmp"] / "notes.md"
    write(md, "# Notes\n", 1_000_000_000)

    initial = get_owner(md)
    assert initial.owner is None
    assert initial.source == "none"
    assert initial.explicitly_cleared is False

    assigned = set_owner(md, CommentFileOwner(kind="human", id="earl", label="Earl"))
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
            ("sess-local", "a_peeta", "peeta", proj.id),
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
    assert local_lw["agent_id"] == "a_peeta"
    assert local_lw["agent_name"] == "peeta"
    assert local_lw["project_id"] == proj.id


def test_projectless_file_save_owner_set_batch_prepare_admit_and_receipt(store, monkeypatch):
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

    # 4. Admit for batch delivery with expected_links, prepare batch, and record receipt.
    admitted = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=draft.id,
                recipients=[{"thread_recipient_id": thread_rec.id, "label": "nel"}],
                expected_links=proof,
                for_batch=True,
            ),
            None,
        )
    )
    assert len(admitted.recipients) == 1
    snap_id = admitted.recipients[0].snapshot_id

    prepared = _run(
        comment_batch_prepare_impl(
            CommentDeliveryBatchPrepareArgs(
                path=str(py_file),
                recipient=rec,
                recipient_label="nel",
                message_body="1 comment on python-refresher.py",
                members=[
                    CommentDeliveryBatchMemberInput(
                        entry_recipient_id=snap_id, thread_id=thread.id, entry_id=draft.id,
                    )
                ],
            ),
            None,
        )
    )
    assert prepared.batch is not None
    assert prepared.batch.state == "pending"

    recorded = _run(
        comment_batch_record_receipt_impl(
            CommentDeliveryBatchReceiptArgs(
                batch_id=prepared.batch.id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_projectless_batch_1",
            ),
            None,
        )
    )
    assert recorded.state == "accepted_by_bus"
    assert recorded.message_id == "m_projectless_batch_1"

    # Also verify standalone entry_admit -> receipt_record on a second draft for the same project-less file.
    draft2 = _run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(thread_id=thread.id, kind="ask", body="Type hints too?"),
            None,
        )
    )
    admitted2 = _run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=draft2.id,
                recipients=[{"thread_recipient_id": thread_rec.id, "label": "nel"}],
                expected_links=proof,
            ),
            None,
        )
    )
    receipt2 = _run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admitted2.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_projectless_single_2",
            ),
            None,
        )
    )
    assert receipt2.state == "accepted_by_bus"
    assert receipt2.message_id == "m_projectless_single_2"


def _standalone_owner(node: str | None = None) -> CommentFileOwner:
    label = f"box@{node}" if node else "box"
    return CommentFileOwner(
        kind="agent", id=label, label=label,
        direct=CommentFileOwnerEndpoint(
            provider_id="lens.nexus", gateway_url=GATEWAY, agent_id="a_box", node=node,
        ),
    )


def _admit_to_file_owner(entry_id: str, owner: CommentFileOwner, *, for_batch: bool = False):
    return _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry_id, file_owner=owner.direct, for_batch=for_batch,
    ), None))


def test_standalone_pdf_review_uses_the_exact_file_owner_and_freezes_delivery(store):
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
    # Same stable id on a different node is not the assigned agent.
    with pytest.raises(RuntimeError, match="assigned file owner changed"):
        _admit_to_file_owner(entry_id, local)
    assert db_rows(store["db"], "comment_entry_recipients") == []

    first = _admit_to_file_owner(entry_id, peer)
    (recipient,) = first.recipients
    assert not first.replayed and recipient.delivery_state is None
    assert recipient.label == "box@studio"
    assert recipient.recipient == CommentRecipientIdentity(
        project_id="", kind="file-owner:lens.nexus", source=GATEWAY, target_id='["a_box","studio"]',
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

    # The stored audience is immutable, while another comment follows the new owner.
    set_owner(doc, local)
    replay = _admit_to_file_owner(entry_id, peer)
    assert replay.replayed and replay.recipients[0].snapshot_id == recipient.snapshot_id
    assert replay.recipients[0].delivery_state == "accepted_by_bus"
    with pytest.raises(RuntimeError, match="frozen"):
        _admit_to_file_owner(entry_id, local)
    next_entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="ask", body="Update the headline too.",
    ), None))
    private_row = db_rows(store["db"], "comment_thread_recipients")[0][0]
    with pytest.raises(RuntimeError, match="not a project recipient"):
        _run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=next_entry.id, recipients=[{"thread_recipient_id": private_row, "label": peer.label}],
        ), None))
    next_admission = _admit_to_file_owner(next_entry.id, local)
    assert next_admission.recipients[0].recipient.target_id == '["a_box",null]'


def test_standalone_retry_replays_original_bytes_after_markdown_anchor_moves_and_owner_changes(store):
    doc = store["tmp"] / "moving.md"
    anchor = "Keep this paragraph together.\nThe details belong here."
    original = f"# Brief\n\n{anchor}\n\nAnother paragraph.\n"
    write(doc, original, 1_000_000_000)
    thread = open_file_thread(file_subject(doc, 3, 4, anchor, "paragraph"))
    assert thread.project_id is None
    original_owner = _standalone_owner("agent-box")
    next_owner = _standalone_owner()  # A local namesake with the same stable agent ID.
    set_owner(doc, original_owner)
    initial_entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="ask", body='Tighten this — keep "details".',
    ), None))
    first = _admit_to_file_owner(initial_entry.id, original_owner)
    (initial,) = first.recipients
    assert not first.replayed
    assert json.loads(initial.message)["payload"]["at"] == f"{doc}:3-4"
    initial_key = f"lens-comment:{initial.snapshot_id}"
    initial_bytes = initial.message.encode("utf-8")
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=initial.snapshot_id, state="unknown", detail="Gateway reply lost",
    ), None))

    write(doc, "# Added context\nMore context here.\n\n" + original, 2_000_000_000)
    observe(doc)
    moved = anchor_of(doc, thread.id)
    assert (moved.start_line, moved.end_line, moved.state) == (6, 7, "placed")
    assert set_owner(doc, next_owner).owner == next_owner
    with pytest.raises(RuntimeError, match="frozen"):
        _admit_to_file_owner(initial_entry.id, next_owner)

    retried = _admit_to_file_owner(initial_entry.id, original_owner)
    (retry,) = retried.recipients
    assert retried.replayed and retry.delivery_state == "unknown"
    assert retry.recipient == initial.recipient
    assert retry.recipient.target_id == '["a_box","agent-box"]'
    assert f"lens-comment:{retry.snapshot_id}" == initial_key
    assert retry.message.encode("utf-8") == initial_bytes
    assert json.loads(retry.message)["payload"]["at"] == f"{doc}:3-4"
    _run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=retry.snapshot_id, state="accepted_by_bus",
        provider_id="lens.nexus", message_id="m_recovered_same_request",
    ), None))
    accepted = _admit_to_file_owner(initial_entry.id, original_owner).recipients[0]
    assert accepted.delivery_state == "accepted_by_bus"
    assert accepted.snapshot_id == initial.snapshot_id and accepted.message.encode("utf-8") == initial_bytes

    fresh_entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="note", body="New note after the move.",
    ), None))
    fresh = _admit_to_file_owner(fresh_entry.id, next_owner).recipients[0]
    assert fresh.snapshot_id != initial.snapshot_id
    assert fresh.recipient.target_id == '["a_box",null]'
    assert json.loads(fresh.message)["payload"]["at"] == f"{doc}:6-7"


def test_standalone_replay_never_regenerates_missing_legacy_bytes(store):
    from lens.domains.comments.threads import _comment_write

    doc = store["tmp"] / "old-preview.md"
    write(doc, "Draft paragraph.\n", 1_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, "Draft paragraph.", "paragraph"))
    owner = _standalone_owner()
    set_owner(doc, owner)
    entry = _run(comment_entry_append_impl(CommentEntryAppendArgs(
        thread_id=thread.id, kind="note", body="Previous preview send",
    ), None))
    initial = _admit_to_file_owner(entry.id, owner).recipients[0]
    # A preview written before the envelope table had a claim, but not its bytes.
    with _comment_write() as conn:
        conn.execute(
            "DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id = ?",
            (initial.snapshot_id,),
        )
    with pytest.raises(RuntimeError, match="file-owner delivery message is unavailable"):
        _admit_to_file_owner(entry.id, owner)
    assert db_rows(store["db"], "comment_file_owner_envelopes") == []
    assert [row[0] for row in db_rows(store["db"], "comment_entry_recipients")] == [initial.snapshot_id]
    assert [row[1] for row in db_rows(store["db"], "comment_dispatch_claims")] == [
        f"lens-comment:{initial.snapshot_id}",
    ]


def test_standalone_file_owner_refuses_project_assignment_and_stale_delivery(store):
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = review_note(doc).marks[0]
    owner = _standalone_owner()
    set_owner(doc, owner)
    proj = project("Docs")
    link_folder(proj.id, doc.parent)
    with pytest.raises(ValueError, match="must use a project file owner"):
        set_owner(doc, _standalone_owner("studio"))
    with pytest.raises(RuntimeError, match="only for a standalone file"):
        _admit_to_file_owner(mark.entries[0].id, owner)
    assert db_rows(store["db"], "comment_entry_recipients") == []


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
    assert _admit_to_file_owner(mark.entries[0].id, owner).recipients[0].label == owner.label


@pytest.mark.parametrize("view_from_alias", [False, True], ids=["resolved-path", "alias-path"])
def test_folder_alias_added_later_refuses_fresh_replay_and_batch_without_rekeying(store, view_from_alias):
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
    admitted = _admit_to_file_owner(entry.id, owner, for_batch=True)
    (recipient,) = admitted.recipients
    batch_args = CommentDeliveryBatchPrepareArgs(
        path=str(selected), recipient=recipient.recipient, recipient_label=recipient.label,
        message_body=recipient.message, members=[CommentDeliveryBatchMemberInput(
            thread_id=thread.id, entry_id=entry.id, entry_recipient_id=recipient.snapshot_id,
        )],
    )

    project_id = project("Docs").id
    link_folder(project_id, alias)
    stored = get_owner(selected)
    assert stored.project_id == project_id and stored.path == str(selected) and stored.owner == owner
    other = get_owner(alternate)
    assert other.project_id == project_id and other.path == str(alternate) and other.owner is None
    assert [row[0] for row in db_rows(store["db"], "file_owners")] == [str(selected)]
    with pytest.raises(RuntimeError, match="only for a standalone file"):
        _admit_to_file_owner(fresh.id, owner)
    with pytest.raises(RuntimeError, match="only for a standalone file"):
        _admit_to_file_owner(entry.id, owner)
    with pytest.raises(RuntimeError, match="only for a standalone file"):
        _run(comment_batch_prepare_impl(batch_args, None))
    assert [row[0] for row in db_rows(store["db"], "comment_entry_recipients")] == [recipient.snapshot_id]
    assert db_rows(store["db"], "comment_delivery_batches") == []


def test_standalone_file_owner_batches_match_file_and_keep_receipts(store):
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = review_note(doc).marks[0]
    owner = _standalone_owner()
    set_owner(doc, owner)
    entry = mark.entries[0]
    result = _admit_to_file_owner(entry.id, owner, for_batch=True)
    (recipient,) = result.recipients
    args = CommentDeliveryBatchPrepareArgs(
        path=str(doc), recipient=recipient.recipient, recipient_label=recipient.label,
        message_body=recipient.message, members=[CommentDeliveryBatchMemberInput(
            thread_id=mark.thread.id, entry_id=entry.id, entry_recipient_id=recipient.snapshot_id,
        )],
    )
    with pytest.raises(RuntimeError, match="does not belong to this standalone file"):
        _run(comment_batch_prepare_impl(args.model_copy(update={"path": str(doc.with_name("other.html"))}), None))
    # The singleton's key is also the individual dispatch key. It cannot
    # authorize a different message body under that key.
    with pytest.raises(RuntimeError, match=r"(?i)(frozen|envelope)"):
        _run(comment_batch_prepare_impl(args.model_copy(update={"message_body": "different bytes"}), None))
    assert db_rows(store["db"], "comment_delivery_batches") == []
    prepared = _run(comment_batch_prepare_impl(args, None))
    assert prepared.batch is not None and prepared.batch.state == "pending"
    assert prepared.batch.idempotency_key == f"lens-comment:{recipient.snapshot_id}"
    assert prepared.batch.message_body.encode("utf-8") == recipient.message.encode("utf-8")
    receipt = CommentDeliveryBatchReceiptArgs(
        batch_id=prepared.batch.id, state="accepted_by_bus",
        provider_id="lens.nexus", message_id="m_standalone_batch",
    )
    recorded = _run(comment_batch_record_receipt_impl(receipt, None))
    assert recorded.state == "accepted_by_bus"
    assert _admit_to_file_owner(entry.id, owner).recipients[0].delivery_state == "accepted_by_bus"
