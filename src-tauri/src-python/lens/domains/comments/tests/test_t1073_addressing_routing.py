"""T-1073 (absorbs T-1055) backend tests:
- projects.relink_project_runtime_link heals runtime links, file owners, and open thread recipients in place
- comments.entry_reset_delivery clears failed/stuck entries while protecting accepted and unconfirmed sends
- comments.entry_admit direct_recipients routes @mentions without a project link (including projectless tasks)
  and file_thread_reply accepts gateway replies from direct recipients
- _file_owner_admission heals standalone local file_owners on relaunch within the same scope
"""
from __future__ import annotations

from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import _FakeHandle, run, store  # noqa: F401


def _seed_project_and_task(
    store: dict[str, Any],  # noqa: F811
    *,
    with_project: bool = True,
) -> tuple[str | None, str, str | None]:
    import time

    from lens.domains.projects.action_items import action_item_create_impl
    from lens.domains.projects.crud import add_project_runtime_link_impl, create_project_impl
    from lens.schemas import (
        ActionItem,
        ActionItemCreateArgs,
        AddProjectRuntimeLinkArgs,
        CreateProjectArgs,
    )

    handle = _FakeHandle()
    project_id: str | None = None
    link_id: str | None = None
    if with_project:
        proj = run(create_project_impl(CreateProjectArgs(name="Nexus"), handle))
        project_id = proj.id
        detail = run(
            add_project_runtime_link_impl(
                AddProjectRuntimeLinkArgs(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_neon_old",
                    role="core-builder",
                    metadata={"label": "neon"},
                ),
                handle,
            )
        )
        link_id = detail.runtime_links[0].id
    now = int(time.time() * 1000)
    item = run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=ActionItem(
                    id="",
                    title="Addressing test task",
                    egregoreProjectId=project_id or "",
                    createdAt=now,
                    updatedAt=now,
                ),
            ),
            handle,
        )
    )
    return project_id, item.id, link_id


def test_relink_project_runtime_link_heals_link_file_owner_and_open_thread(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.file_ownership import comment_file_owner_get_impl, comment_file_owner_set_impl
    from lens.domains.comments.threads import (
        comment_recipient_add_impl,
        comment_recipients_list_impl,
        comment_thread_open_impl,
    )
    from lens.domains.projects.crud import get_project_impl, relink_project_runtime_link_impl
    from lens.schemas import (
        CommentFileOwner,
        CommentFileOwnerGetArgs,
        CommentFileOwnerSetArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentRecipientsListArgs,
        CommentThreadOpenArgs,
        GetProjectArgs,
        RelinkProjectRuntimeLinkArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, link_id = _seed_project_and_task(store, with_project=True)
    assert project_id and link_id

    old_recipient = CommentRecipientIdentity(
        project_id=project_id,
        kind="nexus-agent",
        source="http://127.0.0.1:4100",
        target_id="a_neon_old",
    )
    file_path = str(store["home"] / "prior-art.md")
    run(
        comment_file_owner_set_impl(
            CommentFileOwnerSetArgs(
                path=file_path,
                owner=CommentFileOwner(kind="agent", id="neon", label="neon", recipient=old_recipient),
            ),
            handle,
        )
    )
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(thread_id=thread.id, recipient=old_recipient),
            handle,
        )
    )

    result = run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=link_id,
                expected_target_id="a_neon_old",
                new_target_id="a_neon_new",
            ),
            handle,
        )
    )
    assert result.updated is True
    assert result.link is not None
    assert result.link.id == link_id
    assert result.link.target_id == "a_neon_new"

    detail = run(get_project_impl(GetProjectArgs(project_id=project_id), handle))
    assert detail.runtime_links[0].id == link_id
    assert detail.runtime_links[0].target_id == "a_neon_new"

    owner_after = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=file_path), handle))
    assert owner_after.owner is not None
    assert owner_after.owner.recipient is not None
    assert owner_after.owner.recipient.target_id == "a_neon_new"

    recipients_after = run(
        comment_recipients_list_impl(CommentRecipientsListArgs(thread_id=thread.id), handle)
    )
    assert [r.recipient.target_id for r in recipients_after.recipients] == ["a_neon_new"]


def test_entry_reset_delivery_clears_failed_and_guards_accepted_and_unknown(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_entry_reset_delivery_impl,
        comment_receipt_record_impl,
    )
    from lens.domains.comments.threads import (
        comment_entries_list_impl,
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import (
        CommentEntriesListArgs,
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentEntryResetDeliveryArgs,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, _ = _seed_project_and_task(store, with_project=True)
    assert project_id
    rec = CommentRecipientIdentity(
        project_id=project_id,
        kind="nexus-agent",
        source="http://127.0.0.1:4100",
        target_id="a_neon_old",
    )
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    row = run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=thread.id, recipient=rec), handle))

    # 1. Failed entry clears cleanly.
    e_failed = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="stuck"), handle))
    admitted_f = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e_failed.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="neon")],
            ),
            handle,
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admitted_f.recipients[0].snapshot_id,
                state="failed",
                detail="Not on this Gateway",
            ),
            handle,
        )
    )
    cleared = run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=e_failed.id), handle))
    assert cleared.cleared is True
    listed = run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread.id), handle))
    assert next(e for e in listed.entries if e.id == e_failed.id).recipients == []

    # 2. Unknown entry refuses without allow_unknown=True, succeeds with allow_unknown=True.
    e_unknown = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="maybe"), handle))
    admitted_u = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e_unknown.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="neon")],
            ),
            handle,
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admitted_u.recipients[0].snapshot_id,
                state="unknown",
                detail="timeout",
            ),
            handle,
        )
    )
    with pytest.raises(RuntimeError, match="confirm clearing"):
        run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=e_unknown.id), handle))
    cleared_u = run(
        comment_entry_reset_delivery_impl(
            CommentEntryResetDeliveryArgs(entry_id=e_unknown.id, allow_unknown=True),
            handle,
        )
    )
    assert cleared_u.cleared is True

    # 3. Accepted entry ALWAYS refuses reset.
    e_sent = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="delivered"), handle))
    admitted_s = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e_sent.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="neon")],
            ),
            handle,
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admitted_s.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_ok",
            ),
            handle,
        )
    )
    with pytest.raises(RuntimeError, match="already sent"):
        run(
            comment_entry_reset_delivery_impl(
                CommentEntryResetDeliveryArgs(entry_id=e_sent.id, allow_unknown=True),
                handle,
            )
        )


def test_direct_recipients_admit_on_projectless_task_and_accept_reply(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_receipt_record_impl,
        file_thread_reply,
    )
    from lens.domains.comments.lens_thread import encode_message
    from lens.domains.comments.threads import (
        comment_entries_list_impl,
        comment_entry_append_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import (
        CommentDirectRecipient,
        CommentEntriesListArgs,
        CommentEntryAdmitArgs,
        CommentEntryAppendArgs,
        CommentFileOwnerEndpoint,
        CommentReceiptArgs,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    _, task_id, _ = _seed_project_and_task(store, with_project=False)
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    assert thread.project_id is None
    entry = run(
        comment_entry_append_impl(
            CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="@trisha why does this need me?"),
            handle,
        )
    )
    direct = CommentDirectRecipient(
        endpoint=CommentFileOwnerEndpoint(
            provider_id="lens.nexus",
            gateway_url="http://127.0.0.1:4100",
            agent_id="a_trisha_live",
            node=None,
        ),
        label="trisha",
    )
    admitted = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(entry_id=entry.id, direct_recipients=[direct]),
            handle,
        )
    )
    assert admitted.replayed is False
    assert len(admitted.recipients) == 1
    assert admitted.recipients[0].label == "trisha"
    assert admitted.recipients[0].recipient.kind == "direct-agent:lens.nexus"

    # Replaying identical direct admission succeeds without re-minting.
    replayed = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(entry_id=entry.id, direct_recipients=[direct]),
            handle,
        )
    )
    assert replayed.replayed is True
    assert replayed.recipients[0].snapshot_id == admitted.recipients[0].snapshot_id

    # Record accepted receipt and verify relay reply files cleanly.
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=admitted.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_direct_ok",
            ),
            handle,
        )
    )
    discussion = f"{thread.subject_ref}/{thread.ref}"
    reply_body = encode_message(discussion, "task", 1, "Needs your sign-off on scope")
    filed = run(
        file_thread_reply(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="a_trisha_live",
            message_id="m_reply_1",
            body=reply_body,
            app_handle=handle,
        )
    )
    assert filed is True
    entries = run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread.id), handle)).entries
    assert len(entries) == 2
    assert entries[-1].body == "Needs your sign-off on scope"


def test_first_mention_on_later_comment_carries_reply_command_then_stays_short(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """T-979: when an agent is first mentioned on comment #2 (seq=1), its delivery
    carries the thread's reply + history commands; already-notified recipients and
    subsequent comments to that agent stay short (omit reply).
    """
    import json

    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_receipt_record_impl,
    )
    from lens.domains.comments.threads import (
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_thread_open_impl,
    )
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import (
        AddProjectRuntimeLinkArgs,
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, _ = _seed_project_and_task(store)
    bob_link = run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                target_id="a_bob",
                metadata={"label": "Bob"},
            ),
            handle,
        )
    )
    assert bob_link is not None
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    neon_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_neon_old",
                ),
            ),
            handle,
        )
    )

    # Comment #1 (seq=0) goes to neon only -> carries reply + history.
    e1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Initial note"), handle))
    adm1 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=neon_row.id, label="neon")],
            ),
            handle,
        )
    )
    p1_neon = json.loads(adm1.recipients[0].message)["payload"]
    assert p1_neon["seq"] == 0
    assert "reply" in p1_neon and "reply " in p1_neon["reply"]
    assert "history" in p1_neon
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=adm1.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_1",
            ),
            handle,
        )
    )

    # Comment #2 (seq=1) mentions Bob for the first time alongside neon.
    bob_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_bob",
                ),
            ),
            handle,
        )
    )
    e2 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Looping in @Bob"), handle))
    adm2 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2.id,
                recipients=[
                    CommentEntryAdmitRecipient(thread_recipient_id=neon_row.id, label="neon"),
                    CommentEntryAdmitRecipient(thread_recipient_id=bob_row.id, label="Bob"),
                ],
            ),
            handle,
        )
    )
    by_label = {r.label: json.loads(r.message)["payload"] for r in adm2.recipients}
    # Neon already received comment #1 -> short envelope (no reply command).
    assert by_label["neon"]["seq"] == 1
    assert "reply" not in by_label["neon"]
    assert "history" in by_label["neon"]
    # Bob is first mentioned on comment #2 -> receives reply + history + id.
    assert by_label["Bob"]["seq"] == 1
    assert "reply" in by_label["Bob"] and f"reply {thread.subject_ref}/{thread.ref}" in by_label["Bob"]["reply"]
    assert "history" in by_label["Bob"]

    # Record accepted receipt for Bob on comment #2; comment #3 to Bob stays short.
    bob_snap2 = next(r for r in adm2.recipients if r.label == "Bob")
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=bob_snap2.snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_2_bob",
            ),
            handle,
        )
    )
    e3 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Follow-up"), handle))
    adm3 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e3.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=bob_row.id, label="Bob")],
            ),
            handle,
        )
    )
    p3_bob = json.loads(adm3.recipients[0].message)["payload"]
    assert p3_bob["seq"] == 2
    assert "reply" not in p3_bob
    assert "history" in p3_bob
