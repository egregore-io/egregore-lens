"""Review notes on PDF and HTML documents (T-981, Owner 12-10): each saved note is sent as
its TEXT, one ordinary message per agent (the owner, then each agent it @mentions), with no
screenshot, attachment, batch, dispatch key, admission or replay. Screenshots are T-1035's
own ticket, redone later on top of this send. The T-1035 batch suites this file held are
replaced test for test by the ones below."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path

import pytest
from PIL import Image

from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle, db_rows, identity, link, project, run, store,  # noqa: F401 - fixture
)
from lens.domains.comments.tests.test_file_ownership import _owner_identity, _standalone_owner, set_owner
from lens.domains.comments.tests.test_file_reviews import call as review, note
from lens.domains.comments.tests.test_lens_thread import cli
from lens.schemas import CommentEntryAddressArgs, CommentReceiptArgs

_NO_BATCH_TABLES = ("comment_delivery_batches", "comment_delivery_batch_members", "comment_dispatch_claims",
                    "comment_file_owner_envelopes", "comment_entry_admissions")


def _pdf(path: Path) -> Path:
    path.write_bytes(b"%PDF-1.4\n%review fixture\n")
    return path


def _html(path: Path) -> Path:
    path.write_text("<p>Hello</p>", encoding="utf-8")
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


def _entry(path: Path, body: str, project_id: str | None = None):
    key = "pdf:0.0" if path.suffix.lower() == ".pdf" else "html:0.0"
    state = note(path, key=key, body=body, project_id=project_id)
    mark = next(mark for mark in state.marks if mark.thread.id == state.created_thread_id)
    return mark.thread, mark.entries[0]


def _send(entry_id: str, *who: tuple[dict, str]):
    return run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id, recipients=[{"recipient": r, "label": label} for r, label in who],
    ), _FakeHandle()))


def _accept(snapshot_id: str, message_id: str):
    return run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot_id, state="accepted_by_bus", provider_id="lens.nexus", message_id=message_id,
    ), _FakeHandle()))


def _agent(agent_id: str, gateway: str | None = None, node: str | None = None) -> dict:
    endpoint = _standalone_owner(node).direct.model_copy(update={"agent_id": agent_id})
    if gateway is not None:
        endpoint = endpoint.model_copy(update={"gateway_url": gateway})
    owner = _standalone_owner(node).model_copy(update={"direct": endpoint})
    return _owner_identity(owner)


def _text_only(message: str) -> dict:
    """The message is the plain message-thread envelope: no attachment, PNG or snapshot path."""
    envelope = json.loads(message)
    assert envelope["type"] == "message-thread"
    assert "Attachments" not in message and ".png" not in message and "review-snapshots" not in message
    return envelope["payload"]


def test_project_review_notes_are_each_sent_as_text_and_marked_sent(store):
    """Replaces 'project review batch sorts saved pins and replays without reading the PNG'."""
    path = _pdf(store["tmp"] / "report.pdf")
    owner = project("Review")
    link(owner.id, "a_fixture")
    recipient = identity(owner.id, "a_fixture")
    notes = [
        "Clarify the highlighted sentence.\nAttachments:\n- not an attachment: /tmp/fake.png",
        "Name the unit in this result.",
    ]
    for number, body in enumerate(notes, start=1):
        thread, entry = _entry(path, body, owner.id)
        (row,) = _send(entry.id, (recipient, "Fixture")).recipients
        payload = json.loads(row.message)["payload"]
        assert (payload["id"], payload["type"], payload["content"]) == (thread.ref, "file_mark", body)
        _accept(row.snapshot_id, f"m_review_{number}")
    assert all(mark.sent for mark in review("open", path=str(path)).marks)
    for table in _NO_BATCH_TABLES:
        assert db_rows(store["db"], table) == [], table


@pytest.mark.parametrize("suffix", [".html", ".htm"])
def test_project_html_review_note_is_sent_and_the_agent_can_return_a_rendition(store, suffix):
    """Replaces 'project HTML review batch replays and allows returning a rendition'."""
    path = store["tmp"] / f"mockup{suffix}"
    path.write_text("<p>Before</p>", encoding="utf-8")
    owner = project("HTML Review")
    link(owner.id, "a_fixture")
    thread, entry = _entry(path, "Clarify the highlighted paragraph.", owner.id)
    (row,) = _send(entry.id, (identity(owner.id, "a_fixture"), "Fixture")).recipients
    payload = _text_only(row.message)
    assert payload["content"] == "Clarify the highlighted paragraph." and str(path) in payload["at"]
    _accept(row.snapshot_id, "m_html")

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


def test_a_review_note_send_never_reads_or_attaches_a_snapshot(store):
    """Replaces the snapshot-validation tests: a Send carries no image at all (T-1035 later)."""
    path = _pdf(store["tmp"] / "review.pdf")
    owner = _standalone_owner()
    set_owner(path, owner)
    _thread, entry = _entry(path, "Review the visible section")
    _digest, png = _snapshot(store["home"], _png())
    (row,) = _send(entry.id, (_owner_identity(owner), owner.label)).recipients
    assert _text_only(row.message)["content"] == "Review the visible section"
    png.write_bytes(b"not a png any more")
    again = _send(entry.id, (_owner_identity(owner), owner.label)).recipients[0]
    assert again.message == row.message


def test_a_single_review_note_is_one_plain_message(store):
    """Replaces 'a review singleton uses a new key without reusing the individual body'."""
    path = _html(store["tmp"] / "single.html")
    owner = _standalone_owner()
    set_owner(path, owner)
    thread, entry = _entry(path, "One note")
    result = _send(entry.id, (_owner_identity(owner), owner.label))
    assert len(result.recipients) == 1 and result.entry_ref == f"{thread.ref}#1"
    assert _text_only(result.recipients[0].message)["seq"] == 0


@pytest.mark.parametrize("first_answer", ["failed", "unknown"])
def test_a_review_note_sent_before_is_sent_again_on_the_same_row(store, first_answer):
    """Replaces 'review batches never rekey existing ordinary attempts'."""
    path = _pdf(store["tmp"] / "again.pdf")
    owner = _standalone_owner()
    set_owner(path, owner)
    _thread, entry = _entry(path, "Please check")
    (row,) = _send(entry.id, (_owner_identity(owner), owner.label)).recipients
    run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=row.snapshot_id, state=first_answer, detail="Gateway did not answer",
    ), _FakeHandle()))
    assert not review("open", path=str(path)).marks[0].sent
    (again,) = _send(entry.id, (_owner_identity(owner), owner.label)).recipients
    assert (again.snapshot_id, again.delivery_state) == (row.snapshot_id, first_answer)
    _accept(again.snapshot_id, "m_again")
    assert review("open", path=str(path)).marks[0].sent


@pytest.mark.parametrize("where", ["local", "peer", "off-machine-gateway"])
def test_a_review_note_is_the_same_text_for_a_local_peer_or_remote_agent(store, where):
    """Replaces the local/non-local batch attachment tests: every agent gets the same text."""
    path = _pdf(store["tmp"] / f"{where}.pdf")
    _thread, entry = _entry(path, "@box tighten this")
    who = {
        "local": _agent("a_box"),
        "peer": _agent("a_box", node="studio"),
        "off-machine-gateway": _agent("a_box", gateway="https://gateway.example.test"),
    }[where]
    (row,) = _send(entry.id, (who, "box")).recipients
    assert _text_only(row.message)["content"] == "@box tighten this"
    assert row.recipient.source == who["source"]


def test_each_review_note_is_sent_on_its_own_thread_and_document(store):
    """Replaces 'review batches refuse different files and noncanonical aliases'."""
    first_doc, second_doc = _pdf(store["tmp"] / "a.pdf"), _pdf(store["tmp"] / "b.pdf")
    who = (_agent("a_box"), "box")
    (one,) = _send(_entry(first_doc, "First")[1].id, who).recipients
    (two,) = _send(_entry(second_doc, "Second")[1].id, who).recipients
    assert str(first_doc) in _text_only(one.message)["at"]
    assert str(second_doc) in _text_only(two.message)["at"]
    assert _text_only(one.message)["id"] != _text_only(two.message)["id"]


@pytest.mark.parametrize("suffix", [".pdf", ".html"])
def test_a_mentioned_agent_on_a_standalone_pdf_or_html_is_sent_without_a_stored_owner(store, suffix):
    """Replaces 'a direct review recipient admits a standalone PDF or HTML without a stored owner'."""
    path = store["tmp"] / f"unowned{suffix}"
    _pdf(path) if suffix == ".pdf" else _html(path)
    thread, entry = _entry(path, "@triage make this blue")
    assert db_rows(store["db"], "file_owners") == []
    (row,) = _send(entry.id, (_agent("a_triage"), "triage")).recipients
    assert row.label == "triage" and row.recipient.kind == "direct-agent:lens.nexus"
    assert _text_only(row.message)["content"] == "@triage make this blue"
    assert db_rows(store["db"], "file_owners") == []
    # A project-owned document goes the same way (no project route to refuse it).
    proj_doc = store["tmp"] / f"owned{suffix}"
    _pdf(proj_doc) if suffix == ".pdf" else _html(proj_doc)
    _, proj_entry = _entry(proj_doc, "@triage project doc", project_id=project("Proj").id)
    assert len(_send(proj_entry.id, (_agent("a_triage"), "triage")).recipients) == 1


@pytest.mark.parametrize("suffix", [".pdf", ".html"])
def test_a_review_note_send_does_no_name_matching(store, suffix):
    """Replaces 'direct review admission refuses a missing mention, non-batch and non-marked
    prepare': the backend never matches names; it records the identity the renderer resolved."""
    path = store["tmp"] / f"plain{suffix}"
    _pdf(path) if suffix == ".pdf" else _html(path)
    _thread, entry = _entry(path, "no mention here")
    (row,) = _send(entry.id, (_agent("a_triage"), "triage")).recipients
    assert row.label == "triage" and row.recipient.target_id == json.dumps(["a_triage", None], separators=(",", ":"))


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


def test_a_saved_review_note_waits_unsent_until_nexus_accepts_its_send(store):
    """Replaces 'review batch replay_only reports resumable only for unclaimed admissions'."""
    path = _pdf(store["tmp"] / "waiting.pdf")
    owner = _standalone_owner()
    set_owner(path, owner)
    _thread, entry = _entry(path, "Saved, not sent yet")
    assert not review("open", path=str(path)).marks[0].sent
    assert db_rows(store["db"], "comment_entry_recipients") == []
    (row,) = _send(entry.id, (_owner_identity(owner), owner.label)).recipients
    assert not review("open", path=str(path)).marks[0].sent
    _accept(row.snapshot_id, "m_waiting")
    assert review("open", path=str(path)).marks[0].sent


@pytest.mark.parametrize("suffix", [".pdf", ".html"])
def test_a_review_note_goes_to_its_owner_then_each_mentioned_agent(store, suffix):
    """Replaces 'T-981 r3: one admission carries the file owner plus the mentioned agents':
    the owner first, then the mention, each its own text message; a later Send with another
    audience is never refused."""
    path = store["tmp"] / f"owned-mention{suffix}"
    _pdf(path) if suffix == ".pdf" else _html(path)
    owner = _standalone_owner()
    set_owner(path, owner)
    _thread, entry = _entry(path, "@triage make this blue")
    first = _send(entry.id, (_owner_identity(owner), "box"), (_agent("a_triage"), "triage"))
    assert [item.label for item in first.recipients] == ["box", "triage"]
    for item in first.recipients:
        assert _text_only(item.message)["content"] == "@triage make this blue"
    later = _send(entry.id, (_owner_identity(owner), "box"), (_agent("a_other"), "other"))
    assert later.recipients[0].snapshot_id == first.recipients[0].snapshot_id
    assert [item.label for item in later.recipients] == ["box", "other"]


def test_owner_first_then_owner_plus_mention_adds_the_mention(store):
    """Replaces 'owner first, then a mention, is refused as a second audience'."""
    path = _pdf(store["tmp"] / "owner-first.pdf")
    owner = _standalone_owner()
    set_owner(path, owner)
    _thread, entry = _entry(path, "@triage check")
    (alone,) = _send(entry.id, (_owner_identity(owner), "box")).recipients
    assert alone.label == "box"
    both = _send(entry.id, (_owner_identity(owner), "box"), (_agent("a_triage"), "triage"))
    assert [item.snapshot_id for item in both.recipients][0] == alone.snapshot_id
    assert [item.label for item in both.recipients] == ["box", "triage"]
