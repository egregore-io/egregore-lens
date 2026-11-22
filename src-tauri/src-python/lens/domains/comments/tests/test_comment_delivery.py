"""Send-side wire verbs (C39 delivery slice): ``comments.entry_admit`` admits a
saved comment for one explicit recipient under the host's own authority and
returns the exact message to send; ``comments.receipt_record`` records the
provider's returned evidence. Nothing here sends anything.
"""
from __future__ import annotations

import asyncio
import base64
import os
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    append,
    db_rows,
    identity,
    link,
    open_thread,
    project,
    read_token,
    run,
    store,
    task,
    thread_recipients,
)


def _credential(request_id: str) -> str:
    """The private credential file of a capability (the helper reads it; the
    admission result never names it)."""
    from lens.domains.comments.capabilities import credentials_folder

    return str(credentials_folder() / request_id)


def _setup(title: str = "Fix the login redirect") -> dict[str, Any]:
    proj = project("Nexus")
    link(proj.id, "a_trisha")
    work = task(proj.id, title=title)
    thread = open_thread(work.id, [identity(proj.id, "a_trisha")])
    entry = append(thread.id, "Can you check the query string?", kind="note")
    (recipient,) = thread_recipients(thread.id)
    return {"project": proj, "task": work, "thread": thread, "entry": entry, "recipient": recipient}


def _admit_args(s: dict[str, Any], label: str = "trisha") -> Any:
    from lens.schemas import CommentEntryAdmitArgs

    return CommentEntryAdmitArgs(
        entry_id=s["entry"].id,
        recipients=[{"thread_recipient_id": s["recipient"].id, "label": label}],
    )


async def _with_door(store: dict[str, Any], body: Any) -> Any:
    from lens.domains.comments import reply_ingress
    from lens.domains.comments.delivery import comment_entry_admit_impl

    await reply_ingress.start_reply_ingress(_FakeHandle())
    try:
        return await comment_entry_admit_impl(body, _FakeHandle())
    finally:
        await reply_ingress.stop_reply_ingress()


def test_admit_refuses_before_minting_when_the_reply_door_is_not_running(store):
    from lens.domains.comments.delivery import comment_entry_admit_impl

    s = _setup()
    with pytest.raises(RuntimeError, match="reply door is not running"):
        run(comment_entry_admit_impl(_admit_args(s), _FakeHandle()))
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert not (store["home"] / "comment-reply" / "credentials").exists() or not any(
        (store["home"] / "comment-reply" / "credentials").iterdir()
    )


def test_admit_uses_the_host_authority_and_returns_the_exact_message(store):
    s = _setup()
    result = asyncio.run(_with_door(store, _admit_args(s)))

    assert result.entry_id == s["entry"].id
    assert result.entry_ref == "TH-1#1"
    assert result.replayed is False
    (recipient,) = result.recipients
    assert recipient.label == "trisha"
    assert recipient.recipient.target_id == "a_trisha"
    assert recipient.capability_state == "issued"
    assert recipient.credential == "present"
    assert recipient.delivery_state is None

    (admission,) = db_rows(store["db"], "comment_entry_admissions")
    assert "host_local_user" in admission

    message = recipient.message
    lines = message.splitlines()
    assert lines[0] == "[lens] Comment on T-1 · Fix the login redirect · project Nexus"
    assert lines[1] == "TH-1#1 from User:"
    assert lines[2] == "Can you check the query string?"
    assert "Reply in this thread (one reply, within 24 hours, while Lens is open):" in lines
    command = next(line for line in lines if "lens_reply.py" in line)
    assert command.endswith(f"{recipient.request_id} <<'LENS_REPLY'")
    assert " -I " in command and "--home" in command and str(store["home"]) in command
    assert lines[-2:] == ["<your reply>", "LENS_REPLY"]
    # The message carries the public request id only, never the secret.
    secret = read_token(_credential(recipient.request_id))
    encoded = base64.urlsafe_b64encode(secret).decode().rstrip("=")
    assert encoded not in message and secret.hex() not in message
    assert "credentials" not in message


def test_an_identical_admit_replays_with_the_latest_receipt_and_never_remints(store):
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    s = _setup()
    first = asyncio.run(_with_door(store, _admit_args(s)))
    snapshot = first.recipients[0].snapshot_id
    run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot, state="accepted_by_bus", provider_id="nexus", message_id="m_1",
    ), _FakeHandle()))
    again = asyncio.run(_with_door(store, _admit_args(s)))

    assert again.replayed is True
    assert again.recipients[0].request_id == first.recipients[0].request_id
    assert again.recipients[0].delivery_state == "accepted_by_bus"
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == 1
    with pytest.raises(Exception, match="frozen"):
        asyncio.run(_with_door(store, _admit_args(s, label="someone else")))


def test_admit_refuses_a_recipient_that_is_not_a_runtime_link_and_mints_nothing(store):
    proj = project("Nexus")
    work = task(proj.id)
    thread = open_thread(work.id, [identity(proj.id, "a_unlinked")])
    entry = append(thread.id, "Hello", kind="note")
    (recipient,) = thread_recipients(thread.id)
    from lens.schemas import CommentEntryAdmitArgs

    body = CommentEntryAdmitArgs(
        entry_id=entry.id, recipients=[{"thread_recipient_id": recipient.id, "label": "ghost"}]
    )
    with pytest.raises(RuntimeError, match="does not match a runtime link"):
        asyncio.run(_with_door(store, body))
    assert db_rows(store["db"], "comment_reply_capabilities") == []


def test_admit_takes_one_to_thirty_two_recipients_and_no_caller_authority(store):
    from pydantic import ValidationError

    from lens.schemas import CommentEntryAdmitArgs

    s = _setup()
    with pytest.raises(ValidationError):
        CommentEntryAdmitArgs(entry_id=s["entry"].id, recipients=[])
    with pytest.raises(ValidationError):
        CommentEntryAdmitArgs(
            entry_id=s["entry"].id,
            recipients=[{"thread_recipient_id": s["recipient"].id, "label": "x"}],
            authority={"kind": "host_local_user"},
        )


def test_reply_ready_is_true_only_while_the_reply_key_can_be_used(store, monkeypatch):
    """The renderer sends only a ready message: an issued, unexpired
    capability whose private credential file is present. A replay after the
    link was removed (revoked) or after expiry reports it not ready, so the
    same frozen message is never sent with a key that cannot answer."""
    from lens.domains.comments import capabilities
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    s = _setup()
    first = asyncio.run(_with_door(store, _admit_args(s))).recipients[0]
    assert first.reply_ready is True

    real_now = capabilities._now_ms
    monkeypatch.setattr(capabilities, "_now_ms", lambda: first.expires_at_ms)
    expired = asyncio.run(_with_door(store, _admit_args(s)))
    assert expired.replayed is True
    (expired,) = expired.recipients
    assert expired.reply_ready is False and expired.capability_state == "issued"
    monkeypatch.setattr(capabilities, "_now_ms", real_now)

    import sqlite3

    conn = sqlite3.connect(store["db"])
    try:
        (link_id,) = conn.execute("SELECT id FROM project_runtime_links").fetchone()
    finally:
        conn.close()
    run(remove_project_runtime_link_impl(
        RemoveProjectRuntimeLinkArgs(project_id=s["project"].id, link_id=link_id), _FakeHandle()
    ))
    revoked = asyncio.run(_with_door(store, _admit_args(s))).recipients[0]
    assert revoked.capability_state == "revoked"
    assert revoked.reply_ready is False
    assert revoked.request_id == first.request_id


def test_a_comment_on_a_non_task_subject_names_its_thread(store):
    from lens.domains.comments.delivery import compose_message

    message = compose_message(
        task_ref="TH-4", task_title="", project_name="", entry_ref="TH-4#1",
        author="User", body="Look here", request_id="0" * 32,
    )
    assert message.splitlines()[0] == "[lens] Comment on TH-4"


def test_receipt_record_appends_evidence_once_per_distinct_state(store):
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    s = _setup()
    admitted = asyncio.run(_with_door(store, _admit_args(s)))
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
