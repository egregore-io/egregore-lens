"""Tests for synthetic file ownership, all-unsent listing, and durable batch delivery (T-660)."""
from __future__ import annotations

import asyncio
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
from lens.domains.comments.tests.test_comment_admission import GATEWAY, identity, link as add_project_link, project
from lens.domains.comments.tests.test_file_threads import link_folder, store, write  # noqa: F401
from lens.schemas import (
    CommentDeliveryBatchMemberInput,
    CommentDeliveryBatchPrepareArgs,
    CommentDeliveryBatchReceiptArgs,
    CommentEntryAdmitArgs,
    CommentEntryAppendArgs,
    CommentFileOwner,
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
