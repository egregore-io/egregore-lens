"""Send-side wire verbs: ``comments.entry_address`` records who a saved
comment is sent to and returns the exact message for each; ``comments.receipt_record``
records Nexus's returned evidence. Nothing here sends anything, and nothing is
admitted, frozen or replayed.
"""
from __future__ import annotations

import json
import os
import shlex
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    GATEWAY,
    _FakeHandle,
    append,
    db_rows,
    identity,
    link,
    open_thread,
    project,
    run,
    store,
    task,
    thread_recipients,
    use_data_home,
)


def _credential(request_id: str) -> str:
    """The private credential file of a capability (the helper reads it; the
    admission result never names it)."""
    from lens.domains.comments.capabilities import credentials_folder

    return str(credentials_folder() / request_id)


def _setup(title: str = "Fix the login redirect") -> dict[str, Any]:
    proj = project("Nexus")
    link(proj.id, "a_triager")
    work = task(proj.id, title=title)
    thread = open_thread(work.id, [identity(proj.id, "a_triager")])
    entry = append(thread.id, "Can you check the query string?", kind="note")
    (recipient,) = thread_recipients(thread.id)
    return {"project": proj, "task": work, "thread": thread, "entry": entry, "recipient": recipient}


def _send_args(s: dict[str, Any], label: str = "triager") -> Any:
    """The Send of ``s["entry"]`` to the thread's recipient, as the renderer resolves it."""
    from lens.schemas import CommentEntryAddressArgs

    r = s["recipient"].recipient
    return CommentEntryAddressArgs(
        entry_id=s["entry"].id,
        recipients=[{"recipient": r.model_dump(), "label": label}],
    )


def _send(body):
    from lens.domains.comments.delivery import comment_entry_address_impl

    return run(comment_entry_address_impl(body, _FakeHandle()))


def test_send_records_recipients_and_returns_exact_envelope(store, monkeypatch):
    monkeypatch.chdir(store["tmp"])
    home = Path("owner's Lens $profile")
    db = use_data_home(home, monkeypatch)
    command = ["lens-cmd", "--home", str(home.resolve()), "thread"]
    reply = shlex.join([*command, "reply", "T-1/TH-1"]) + ' "<your reply>"'
    history = shlex.join([*command, "history", "T-1/TH-1"])
    s = _setup()
    result = _send(_send_args(s))
    assert (result.entry_id, result.entry_ref) == (s["entry"].id, "TH-1#1")
    (recipient,) = result.recipients
    assert recipient.label == "triager" and recipient.recipient.target_id == "a_triager"
    assert recipient.delivery_state is None
    expected = {"type": "message-thread", "source": "action-board", "payload": {
        "id": "T-1/TH-1", "type": "task", "seq": 0, "content": "Can you check the query string?",
        "reply": reply, "history": history,
    }}
    assert recipient.message == json.dumps(expected, ensure_ascii=False, separators=(",", ":"))
    payload = json.loads(recipient.message)["payload"]
    assert payload["reply"] == reply
    assert "python3" not in payload["reply"] and "lens_thread.py" not in payload["reply"]
    assert "python3" not in payload["history"] and "lens_thread.py" not in payload["history"]
    assert shlex.split(payload["reply"]) == [*command, "reply", "T-1/TH-1", "<your reply>"]
    assert shlex.split(payload["history"]) == [*command, "history", "T-1/TH-1"]
    assert db_rows(db, "comment_entry_admissions") == []
    assert db_rows(db, "comment_reply_capabilities") == []
    assert not (home / "comment-reply" / "credentials").exists()

    s["entry"] = append(s["thread"].id, 'line 1\n"line 2" \\ ✓')
    # entry #1 was sent without an accepted receipt, so the
    # reply command stays present until the first actual accepted delivery.
    expected["payload"].update(seq=1, content=s["entry"].body)
    second = _send(_send_args(s))
    assert second.recipients[0].message == json.dumps(
        expected, ensure_ascii=False, separators=(",", ":"),
    )

    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=second.recipients[0].snapshot_id,
        state="accepted_by_bus", provider_id="nexus", message_id="m_first_accepted",
    ), _FakeHandle()))

    s["entry"] = append(s["thread"].id, "Follow-up after first accepted delivery")
    # once an accepted receipt exists for this recipient, later
    # messages stay minimal (history command only; it prints the reply command).
    expected["payload"].update(seq=2, content=s["entry"].body)
    del expected["payload"]["reply"]
    assert _send(_send_args(s)).recipients[0].message == json.dumps(
        expected, ensure_ascii=False, separators=(",", ":"),
    )


def test_a_repeat_send_reuses_the_row_with_its_latest_receipt_and_is_never_refused(store):
    """Replaces the identical-admit replay test: no replay, no freeze, no mint."""
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    s = _setup()
    first = _send(_send_args(s))
    snapshot = first.recipients[0].snapshot_id
    run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot, state="accepted_by_bus", provider_id="nexus", message_id="m_1",
    ), _FakeHandle()))
    again = _send(_send_args(s))

    assert again.recipients[0].snapshot_id == snapshot
    assert again.recipients[0].delivery_state == "accepted_by_bus"
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    relabelled = _send(_send_args(s, label="someone else"))
    assert relabelled.recipients[0].snapshot_id == snapshot, "a different label is the same agent's row"


def test_a_send_after_a_legacy_admission_reuses_its_row_and_keeps_its_credential(store):
    """Replaces the legacy-admission Retry test: the stored legacy row is the agent's row."""
    from lens.domains.comments.tests.test_comment_admission import admit

    s = _setup()
    legacy = admit(store["db"], s["entry"].id, [{"thread_recipient_id": s["recipient"].id, "label": "triager"}])
    (legacy_row,) = legacy.recipients
    credential = Path(_credential(legacy_row.request_id))
    before = credential.read_bytes()
    result = _send(_send_args(s))
    assert result.recipients[0].snapshot_id == legacy_row.snapshot_id
    assert json.loads(result.recipients[0].message)["payload"]["content"] == s["entry"].body
    assert credential.read_bytes() == before
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == 1


def test_a_send_to_a_recipient_that_is_not_a_runtime_link_is_recorded_without_one_and_mints_nothing(store):
    """Replaces the not-a-runtime-link refusal: the renderer's resolved identity is recorded as is."""
    proj = project("Nexus")
    work = task(proj.id)
    thread = open_thread(work.id, [identity(proj.id, "a_unlinked")])
    entry = append(thread.id, "Hello", kind="note")
    (recipient,) = thread_recipients(thread.id)
    (row,) = _send(_send_args({"entry": entry, "recipient": recipient}, label="ghost")).recipients
    assert (row.recipient.target_id, row.label) == ("a_unlinked", "ghost")
    import sqlite3

    conn = sqlite3.connect(store["db"])
    try:
        assert conn.execute("SELECT link_id FROM comment_entry_recipients").fetchall() == [(None,)]
    finally:
        conn.close()
    assert db_rows(store["db"], "comment_reply_capabilities") == []


def test_send_takes_one_to_thirty_two_recipients_and_no_caller_authority(store):
    from pydantic import ValidationError

    from lens.schemas import CommentEntryAddressArgs

    s = _setup()
    one = {"recipient": s["recipient"].recipient.model_dump(), "label": "x"}
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[])
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[one] * 33)
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[one], authority={"kind": "host_local_user"})


def test_receipt_record_appends_evidence_once_per_distinct_state(store):
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    s = _setup()
    admitted = _send(_send_args(s))
    snapshot = admitted.recipients[0].snapshot_id
    accepted = CommentReceiptArgs(
        entry_recipient_id=snapshot, state="accepted_by_bus", provider_id="nexus", message_id="m_9",
    )
    first = run(comment_receipt_record_impl(accepted, _FakeHandle()))
    events_after_first = [e for e in store["events"] if e[1].get("change") == "receipt"]
    repeat = run(comment_receipt_record_impl(accepted, _FakeHandle()))
    assert repeat.id == first.id
    assert [e for e in store["events"] if e[1].get("change") == "receipt"] == events_after_first
    with pytest.raises(RuntimeError, match="needs provider_id and message_id"):
        run(comment_receipt_record_impl(CommentReceiptArgs(
            entry_recipient_id=snapshot, state="accepted_by_bus",
        ), _FakeHandle()))
    failed = run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot, state="failed", detail="Nexus is not connected",
    ), _FakeHandle()))
    assert failed.state == "failed" and failed.detail == "Nexus is not connected"


def test_the_door_command_is_runnable_and_names_this_profile(store):
    from lens.domains.comments import reply_ingress

    assert reply_ingress.HELPER_PATH.is_file()
    assert reply_ingress.HELPER_PATH.name == "lens_reply.py"
    source = reply_ingress.HELPER_PATH.read_text()
    assert "import lens" not in source and "from lens" not in source, "the helper is stdlib only"
    assert reply_ingress.socket_path() == Path(os.path.abspath(store["home"])) / "comment-reply" / "reply.sock"


def _accepted(s):
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    (recipient,) = _send(_send_args(s)).recipients
    return run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=recipient.snapshot_id, state="accepted_by_bus",
        provider_id="lens.nexus", message_id="sent-" + s["entry"].id,
    ), _FakeHandle()))


def _receive(message_id, body, **overrides):
    from lens.domains.comments.delivery import file_thread_reply

    fields = dict(provider_id="lens.nexus", integration_id="agents", kind="nexus-agent", source=GATEWAY,
                  sender_id="a_triager", message_id=message_id, body=body)
    return run(file_thread_reply(**{**fields, **overrides}, app_handle=_FakeHandle()))


def _message(discussion="T-1/TH-1", **payload):
    return json.dumps({"type": "message-thread", "source": "action-board",
                       "payload": {"id": discussion, "type": "task", **payload}})


def _entries(thread):
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread.id), _FakeHandle())).entries


@pytest.mark.parametrize("header_only", [False, True], ids=["complete-json", "first-line-header"])
def test_replay_after_the_first_receipt_files_a_previously_unmatched_message_once(store, header_only):
    s = _setup()
    _send(_send_args(s))
    message_id = "m_replay-17"
    content = '  first line\n\t"second line"  \n'
    body = _message() + "\n" + content if header_only else _message(content=content)

    assert not _receive(message_id, body)
    assert [entry.id for entry in _entries(s["thread"])] == [s["entry"].id]
    _accepted(s)
    assert _receive(message_id, body)
    assert not _receive(message_id, body)

    _, reply = _entries(s["thread"])
    assert (reply.number, reply.body) == (2, content)
    assert (reply.relay.provider_id, reply.relay.message_id) == ("lens.nexus", message_id)
    assert reply.created_at > 0
    # B3: a ticket discussion's reply is queued once on the board lane.
    assert len([p for _, p in thread_changes(store["lane"]) if p.get("change") == "reply"]) == 1
    assert [p for _, p in store["events"] if p.get("change") == "reply"] == []


def test_reversed_replies_file_once_by_thread_with_local_sequence_and_gateway_evidence(store):
    first = _setup()
    other_thread = open_thread(first["task"].id, [identity(first["project"].id, "a_triager")])
    second = {**first, "thread": other_thread, "entry": append(other_thread.id),
              "recipient": thread_recipients(other_thread.id)[0]}
    for s in (first, second):
        receipt = _accepted(s)
        assert receipt.recorded_at > 0 and receipt.message_id == "sent-" + s["entry"].id

    bodies = [
        ("second", _message("T-1/TH-2", seq=90, content='Second\n"answer"')),
        ("ordinary", "Just saying hello"),
        ("first", _message() + "\nFirst\nanswer"),
    ]
    assert [_receive(key, body) for key, body in bodies] == [True, False, True]
    assert not any(_receive(key, body) for key, body in bodies)
    for s, key, expected in [(first, "first", "First\nanswer"), (second, "second", 'Second\n"answer"')]:
        original, reply = _entries(s["thread"])
        assert (original.number, reply.number, reply.body) == (1, 2, expected)
        assert (reply.source, reply.kind, reply.author.id, reply.author.label) == (
            "relay", "reply", "a_triager", "triager")
        assert reply.created_at > 0
        assert (reply.relay.provider_id, reply.relay.message_id) == ("lens.nexus", key)
    # B3: a ticket discussion's replies are queued on the board lane.
    assert len([p for _, p in thread_changes(store["lane"]) if p.get("change") == "reply"]) == 2
    assert [p for _, p in store["events"] if p.get("change") == "reply"] == []


def test_only_an_accepted_send_to_a_current_link_admits_its_enveloped_reply(store):
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    s = _setup()
    body = _message(content="Hello")
    _send(_send_args(s))
    assert not _receive("not-sent", body)
    _accepted(s)
    link(s["project"].id, "a_other")
    for overrides in [dict(sender_id="a_other"), dict(sender_id="triager"), dict(source="elsewhere"),
                      dict(provider_id="wrong"), dict(kind="wrong")]:
        assert not _receive("wrong", body, **overrides)
    for invalid in ["plain", "{bad", "prefix " + body, body + "\ntrailing text",
                    _message("T-9/TH-1", content="Unknown task"), _message("T-1/TH-9", content="Unknown thread"),
                    _message(content=["not a string"]), _message(type="other", content="Wrong subject")]:
        assert not _receive("invalid", invalid)
    link_id = next(row[0] for row in db_rows(store["db"], "project_runtime_links") if "a_triager" in row)
    run(remove_project_runtime_link_impl(
        RemoveProjectRuntimeLinkArgs(project_id=s["project"].id, link_id=link_id), _FakeHandle()))
    assert not _receive("unlinked", body)
    assert len(_entries(s["thread"])) == 1
    link(s["project"].id, "a_triager")
    assert _receive("relinked", body)


def test_owner_stamped_link_accepts_only_its_integration(store):
    from lens.domains.projects.crud import add_scoped_project_runtime_link_impl
    from lens.schemas import AddScopedProjectRuntimeLinkArgs

    proj = project("Nexus")
    agent = identity(proj.id, "a_triager")
    run(add_scoped_project_runtime_link_impl(AddScopedProjectRuntimeLinkArgs(
        **agent, owner={"provider_id": "lens.nexus", "integration_id": "agents"},
    ), _FakeHandle()))
    thread = open_thread(task(proj.id).id, [agent])
    _accepted({"entry": append(thread.id), "recipient": thread_recipients(thread.id)[0]})
    assert not _receive("same-message", _message(content="answer"), integration_id="another")
    assert _receive("same-message", _message(content="answer"))


def test_an_agent_reply_is_not_filed_on_a_discussion_its_done_ticket_closed(store):
    """Discussion lifecycle rule 2: a discussion closed with its ticket takes no new entry."""
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    s = _setup()
    _send(_send_args(s))
    _accepted(s)
    run(action_item_update_impl(ActionItemUpdateArgs(id=s["task"].id, patch={"status": "done"}), _FakeHandle()))
    assert not _receive("late", _message(content="Too late"))
    assert [entry.body for entry in _entries(s["thread"])] == [s["entry"].body]
