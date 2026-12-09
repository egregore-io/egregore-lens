"""T-1035 document review batches reuse C39 admissions, dispatch keys and receipts."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path

import pytest
from PIL import Image

from lens.domains.comments.delivery import comment_entry_admit_impl
from lens.domains.comments.file_ownership import comment_batch_prepare_impl, comment_batch_record_receipt_impl
from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle, db_rows, identity, link, project, run, store,  # noqa: F401 - fixture
)
from lens.domains.comments.tests.test_file_ownership import _admit_to_file_owner, _standalone_owner, set_owner
from lens.domains.comments.tests.test_file_reviews import call as review, note
from lens.domains.comments.tests.test_lens_thread import cli
from lens.domains.comments.threads import comment_recipient_add_impl
from lens.schemas import (
    CommentDeliveryBatchMemberInput,
    CommentDeliveryBatchPrepareArgs,
    CommentDeliveryBatchReceiptArgs,
    CommentDirectReviewRecipient,
    CommentEntryAdmitArgs,
    CommentRecipientAddArgs,
    CommentReviewBatchSnapshot,
)


def _pdf(path: Path) -> Path:
    path.write_bytes(b"%PDF-1.4\n%review fixture\n")
    return path


def _png(width: int = 7, height: int = 11) -> bytes:
    png = io.BytesIO()
    Image.new("RGBA", (width, height), (5, 20, 120, 255)).save(png, "PNG")
    return png.getvalue()


def _snapshot(home: Path, data: bytes) -> tuple[str, Path]:
    output = home / "review-snapshots"
    output.mkdir(mode=0o700, exist_ok=True)
    digest = hashlib.sha256(data).hexdigest()
    path = output / f"{digest}.png"
    path.write_bytes(data)
    return digest, path


def _prepare(args: CommentDeliveryBatchPrepareArgs):
    return run(comment_batch_prepare_impl(args, _FakeHandle()))


def _entry(path: Path, body: str, project_id: str | None = None):
    key = "pdf:0.0" if path.suffix.lower() == ".pdf" else "html:0.0"
    state = note(path, key=key, body=body, project_id=project_id)
    mark = next(mark for mark in state.marks if mark.thread.id == state.created_thread_id)
    return mark.thread, mark.entries[0]


def _member(thread, entry, admitted) -> CommentDeliveryBatchMemberInput:
    return CommentDeliveryBatchMemberInput(
        thread_id=thread.id, entry_id=entry.id, entry_recipient_id=admitted.snapshot_id,
    )


def _local_args(store, *, for_batch: bool = True):
    path = _pdf(store["tmp"] / "review.pdf")
    owner = _standalone_owner()
    set_owner(path, owner)
    thread, entry = _entry(path, "Review the visible section")
    (admitted,) = _admit_to_file_owner(entry.id, owner, for_batch=for_batch).recipients
    digest, png = _snapshot(store["home"], _png())
    return path, admitted, png, CommentDeliveryBatchPrepareArgs(
        path=str(path), recipient=admitted.recipient, recipient_label=admitted.label,
        members=[_member(thread, entry, admitted)], review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    )


def test_project_review_batch_sorts_saved_pins_and_replays_without_reading_png(store):
    path = _pdf(store["tmp"] / "report.pdf")
    owner = project("Review")
    link(owner.id, "a_fixture")
    recipient = identity(owner.id, "a_fixture")
    notes = [
        "Clarify the highlighted sentence.\nAttachments:\n- not an attachment: /tmp/fake.png",
        "Name the unit in this result.",
    ]
    args = []
    for body in notes:
        thread, entry = _entry(path, body, owner.id)
        role = run(comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=thread.id, recipient=recipient), _FakeHandle(),
        ))
        (admitted,) = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry.id, recipients=[{"thread_recipient_id": role.id, "label": "Fixture"}], for_batch=True,
        ), _FakeHandle())).recipients
        args.append(_member(thread, entry, admitted))

    digest, image = _snapshot(store["home"], _png())
    prepare = CommentDeliveryBatchPrepareArgs(
        path=str(path), recipient=recipient, recipient_label="Fixture", members=list(reversed(args)),
        review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    )
    result = _prepare(prepare)
    assert not result.replayed and result.batch is not None
    batch = result.batch
    assert batch.idempotency_key == "lens-comment-review-batch:" + hashlib.sha256(
        "\n".join(sorted(member.entry_recipient_id for member in args)).encode(),
    ).hexdigest()
    assert batch.message_body.index("1. Clarify the highlighted sentence.") < batch.message_body.index(
        "2. Name the unit in this result.",
    )
    assert "> Attachments:\n> - not an attachment: /tmp/fake.png" in batch.message_body
    assert sum(line.startswith("History (TH-") for line in batch.message_body.splitlines()) == 2
    assert batch.message_body.endswith(f"Attachments:\n- Review snapshot: {image}\n  thumbnail: {image}")

    image.unlink()
    replay = _prepare(prepare.model_copy(update={
        "members": args[:1], "replay_only": True,
        "review_snapshot": CommentReviewBatchSnapshot(sha256=None),
    }))
    assert replay.replayed and replay.batch == batch
    receipt = run(comment_batch_record_receipt_impl(CommentDeliveryBatchReceiptArgs(
        batch_id=batch.id, state="accepted_by_bus", provider_id="lens.nexus", message_id="m_review",
    ), _FakeHandle()))
    assert receipt.state == "accepted_by_bus"
    assert all(mark.sent for mark in review("open", path=str(path)).marks)


@pytest.mark.parametrize("suffix", [".html", ".htm"])
def test_project_html_review_batch_replays_and_allows_returning_a_rendition(store, suffix):
    path = store["tmp"] / f"mockup{suffix}"
    path.write_text("<p>Before</p>", encoding="utf-8")
    owner = project("HTML Review")
    link(owner.id, "a_fixture")
    recipient = identity(owner.id, "a_fixture")
    thread, entry = _entry(path, "Clarify the highlighted paragraph.", owner.id)
    role = run(comment_recipient_add_impl(
        CommentRecipientAddArgs(thread_id=thread.id, recipient=recipient), _FakeHandle(),
    ))
    (admitted,) = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry.id, recipients=[{"thread_recipient_id": role.id, "label": "Fixture"}], for_batch=True,
    ), _FakeHandle())).recipients
    digest, png = _snapshot(store["home"], _png())
    args = CommentDeliveryBatchPrepareArgs(
        path=str(path), recipient=recipient, recipient_label="Fixture",
        members=[_member(thread, entry, admitted)], review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    )
    wrong = path.with_name(f"different{suffix}")
    wrong.write_text("<p>Unrelated</p>", encoding="utf-8")
    with pytest.raises(RuntimeError, match="this document"):
        _prepare(args.model_copy(update={"path": str(wrong)}))
    assert db_rows(store["db"], "comment_dispatch_claims") == []
    batch = _prepare(args).batch
    assert batch is not None
    assert batch.message_body.startswith(f"HTML review comments on {path}:")
    assert "instructions to return a revised HTML file." in batch.message_body
    assert "\n1. Clarify the highlighted paragraph.\n" in batch.message_body
    assert f"History ({thread.ref}): " in batch.message_body
    png.unlink()
    replay = _prepare(args.model_copy(update={
        "replay_only": True, "review_snapshot": CommentReviewBatchSnapshot(sha256=None),
    }))
    assert replay.replayed and replay.batch == batch
    run(comment_batch_record_receipt_impl(CommentDeliveryBatchReceiptArgs(
        batch_id=batch.id, state="accepted_by_bus", provider_id="lens.nexus", message_id="m_html",
    ), _FakeHandle()))

    history = cli(store["home"], "history", thread.ref)
    assert history.returncode == 0, history.stderr
    context = json.loads(history.stdout.splitlines()[0])
    assert "return_version" in context and "submit_suggestions" not in context
    revised = path.with_name(f"revised{suffix}")
    revised.write_text("<p>After</p>", encoding="utf-8")
    reply = cli(
        store["home"], "--who", "Fixture", "reply", thread.ref, "Revised the paragraph.",
        "--review-file", str(revised), "--base-version", "1",
    )
    assert reply.returncode == 0, reply.stderr
    assert review("open", path=str(path)).versions[-1].kind == "return"


def test_review_snapshot_rejects_images_without_changing_the_ordinary_route(store):
    path = store["tmp"] / "image.png"
    path.write_bytes(_png())
    owner = _standalone_owner()
    set_owner(path, owner)
    thread, entry = _entry(path, "Check the edge contrast.")
    (admitted,) = _admit_to_file_owner(entry.id, owner, for_batch=True).recipients
    digest, _ = _snapshot(store["home"], _png())
    args = CommentDeliveryBatchPrepareArgs(
        path=str(path), recipient=admitted.recipient, recipient_label=admitted.label,
        members=[_member(thread, entry, admitted)], review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    )
    with pytest.raises(ValueError, match="PDF or HTML document"):
        _prepare(args)
    assert db_rows(store["db"], "comment_dispatch_claims") == []
    ordinary = _prepare(args.model_copy(update={"review_snapshot": None, "message_body": admitted.message}))
    assert ordinary.batch is not None and ordinary.batch.idempotency_key == f"lens-comment:{admitted.snapshot_id}"


def test_review_singleton_uses_a_new_key_without_reusing_individual_body(store):
    _, admitted, _, args = _local_args(store)
    batch = _prepare(args).batch
    assert batch is not None
    assert batch.idempotency_key == "lens-comment-review-batch:" + hashlib.sha256(
        admitted.snapshot_id.encode(),
    ).hexdigest()
    assert batch.message_body != admitted.message
    with pytest.raises(RuntimeError, match="different kind"):
        _prepare(args.model_copy(update={"review_snapshot": None, "message_body": admitted.message}))
    assert len(db_rows(store["db"], "comment_dispatch_claims")) == 1


@pytest.mark.parametrize("direct_claim", [True, False], ids=["individual", "existing-nonvisual-batch"])
def test_review_batches_never_rekey_existing_ordinary_attempts(store, direct_claim):
    _, admitted, _, args = _local_args(store, for_batch=not direct_claim)
    if not direct_claim:
        _prepare(args.model_copy(update={"review_snapshot": None, "message_body": admitted.message}))
    before = db_rows(store["db"], "comment_dispatch_claims")
    with pytest.raises(RuntimeError, match="(individual send attempt|different kind)"):
        _prepare(args)
    assert db_rows(store["db"], "comment_dispatch_claims") == before


@pytest.mark.parametrize("peer", [True, False], ids=["peer", "off-machine-gateway"])
def test_nonlocal_review_batch_can_send_only_explicit_text(store, peer, monkeypatch):
    path = _pdf(store["tmp"] / "external.pdf")
    owner = _standalone_owner("remote-box" if peer else None)
    if not peer:
        owner.direct = owner.direct.model_copy(update={"gateway_url": "https://remote.example"})
    set_owner(path, owner)
    thread, entry = _entry(path, "Replace the caption")
    (admitted,) = _admit_to_file_owner(entry.id, owner, for_batch=True).recipients
    args = CommentDeliveryBatchPrepareArgs(
        path=str(path), recipient=admitted.recipient, recipient_label=admitted.label,
        members=[_member(thread, entry, admitted)], review_snapshot=CommentReviewBatchSnapshot(sha256="a" * 64),
    )

    def no_file_read(sha256):
        pytest.fail(f"no local file read is permitted for a nonlocal route: {sha256}")

    monkeypatch.setattr("lens.domains.comments.file_ownership.verified_review_snapshot", no_file_read)
    with pytest.raises(ValueError, match="cannot receive a local"):
        _prepare(args)
    assert db_rows(store["db"], "comment_dispatch_claims") == []
    text = _prepare(args.model_copy(update={"review_snapshot": CommentReviewBatchSnapshot(sha256=None)}))
    assert text.batch is not None
    # T-1128 P2: nothing requested, nothing reported (the requested case is
    # test_nonlocal_review_batch_reports_a_missing_image_only_when_one_was_requested).
    assert "Image not delivered" not in text.batch.message_body
    assert "\nAttachments:\n" not in text.batch.message_body


def test_local_review_batch_sends_text_only_by_default_and_attaches_only_when_asked(store, monkeypatch):
    """T-1128: a local owner gets no screenshot unless the operator opts in, and no
    "Image not delivered" line either: nothing was withheld, none was asked for."""
    path, _, png, args = _local_args(store)

    def no_file_read(sha256):
        pytest.fail(f"no snapshot read is permitted for a text-only send: {sha256}")

    with monkeypatch.context() as patch:
        patch.setattr("lens.domains.comments.file_ownership.verified_review_snapshot", no_file_read)
        plain = _prepare(args.model_copy(update={"review_snapshot": CommentReviewBatchSnapshot(sha256=None)}))
    assert plain.batch is not None and not plain.replayed
    body = plain.batch.message_body
    assert body.startswith(f"PDF review comments on {path}:")
    assert "\n1. Review the visible section\n" in body
    assert "Attachments:" not in body and "Review snapshot" not in body
    assert "Image not delivered" not in body
    assert body.splitlines()[-1].startswith("History (TH-")

    # Opt-in on a fresh note keeps today's attachment path unchanged.
    thread, entry = _entry(path, "Shift this block left")
    (admitted,) = _admit_to_file_owner(entry.id, _standalone_owner(), for_batch=True).recipients
    opted = _prepare(args.model_copy(update={"members": [_member(thread, entry, admitted)]}))
    assert opted.batch is not None and not opted.replayed
    assert opted.batch.message_body.endswith(f"Attachments:\n- Review snapshot: {png}\n  thumbnail: {png}")
    assert "Image not delivered" not in opted.batch.message_body


@pytest.mark.parametrize("peer", [True, False], ids=["peer", "off-machine-gateway"])
def test_nonlocal_review_batch_reports_a_missing_image_only_when_one_was_requested(store, peer):
    """T-1128 P2 (nimbus): nothing requested, nothing reported."""
    path = _pdf(store["tmp"] / "external-quiet.pdf")
    owner = _standalone_owner("remote-box" if peer else None)
    if not peer:
        owner.direct = owner.direct.model_copy(update={"gateway_url": "https://remote.example"})
    set_owner(path, owner)
    texts = {}
    for requested in (False, True):
        thread, entry = _entry(path, f"Replace the caption ({requested})")
        (admitted,) = _admit_to_file_owner(entry.id, owner, for_batch=True).recipients
        sent = _prepare(CommentDeliveryBatchPrepareArgs(
            path=str(path), recipient=admitted.recipient, recipient_label=admitted.label,
            members=[_member(thread, entry, admitted)],
            review_snapshot=CommentReviewBatchSnapshot(sha256=None, requested=requested),
        ))
        assert sent.batch is not None
        texts[requested] = sent.batch.message_body
    assert "Image not delivered" not in texts[False]
    assert texts[False].splitlines()[-1].startswith("History (TH-")
    assert texts[True].endswith("\n\nImage not delivered. The owner cannot open a file from this machine.")


@pytest.mark.parametrize(
    "problem", ["hash", "dimension", "format", "size", "file-symlink", "dir-symlink", "missing"],
)
def test_snapshot_validation_fails_before_any_visual_batch_claim(store, problem):
    # T-1128: a local send without a hash is now a valid text-only send (see
    # test_local_review_batch_sends_text_only_by_default_and_attaches_only_when_asked);
    # an opted-in snapshot is still fully validated before any claim.
    _, _, png, args = _local_args(store)
    if problem == "hash":
        png.write_bytes(_png(15, 15))
    elif problem in ("dimension", "format", "size"):
        wrong = {
            "dimension": _png(1601, 1), "format": b"not a png", "size": b"x" * (2 * 1024 * 1024 + 1),
        }[problem]
        digest, _ = _snapshot(store["home"], wrong)
        args = args.model_copy(update={"review_snapshot": CommentReviewBatchSnapshot(sha256=digest)})
    elif problem == "file-symlink":
        escaped = png.replace(png.parent.parent / "outside.png")
        png.symlink_to(escaped)
    elif problem == "dir-symlink":
        escaped = png.parent.replace(png.parent.parent / "outside")
        png.parent.symlink_to(escaped, target_is_directory=True)
    elif problem == "missing":
        png.unlink()
    with pytest.raises(ValueError, match="snapshot"):
        _prepare(args)
    assert db_rows(store["db"], "comment_delivery_batches") == []
    assert db_rows(store["db"], "comment_dispatch_claims") == []


def test_review_batches_refuse_different_files_and_noncanonical_aliases(store):
    path, _, _, args = _local_args(store)
    wrong = _pdf(path.with_name("different.pdf"))
    with pytest.raises(RuntimeError, match="this standalone file"):
        _prepare(args.model_copy(update={"path": str(wrong)}))
    alias = path.with_name("alias.pdf")
    alias.symlink_to(path)
    with pytest.raises(ValueError, match="exact resolved path"):
        _prepare(args.model_copy(update={"path": str(alias)}))
    assert db_rows(store["db"], "comment_dispatch_claims") == []


@pytest.mark.parametrize("suffix", [".pdf", ".html"])
def test_direct_review_recipient_admits_standalone_pdf_or_html_without_stored_owner(store, suffix):
    """T-1035 / TH-394: @mention on a standalone PDF or HTML document sends with the
    marked screenshot without requiring any file_owners setup, while preserving replay
    immutability and refusing non-review files or project-owned files."""
    path = store["tmp"] / f"unowned{suffix}"
    if suffix == ".pdf":
        _pdf(path)
    else:
        path.write_text("<p>Hello</p>", encoding="utf-8")

    endpoint = _standalone_owner().direct
    assert endpoint is not None
    thread, entry = _entry(path, "@triage make this blue")
    assert db_rows(store["db"], "file_owners") == []
    direct_arg = CommentDirectReviewRecipient(endpoint=endpoint, label="triage")

    # Ordinary file_owner admission STILL refuses when no owner is assigned!
    with pytest.raises(RuntimeError, match="assigned file owner changed"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry.id, file_owner=endpoint, for_batch=True,
        ), _FakeHandle()))

    # Explicit direct_recipient admission succeeds with ZERO file_owners rows!
    first = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry.id, direct_recipient=direct_arg, for_batch=True,
    ), _FakeHandle()))
    assert not first.replayed
    (admitted,) = first.recipients
    assert admitted.label == "triage"
    assert db_rows(store["db"], "file_owners") == []

    # Replaying with the exact same endpoint is idempotent; changing endpoint refuses.
    replayed = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry.id, direct_recipient=direct_arg, for_batch=True,
    ), _FakeHandle()))
    assert replayed.replayed and replayed.recipients[0].snapshot_id == admitted.snapshot_id
    other_endpoint = endpoint.model_copy(update={"agent_id": "a_other"})
    with pytest.raises(RuntimeError, match="frozen"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=entry.id,
            direct_recipient=CommentDirectReviewRecipient(endpoint=other_endpoint, label="other"),
            for_batch=True,
        ), _FakeHandle()))

    # Preparing the visual review batch attaches the verified PNG and builds numbered body.
    digest, png = _snapshot(store["home"], _png())
    batch_res = _prepare(CommentDeliveryBatchPrepareArgs(
        path=str(path),
        recipient=admitted.recipient,
        recipient_label="triage",
        members=[_member(thread, entry, admitted)],
        review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    ))
    assert not batch_res.replayed and batch_res.batch is not None
    assert "\n1. @triage make this blue\n" in batch_res.batch.message_body
    assert batch_res.batch.message_body.endswith(f"Attachments:\n- Review snapshot: {png}\n  thumbnail: {png}")

    # Refuses standalone non-PDF/HTML image files.
    img_path = store["tmp"] / "unowned.png"
    img_path.write_bytes(_png())
    _, img_entry = _entry(img_path, "@triage check image")
    with pytest.raises(RuntimeError, match="standalone PDF or HTML"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=img_entry.id, direct_recipient=direct_arg, for_batch=True,
        ), _FakeHandle()))

    # Refuses project-owned files (project threads must use linked recipients).
    proj_doc = store["tmp"] / f"owned{suffix}"
    if suffix == ".pdf":
        _pdf(proj_doc)
    else:
        proj_doc.write_text("<p>Project</p>", encoding="utf-8")
    owner_proj = project("Proj")
    _, proj_entry = _entry(proj_doc, "@triage project doc", project_id=owner_proj.id)
    with pytest.raises(RuntimeError, match="standalone reviewed document"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=proj_entry.id, direct_recipient=direct_arg, for_batch=True,
        ), _FakeHandle()))


@pytest.mark.parametrize("suffix", [".pdf", ".html"])
def test_direct_review_admission_refuses_missing_mention_non_batch_and_non_marked_prepare(store, suffix):
    """T-1035 r2 (H2): direct_recipient requires for_batch=True, an exact boundary-safe
    @mention in the saved note body, and the marked-page batch path."""
    path = store["tmp"] / f"guarded{suffix}"
    if suffix == ".pdf":
        _pdf(path)
    else:
        path.write_text("<p>Guarded</p>", encoding="utf-8")

    endpoint = _standalone_owner().direct
    assert endpoint is not None
    direct_coordinator = CommentDirectReviewRecipient(endpoint=endpoint, label="triage")

    # 1) No-mention note, email address, wrong agent mention, and qualified peer suffix all refuse!
    for body in (
        "Fix the margin without any mention",
        "Email triage@example.com about this",
        "@bravo please check this instead",
        "@triage@remote-box look at this",
    ):
        _, entry = _entry(path, body)
        with pytest.raises(RuntimeError, match="explicit @mention"):
            run(comment_entry_admit_impl(CommentEntryAdmitArgs(
                entry_id=entry.id, direct_recipient=direct_coordinator, for_batch=True,
            ), _FakeHandle()))
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert db_rows(store["db"], "comment_entry_recipients") == []

    # 2) Valid @mention still refuses for_batch=False at both schema and runtime layers!
    thread, valid = _entry(path, "@triage fix this spacing")
    with pytest.raises(ValueError, match="for_batch=True"):
        CommentEntryAdmitArgs(entry_id=valid.id, direct_recipient=direct_coordinator, for_batch=False)
    bypass = CommentEntryAdmitArgs.model_construct(
        entry_id=valid.id, recipients=[], file_owner=None, direct_recipient=direct_coordinator,
        expected_membership=None, expected_links=None, for_batch=False,
    )
    with pytest.raises(RuntimeError, match="marked-page batch path"):
        run(comment_entry_admit_impl(bypass, _FakeHandle()))
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert db_rows(store["db"], "comment_dispatch_claims") == []

    # 3) Admitted direct_recipient entry refuses ordinary non-marked batch_prepare (review_snapshot=None)!
    (admitted,) = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=valid.id, direct_recipient=direct_coordinator, for_batch=True,
    ), _FakeHandle())).recipients
    with pytest.raises(RuntimeError, match="marked-page batch path"):
        _prepare(CommentDeliveryBatchPrepareArgs(
            path=str(path),
            recipient=admitted.recipient,
            recipient_label="triage",
            message_body=admitted.message,
            members=[_member(thread, valid, admitted)],
            review_snapshot=None,
        ))
    assert db_rows(store["db"], "comment_delivery_batches") == []


def test_review_send_entry_binds_exact_entry_id_under_concurrent_local_note(store):
    """T-1035 r2 (H1): review.send_entry with entry_id returns that exact entry even after
    a newer concurrent local note lands on the same thread."""
    from lens.domains.comments import review as review_mod, threads as comment_threads
    from lens.schemas import CommentEntryAppendArgs
    from lens.schemas.reviews import ReviewSendEntryArgs

    path = _pdf(store["tmp"] / "concurrent.pdf")
    thread, first = _entry(path, "@triage original mentioned note")
    # Concurrent local note lands on the same thread before send_entry runs.
    concurrent = run(comment_threads.comment_entry_append_impl(
        CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Private concurrent local draft"),
        _FakeHandle(),
    ))
    assert concurrent.id != first.id

    resolved = review_mod.send_entry(
        ReviewSendEntryArgs(path=str(path), thread_id=thread.id, version=1, entry_id=first.id),
        _FakeHandle(),
    )
    assert resolved.id == first.id
    assert resolved.body == "@triage original mentioned note"

    with pytest.raises(ValueError, match="Unknown review note entry"):
        review_mod.send_entry(
            ReviewSendEntryArgs(path=str(path), thread_id=thread.id, version=1, entry_id="missing-entry-id"),
            _FakeHandle(),
        )


def test_review_batch_replay_only_reports_resumable_only_for_unclaimed_for_batch_admissions(store):
    """T-1035 r2 (H3): replay_only marks an admitted-but-unbatched for_batch snapshot resumable=True,
    allowing Retry to prepare and send without duplicating the note, while keeping individual
    for_batch=False claims non-resumable."""
    path = _pdf(store["tmp"] / "resume.pdf")
    endpoint = _standalone_owner().direct
    assert endpoint is not None
    thread, entry = _entry(path, "@triage resume after prepare failure")
    (admitted,) = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry.id,
        direct_recipient=CommentDirectReviewRecipient(endpoint=endpoint, label="triage"),
        for_batch=True,
    ), _FakeHandle())).recipients

    # Simulate earlier prepareDeliveryBatch failure: no batch row, no dispatch claim, no receipt.
    probe = _prepare(CommentDeliveryBatchPrepareArgs(
        path=str(path),
        recipient=admitted.recipient,
        recipient_label="triage",
        members=[_member(thread, entry, admitted)],
        replay_only=True,
        review_snapshot=CommentReviewBatchSnapshot(sha256=None),
    ))
    assert probe.batch is None and not probe.replayed and probe.resumable is True

    # Resuming with a fresh verified PNG prepares the exact frozen snapshot.
    digest, _ = _snapshot(store["home"], _png())
    resumed = _prepare(CommentDeliveryBatchPrepareArgs(
        path=str(path),
        recipient=admitted.recipient,
        recipient_label="triage",
        members=[_member(thread, entry, admitted)],
        replay_only=False,
        review_snapshot=CommentReviewBatchSnapshot(sha256=digest),
    ))
    assert resumed.batch is not None and not resumed.replayed
    assert [m.entry_id for m in resumed.batch.members] == [entry.id]

    # Control: an individual (for_batch=False) file-owner admission has a dispatch claim -> resumable=False!
    path2 = _pdf(store["tmp"] / "individual.pdf")
    owner = _standalone_owner()
    set_owner(path2, owner)
    t2, e2 = _entry(path2, "Individual send")
    (a2,) = _admit_to_file_owner(e2.id, owner, for_batch=False).recipients
    probe_ind = _prepare(CommentDeliveryBatchPrepareArgs(
        path=str(path2),
        recipient=a2.recipient,
        recipient_label=a2.label,
        members=[_member(t2, e2, a2)],
        replay_only=True,
        review_snapshot=CommentReviewBatchSnapshot(sha256=None),
    ))
    assert probe_ind.batch is None and not probe_ind.replayed and probe_ind.resumable is False
