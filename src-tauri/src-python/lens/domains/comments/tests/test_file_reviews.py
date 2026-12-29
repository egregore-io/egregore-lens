"""Real review snapshots, atomic notes and agent-returned versions."""

import base64
import json
import sqlite3

import pytest

from lens.domains.comments.tests.test_comment_admission import store, _FakeHandle, run
from lens.domains.comments.tests.test_lens_thread import cli


def _send_request(entry_id, recipients):
    """The Send of a saved review note (``comments.entry_address``) to the agents of
    the given thread recipient rows, as the renderer resolves them at the click."""
    import lens.stores.scaffold_cache as sc_mod
    from lens.schemas import CommentEntryAddressArgs

    conn = sqlite3.connect(sc_mod.UI_CACHE_DB_PATH)
    try:
        resolved = []
        for item in recipients:
            row = conn.execute(
                "SELECT project_id, kind, source, target_id FROM comment_thread_recipients WHERE id = ?",
                (item["thread_recipient_id"],),
            ).fetchone()
            resolved.append({"recipient": dict(zip(("project_id", "kind", "source", "target_id"), row)),
                             "label": item["label"]})
    finally:
        conn.close()
    return CommentEntryAddressArgs(entry_id=entry_id, recipients=resolved)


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
        author={"id": "user", "label": "Operator"},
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
    kept = call("content", path=path, version=1)
    assert base64.b64decode(kept.data_url.split(",")[1]) == b"<p>Old</p>"
    assert kept.source_hash == call("open", path=path).versions[0].source_hash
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
    link(owner.id, "a_triager")
    doc = store["tmp"] / "brief.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triager", label="Triager")
    home = store["home"]
    history = cli(home, "history", mark.thread.ref)
    assert history.returncode == 0 and '"page":1' in history.stdout
    returned = doc.with_name("reviewed.html")
    returned.write_text("<p>New</p>")
    reply = cli(
        home,
        "--who",
        "Triager",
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
    assert state.versions[-1].number == 2 and state.versions[-1].author == "Triager"
    assert state.marks[0].addressed_version == 2
    assert state.marks[0].entries[-1].body == "Updated the paragraph."
    assert doc.read_text() == "<p>Old</p>"
    conflict = cli(
        home,
        "--who",
        "Triager",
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
    state = call("edit", path=path, version=1, edits=[edit], author={"id": "user", "label": "Operator"})
    assert state.versions[-1].texts == {"html:0.0": "New"} and doc.read_text() == "<p>Old</p>"
    exported = json.loads(doc.with_name(doc.name + ".review.json").read_text())
    assert exported["versions"][-1]["edits"][0]["after"] == "New"
    assert state.versions[0].hash != state.versions[-1].hash
    with pytest.raises((RuntimeError, ValueError), match="changed|stale"):
        call("edit", path=path, version=1, edits=[edit], author={"id": "user", "label": "Operator"})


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


def test_delivery_receipt_drives_working_and_a_failed_send_is_sent_again_on_the_same_row(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_auditor")
    doc = store["tmp"] / "delivery.html"
    doc.write_text("<p>Version one</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    recipient = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_auditor")),
            _FakeHandle(),
        )
    )
    request = _send_request(
        entry_id=mark.entries[0].id, recipients=[{"thread_recipient_id": recipient.id, "label": "Auditor"}]
    )
    result = run(comment_entry_address_impl(request, _FakeHandle()))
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
    # The note is still unsent; pressing Send again goes to the same agent's row (no Retry flow).
    again = run(comment_entry_address_impl(request, _FakeHandle()))
    assert again.recipients[0].snapshot_id == to.snapshot_id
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
    assert mark.sent and mark.working and mark.agent == "Auditor" and mark.addressed_version is None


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
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import (
        CommentRecipientAddArgs,
        CommentReceiptArgs,
        CommentThreadStateArgs,
    )

    owner = project("Review")
    link(owner.id, "a_auditor")
    doc = store["tmp"] / "repeat.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_auditor")),
            _FakeHandle(),
        )
    ).id
    request = _send_request(
        entry_id=mark.entries[0].id, recipients=[{"thread_recipient_id": rid, "label": "Auditor"}]
    )
    snap = run(comment_entry_address_impl(request, _FakeHandle())).recipients[0].snapshot_id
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

    args = {"path": str(doc), "thread_id": tid, "author": {"id": "user", "label": "Operator"}}
    new = run(dispatch("comments.review_send_entry", args, _FakeHandle()))
    assert new.body == mark.entries[0].body and new.id != mark.entries[0].id
    assert run(dispatch("comments.review_send_entry", args, _FakeHandle())).id == new.id


def test_reopened_unsent_first_request_remains_deliverable(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl, comment_thread_reopen_impl
    from lens.domains.comments.tests.test_comment_threads import _close
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import (
        CommentRecipientAddArgs,
        CommentReceiptArgs,
        CommentThreadStateArgs,
    )

    owner = project("Review")
    link(owner.id, "a_auditor")
    doc = store["tmp"] / "unused.html"
    doc.write_text("<p>Old</p>")
    m = note(doc, project_id=owner.id).marks[0]
    _close(m.thread.id)
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=m.thread.id), _FakeHandle()))
    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=m.thread.id, recipient=identity(owner.id, "a_auditor")),
            _FakeHandle(),
        )
    ).id
    admission = run(
        comment_entry_address_impl(
            _send_request(
                entry_id=m.entries[0].id, recipients=[{"thread_recipient_id": rid, "label": "Auditor"}]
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
    link(owner.id, "a_auditor")
    doc = store["tmp"] / "external.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_auditor", label="Auditor")
    doc.write_text("<p>Written independently</p>")
    assert call("open", path=str(doc)).versions[-1].number == 2
    result = cli(
        store["home"],
        "--who",
        "Auditor",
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


def _send_mark(mark, project_id, agent_id="a_triager", label="Triager", state="accepted_by_bus"):
    from lens.domains.comments.tests.test_comment_admission import identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentReceiptArgs

    rid = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(project_id, agent_id)),
            _FakeHandle(),
        )
    ).id
    snap = run(
        comment_entry_address_impl(
            _send_request(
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
    link(owner.id, "a_triager")
    doc = store["tmp"] / "pending.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    revised = doc.with_name("revised.html")
    revised.write_text("<p>New</p>")

    # Local unsent note cannot accept a version-bearing file return.
    unsent = cli(
        store["home"],
        "--who",
        "Triager",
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
        "Triager",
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
        "Triager",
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
        "Triager",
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
        "Triager",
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
    link(owner.id, "a_triager")
    doc = store["tmp"] / "superseded.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triager", label="Triager")
    append(mark.thread.id, "Also tighten the footer", kind="note")
    assert not call("open", path=str(doc)).marks[0].sent

    revised = doc.with_name("revised_superseded.html")
    revised.write_text("<p>New</p>")
    reply = cli(
        store["home"],
        "--who",
        "Triager",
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
    _send_mark(state.marks[0], owner.id, agent_id="a_triager", label="Triager")
    ok = cli(
        store["home"],
        "--who",
        "Triager",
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
    link(owner.id, "a_auditor")
    link(owner.id, "a_triager")
    doc = store["tmp"] / "handoff.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_auditor", label="Auditor")

    append(mark.thread.id, "Rewrite the conclusion instead", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triager", label="Triager")

    author_file = doc.with_name("auditor_v2.html")
    author_file.write_text("<p>Auditor old edit</p>")
    author_reply = cli(
        store["home"],
        "--who",
        "Auditor",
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

    lead_file = doc.with_name("triager_v2.html")
    lead_file.write_text("<p>Triager conclusion rewrite</p>")
    lead_reply = cli(
        store["home"],
        "--who",
        "Triager",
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
    assert done.versions[-1].number == 2 and done.versions[-1].author == "Triager"
    assert done.marks[0].addressed_version == 2


def test_ambiguous_same_recipient_outstanding_sends_require_entry_identity(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, append

    owner = project("Review")
    link(owner.id, "a_triager")
    doc = store["tmp"] / "same_agent.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triager", label="Triager")

    append(mark.thread.id, "Second instruction for Triager", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triager", label="Triager")

    first_file = doc.with_name("triager_first.html")
    first_file.write_text("<p>Only first</p>")
    ambiguous = cli(
        store["home"],
        "--who",
        "Triager",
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
        "Triager",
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

    second_file = doc.with_name("triager_second.html")
    second_file.write_text("<p>Includes second instruction</p>")
    targeted = cli(
        store["home"],
        "--who",
        "Triager",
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
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_auditor")
    link(owner.id, "a_builder")
    link(owner.id, "a_triager")
    doc = store["tmp"] / "partial_handoff.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]

    # Entry #1 is partially delivered: accepted_by_bus for Reader, failed for Reviewer.
    rid_author = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_auditor")),
            _FakeHandle(),
        )
    ).id
    rid_peer = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_builder")),
            _FakeHandle(),
        )
    ).id
    admitted = run(
        comment_entry_address_impl(
            _send_request(
                entry_id=mark.entries[0].id,
                recipients=[
                    {"thread_recipient_id": rid_author, "label": "Auditor"},
                    {"thread_recipient_id": rid_peer, "label": "Builder"},
                ],
            ),
            _FakeHandle(),
        )
    )
    by_label = {r.label: r.snapshot_id for r in admitted.recipients}
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Auditor"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-auditor-partial",
            ),
            _FakeHandle(),
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Builder"],
                state="failed",
                provider_id="test-provider",
                detail="offline",
            ),
            _FakeHandle(),
        )
    )

    # Entry #2 is then sent to Manager on the same revision 1 base.
    append(mark.thread.id, "Actually rewrite the summary", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triager", label="Triager")

    author_file = doc.with_name("auditor_partial.html")
    author_file.write_text("<p>Auditor delayed return</p>")
    author_bare = cli(
        store["home"],
        "--who",
        "Auditor",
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

    # Reader also cannot hijack #2 even with --for-entry 2.
    author_hijack = cli(
        store["home"],
        "--who",
        "Auditor",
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

    # Manager can still cleanly answer #2 on revision 1.
    lead_file = doc.with_name("triager_partial.html")
    lead_file.write_text("<p>Triager summary rewrite</p>")
    lead_ok = cli(
        store["home"],
        "--who",
        "Triager",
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
    assert done.versions[-1].number == 2 and done.versions[-1].author == "Triager"
    assert done.marks[0].addressed_version == 2


def test_partially_sent_latest_mark_cannot_commit_return(store):
    from lens.domains.comments.tests.test_comment_admission import project, link, identity
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.comments.delivery import comment_entry_address_impl, comment_receipt_record_impl
    from lens.schemas import CommentRecipientAddArgs, CommentReceiptArgs

    owner = project("Review")
    link(owner.id, "a_auditor")
    link(owner.id, "a_builder")
    doc = store["tmp"] / "partial_latest.html"
    doc.write_text("<p>Old</p>")
    mark = note(doc, project_id=owner.id).marks[0]

    rid_author = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_auditor")),
            _FakeHandle(),
        )
    ).id
    rid_peer = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=mark.thread.id, recipient=identity(owner.id, "a_builder")),
            _FakeHandle(),
        )
    ).id
    admitted = run(
        comment_entry_address_impl(
            _send_request(
                entry_id=mark.entries[0].id,
                recipients=[
                    {"thread_recipient_id": rid_author, "label": "Auditor"},
                    {"thread_recipient_id": rid_peer, "label": "Builder"},
                ],
            ),
            _FakeHandle(),
        )
    )
    by_label = {r.label: r.snapshot_id for r in admitted.recipients}
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Auditor"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-auditor-latest",
            ),
            _FakeHandle(),
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=by_label["Builder"],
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
        "Auditor",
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
                entry_recipient_id=by_label["Builder"],
                state="accepted_by_bus",
                provider_id="test-provider",
                message_id="m-builder-latest",
            ),
            _FakeHandle(),
        )
    )
    assert call("open", path=str(doc)).marks[0].sent
    ok = cli(
        store["home"],
        "--who",
        "Auditor",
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


def _dispatch(command: str, payload: dict):
    from lens.domains.comments.service import CommentsService
    from lens.runtime.command import dispatch

    CommentsService()
    return run(dispatch(command, payload, _FakeHandle()))


def test_legacy_review_versions_table_migrates_idempotently(store):
    from lens.stores import file_reviews

    doc = store["tmp"] / "legacy.pdf"
    doc.write_bytes(b"%PDF-1.4\n%legacy\n")
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS review_documents (
               path TEXT PRIMARY KEY, disk_hash TEXT NOT NULL, disk_stamp TEXT NOT NULL, sidecar_hash TEXT)"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS review_versions (
               path TEXT NOT NULL, number INTEGER NOT NULL, hash TEXT NOT NULL, blob TEXT NOT NULL,
               author TEXT NOT NULL, created_at REAL NOT NULL, edits TEXT NOT NULL,
               PRIMARY KEY(path,number))"""
        )
        conn.commit()

    opened = _dispatch("comments.review_open", {"path": str(doc)})
    assert len(opened.versions) == 1
    assert opened.versions[0].kind == "initial"
    assert opened.versions[0].merged_count == 1
    assert opened.versions[0].updated_at == opened.versions[0].created_at
    assert opened.suggestions == []

    with sqlite3.connect(store["db"]) as conn:
        file_reviews.ensure(conn)
        cols = {row[1] for row in conn.execute("PRAGMA table_info(review_versions)").fetchall()}
        assert {"kind", "summary", "merged_count", "updated_at"} <= cols


def test_record_save_quick_save_merging_and_milestones(store):
    import hashlib
    from lens.stores import file_reviews

    doc = store["tmp"] / "contract.pdf"
    doc.write_bytes(b"%PDF-1.4\n%v1\n")
    opened = _dispatch("comments.review_open", {"path": str(doc)})
    assert opened.versions[0].kind == "initial"

    # First manual edit creates revision 2 (does not merge into revision 1 'initial').
    doc.write_bytes(b"%PDF-1.4\n%v2a\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "First edit", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2]
    assert state.versions[-1].kind == "manual"
    assert state.versions[-1].merged_count == 1
    assert state.versions[-1].summary == "First edit"

    # Second rapid manual edit by same author merges in place into revision 2.
    doc.write_bytes(b"%PDF-1.4\n%v2b\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "Second quick edit", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2]
    assert state.versions[-1].merged_count == 2
    assert state.versions[-1].summary == "Second quick edit"
    assert state.versions[-1].source_hash == hashlib.sha256(b"%PDF-1.4\n%v2b\n").hexdigest()

    # Different author does NOT merge.
    doc.write_bytes(b"%PDF-1.4\n%v3\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "Coauthor", "summary": "Other author", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2, 3]

    # Expired merge_window_sec does NOT merge.
    doc.write_bytes(b"%PDF-1.4\n%v4\n")
    with sqlite3.connect(store["db"]) as conn:
        file_reviews.record_save(
            conn,
            store["home"],
            str(doc),
            author="Coauthor",
            summary="After window",
            kind="manual",
            merge_window_sec=10.0,
            now=state.versions[-1].created_at / 1000.0 + 30.0,
        )
        conn.commit()
    state = _dispatch("comments.review_open", {"path": str(doc)})
    assert [v.number for v in state.versions] == [1, 2, 3, 4]

    # A version referenced by a mark does NOT merge.
    note(doc, version=4, author={"id": "user", "label": "Operator"})
    doc.write_bytes(b"%PDF-1.4\n%v5\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "Coauthor", "summary": "After mark", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2, 3, 4, 5]

    # A version referenced as base_hash by a suggestion does NOT merge,
    # AND pending suggestions stay pending across manual saves,
    # AND subsequent saves on the new merge cleanly into revision 6.
    state = _dispatch(
        "comments.review_suggestion_create",
        {
            "path": str(doc),
            "author": "Auditor",
            "summary": "Fix heading",
            "kind": "text_replace",
            "page": 1,
            "rect": {"x": 0.1, "y": 0.2, "width": 0.5, "height": 0.05},
            "before_text": "Old",
            "after_text": "New",
        },
    )
    sug_id = state.suggestions[0].id
    assert state.suggestions[0].base_hash == state.versions[-1].source_hash

    doc.write_bytes(b"%PDF-1.4\n%v6a\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "Manual v6a", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2, 3, 4, 5, 6]
    assert state.suggestions[0].id == sug_id and state.suggestions[0].status == "pending"

    doc.write_bytes(b"%PDF-1.4\n%v6b\n")
    state = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "Manual v6b", "kind": "manual"},
    )
    assert [v.number for v in state.versions] == [1, 2, 3, 4, 5, 6]
    assert state.versions[-1].merged_count == 2
    assert state.suggestions[0].status == "pending"

    # Milestones (auto_before_send, ai_accepted, restore) NEVER merge into manual.
    for milestone in ("auto_before_send", "ai_accepted", "restore"):
        doc.write_bytes(f"%PDF-1.4\n%{milestone}\n".encode())
        state = _dispatch(
            "comments.review_record_save",
            {"path": str(doc), "author": "You", "summary": milestone, "kind": milestone},
        )
        assert state.versions[-1].kind == milestone
        assert state.versions[-1].merged_count == 1
    assert [v.number for v in state.versions] == [1, 2, 3, 4, 5, 6, 7, 8, 9]

    # Restore version reads historical revision 1 bytes cleanly.
    restored = _dispatch("comments.review_restore_version", {"path": str(doc), "version": 1})
    assert restored.version == 1
    assert restored.hash == state.versions[0].source_hash
    assert base64.b64decode(restored.data_url.split(",", 1)[1]) == b"%PDF-1.4\n%v1\n"


def test_suggestion_lifecycle_and_validation(store):
    doc = store["tmp"] / "memo.pdf"
    doc.write_bytes(b"%PDF-1.4\n%memo\n")
    state = _dispatch(
        "comments.review_suggestion_create",
        {
            "path": str(doc),
            "author": "Triager",
            "summary": "Highlight total",
            "kind": "highlight",
            "page": 2,
            "rect": {"x": 0.2, "y": 0.4, "width": 0.3, "height": 0.05},
            "anchor_key": "p2:total",
            "payload": {"color": "#fde047"},
        },
    )
    assert len(state.suggestions) == 1
    sug = state.suggestions[0]
    assert sug.id.startswith("SUG-") and sug.status == "pending"
    assert sug.page == 2 and sug.payload == {"color": "#fde047"}

    accepted = _dispatch(
        "comments.review_suggestion_set_status",
        {"path": str(doc), "suggestion_id": sug.id, "status": "accepted"},
    )
    assert accepted.suggestions[0].status == "accepted"

    reverted = _dispatch(
        "comments.review_suggestion_set_status",
        {"path": str(doc), "suggestion_id": sug.id, "status": "pending"},
    )
    assert reverted.suggestions[0].status == "pending"

    rejected = _dispatch(
        "comments.review_suggestion_set_status",
        {"path": str(doc), "suggestion_id": sug.id, "status": "rejected"},
    )
    assert rejected.suggestions[0].status == "rejected"

    with pytest.raises((ValueError, RuntimeError)):
        _dispatch(
            "comments.review_suggestion_create",
            {
                "path": str(doc),
                "author": "Triager",
                "kind": "text_replace",
                "page": 1,
                "rect": {"x": 0.8, "y": 0.8, "width": 0.5, "height": 0.1},
            },
        )
    with pytest.raises((ValueError, RuntimeError)):
        _dispatch(
            "comments.review_suggestion_set_status",
            {"path": str(doc), "suggestion_id": "SUG-missing", "status": "accepted"},
        )


def test_pdf_history_and_reply_suggestions_ingestion(store):
    from lens.domains.comments.tests.test_comment_admission import project, link

    owner = project("Review")
    link(owner.id, "a_auditor")
    doc = store["tmp"] / "brief.pdf"
    doc.write_bytes(b"%PDF-1.4\n%v1\n")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_auditor", label="Auditor")

    home = store["home"]
    history = cli(home, "history", mark.thread.ref)
    assert history.returncode == 0, history.stderr
    context = json.loads(history.stdout.splitlines()[0])
    assert "submit_suggestions" in context
    assert "--suggestions" in context["submit_suggestions"]
    assert "return_version" not in context
    assert context["suggestions_example"][0]["kind"] == "text_replace"

    inline_suggestions = json.dumps(
        [
            {
                "kind": "text_replace",
                "page": 1,
                "rect": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.06},
                "before": "Old text",
                "after": "New text",
                "summary": "Clarify opening sentence",
            }
        ]
    )
    reply1 = cli(
        home,
        "--who",
        "Auditor",
        "reply",
        mark.thread.ref,
        "Suggested an inline text edit.",
        "--suggestions",
        inline_suggestions,
    )
    assert reply1.returncode == 0, reply1.stderr
    state = call("open", path=str(doc))
    assert len(state.suggestions) == 1
    assert state.suggestions[0].thread_id == mark.thread.id
    assert state.suggestions[0].author == "Auditor"
    assert state.suggestions[0].base_hash == state.versions[0].source_hash
    assert state.suggestions[0].before_text == "Old text"
    assert state.suggestions[0].after_text == "New text"
    assert state.suggestions[0].status == "pending"
    assert state.marks[0].entries[-1].body == "Suggested an inline text edit."
    assert not state.marks[0].working

    # Also supports @file.json suggestions payload.
    sug_file = store["tmp"] / "suggestions.json"
    sug_file.write_text(
        json.dumps(
            {
                "kind": "note",
                "page": 1,
                "rect": {"x": 0.15, "y": 0.5, "width": 0.2, "height": 0.1},
                "summary": "Check figure 1",
            }
        )
    )
    reply2 = cli(
        home,
        "--who",
        "Auditor",
        "reply",
        mark.thread.ref,
        "Added a note suggestion.",
        "--suggestions",
        f"@{sug_file}",
    )
    assert reply2.returncode == 0, reply2.stderr
    state = call("open", path=str(doc))
    assert len(state.suggestions) == 2
    assert state.suggestions[1].kind == "note"

    # Malformed --suggestions fails before appending any reply entry.
    bad = cli(
        home,
        "--who",
        "Auditor",
        "reply",
        mark.thread.ref,
        "Bad suggestion",
        "--suggestions",
        "{not-json",
    )
    assert bad.returncode != 0
    assert len(call("open", path=str(doc)).marks[0].entries) == 3


def test_legacy_review_file_for_pdf_records_pending_pdf_patch_suggestion(store):
    import hashlib
    from lens.domains.comments.tests.test_comment_admission import project, link

    owner = project("Review")
    link(owner.id, "a_triager")
    doc = store["tmp"] / "legacy_return.pdf"
    doc.write_bytes(b"%PDF-1.4\n%base\n")
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_triager", label="Triager")

    revised = store["tmp"] / "revised.pdf"
    revised_bytes = b"%PDF-1.4\n%revised\n"
    revised.write_bytes(revised_bytes)
    reply = cli(
        store["home"],
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Returned revised PDF.",
        "--review-file",
        str(revised),
        "--base-version",
        "1",
    )
    assert reply.returncode == 0, reply.stderr
    state = call("open", path=str(doc))
    assert state.versions[-1].number == 2
    assert state.versions[-1].kind == "return"
    assert state.marks[0].addressed_version == 2
    assert len(state.suggestions) == 1
    patch = state.suggestions[0]
    assert patch.kind == "pdf_patch"
    assert patch.status == "pending"
    assert patch.thread_id == mark.thread.id
    assert patch.base_hash == state.versions[0].source_hash
    assert patch.payload["returnedVersion"] == 2
    assert patch.payload["replacementHash"] == hashlib.sha256(revised_bytes).hexdigest()


def test_record_save_receipt_atomic_acceptance_and_large_pdf(store):
    import hashlib

    doc = store["tmp"] / "receipt.pdf"
    first_bytes = b"%PDF-1.4\n%v1\n"
    doc.write_bytes(first_bytes)
    opened = _dispatch("comments.review_open", {"path": str(doc)})
    first_sha = opened.versions[0].source_hash

    s1 = _dispatch(
        "comments.review_suggestion_create",
        {
            "path": str(doc),
            "author": "Triager",
            "summary": "Accepted change",
            "kind": "text_replace",
            "page": 1,
            "before_text": "Old",
            "after_text": "New",
        },
    ).suggestions[-1].id
    s2 = _dispatch(
        "comments.review_suggestion_create",
        {
            "path": str(doc),
            "author": "Publisher",
            "summary": "Still pending",
            "kind": "note",
            "page": 1,
            "after_text": "Keep pending",
        },
    ).suggestions[-1].id

    # Mismatched expected_sha256 (foreign write raced on disk) MUST refuse without touching versions or suggestions.
    second_bytes = b"%PDF-1.4\n%v2-saved\n"
    doc.write_bytes(second_bytes)
    second_sha = hashlib.sha256(second_bytes).hexdigest()
    with pytest.raises((ValueError, RuntimeError), match="changed on disk"):
        _dispatch(
            "comments.review_record_save",
            {
                "path": str(doc),
                "author": "You",
                "summary": "Stale receipt",
                "kind": "ai_accepted",
                "expected_sha256": first_sha,
                "accepted_suggestion_ids": [s1],
            },
        )
    after_mismatch = _dispatch("comments.review_open", {"path": str(doc)})
    assert {s.id: s.status for s in after_mismatch.suggestions} == {s1: "pending", s2: "pending"}

    # Matching expected_sha256 commits revision 3 AND atomically marks ONLY s1 accepted while leaving s2 pending.
    doc.write_bytes(second_bytes)
    committed = _dispatch(
        "comments.review_record_save",
        {
            "path": str(doc),
            "author": "You",
            "summary": "Accepted @Triager",
            "kind": "ai_accepted",
            "expected_sha256": second_sha,
            "accepted_suggestion_ids": [s1],
        },
    )
    assert committed.versions[-1].source_hash == second_sha
    assert {s.id: s.status for s in committed.suggestions} == {s1: "accepted", s2: "pending"}

    # >16 MiB PDF (17 MiB, within C30's 50 MiB cap) records history cleanly via streaming hash/blob.
    large_bytes = b"%PDF-1.4\n" + (b"0" * (17 * 1024 * 1024)) + b"\n%%EOF\n"
    large_sha = hashlib.sha256(large_bytes).hexdigest()
    doc.write_bytes(large_bytes)
    large_saved = _dispatch(
        "comments.review_record_save",
        {
            "path": str(doc),
            "author": "You",
            "summary": "Large PDF save",
            "kind": "manual",
            "expected_sha256": large_sha,
        },
    )
    assert large_saved.versions[-1].source_hash == large_sha
    restored = _dispatch(
        "comments.review_restore_version",
        {"path": str(doc), "version": large_saved.versions[-1].number},
    )
    assert restored.hash == large_sha
    assert restored.data_url == ""
    assert restored.blob_path is not None
    assert restored.size_bytes == len(large_bytes)

    # Attempting to commit an already-rejected suggestion surfaces conflict_suggestion_ids.
    _dispatch(
        "comments.review_suggestion_set_status",
        {"path": str(doc), "suggestion_id": s2, "status": "rejected"},
    )
    doc.write_bytes(second_bytes)
    conflict_view = _dispatch(
        "comments.review_record_save",
        {
            "path": str(doc),
            "author": "You",
            "summary": "Conflict check",
            "kind": "ai_accepted",
            "expected_sha256": second_sha,
            "accepted_suggestion_ids": [s2],
        },
    )
    assert conflict_view.conflict_suggestion_ids == [s2]
    assert {s.id: s.status for s in conflict_view.suggestions} == {s1: "accepted", s2: "rejected"}


def test_restore_version_refuses_legacy_unbaked_edits(store):
    doc = store["tmp"] / "legacy_edits.pdf"
    doc.write_bytes(b"%PDF-1.4\n%v1\n")
    call("open", path=str(doc))
    edit = {
        "key": "pdf:0.0",
        "page": 1,
        "before": "Old",
        "after": "New",
        "anchor": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.1, "page": 1},
    }
    state = call("edit", path=str(doc), version=1, edits=[edit], author={"id": "user", "label": "Operator"})
    assert len(state.versions) == 2 and len(state.versions[1].edits) == 1

    with pytest.raises((ValueError, RuntimeError), match="unbaked text overlays"):
        _dispatch("comments.review_restore_version", {"path": str(doc), "version": 2})

    # Base unedited revision 1 remains restorable.
    restored = _dispatch("comments.review_restore_version", {"path": str(doc), "version": 1})
    assert restored.version == 1


def test_cli_suggestions_bind_base_version_and_for_entry(store):
    import hashlib
    from lens.domains.comments.tests.test_comment_admission import project, link, append

    owner = project("Review")
    link(owner.id, "a_auditor")
    link(owner.id, "a_triager")
    doc = store["tmp"] / "bound_suggestions.pdf"
    first_bytes = b"%PDF-1.4\n%v1\n"
    doc.write_bytes(first_bytes)
    first_sha = hashlib.sha256(first_bytes).hexdigest()
    mark = note(doc, project_id=owner.id).marks[0]
    _send_mark(mark, owner.id, agent_id="a_auditor", label="Auditor")

    # Entry 2 sent to Manager
    append(mark.thread.id, "Check v1 clause", kind="note")
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triager", label="Triager")

    # Disk advances to revision 2 while Manager prepares suggestions against revision 1
    second_bytes = b"%PDF-1.4\n%v2-newer\n"
    doc.write_bytes(second_bytes)
    _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "Newer v2", "kind": "manual"},
    )

    home = store["home"]
    history = json.loads(cli(home, "history", mark.thread.ref).stdout.splitlines()[0])
    assert "--base-version 1 --for-entry 2" in history["submit_suggestions"]

    payload = json.dumps(
        [
            {
                "kind": "text_replace",
                "page": 1,
                "rect": {"x": 0.1, "y": 0.2, "width": 0.5, "height": 0.05},
                "before": "v1 old",
                "after": "v1 new",
                "summary": "Fix v1",
            }
        ]
    )

    # Wrong recipient / superseded entry refuses cleanly
    wrong_entry = cli(
        home,
        "--who",
        "Auditor",
        "reply",
        mark.thread.ref,
        "Old reply",
        "--suggestions",
        payload,
        "--base-version",
        "1",
        "--for-entry",
        "1",
    )
    assert wrong_entry.returncode != 0

    # Out-of-range --base-version refuses cleanly
    bad_ver = cli(
        home,
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Bad version",
        "--suggestions",
        payload,
        "--base-version",
        "99",
        "--for-entry",
        "2",
    )
    assert bad_ver.returncode != 0

    # Wrong version for delivered revision 1 send (--base-version 2 --for-entry 2) refuses cleanly
    wrong_ver_for_entry = cli(
        home,
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Wrong version for entry 2",
        "--suggestions",
        payload,
        "--base-version",
        "2",
        "--for-entry",
        "2",
    )
    assert wrong_ver_for_entry.returncode != 0

    # Exact --base-version 1 --for-entry 2 stamps revision 1's exact blob (NOT revision 2's disk blob!)
    ok = cli(
        home,
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Suggestions on v1",
        "--suggestions",
        payload,
        "--base-version",
        "1",
        "--for-entry",
        "2",
    )
    assert ok.returncode == 0, ok.stderr
    final = call("open", path=str(doc))
    assert len(final.suggestions) == 1
    assert final.suggestions[0].base_hash == first_sha

    # Sending a follow-up entry on the revision 1 mark AFTER revision 2 exists freezes revision 2 on that sent entry.
    second_sha = hashlib.sha256(second_bytes).hexdigest()
    append(mark.thread.id, "Now check v2 update", kind="note")
    sent_second = _dispatch(
        "comments.review_send_entry",
        {"path": str(doc), "thread_id": mark.thread.id, "version": 2},
    )
    _send_mark(call("open", path=str(doc)).marks[0], owner.id, agent_id="a_triager", label="Triager")
    history_second = json.loads(cli(home, "history", mark.thread.ref).stdout.splitlines()[0])
    assert f"--base-version 2 --for-entry {sent_second.number}" in history_second["submit_suggestions"]

    # A rapid manual save while the agent is working must not rewrite revision 2.
    third_bytes = b"%PDF-1.4\n%v3-after-dispatch\n"
    doc.write_bytes(third_bytes)
    latest = _dispatch(
        "comments.review_record_save",
        {"path": str(doc), "author": "You", "summary": "Newer v3", "kind": "manual"},
    )
    assert latest.versions[-1].number == 3
    assert next(v for v in latest.versions if v.number == 2).source_hash == second_sha

    # CLI History surfaces the addressed revision 2 rendition directly even after revision 3 exists.
    from pathlib import Path
    import sqlite3
    from lens.stores import file_reviews as fr_store

    history_after_third = json.loads(cli(home, "history", mark.thread.ref).stdout.splitlines()[0])
    assert history_after_third["latest_rendition"]["version"] == 3
    assert history_after_third["addressed_rendition"]["version"] == 2
    assert history_after_third["addressed_rendition"]["source_hash"] == second_sha
    assert Path(history_after_third["addressed_rendition"]["file"]).read_bytes() == second_bytes

    # Already-bound entry refuses being overwritten with a different revision.
    with sqlite3.connect(store["db"]) as check_conn:
        with pytest.raises(ValueError, match="already bound to v2"):
            fr_store.record_send_version(check_conn, mark.thread.id, sent_second.number, 3)

    # Refuses claiming revision 1 on the bound to revision 2 entry, accepts revision 2 and stamps revision 2's exact blob.
    wrong_first = cli(
        home,
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Wrong v1",
        "--suggestions",
        payload,
        "--base-version",
        "1",
        "--for-entry",
        str(sent_second.number),
    )
    assert wrong_first.returncode != 0
    ok_second = cli(
        home,
        "--who",
        "Triager",
        "reply",
        mark.thread.ref,
        "Suggestions on v2",
        "--suggestions",
        payload,
        "--base-version",
        "2",
        "--for-entry",
        str(sent_second.number),
    )
    assert ok_second.returncode == 0, ok_second.stderr
    after_second = call("open", path=str(doc))
    assert len(after_second.suggestions) == 2
    assert after_second.suggestions[-1].base_hash == second_sha


def test_mockup_source_lookup_keeps_pinned_bytes_out_of_the_bridge(store, monkeypatch):
    import hashlib
    from lens.domains.comments import review

    path = store["tmp"] / "walkthrough.html"
    original = ("<p>Résumé — 進捗 🧭</p>" * 65000).encode()
    path.write_bytes(original)
    pinned = call("open", path=str(path)).versions[0]
    path.write_text("<p>Later revision</p>")
    latest = call("open", path=str(path)).versions[-1]
    assert latest.source_hash != pinned.source_hash
    monkeypatch.setattr(review.base64, "b64encode", lambda *_: pytest.fail("Unexpected HTML encoding"))
    ref = call("content", path=str(path), version=1, source_only=True)
    assert ref.source_hash == pinned.source_hash == hashlib.sha256(original).hexdigest()
    assert not ref.data_url and len(ref.model_dump_json()) < 128
    with pytest.raises(ValueError, match="Unknown file review version"):
        call("content", path=str(path), version=9, source_only=True)


def test_a_review_opens_where_path_and_open_file_report_different_fields(tmp_path, monkeypatch):
    """Windows gives the creation time by path and the time of the last change from the open file."""
    import os
    from types import SimpleNamespace

    from lens.stores import file_reviews

    real = file_reviews.os.fstat

    def fstat(fd):
        found = real(fd)
        fields = {name: getattr(found, name) for name in ("st_mode", "st_dev", "st_ino", "st_size", "st_mtime_ns")}
        return SimpleNamespace(**fields, st_ctime_ns=found.st_ctime_ns + 7)

    monkeypatch.setattr(file_reviews.os, "fstat", fstat)
    page = tmp_path / "page.html"
    page.write_text("<p>one</p>", encoding="utf-8")
    data, stamp = file_reviews.read_bytes(str(page))
    assert data == b"<p>one</p>"
    assert stamp == file_reviews.file_stamp(os.stat(page))
    assert file_reviews._hash_and_maybe_read(str(page))[1] == stamp


def test_review_record_save_persists_pdf_mark_rebinds_across_reopen(store):
    doc = store["tmp"] / "rebind.pdf"
    doc.write_bytes(b"%PDF-1.4\n%original\n")
    opened = call("open", path=str(doc))
    initial_version = opened.versions[-1].number

    m_deleted = call(
        "note",
        path=str(doc),
        version=initial_version,
        page=2,
        rect=[0.1, 0.2, 0.3, 0.1],
        body="Deleted page note",
    ).marks[-1]
    m_blank = call(
        "note",
        path=str(doc),
        version=initial_version,
        page=2,
        rect=[0.1, 0.2, 0.3, 0.1],
        key="pdf-page:blank-1",
        body="Blank page note",
    ).marks[-1]

    doc.write_bytes(b"%PDF-1.4\n%reordered-and-saved\n")
    saved = _dispatch(
        "comments.review_record_save",
        {
            "path": str(doc),
            "author": "You",
            "summary": "Reorder pages",
            "kind": "manual",
            "mark_rebinds": [
                {"thread_id": m_deleted.thread.id, "page": 2, "key": "pdf-page-removed"},
                {"thread_id": m_blank.thread.id, "page": 3, "key": None},
            ],
        },
    )
    by_id = {m.thread.id: (m.page, m.key) for m in saved.marks}
    assert by_id[m_deleted.thread.id] == (2, "pdf-page-removed")
    assert by_id[m_blank.thread.id] == (3, None)

    reopened = call("open", path=str(doc))
    reopened_by_id = {m.thread.id: (m.page, m.key) for m in reopened.marks}
    assert reopened_by_id[m_deleted.thread.id] == (2, "pdf-page-removed")
    assert reopened_by_id[m_blank.thread.id] == (3, None)

    # Also verify store-level record_save forwards mark_rebinds to record_save_with_conflicts.
    import sqlite3

    from lens.stores import file_reviews

    doc.write_bytes(b"%PDF-1.4\n%reordered-again\n")
    with sqlite3.connect(store["db"]) as conn:
        file_reviews.record_save(
            conn,
            store["home"],
            str(doc),
            author="You",
            summary="Move page again",
            kind="manual",
            mark_rebinds=[(m_blank.thread.id, 1, None)],
        )
        conn.commit()
    reopened_again = call("open", path=str(doc))
    reopened_again_by_id = {m.thread.id: (m.page, m.key) for m in reopened_again.marks}
    assert reopened_again_by_id[m_blank.thread.id] == (1, None)
