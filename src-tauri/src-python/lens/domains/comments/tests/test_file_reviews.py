"""Real review snapshots, atomic notes and agent-returned versions."""

import base64
import json
import sqlite3

import pytest

from lens.domains.comments.tests.test_comment_admission import store, _FakeHandle, run
from lens.domains.comments.tests.test_lens_thread import cli


def call(verb, **args):
    from lens.domains.comments.service import CommentsService
    from lens.schemas import reviews

    model = getattr(reviews, "Review" + verb.title() + "Args")
    return run(getattr(CommentsService(), "review_" + verb)(model(**args), _FakeHandle()))


def note(path, **kwargs):
    args = dict(
        path=str(path),
        page=1,
        version=1,
        rect=[0.1, 0.1, 0.25, 0.1],
        key="html:0.0",
        quote="Old",
        body="Rewrite this",
        author={"id": "user", "label": "Owner"},
    )
    args.update(kwargs)
    return call("note", **args)


def test_snapshot_and_local_note_are_durable_and_exported(store):
    doc = store["tmp"] / "proposal.html"
    doc.write_text("<p>Old</p>")
    path = str(doc)
    assert call("open", path=path).versions[0].number == 1
    assert not doc.with_name(doc.name + ".review.json").exists()
    result = note(doc)
    mark = result.marks[0]
    assert mark.number == 1 and mark.version == 1
    assert mark.entries[0].body == "Rewrite this" and not mark.sent
    assert mark.thread.ref.startswith("TH-")
    assert (
        json.loads(doc.with_name(doc.name + ".review.json").read_text())["marks"][0]["entries"][0][
            "body"
        ]
        == "Rewrite this"
    )
    doc.write_text("<p>Replaced</p>")
    assert len(call("open", path=path).versions) == 2
    data = call("content", path=path, version=1).data_url.split(",")[1]
    assert base64.b64decode(data) == b"<p>Old</p>"
    assert call("keep", path=path, thread_id=mark.thread.id, version=2).marks[0].kept_version == 2
    assert not call("remove", path=path, thread_id=mark.thread.id).marks


def test_bad_note_leaves_no_thread_and_foreign_sidecar_survives(store):
    doc = store["tmp"] / "draft.html"
    doc.write_text("<p>A</p>")
    side = doc.with_name(doc.name + ".review.json")
    side.write_text("owned elsewhere")
    for bad in [{"body": " "}, {"rect": [0.9, 0.9, 0.9, 0.9]}, {"version": 99}]:
        with pytest.raises((RuntimeError, ValueError)):
            note(doc, **bad)
    with sqlite3.connect(store["db"]) as db:
        assert db.execute("select count(*) from comment_threads").fetchone()[0] == 0
    result = note(doc)
    assert result.sidecar_error and side.read_text() == "owned elsewhere"


def test_agent_returns_actual_version_on_the_same_thread(store):
    from lens.domains.comments.tests.test_comment_admission import project, link

    owner = project("Review")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triage", label="Triage")
    home = store["home"]
    history = cli(home, "history", mark.thread.ref)
    assert history.returncode == 0 and '"page":1' in history.stdout
    returned = doc.with_name("reviewed.html")
    returned.write_text("<p>New</p>")
    reply = cli(
        home,
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Updated the paragraph.",
        "--review-file",
        str(returned),
        "--base-version",
        "1",
    )
    assert reply.returncode == 0, reply.stderr
    state = call("open", path=str(doc))
    assert state.versions[-1].number == 2 and state.versions[-1].author == "Triage"
    assert state.marks[0].addressed_version == 2
    assert state.marks[0].entries[-1].body == "Updated the paragraph."
    assert doc.read_text() == "<p>Old</p>"
    conflict = cli(
        home,
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Old edit",
        "--review-file",
        str(doc),
        "--base-version",
        "1",
    )
    assert conflict.returncode != 0
    assert len(call("open", path=str(doc)).marks[0].entries) == 2


def test_text_revision_overlays_are_portable_and_stale_edits_refused(store):
    doc = store["tmp"] / "sample.html"
    doc.write_text("<p>Old</p>")
    path = str(doc)
    call("open", path=path)
    edit = {
        "key": "html:0.0",
        "page": 1,
        "before": "Old",
        "after": "New",
        "anchor": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.1, "page": 1},
    }
    state = call("edit", path=path, version=1, edits=[edit], author={"id": "user", "label": "Owner"})
    assert state.versions[-1].texts == {"html:0.0": "New"} and doc.read_text() == "<p>Old</p>"
    exported = json.loads(doc.with_name(doc.name + ".review.json").read_text())
    assert exported["versions"][-1]["edits"][0]["after"] == "New"
    assert state.versions[0].hash != state.versions[-1].hash
    with pytest.raises((RuntimeError, ValueError), match="changed|stale"):
        call("edit", path=path, version=1, edits=[edit], author={"id": "user", "label": "Owner"})


def test_review_dispatch_and_ordinary_thread_sidecar_updates(store):
    from lens.domains.comments.service import CommentsService
    from lens.domains.comments.tests.test_comment_admission import append
    from lens.domains.comments.tests.test_comment_threads import _close
    from lens.runtime.command import dispatch

    doc = store["tmp"] / "wire.html"
    doc.write_text("<p>Ready</p>")
    CommentsService()
    result = run(dispatch("comments.review_open", {"path": str(doc)}, _FakeHandle()))
    assert result.versions[0].number == 1
    mark = note(doc).marks[0]
    append(mark.thread.id, "Second note", kind="note")
    side = doc.with_name(doc.name + ".review.json")
    assert json.loads(side.read_text())["marks"][0]["entries"][1]["body"] == "Second note"
    _close(mark.thread.id)
    assert json.loads(side.read_text())["marks"][0]["state"] == "closed"


def test_delivery_receipt_drives_working_and_failed_send_is_retryable(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentEntryAdmitArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_beacon")
    doc = store["tmp"] / "delivery.html"
    doc.write_text("<p>Version one</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    recipient = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_beacon")),
            _FakeHandle(),
        )
    )
    request = CommentEntryAdmitArgs(
        entry_id=mark.entries[0].id, recipients=[{"thread_recipient_id": recipient.id, "label": "Beacon"}]
    )
    result = run(comment_entry_admit_impl(request, _FakeHandle()))
    to = result.recipients[0]
    payload = json.loads(to.message)["payload"]
    assert payload["type"] == "file_mark" and "v1 · p1 · mark 1" in payload["at"]
    assert not call("open", path=str(doc)).marks[0].sent
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=to.snapshot_id,
                state="failed",
                provider_id="test-provider",
                detail="offline",
            ),
            _FakeHandle(),
        )
    )
    assert not call("open", path=str(doc)).marks[0].working
    retry = run(comment_entry_admit_impl(request, _FakeHandle()))
    assert retry.replayed and retry.recipients[0].snapshot_id == to.snapshot_id
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=to.snapshot_id,
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-review-1",
            ),
            _FakeHandle(),
        )
    )
    mark = call("open", path=str(doc)).marks[0]
    assert mark.sent and mark.working and mark.agent == "Beacon" and mark.addressed_version is None


def test_durable_revision_fingerprints_and_idle_refresh(store, monkeypatch):
    import hashlib
    from lens.stores import file_reviews

    doc = store["tmp"] / "fingerprint.html"
    doc.write_text("<p>Text</p>")
    state = note(doc)
    assert state.versions[0].source_hash == hashlib.sha256(doc.read_bytes()).hexdigest()

    def unexpected(*args, **kwargs):
        raise AssertionError("Idle refresh touched binary content or rewrote a sidecar")

    monkeypatch.setattr(file_reviews, "read_bytes", unexpected)
    monkeypatch.setattr(file_reviews, "_atomic_write", unexpected)
    # lens_thread.py is also run by the system Python 3.10.
    monkeypatch.delattr(hashlib, "file_digest", raising=False)
    assert not call("open", path=str(doc)).sidecar_error


def test_explicit_repeat_after_reopen_keeps_receipts_and_retries_one_fresh_entry(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl, comment_thread_reopen_impl
    from lens.domains.comments.tests.test_comment_threads import _close
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import (
        CommentRecipientAddArgs,
        CommentEntryAdmitArgs,
        CommentReceiptArgs,
        CommentThreadStateArgs,
    )

    owner = project("Review")
    link(owner.id, "a_beacon")
    doc = store["tmp"] / "repeat.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_beacon")),
            _FakeHandle(),
        )
    ).id
    request = CommentEntryAdmitArgs(
        entry_id=mark.entries[0].id, recipients=[{"thread_recipient_id": rid, "label": "Beacon"}]
    )
    snap = run(comment_entry_admit_impl(request, _FakeHandle())).recipients[0].snapshot_id
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=snap,
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-one",
            ),
            _FakeHandle(),
        )
    )
    tid = mark.thread.id
    _close(tid)
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=tid), _FakeHandle()))
    m = call("open", path=str(doc)).marks[0]
    assert not m.sent and not m.working and len(m.entries) == 1
    assert m.entries[0].recipients[0].delivery.state == "accepted_by_bus"
    from lens.runtime.command import dispatch

    args = {"path": str(doc), "thread_id": tid, "author": {"id": "user", "label": "Owner"}}
    new = run(dispatch("comments.review_send_entry", args, _FakeHandle()))
    assert new.body == mark.entries[0].body and new.id != mark.entries[0].id
    assert run(dispatch("comments.review_send_entry", args, _FakeHandle())).id == new.id


def test_reopened_unsent_first_request_remains_deliverable(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl, comment_thread_reopen_impl
    from lens.domains.comments.tests.test_comment_threads import _close
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import (
        CommentRecipientAddArgs,
        CommentEntryAdmitArgs,
        CommentReceiptArgs,
        CommentThreadStateArgs,
    )

    owner = project("Review")
    link(owner.id, "a_beacon")
    doc = store["tmp"] / "unused.html"
    doc.write_text("<p>Old</p>")
    m = note(doc, project_id=owner.id).marks[0]
    _close(m.thread.id)
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=m.thread.id), _FakeHandle()))
    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=m.thread.id, recipient=identity(owner.id, "a_beacon")),
            _FakeHandle(),
        )
    ).id
    admission = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=m.entries[0].id, recipients=[{"thread_recipient_id": rid, "label": "Beacon"}]
            ),
            _FakeHandle(),
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admission.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="unique",
            ),
            _FakeHandle(),
        )
    )
    assert call("open", path=str(doc)).marks[0].sent


def test_an_external_replacement_cannot_count_as_an_agents_stale_return(store):
    from lens.domains.comments.tests.test_comment_admission import project, link

    owner = project("Review")
    link(owner.id, "a_beacon")
    doc = store["tmp"] / "external.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_beacon", label="Beacon")
    doc.write_text("<p>Written independently</p>")
    assert call("open", path=str(doc)).versions[-1].number == 2
    result = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "My stale request",
        "--review-file",
        str(doc),
        "--base-version",
        "1",
    )
    assert result.returncode != 0
    assert "changed" in result.stderr or "rebase" in result.stderr
    assert call("open", path=str(doc)).marks[0].addressed_version is None


def test_agent_snapshot_is_read_only_and_returns_detect_corrupted_bytes(store):
    from pathlib import Path

    doc = store["tmp"] / "example.html"
    doc.write_text("<p>Original</p>")
    mark = note(doc).marks[0]
    history = cli(store["home"], "history", mark.thread.ref)
    original = Path(json.loads(history.stdout.splitlines()[0])["original_rendition"]["file"])
    assert original.stat().st_mode & 0o222 == 0
    original.chmod(0o600)
    original.write_text("tampered")
    with pytest.raises((ValueError, RuntimeError), match="integrity"):
        call("content", path=str(doc), version=1)


def _send_mark(mark, project_id, agent_id="a_triage", label="Triage", state="accepted_by_bus"):
    from lens.domains.comments.tests.test_comment_admission import identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentEntryAdmitArgs, CommentReceiptArgs

    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(project_id, agent_id)),
            _FakeHandle(),
        )
    ).id
    snap = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=mark.entries[-1].id,
                recipients=[{"thread_recipient_id": rid, "label": label}],
            ),
            _FakeHandle(),
        )
    ).recipients[0].snapshot_id
    receipt_args = dict(entry_recipient_id=snap, state=state, provider_id="test-provider")
    if state == "accepted_by_bus":
        receipt_args["message_id"] = f"m-{snap}"
    else:
        receipt_args["detail"] = "offline"
    run(comment_receipt_record_impl(CommentReceiptArgs(**receipt_args), _FakeHandle()))


def test_file_return_requires_a_matching_pending_send(store):
    from lens.domains.comments.tests.test_comment_admission import project, link
    from lens.domains.comments.threads import comment_thread_reopen_impl
    from lens.domains.comments.tests.test_comment_threads import _close
    from lens.schemas import CommentThreadStateArgs

    owner = project("Review")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "pending.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    revised = doc.with_name("revised.html")
    revised.write_text("<p>New</p>")

    # Local unsent note cannot accept a version-bearing file return.
    unsent = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Unsolicited revision",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert unsent.returncode != 0
    state = call("open", path=str(doc))
    assert len(state.versions) == 1
    assert len(state.marks[0].entries) == 1

    # Failed delivery still does not authorize a file return.
    _send_mark(mark, owner.id, state="failed")
    failed = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "After failed send",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert failed.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 1

    # Accepted delivery authorizes the return.
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, state="accepted_by_bus")
    ok = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Updated",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert ok.returncode == 0, ok.stderr
    assert call("open", path=str(doc)).versions[-1].number == 2

    # A second file return without a new send is refused.
    revised2 = doc.with_name("revised2.html")
    revised2.write_text("<p>Third</p>")
    duplicate = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Extra unrequested version",
        "--review-file",
        str(revised2),
        "--base-version",
        "2",
    )
    assert duplicate.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 2

    # Reopening resets the prior send; another return requires a new Send first.
    _close(mark.thread.id)
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=mark.thread.id), _FakeHandle()))
    reopened = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Before resend",
        "--review-file",
        str(revised2),
        "--base-version",
        "2",
    )
    assert reopened.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 2


def test_returning_on_old_send_does_not_address_newer_unsent_instruction(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, append

    owner = project("Review")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "superseded.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triage", label="Triage")
    append(mark.thread.id, "Also tighten the footer", kind="note")
    assert not call("open", path=str(doc)).marks[0].sent

    revised = doc.with_name("revised_superseded.html")
    revised.write_text("<p>New</p>")
    reply = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Updated intro",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    state = call("open", path=str(doc))
    assert not state.marks[0].sent
    assert state.marks[0].addressed_version is None
    side = json.loads(doc.with_name(doc.name + ".review.json").read_text())
    assert side["marks"][0]["addressed_version"] is None
    assert reply.returncode != 0
    assert len(state.versions) == 1

    # Sending instruction 2 then authorizes the return when identifying entry 2.
    _send_mark(state.marks[0], owner.id, agent_id="a_triage", label="Triage")
    ok = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Updated intro and footer",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
        "--for-entry",
        "2",
    )
    assert ok.returncode == 0, ok.stderr
    final = call("open", path=str(doc))
    assert final.versions[-1].number == 2
    assert final.marks[0].addressed_version == 2


def test_delayed_return_from_earlier_sender_does_not_address_newer_send_to_another_agent(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, append

    owner = project("Review")
    link(owner.id, "a_beacon")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "handoff.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_beacon", label="Beacon")

    append(mark.thread.id, "Rewrite the conclusion instead", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triage", label="Triage")

    author_file = doc.with_name("beacon_v2.html")
    author_file.write_text("<p>Beacon old edit</p>")
    author_reply = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "Finished instruction 1",
        "--review-file",
        str(author_file),
        "--base-version",
        "1",
    )
    assert author_reply.returncode != 0
    mid = call("open", path=str(doc))
    assert len(mid.versions) == 1
    assert mid.marks[0].addressed_version is None
    assert mid.marks[0].working

    history = json.loads(cli(store["home"], "history", mark.thread.ref).stdout.splitlines()[0])
    assert "--for-entry 2" in history["return_version"]

    lead_file = doc.with_name("triage_v2.html")
    lead_file.write_text("<p>Triage conclusion rewrite</p>")
    lead_reply = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Rewrote the conclusion",
        "--review-file",
        str(lead_file),
        "--base-version",
        "1",
    )
    assert lead_reply.returncode == 0, lead_reply.stderr
    done = call("open", path=str(doc))
    assert done.versions[-1].number == 2 and done.versions[-1].author == "Triage"
    assert done.marks[0].addressed_version == 2


def test_ambiguous_same_recipient_outstanding_sends_require_entry_identity(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, append

    owner = project("Review")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "same_agent.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triage", label="Triage")

    append(mark.thread.id, "Second instruction for Triage", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triage", label="Triage")

    first_file = doc.with_name("triage_first.html")
    first_file.write_text("<p>Only first</p>")
    ambiguous = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Done with first",
        "--review-file",
        str(first_file),
        "--base-version",
        "1",
    )
    assert ambiguous.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 1
    assert call("open", path=str(doc)).marks[0].addressed_version is None

    superseded = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Done with entry 1",
        "--review-file",
        str(first_file),
        "--base-version",
        "1",
        "--for-entry",
        "1",
    )
    assert superseded.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 1
    assert call("open", path=str(doc)).marks[0].addressed_version is None

    history = json.loads(cli(store["home"], "history", mark.thread.ref).stdout.splitlines()[0])
    assert "--for-entry 2" in history["return_version"]

    second_file = doc.with_name("triage_second.html")
    second_file.write_text("<p>Includes second instruction</p>")
    targeted = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Done with both",
        "--review-file",
        str(second_file),
        "--base-version",
        "1",
        "--for-entry",
        "2",
    )
    assert targeted.returncode == 0, targeted.stderr
    done = call("open", path=str(doc))
    assert done.versions[-1].number == 2
    assert done.marks[0].addressed_version == 2


def test_partial_delivery_of_earlier_send_cannot_address_newer_send(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity, append
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentEntryAdmitArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_beacon")
    link(owner.id, "a_bravo")
    link(owner.id, "a_triage")
    doc = store["tmp"] / "partial_handoff.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]

    # Entry #1 is partially delivered: accepted_by_bus for Beacon, failed for Bravo.
    rid_author = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_beacon")),
            _FakeHandle(),
        )
    ).id
    rid_peer = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_bravo")),
            _FakeHandle(),
        )
    ).id
    admitted = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=mark.entries[0].id,
                recipients=[
                    {"thread_recipient_id": rid_author, "label": "Beacon"},
                    {"thread_recipient_id": rid_peer, "label": "Bravo"},
                ],
            ),
            _FakeHandle(),
        )
    )
    by_label = {r.label: r.snapshot_id for r in admitted.recipients}
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Beacon"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-beacon-partial",
            ),
            _FakeHandle(),
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Bravo"],
                state="failed",
                provider_id="test-provider",
                detail="offline",
            ),
            _FakeHandle(),
        )
    )

    # Entry #2 is then sent to Triage on the same v1 base.
    append(mark.thread.id, "Actually rewrite the summary", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triage", label="Triage")

    author_file = doc.with_name("beacon_partial.html")
    author_file.write_text("<p>Beacon delayed return</p>")
    author_bare = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "Done with #1",
        "--review-file",
        str(author_file),
        "--base-version",
        "1",
    )
    assert author_bare.returncode != 0
    mid = call("open", path=str(doc))
    assert len(mid.versions) == 1
    assert mid.marks[0].addressed_version is None

    # Beacon also cannot hijack #2 even with --for-entry 2.
    author_hijack = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "Claiming #2",
        "--review-file",
        str(author_file),
        "--base-version",
        "1",
        "--for-entry",
        "2",
    )
    assert author_hijack.returncode != 0
    assert len(call("open", path=str(doc)).versions) == 1

    # Triage can still cleanly answer #2 on v1.
    lead_file = doc.with_name("triage_partial.html")
    lead_file.write_text("<p>Triage summary rewrite</p>")
    lead_ok = cli(
        store["home"],
        "--who",
        "Triage",
        "reply",
        mark.thread.ref,
        "Rewrote the summary",
        "--review-file",
        str(lead_file),
        "--base-version",
        "1",
    )
    assert lead_ok.returncode == 0, lead_ok.stderr
    done = call("open", path=str(doc))
    assert done.versions[-1].number == 2 and done.versions[-1].author == "Triage"
    assert done.marks[0].addressed_version == 2


def test_partially_sent_latest_mark_cannot_commit_return(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentEntryAdmitArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_beacon")
    link(owner.id, "a_bravo")
    doc = store["tmp"] / "partial_latest.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]

    rid_author = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_beacon")),
            _FakeHandle(),
        )
    ).id
    rid_peer = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_bravo")),
            _FakeHandle(),
        )
    ).id
    admitted = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=mark.entries[0].id,
                recipients=[
                    {"thread_recipient_id": rid_author, "label": "Beacon"},
                    {"thread_recipient_id": rid_peer, "label": "Bravo"},
                ],
            ),
            _FakeHandle(),
        )
    )
    by_label = {r.label: r.snapshot_id for r in admitted.recipients}
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Beacon"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-beacon-latest",
            ),
            _FakeHandle(),
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Bravo"],
                state="failed",
                provider_id="test-provider",
                detail="offline",
            ),
            _FakeHandle(),
        )
    )

    state = call("open", path=str(doc))
    assert not state.marks[0].sent

    revised = doc.with_name("partial_latest_v2.html")
    revised.write_text("<p>New</p>")
    refused = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "Premature return",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert refused.returncode != 0
    after_refusal = call("open", path=str(doc))
    assert len(after_refusal.versions) == 1
    assert after_refusal.marks[0].addressed_version is None
    assert len(after_refusal.marks[0].entries) == 1

    # Once the remaining recipient is also accepted_by_bus (sent=True), the return succeeds.
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Bravo"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-bravo-latest",
            ),
            _FakeHandle(),
        )
    )
    assert call("open", path=str(doc)).marks[0].sent
    ok = cli(
        store["home"],
        "--who",
        "Beacon",
        "reply",
        mark.thread.ref,
        "Completed return",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert ok.returncode == 0, ok.stderr
    done = call("open", path=str(doc))
    assert done.versions[-1].number == 2
    assert done.marks[0].addressed_version == 2
