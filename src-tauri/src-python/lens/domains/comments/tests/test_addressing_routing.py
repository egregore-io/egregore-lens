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
                    target_id="a_nimbus_old",
                    role="core-builder",
                    metadata={"label": "nimbus"},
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
        target_id="a_nimbus_old",
    )
    file_path = str(store["home"] / "prior-art.md")
    run(
        comment_file_owner_set_impl(
            CommentFileOwnerSetArgs(
                path=file_path,
                owner=CommentFileOwner(kind="agent", id="nimbus", label="nimbus", recipient=old_recipient),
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
                expected_target_id="a_nimbus_old",
                new_target_id="a_nimbus_new",
            ),
            handle,
        )
    )
    assert result.updated is True
    assert result.link is not None
    assert result.link.id == link_id
    assert result.link.target_id == "a_nimbus_new"

    detail = run(get_project_impl(GetProjectArgs(project_id=project_id), handle))
    assert detail.runtime_links[0].id == link_id
    assert detail.runtime_links[0].target_id == "a_nimbus_new"

    owner_after = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=file_path), handle))
    assert owner_after.owner is not None
    assert owner_after.owner.recipient is not None
    assert owner_after.owner.recipient.target_id == "a_nimbus_new"

    recipients_after = run(
        comment_recipients_list_impl(CommentRecipientsListArgs(thread_id=thread.id), handle)
    )
    assert [r.recipient.target_id for r in recipients_after.recipients] == ["a_nimbus_new"]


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
        target_id="a_nimbus_old",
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
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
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
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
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
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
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
            CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="@triage why does this need me?"),
            handle,
        )
    )
    direct = CommentDirectRecipient(
        endpoint=CommentFileOwnerEndpoint(
            provider_id="lens.nexus",
            gateway_url="http://127.0.0.1:4100",
            agent_id="a_triage_live",
            node=None,
        ),
        label="triage",
    )
    admitted = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(entry_id=entry.id, direct_recipients=[direct]),
            handle,
        )
    )
    assert admitted.replayed is False
    assert len(admitted.recipients) == 1
    assert admitted.recipients[0].label == "triage"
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
            sender_id="a_triage_live",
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
    board_link = run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                target_id="a_bravo",
                metadata={"label": "Bravo"},
            ),
            handle,
        )
    )
    assert board_link is not None
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    discussion_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_old",
                ),
            ),
            handle,
        )
    )

    # Comment #1 (seq=0) goes to nimbus only -> carries reply + history.
    e1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Initial note"), handle))
    adm1 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    p1_primary = json.loads(adm1.recipients[0].message)["payload"]
    assert p1_primary["seq"] == 0
    assert "reply" in p1_primary and "reply " in p1_primary["reply"]
    assert "history" in p1_primary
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

    # Comment #2 (seq=1) mentions Bravo for the first time alongside nimbus.
    board_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_bravo",
                ),
            ),
            handle,
        )
    )
    e2 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Looping in @Bravo"), handle))
    adm2 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2.id,
                recipients=[
                    CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus"),
                    CommentEntryAdmitRecipient(thread_recipient_id=board_row.id, label="Bravo"),
                ],
            ),
            handle,
        )
    )
    by_label = {r.label: json.loads(r.message)["payload"] for r in adm2.recipients}
    # Nimbus already received comment #1 -> short envelope (no reply command).
    assert by_label["nimbus"]["seq"] == 1
    assert "reply" not in by_label["nimbus"]
    assert "history" in by_label["nimbus"]
    # Bravo is first mentioned on comment #2 -> receives reply + history + id.
    assert by_label["Bravo"]["seq"] == 1
    assert "reply" in by_label["Bravo"] and f"reply {thread.subject_ref}/{thread.ref}" in by_label["Bravo"]["reply"]
    assert "history" in by_label["Bravo"]

    # Record accepted receipt for Bravo on comment #2; comment #3 to Bravo stays short.
    secondary_snap = next(r for r in adm2.recipients if r.label == "Bravo")
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=secondary_snap.snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_2_bravo",
            ),
            handle,
        )
    )
    e3 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Follow-up"), handle))
    adm3 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e3.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=board_row.id, label="Bravo")],
            ),
            handle,
        )
    )
    p3_secondary = json.loads(adm3.recipients[0].message)["payload"]
    assert p3_secondary["seq"] == 2
    assert "reply" not in p3_secondary
    assert "history" in p3_secondary


def test_l2_reset_guards_unreceipted_accepted_history_and_multi_entry_batch(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_entry_reset_delivery_impl,
        comment_receipt_record_impl,
    )
    from lens.domains.comments.file_ownership import (
        comment_batch_prepare_impl,
        comment_batch_record_receipt_impl,
        comment_file_owner_set_impl,
        file_owner_identity,
    )
    from lens.domains.comments.threads import (
        comment_entries_list_impl,
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import (
        CommentDeliveryBatchMemberInput,
        CommentDeliveryBatchPrepareArgs,
        CommentDeliveryBatchReceiptArgs,
        CommentEntriesListArgs,
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentEntryResetDeliveryArgs,
        CommentFileOwner,
        CommentFileOwnerEndpoint,
        CommentFileOwnerSetArgs,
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
        target_id="a_nimbus_old",
    )
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    row = run(comment_recipient_add_impl(CommentRecipientAddArgs(thread_id=thread.id, recipient=rec), handle))

    # 1. Held/in-flight admission (NO receipt yet) refuses reset without allow_unknown=True.
    #    With allow_unknown=True, snapshot + claim are retained via comment_superseded_snapshots
    #    so a late accepted_by_bus receipt STILL records cleanly, surfaces, and blocks re-admission/reset.
    e_held = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="held send"), handle))
    adm_held = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e_held.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
            ),
            handle,
        )
    )
    held_snap = adm_held.recipients[0].snapshot_id
    with pytest.raises(RuntimeError, match="unsettled delivery"):
        run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=e_held.id), handle))

    cleared_held = run(
        comment_entry_reset_delivery_impl(
            CommentEntryResetDeliveryArgs(entry_id=e_held.id, allow_unknown=True),
            handle,
        )
    )
    assert cleared_held.cleared is True
    # Late provider confirmation for the superseded snapshot still records cleanly!
    late_receipt = run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=held_snap,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_late_held",
            ),
            handle,
        )
    )
    assert late_receipt.state == "accepted_by_bus"
    # Accepted superseded snapshot surfaces in entries list and blocks further reset or re-admission.
    listed = run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread.id), handle))
    e_held_view = next(e for e in listed.entries if e.id == e_held.id)
    assert any(r.id == held_snap and r.delivery and r.delivery.state == "accepted_by_bus" for r in e_held_view.recipients)
    with pytest.raises(RuntimeError, match="already sent"):
        run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=e_held.id, allow_unknown=True), handle))
    with pytest.raises(RuntimeError, match="already has an accepted delivery"):
        run(
            comment_entry_admit_impl(
                CommentEntryAdmitArgs(
                    entry_id=e_held.id,
                    recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
                ),
                handle,
            )
        )

    # 2. Accepted receipt followed by later failed/unknown receipt MUST still refuse reset unconditionally.
    e_acc_then_fail = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="accepted then failed"), handle))
    adm_af = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e_acc_then_fail.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=row.id, label="nimbus")],
            ),
            handle,
        )
    )
    af_snap = adm_af.recipients[0].snapshot_id
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=af_snap,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_acc_first",
            ),
            handle,
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=af_snap,
                state="failed",
                detail="stale retry failed after acceptance",
            ),
            handle,
        )
    )
    with pytest.raises(RuntimeError, match="already sent"):
        run(
            comment_entry_reset_delivery_impl(
                CommentEntryResetDeliveryArgs(entry_id=e_acc_then_fail.id, allow_unknown=True),
                handle,
            )
        )

    # 3. Pending multi-entry batch refuses single-member reset; accepted batch refuses reset.
    doc = store["tmp"] / "standalone-batch.md"
    doc.write_text("Line 1\nLine 2\n")
    owner = CommentFileOwnerEndpoint(
        provider_id="lens.nexus",
        gateway_url="http://127.0.0.1:4100",
        agent_id="a_file_nimbus",
        node=None,
    )
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(doc), owner=CommentFileOwner(kind="agent", id="nimbus", label="nimbus", direct=owner)), handle))
    from lens.domains.comments.tests.test_file_ownership import file_subject

    f_thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject=file_subject(doc, 1, 1, "Line 1", "paragraph")),
            handle,
        )
    )
    fe1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=f_thread.id, kind="note", body="note 1"), handle))
    fe2 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=f_thread.id, kind="note", body="note 2"), handle))
    a1 = run(comment_entry_admit_impl(CommentEntryAdmitArgs(entry_id=fe1.id, file_owner=owner, for_batch=True), handle))
    a2 = run(comment_entry_admit_impl(CommentEntryAdmitArgs(entry_id=fe2.id, file_owner=owner, for_batch=True), handle))
    owner_ident = file_owner_identity(owner)
    batch_recipient = CommentRecipientIdentity(
        project_id=owner_ident[0],
        kind=owner_ident[1],
        source=owner_ident[2],
        target_id=owner_ident[3],
    )
    batch = run(
        comment_batch_prepare_impl(
            CommentDeliveryBatchPrepareArgs(
                path=str(doc),
                recipient=batch_recipient,
                recipient_label="nimbus",
                message_body="batched comments 1+2",
                members=[
                    CommentDeliveryBatchMemberInput(
                        entry_recipient_id=a1.recipients[0].snapshot_id,
                        thread_id=f_thread.id,
                        entry_id=fe1.id,
                    ),
                    CommentDeliveryBatchMemberInput(
                        entry_recipient_id=a2.recipients[0].snapshot_id,
                        thread_id=f_thread.id,
                        entry_id=fe2.id,
                    ),
                ],
            ),
            handle,
        )
    )
    assert batch.batch.id
    with pytest.raises(RuntimeError, match="multi-comment file delivery batch"):
        run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=fe1.id, allow_unknown=True), handle))
    # Accepted batch also refuses reset unconditionally.
    run(
        comment_batch_record_receipt_impl(
            CommentDeliveryBatchReceiptArgs(
                batch_id=batch.batch.id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_batch_ok",
            ),
            handle,
        )
    )
    with pytest.raises(RuntimeError, match="already sent"):
        run(comment_entry_reset_delivery_impl(CommentEntryResetDeliveryArgs(entry_id=fe1.id, allow_unknown=True), handle))


def test_l3_file_owner_healing_enforces_expected_current_owner_cas(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.delivery import comment_entry_admit_impl
    from lens.domains.comments.file_ownership import comment_file_owner_get_impl, comment_file_owner_set_impl
    from lens.domains.comments.threads import comment_entry_append_impl, comment_thread_open_impl
    from lens.schemas import (
        CommentEntryAdmitArgs,
        CommentEntryAppendArgs,
        CommentFileOwner,
        CommentFileOwnerEndpoint,
        CommentFileOwnerGetArgs,
        CommentFileOwnerSetArgs,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    doc = store["tmp"] / "cas-owner.md"
    doc.write_text("Hello\n")
    primary_old = CommentFileOwnerEndpoint(
        provider_id="lens.nexus",
        gateway_url="http://127.0.0.1:4100",
        agent_id="a_nimbus_old",
        node=None,
    )
    discussion_new = CommentFileOwnerEndpoint(
        provider_id="lens.nexus",
        gateway_url="http://127.0.0.1:4100",
        agent_id="a_nimbus_new",
        node=None,
    )
    secondary_agent = CommentFileOwnerEndpoint(
        provider_id="lens.nexus",
        gateway_url="http://127.0.0.1:4100",
        agent_id="a_bravo",
        node=None,
    )
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(doc), owner=CommentFileOwner(kind="agent", id="nimbus", label="nimbus", direct=primary_old)), handle))
    from lens.domains.comments.tests.test_file_ownership import file_subject

    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject=file_subject(doc, 1, 1, "Hello", "paragraph")),
            handle,
        )
    )
    e1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="for nimbus"), handle))

    # Missing expected_file_owner refuses silent overwrite even on same Gateway.
    with pytest.raises(RuntimeError, match="assigned file owner changed"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(entry_id=e1.id, file_owner=discussion_new), handle))

    # Reassign owner to Bravo before held admission runs -> CAS refuses and leaves Bravo untouched!
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(doc), owner=CommentFileOwner(kind="agent", id="Bravo", label="Bravo", direct=secondary_agent)), handle))
    with pytest.raises(RuntimeError, match="assigned file owner changed"):
        run(
            comment_entry_admit_impl(
                CommentEntryAdmitArgs(
                    entry_id=e1.id,
                    file_owner=discussion_new,
                    expected_file_owner=primary_old,
                    expected_file_owner_label="nimbus",
                ),
                handle,
            )
        )
    stored_after_refusal = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(doc)), handle))
    assert stored_after_refusal.owner is not None
    assert stored_after_refusal.owner.direct == secondary_agent
    assert stored_after_refusal.owner.label == "Bravo"

    # Unchanged owner relaunch positive: restore nimbus_old and heal with matching CAS -> succeeds.
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(doc), owner=CommentFileOwner(kind="agent", id="nimbus", label="nimbus", direct=primary_old)), handle))
    healed = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1.id,
                file_owner=discussion_new,
                expected_file_owner=primary_old,
                expected_file_owner_label="nimbus",
            ),
            handle,
        )
    )
    assert len(healed.recipients) == 1
    stored_healed = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(doc)), handle))
    assert stored_healed.owner is not None
    assert stored_healed.owner.direct == discussion_new
    assert stored_healed.owner.label == "nimbus"


def test_l4_l5_single_recipient_retarget_preserves_other_recipients_and_enforces_cas(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_entry_retarget_recipient_impl,
        comment_receipt_record_impl,
    )
    from lens.domains.comments.threads import (
        comment_entries_list_impl,
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_recipients_list_impl,
        comment_thread_open_impl,
    )
    from lens.domains.projects.crud import add_project_runtime_link_impl, relink_project_runtime_link_impl
    from lens.schemas import (
        AddProjectRuntimeLinkArgs,
        CommentEntriesListArgs,
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentEntryRetargetRecipientArgs,
        CommentExpectedMembership,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentRecipientsListArgs,
        CommentThreadOpenArgs,
        RelinkProjectRuntimeLinkArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, neon_link_id = _seed_project_and_task(store, with_project=True)
    assert project_id and neon_link_id
    run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                target_id="a_bravo",
                role="peer",
                metadata={"label": "Bravo"},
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
    discussion_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_old",
                ),
            ),
            handle,
        )
    )
    board_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_bravo",
                ),
            ),
            handle,
        )
    )
    entry = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="A+B failed"), handle))
    adm = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=entry.id,
                recipients=[
                    CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus"),
                    CommentEntryAdmitRecipient(thread_recipient_id=board_row.id, label="Bravo"),
                ],
            ),
            handle,
        )
    )
    discussion_snap = next(r for r in adm.recipients if r.label == "nimbus")
    board_snap = next(r for r in adm.recipients if r.label == "Bravo")
    for snap in (discussion_snap, board_snap):
        run(
            comment_receipt_record_impl(
                CommentReceiptArgs(entry_recipient_id=snap.snapshot_id, state="failed", detail="offline"),
                handle,
            )
        )

    # Relink ONLY nimbus to a_nimbus_new; Bravo remains failed.
    run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=neon_link_id,
                expected_target_id="a_nimbus_old",
                new_target_id="a_nimbus_new",
            ),
            handle,
        )
    )
    active_rows = run(comment_recipients_list_impl(CommentRecipientsListArgs(thread_id=thread.id), handle)).recipients
    new_discussion_row = next(r for r in active_rows if r.recipient.target_id == "a_nimbus_new")

    # Stale expected_membership CAS refuses before mutating.
    with pytest.raises(RuntimeError):
        run(
            comment_entry_retarget_recipient_impl(
                CommentEntryRetargetRecipientArgs(
                    entry_id=entry.id,
                    snapshot_id=discussion_snap.snapshot_id,
                    recipient=CommentEntryAdmitRecipient(thread_recipient_id=new_discussion_row.id, label="nimbus"),
                    expected_membership=CommentExpectedMembership(active=[discussion_row.id, board_row.id]),
                ),
                handle,
            )
        )

    # Matching CAS retargets ONLY nimbus while preserving Bravo's exact snapshot + failed receipt.
    retargeted = run(
        comment_entry_retarget_recipient_impl(
            CommentEntryRetargetRecipientArgs(
                entry_id=entry.id,
                snapshot_id=discussion_snap.snapshot_id,
                recipient=CommentEntryAdmitRecipient(thread_recipient_id=new_discussion_row.id, label="nimbus"),
                expected_membership=CommentExpectedMembership(active=[new_discussion_row.id, board_row.id]),
            ),
            handle,
        )
    )
    assert retargeted.recipient.recipient.target_id == "a_nimbus_new"
    assert retargeted.recipient.snapshot_id != discussion_snap.snapshot_id
    listed = run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread.id), handle))
    snaps_after = next(e for e in listed.entries if e.id == entry.id).recipients
    board_after = next(s for s in snaps_after if s.id == board_snap.snapshot_id)
    assert board_after.delivery is not None and board_after.delivery.state == "failed"

    # Full-audience replay matches the updated admission digest cleanly.
    replayed = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=entry.id,
                recipients=[
                    CommentEntryAdmitRecipient(thread_recipient_id=new_discussion_row.id, label="nimbus"),
                    CommentEntryAdmitRecipient(thread_recipient_id=board_row.id, label="Bravo"),
                ],
            ),
            handle,
        )
    )
    assert replayed.replayed is True
    assert {r.snapshot_id for r in replayed.recipients} == {retargeted.recipient.snapshot_id, board_snap.snapshot_id}


def test_l6_non_standalone_replay_freezes_envelope_bytes(store: dict[str, Any]) -> None:  # noqa: F811
    import json

    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.domains.comments.threads import (
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import (
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, _ = _seed_project_and_task(store, with_project=True)
    assert project_id
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    discussion_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_old",
                ),
            ),
            handle,
        )
    )
    e1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 1"), handle))
    e2 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 2"), handle))
    # Admit entry #2 while entry #1 has NO accepted receipt yet -> includes reply command.
    adm2_initial = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    assert "reply" in json.loads(adm2_initial.recipients[0].message)["payload"]

    # Now entry #1 becomes accepted BEFORE entry #2 is replayed.
    adm1 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    run(
        comment_receipt_record_impl(
            CommentReceiptArgs(
                entry_recipient_id=adm1.recipients[0].snapshot_id,
                state="accepted_by_bus",
                provider_id="lens.nexus",
                message_id="m_e1_acc",
            ),
            handle,
        )
    )

    # Replaying entry #2 MUST return the exact frozen snapshot_id and byte-identical message!
    adm2_replay = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    assert adm2_replay.replayed is True
    assert adm2_replay.recipients[0].snapshot_id == adm2_initial.recipients[0].snapshot_id
    assert adm2_replay.recipients[0].message == adm2_initial.recipients[0].message


def test_l7_relink_updates_designated_project_manager_and_refuses_stale_revision(store: dict[str, Any]) -> None:  # noqa: F811
    from lens.domains.projects.crud import add_project_runtime_link_impl, relink_project_runtime_link_impl
    from lens.domains.projects.project_manager import project_manager_get_impl, project_manager_set_impl
    from lens.schemas import (
        AddProjectRuntimeLinkArgs,
        ProjectManagerCandidate,
        ProjectManagerEvidence,
        ProjectManagerExpected,
        ProjectManagerGetArgs,
        ProjectManagerSelectArgs,
        RelinkProjectRuntimeLinkArgs,
    )

    handle = _FakeHandle()
    project_id, _, neon_link_id = _seed_project_and_task(store, with_project=True)
    assert project_id and neon_link_id
    secondary_detail = run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                target_id="a_bravo_old",
                role="peer",
                metadata={"label": "Bravo"},
            ),
            handle,
        )
    )
    secondary_link_id = next(link.id for link in secondary_detail.runtime_links if link.target_id == "a_bravo_old")
    pm_before = run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), handle))
    set_res = run(
        project_manager_set_impl(
            ProjectManagerSelectArgs(
                project_id=project_id,
                expected=ProjectManagerExpected(
                    designation_revision=pm_before.revision,
                    link_set=pm_before.link_set,
                    eligible_kinds=["nexus-agent"],
                ),
                candidate=ProjectManagerCandidate(
                    link_row_id=neon_link_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_old",
                    evidence=ProjectManagerEvidence(
                        observed_at=1_700_000_000_000,
                        source="http://127.0.0.1:4100",
                    ),
                ),
            ),
            handle,
        )
    )
    assert set_res.state.status == "set"
    pm_rev = set_res.state.revision

    # Stale expected_manager_revision refuses relink and leaves both link and manager unchanged.
    stale = run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=neon_link_id,
                expected_target_id="a_nimbus_old",
                new_target_id="a_nimbus_new",
                expected_manager_revision=pm_rev - 1,
            ),
            handle,
        )
    )
    assert stale.updated is False

    # Relinking the designated manager updates project_manager.link_target_id + revision atomically.
    relinked = run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=neon_link_id,
                expected_target_id="a_nimbus_old",
                new_target_id="a_nimbus_new",
                expected_manager_revision=pm_rev,
            ),
            handle,
        )
    )
    assert relinked.updated is True
    pm_after = run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), handle))
    assert pm_after.status == "set"
    assert pm_after.link is not None
    assert pm_after.link.link_row_id == neon_link_id
    assert pm_after.link.target_id == "a_nimbus_new"
    assert pm_after.revision == pm_rev + 1

    # Relinking a non-manager link (Bravo) never overwrites or promotes over the designated manager.
    secondary_relinked = run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=secondary_link_id,
                expected_target_id="a_bravo_old",
                new_target_id="a_bravo_new",
            ),
            handle,
        )
    )
    assert secondary_relinked.updated is True
    pm_final = run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), handle))
    assert pm_final.status == "set"
    assert pm_final.link is not None
    assert pm_final.link.link_row_id == neon_link_id
    assert pm_final.link.target_id == "a_nimbus_new"
    assert pm_final.revision == pm_rev + 1


def test_l6_legacy_no_envelope_replay_refuses_for_linked_and_direct_at_seq_gt_0(store: dict[str, Any]) -> None:  # noqa: F811
    """L6 r3: upgraded legacy pre-L6 linked & direct admissions at number>1 without a
    persisted envelope must refuse rather than recompute changed bytes under the same key.
    """
    import json
    import sqlite3

    from lens.domains.comments.delivery import (
        comment_entry_admit_impl,
        comment_entry_retarget_recipient_impl,
        comment_receipt_record_impl,
    )
    from lens.domains.comments.threads import (
        comment_entry_append_impl,
        comment_recipient_add_impl,
        comment_thread_open_impl,
    )
    from lens.schemas import (
        CommentDirectRecipient,
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentEntryRetargetRecipientArgs,
        CommentFileOwnerEndpoint,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientIdentity,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    project_id, task_id, _ = _seed_project_and_task(store, with_project=True)
    assert project_id
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}),
            handle,
        )
    )
    discussion_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_old",
                ),
            ),
            handle,
        )
    )
    coordinator_direct = CommentDirectRecipient(
        endpoint=CommentFileOwnerEndpoint(
            provider_id="lens.nexus",
            gateway_url="http://127.0.0.1:4100",
            agent_id="a_triage_direct",
            node=None,
        ),
        label="triage",
    )

    # Create entry #1 and entry #2 (seq > 0) for linked, and entry #3 (seq > 0) for direct.
    e1 = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 1"), handle))
    e2_linked = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 2 linked"), handle))
    e3_direct = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 3 direct"), handle))

    # Initial admissions at number > 1 while entry #1 is unaccepted: reply/history included.
    adm_linked = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e2_linked.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    assert "reply" in json.loads(adm_linked.recipients[0].message)["payload"]

    adm_direct = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e3_direct.id,
                recipients=[],
                direct_recipients=[coordinator_direct],
            ),
            handle,
        )
    )
    assert "reply" in json.loads(adm_direct.recipients[0].message)["payload"]

    # Simulate pre-L6 upgraded DB (569cf346 did not persist linked/direct envelopes) + mutated history.
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id IN (?, ?)",
            (adm_linked.recipients[0].snapshot_id, adm_direct.recipients[0].snapshot_id),
        )
        conn.commit()
    adm1 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e1.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
                direct_recipients=[coordinator_direct],
            ),
            handle,
        )
    )
    for snap in adm1.recipients:
        run(
            comment_receipt_record_impl(
                CommentReceiptArgs(
                    entry_recipient_id=snap.snapshot_id,
                    state="accepted_by_bus",
                    provider_id="lens.nexus",
                    message_id=f"m_e1_{snap.snapshot_id}",
                ),
                handle,
            )
        )

    # Both legacy no-envelope replays MUST refuse rather than recompute changed bytes under the same key.
    with pytest.raises(RuntimeError, match="frozen delivery message is unavailable"):
        run(
            comment_entry_admit_impl(
                CommentEntryAdmitArgs(
                    entry_id=e2_linked.id,
                    recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
                ),
                handle,
            )
        )
    with pytest.raises(RuntimeError, match="frozen delivery message is unavailable"):
        run(
            comment_entry_admit_impl(
                CommentEntryAdmitArgs(
                    entry_id=e3_direct.id,
                    recipients=[],
                    direct_recipients=[coordinator_direct],
                ),
                handle,
            )
        )

    # Verify zero new snapshot keys were created by the refused replays.
    with sqlite3.connect(store["db"]) as conn:
        linked_snaps = [r[0] for r in conn.execute("SELECT id FROM comment_entry_recipients WHERE entry_id = ?", (e2_linked.id,)).fetchall()]
        direct_snaps = [r[0] for r in conn.execute("SELECT id FROM comment_entry_recipients WHERE entry_id = ?", (e3_direct.id,)).fetchall()]
    assert linked_snaps == [adm_linked.recipients[0].snapshot_id]
    assert direct_snaps == [adm_direct.recipients[0].snapshot_id]

    # Positive: a NEW entry #4 after entry #1 was accepted emits short envelope (no reply) and replays identically.
    e4_short = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 4 short"), handle))
    adm4 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e4_short.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    assert "reply" not in json.loads(adm4.recipients[0].message)["payload"]
    adm4_replay = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e4_short.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
            ),
            handle,
        )
    )
    assert adm4_replay.replayed is True
    assert adm4_replay.recipients[0].message == adm4.recipients[0].message

    # Positive: if an already-accepted legacy sibling lacks an envelope row while a retargeted sibling has one,
    # replaying the mixed audience preserves the accepted sibling without breaking the new sibling's exact bytes.
    e5_mixed = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=thread.id, kind="note", body="Entry 5 mixed"), handle))
    adm5 = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e5_mixed.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=discussion_row.id, label="nimbus")],
                direct_recipients=[coordinator_direct],
            ),
            handle,
        )
    )
    d_snap = next(r for r in adm5.recipients if r.label == "triage")
    a_snap = next(r for r in adm5.recipients if r.label == "nimbus")
    run(comment_receipt_record_impl(CommentReceiptArgs(entry_recipient_id=d_snap.snapshot_id, state="accepted_by_bus", provider_id="lens.nexus", message_id="m_d5"), handle))
    run(comment_receipt_record_impl(CommentReceiptArgs(entry_recipient_id=a_snap.snapshot_id, state="failed", detail="offline"), handle))
    # Delete legacy accepted D's envelope row; retarget failed A -> A2 (new persisted envelope).
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id = ?", (d_snap.snapshot_id,))
        conn.commit()
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs
    run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                target_id="a_nimbus_new_l6",
                role="peer",
                metadata={"label": "nimbus"},
            ),
            handle,
        )
    )
    a2_row = run(
        comment_recipient_add_impl(
            CommentRecipientAddArgs(
                thread_id=thread.id,
                recipient=CommentRecipientIdentity(
                    project_id=project_id,
                    kind="nexus-agent",
                    source="http://127.0.0.1:4100",
                    target_id="a_nimbus_new_l6",
                ),
            ),
            handle,
        )
    )
    retargeted = run(
        comment_entry_retarget_recipient_impl(
            CommentEntryRetargetRecipientArgs(
                entry_id=e5_mixed.id,
                snapshot_id=a_snap.snapshot_id,
                recipient=CommentEntryAdmitRecipient(thread_recipient_id=a2_row.id, label="nimbus"),
            ),
            handle,
        )
    )
    adm5_replay = run(
        comment_entry_admit_impl(
            CommentEntryAdmitArgs(
                entry_id=e5_mixed.id,
                recipients=[CommentEntryAdmitRecipient(thread_recipient_id=a2_row.id, label="nimbus")],
                direct_recipients=[coordinator_direct],
            ),
            handle,
        )
    )
    # Backend orders accepted D first, newly retargeted A2 second; A2 keeps exact persisted bytes.
    assert [r.snapshot_id for r in adm5_replay.recipients] == [d_snap.snapshot_id, retargeted.recipient.snapshot_id]
    assert adm5_replay.recipients[0].delivery_state == "accepted_by_bus"
    assert adm5_replay.recipients[0].message == ""
    assert adm5_replay.recipients[1].message == retargeted.recipient.message


def test_l6_legacy_number_one_linked_file_replay_refuses_without_envelope_and_saved_envelope_stays_immutable_across_observe(
    store, monkeypatch,
):
    """L6 r4: For project-linked file threads, even number == 1 has mutable file_location
    (start_line/end_line/state updated by normal comment_file_observe_impl). A legacy
    number == 1 admission with no saved envelope MUST refuse cleanly (zero new snapshot/key)
    rather than emit different payload.at bytes under the same lens-comment:<snapshotId> key,
    while a saved-envelope admission replays exact original bytes even after relocation and drift."""
    import json
    import os
    import sqlite3
    from lens.domains.comments.delivery import comment_entry_admit_impl, comment_receipt_record_impl
    from lens.domains.comments.file_threads import comment_file_observe_impl
    from lens.domains.comments.threads import comment_entry_append_impl, comment_thread_open_impl
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas import (
        CommentEntryAdmitArgs,
        CommentEntryAdmitRecipient,
        CommentEntryAppendArgs,
        CommentFileObserveArgs,
        CommentReceiptArgs,
        CommentRecipientIdentity,
        CommentThreadOpenArgs,
        LinkProjectFolderArgs,
    )

    monkeypatch.setattr("lens.domains.comments.file_threads.emit_change", lambda *_args: None)
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *_args: None)

    handle = _FakeHandle()
    project_id, _, _ = _seed_project_and_task(store, with_project=True)
    assert project_id
    folder = store["tmp"] / "l6-repo"
    folder.mkdir()
    run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=str(folder)), handle))

    file_path = folder / "notes.md"
    target_block = "| Step | Owner |\n| ---- | ----- |\n| Build | Alpha |"
    original_doc = (
        "# Plan\n"
        "\n"
        "Intro paragraph.\n"
        "\n"
        f"{target_block}\n"
        "\n"
        "Outro line.\n"
    )
    file_path.write_text(original_doc, encoding="utf-8")
    os.utime(file_path, ns=(1_000_000_000, 1_000_000_000))

    discussion_ident = CommentRecipientIdentity(
        project_id=project_id,
        kind="nexus-agent",
        source="http://127.0.0.1:4100",
        target_id="a_nimbus_old",
    )
    subject = {
        "kind": "file",
        "v": 1,
        "path": str(file_path),
        "startLine": 5,
        "endLine": 7,
        "block": "table",
        "anchor": target_block,
    }

    t_legacy = run(comment_thread_open_impl(CommentThreadOpenArgs(subject=subject, recipients=[discussion_ident]), handle))
    t_saved = run(comment_thread_open_impl(CommentThreadOpenArgs(subject=subject, recipients=[discussion_ident]), handle))
    assert t_legacy.project_id == project_id and t_saved.project_id == project_id

    e_legacy = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t_legacy.id, kind="note", body="Legacy file note #1"), handle))
    e_saved = run(comment_entry_append_impl(CommentEntryAppendArgs(thread_id=t_saved.id, kind="note", body="Saved file note #1"), handle))

    with sqlite3.connect(store["db"]) as conn:
        legacy_row_id = conn.execute(
            "SELECT id FROM comment_thread_recipients WHERE thread_id = ?", (t_legacy.id,),
        ).fetchone()[0]
        saved_row_id = conn.execute(
            "SELECT id FROM comment_thread_recipients WHERE thread_id = ?", (t_saved.id,),
        ).fetchone()[0]

    adm_legacy = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=e_legacy.id,
        recipients=[CommentEntryAdmitRecipient(thread_recipient_id=legacy_row_id, label="nimbus")],
    ), handle))
    adm_saved = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=e_saved.id,
        recipients=[CommentEntryAdmitRecipient(thread_recipient_id=saved_row_id, label="nimbus")],
    ), handle))
    legacy_snap = adm_legacy.recipients[0]
    saved_snap = adm_saved.recipients[0]
    assert json.loads(legacy_snap.message)["payload"]["at"] == f"{file_path}:5-7"
    assert json.loads(saved_snap.message)["payload"]["at"] == f"{file_path}:5-7"

    # Record unknown receipts (possibly committed / lost ACK) and remove ONLY legacy thread's persisted envelope.
    for snap in (legacy_snap, saved_snap):
        run(comment_receipt_record_impl(CommentReceiptArgs(
            entry_recipient_id=snap.snapshot_id, state="unknown", detail="lost ack",
        ), handle))
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id = ?",
            (legacy_snap.snapshot_id,),
        )
        conn.commit()

    # 1) Normal file observation moves anchor from lines 5-7 to lines 15-17.
    shifted_doc = "".join(f"Added line {i}\n" for i in range(1, 11)) + original_doc
    file_path.write_text(shifted_doc, encoding="utf-8")
    os.utime(file_path, ns=(2_000_000_000, 2_000_000_000))
    run(comment_file_observe_impl(CommentFileObserveArgs(path=str(file_path)), handle))
    with sqlite3.connect(store["db"]) as conn:
        anchors = {
            r[0]: (r[1], r[2], r[3])
            for r in conn.execute(
                "SELECT thread_id, start_line, end_line, state FROM file_comment_anchors WHERE thread_id IN (?, ?)",
                (t_legacy.id, t_saved.id),
            ).fetchall()
        }
    assert anchors[t_legacy.id] == (15, 17, "placed")
    assert anchors[t_saved.id] == (15, 17, "placed")

    # Legacy no-envelope number==1 file replay MUST refuse rather than emit payload.at=":15-17" under the same key.
    with pytest.raises(RuntimeError, match="frozen delivery message is unavailable"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=e_legacy.id,
            recipients=[CommentEntryAdmitRecipient(thread_recipient_id=legacy_row_id, label="nimbus")],
        ), handle))
    with sqlite3.connect(store["db"]) as conn:
        legacy_snaps = conn.execute(
            "SELECT id FROM comment_entry_recipients WHERE entry_id = ?", (e_legacy.id,),
        ).fetchall()
        legacy_claims = conn.execute(
            "SELECT dispatch_key FROM comment_dispatch_claims WHERE entry_recipient_id = ?",
            (legacy_snap.snapshot_id,),
        ).fetchall()
        legacy_receipts = conn.execute(
            "SELECT state FROM comment_entry_receipts WHERE entry_recipient_id = ?",
            (legacy_snap.snapshot_id,),
        ).fetchall()
    assert [r[0] for r in legacy_snaps] == [legacy_snap.snapshot_id]
    assert [r[0] for r in legacy_claims] == [f"lens-comment:{legacy_snap.snapshot_id}"]
    assert [r[0] for r in legacy_receipts] == ["unknown"]

    # Saved-envelope number==1 file replay MUST return exact original bytes (5-7) under the same key.
    replayed_moved = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=e_saved.id,
        recipients=[CommentEntryAdmitRecipient(thread_recipient_id=saved_row_id, label="nimbus")],
    ), handle))
    assert replayed_moved.replayed is True
    assert replayed_moved.recipients[0].snapshot_id == saved_snap.snapshot_id
    assert replayed_moved.recipients[0].message == saved_snap.message
    assert json.loads(replayed_moved.recipients[0].message)["payload"]["at"] == f"{file_path}:5-7"

    # 2) Normal file observation marks anchor drifted; legacy still refuses, saved still replays exact 5-7 bytes.
    file_path.write_text("# Completely replaced document\n\nNothing matches anymore.\n", encoding="utf-8")
    os.utime(file_path, ns=(3_000_000_000, 3_000_000_000))
    run(comment_file_observe_impl(CommentFileObserveArgs(path=str(file_path)), handle))
    with sqlite3.connect(store["db"]) as conn:
        drifted_states = {
            r[0]: r[1]
            for r in conn.execute(
                "SELECT thread_id, state FROM file_comment_anchors WHERE thread_id IN (?, ?)",
                (t_legacy.id, t_saved.id),
            ).fetchall()
        }
    assert drifted_states[t_legacy.id] == "drifted"
    assert drifted_states[t_saved.id] == "drifted"

    with pytest.raises(RuntimeError, match="frozen delivery message is unavailable"):
        run(comment_entry_admit_impl(CommentEntryAdmitArgs(
            entry_id=e_legacy.id,
            recipients=[CommentEntryAdmitRecipient(thread_recipient_id=legacy_row_id, label="nimbus")],
        ), handle))
    with sqlite3.connect(store["db"]) as conn:
        assert [
            r[0]
            for r in conn.execute(
                "SELECT dispatch_key FROM comment_dispatch_claims WHERE entry_recipient_id = ?",
                (legacy_snap.snapshot_id,),
            ).fetchall()
        ] == [f"lens-comment:{legacy_snap.snapshot_id}"]
    replayed_drifted = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=e_saved.id,
        recipients=[CommentEntryAdmitRecipient(thread_recipient_id=saved_row_id, label="nimbus")],
    ), handle))
    assert replayed_drifted.replayed is True
    assert replayed_drifted.recipients[0].snapshot_id == saved_snap.snapshot_id
    assert replayed_drifted.recipients[0].message == saved_snap.message
