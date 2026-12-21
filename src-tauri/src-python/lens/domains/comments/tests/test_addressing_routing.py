"""Comment addressing and routing tests:
- projects.relink_project_runtime_link heals runtime links, file owners, and open thread recipients in place
- comments.entry_address sends a comment to the agents the renderer resolved at Send, linked or direct
  (projectless tasks included), and file_thread_reply accepts the enveloped reply of an agent whose
  send Nexus accepted
- no reset, retarget, replay, frozen envelope or file-owner healing exists any more: a later Send of
  the same comment reuses each agent's row and builds its message from current data
"""
from __future__ import annotations

import json
import sqlite3
from typing import Any

from lens.domains.comments.tests.test_comment_admission import _FakeHandle, run, store  # noqa: F401

GATEWAY = "http://127.0.0.1:4100"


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
                    target_id="a_inspector_old",
                    role="core-builder",
                    metadata={"label": "inspector"},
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



def _linked(project_id: str, target: str) -> dict[str, str]:
    return {"project_id": project_id, "kind": "nexus-agent", "source": GATEWAY, "target_id": target}


def _direct(agent: str, provider: str = "lens.nexus") -> dict[str, str]:
    return {"project_id": "", "kind": f"direct-agent:{provider}", "source": GATEWAY,
            "target_id": json.dumps([agent, None])}


def _send(entry_id: str, *who: tuple[dict[str, str], str, str | None]) -> Any:
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    return run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id,
        recipients=[{"recipient": r, "label": label, "agent_id": agent} for r, label, agent in who],
    ), _FakeHandle()))


def _receipt(snapshot_id: str, state: str, message_id: str | None = None, detail: str = "") -> Any:
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    args: dict[str, Any] = {"entry_recipient_id": snapshot_id, "state": state, "detail": detail}
    if state in ("accepted_by_bus", "failed"):
        args["provider_id"] = "lens.nexus"
    if message_id is not None:
        args["message_id"] = message_id
    return run(comment_receipt_record_impl(CommentReceiptArgs(**args), _FakeHandle()))


def _task_thread(task_id: str) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    return run(comment_thread_open_impl(
        CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}), _FakeHandle()))


def _note(thread_id: str, body: str) -> Any:
    from lens.domains.comments.threads import comment_entry_append_impl
    from lens.schemas import CommentEntryAppendArgs

    return run(comment_entry_append_impl(
        CommentEntryAppendArgs(thread_id=thread_id, kind="note", body=body), _FakeHandle()))


def _reply(sender: str, body: str, message_id: str) -> bool:
    from lens.domains.comments.delivery import file_thread_reply

    return run(file_thread_reply(
        provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent", source=GATEWAY,
        sender_id=sender, message_id=message_id, body=body, app_handle=_FakeHandle(),
    ))


def _entries(thread_id: str) -> list[Any]:
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread_id), _FakeHandle())).entries


def _receipt_states(db: Any, snapshot_id: str) -> list[str]:
    with sqlite3.connect(db) as conn:
        return [row[0] for row in conn.execute(
            "SELECT state FROM comment_entry_receipts WHERE entry_recipient_id = ? ORDER BY number", (snapshot_id,))]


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
        target_id="a_inspector_old",
    )
    file_path = str(store["home"] / "prior-art.md")
    run(
        comment_file_owner_set_impl(
            CommentFileOwnerSetArgs(
                path=file_path,
                owner=CommentFileOwner(kind="agent", id="inspector", label="inspector", recipient=old_recipient),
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
                expected_target_id="a_inspector_old",
                new_target_id="a_inspector_new",
            ),
            handle,
        )
    )
    assert result.updated is True
    assert result.link is not None
    assert result.link.id == link_id
    assert result.link.target_id == "a_inspector_new"

    detail = run(get_project_impl(GetProjectArgs(project_id=project_id), handle))
    assert detail.runtime_links[0].id == link_id
    assert detail.runtime_links[0].target_id == "a_inspector_new"

    owner_after = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=file_path), handle))
    assert owner_after.owner is not None
    assert owner_after.owner.recipient is not None
    assert owner_after.owner.recipient.target_id == "a_inspector_new"

    recipients_after = run(
        comment_recipients_list_impl(CommentRecipientsListArgs(thread_id=thread.id), handle)
    )
    assert [r.recipient.target_id for r in recipients_after.recipients] == ["a_inspector_new"]


def test_a_failed_send_stays_unsent_and_a_later_send_reuses_its_row_keeping_every_receipt(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the entry_reset_delivery test: nothing is cleared; Nexus's answers are history."""
    project_id, task_id, _ = _seed_project_and_task(store)
    thread = _task_thread(task_id)
    entry = _note(thread.id, "please look")
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", "a_inspector_old")
    first = _send(entry.id, primary_agent).recipients[0]
    _receipt(first.snapshot_id, "failed", detail="Nexus is not connected")
    again = _send(entry.id, primary_agent).recipients[0]
    assert again.snapshot_id == first.snapshot_id and again.delivery_state == "failed"
    _receipt(again.snapshot_id, "accepted_by_bus", "m_inspector_ok")
    assert _receipt_states(store["db"], first.snapshot_id) == ["failed", "accepted_by_bus"]
    assert _entries(thread.id)[0].recipients[0].delivery.state == "accepted_by_bus"


def test_direct_recipients_on_a_projectless_task_are_sent_to_and_their_reply_files(
    store: dict[str, Any],  # noqa: F811
) -> None:
    from lens.domains.comments.lens_thread import encode_message

    _, task_id, _ = _seed_project_and_task(store, with_project=False)
    thread = _task_thread(task_id)
    assert thread.project_id is None
    entry = _note(thread.id, "@triager why does this need me?")
    lead_agent = (_direct("a_triager_live"), "triager", "a_triager_live")
    sent = _send(entry.id, lead_agent)
    assert len(sent.recipients) == 1
    assert sent.recipients[0].label == "triager"
    assert sent.recipients[0].recipient.kind == "direct-agent:lens.nexus"

    # A second Send of the same comment reuses the agent's row (no replay, no refusal).
    again = _send(entry.id, lead_agent)
    assert again.recipients[0].snapshot_id == sent.recipients[0].snapshot_id

    discussion = f"{thread.subject_ref}/{thread.ref}"
    reply_body = encode_message(discussion, "task", 1, "Needs your sign-off on scope")
    assert _reply("a_triager_live", reply_body, "m_reply_early") is False, "not accepted yet"
    _receipt(sent.recipients[0].snapshot_id, "accepted_by_bus", "m_direct_ok")
    assert _reply("a_triager_live", reply_body, "m_reply_1") is True
    entries = _entries(thread.id)
    assert len(entries) == 2
    assert entries[-1].body == "Needs your sign-off on scope"


def test_first_mention_on_later_comment_carries_reply_command_then_stays_short(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """when an agent is first mentioned on comment #2 (seq=1), its delivery
    carries the thread's reply + history commands; already-notified recipients and
    subsequent comments to that agent stay short (omit reply).
    """
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    project_id, task_id, _ = _seed_project_and_task(store)
    run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=project_id, kind="nexus-agent", source=GATEWAY, target_id="a_builder", metadata={"label": "Builder"},
    ), _FakeHandle()))
    thread = _task_thread(task_id)
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", None)
    secondary_agent = (_linked(project_id, "a_builder"), "Builder", None)

    # Comment #1 (seq=0) goes to peer only -> carries reply + history.
    e1 = _note(thread.id, "Initial note")
    adm1 = _send(e1.id, primary_agent)
    p1_primary = json.loads(adm1.recipients[0].message)["payload"]
    assert p1_primary["seq"] == 0
    assert "reply" in p1_primary and "reply " in p1_primary["reply"]
    assert "history" in p1_primary
    _receipt(adm1.recipients[0].snapshot_id, "accepted_by_bus", "m_1")

    # Comment #2 (seq=1) mentions Reviewer for the first time alongside peer.
    e2 = _note(thread.id, "Looping in @Builder")
    adm2 = _send(e2.id, primary_agent, secondary_agent)
    by_label = {r.label: json.loads(r.message)["payload"] for r in adm2.recipients}
    # Peer already received comment #1 -> short envelope (no reply command).
    assert by_label["inspector"]["seq"] == 1
    assert "reply" not in by_label["inspector"]
    assert "history" in by_label["inspector"]
    # Reviewer is first mentioned on comment #2 -> receives reply + history + id.
    assert by_label["Builder"]["seq"] == 1
    assert "reply" in by_label["Builder"] and f"reply {thread.subject_ref}/{thread.ref}" in by_label["Builder"]["reply"]
    assert "history" in by_label["Builder"]

    # Record accepted receipt for Reviewer on comment #2; comment #3 to Reviewer stays short.
    secondary_snap = next(r for r in adm2.recipients if r.label == "Builder")
    _receipt(secondary_snap.snapshot_id, "accepted_by_bus", "m_2_builder")
    e3 = _note(thread.id, "Follow-up")
    p3_secondary = json.loads(_send(e3.id, secondary_agent).recipients[0].message)["payload"]
    assert p3_secondary["seq"] == 2
    assert "reply" not in p3_secondary
    assert "history" in p3_secondary


def test_a_second_send_to_a_different_set_after_an_accepted_send_keeps_the_accepted_row(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the L2 reset guards: nothing is reset or deleted, so accepted history can
    never be lost; a later Send of the same comment simply adds the new agents' rows."""
    project_id, task_id, _ = _seed_project_and_task(store)
    thread = _task_thread(task_id)
    entry = _note(thread.id, "@inspector @builder")
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", None)
    first = _send(entry.id, primary_agent).recipients[0]
    _receipt(first.snapshot_id, "accepted_by_bus", "m_inspector")
    second = _send(entry.id, (_direct("a_builder"), "builder", "a_builder"))
    assert [r.label for r in second.recipients] == ["builder"]
    rows = _entries(thread.id)[0].recipients
    assert [(r.label, r.delivery.state if r.delivery else None) for r in rows] == [
        ("inspector", "accepted_by_bus"), ("builder", None)]


def test_a_standalone_file_comment_goes_to_the_owner_resolved_at_send_and_the_stored_owner_is_untouched(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the L3 file-owner healing CAS: the Send never rewrites the stored owner; it
    goes to the identity the renderer resolved from live data at the click."""
    from lens.domains.comments.file_ownership import comment_file_owner_get_impl, comment_file_owner_set_impl
    from lens.domains.comments.tests.test_file_ownership import file_subject
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import (
        CommentFileOwner,
        CommentFileOwnerEndpoint,
        CommentFileOwnerGetArgs,
        CommentFileOwnerSetArgs,
        CommentThreadOpenArgs,
    )

    handle = _FakeHandle()
    doc = store["tmp"] / "owner.md"
    doc.write_text("Hello\n")
    primary_old = CommentFileOwnerEndpoint(provider_id="lens.nexus", gateway_url=GATEWAY, agent_id="a_inspector_old")
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path=str(doc), owner=CommentFileOwner(
        kind="agent", id="inspector", label="inspector", direct=primary_old)), handle))
    thread = run(comment_thread_open_impl(
        CommentThreadOpenArgs(subject=file_subject(doc, 1, 1, "Hello", "paragraph")), handle))
    entry = _note(thread.id, "for inspector")

    # peer relaunched as a_peer_new; the renderer resolves the live identity at Send.
    sent = _send(entry.id, (_direct("a_inspector_new"), "inspector", "a_inspector_new")).recipients[0]
    assert (sent.recipient.project_id, sent.recipient.kind) == ("", "direct-agent:lens.nexus")
    payload = json.loads(sent.message)["payload"]
    assert (payload["id"], payload["type"], payload["content"]) == (thread.ref, "file", "for inspector")
    stored = run(comment_file_owner_get_impl(CommentFileOwnerGetArgs(path=str(doc)), handle))
    assert stored.owner is not None and stored.owner.direct == primary_old, "stored owner untouched"

    _receipt(sent.snapshot_id, "accepted_by_bus", "m_owner")
    from lens.domains.comments.delivery import file_thread_reply

    reply = json.dumps({"type": "message-thread", "source": "file-reader",
                        "payload": {"id": thread.ref, "type": "file", "content": "Hi back"}})
    assert run(file_thread_reply(provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent",
                                 source=GATEWAY, sender_id="a_inspector_new", message_id="r1", body=reply,
                                 app_handle=handle)) is True
    assert run(file_thread_reply(provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent",
                                 source=GATEWAY, sender_id="a_inspector_old", message_id="r2", body=reply,
                                 app_handle=handle)) is False, "the old identity was never sent this comment"


def test_a_send_to_a_replacement_agent_adds_its_row_and_keeps_every_other_row(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the L4/L5 single-recipient retarget: the person sends again (reviewer is now
    someone else live); other agents' rows, receipts and replies are untouched."""
    project_id, task_id, _ = _seed_project_and_task(store)
    thread = _task_thread(task_id)
    entry = _note(thread.id, "@inspector @builder")
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", None)
    first = _send(entry.id, primary_agent, (_direct("a_builder_old"), "builder", "a_builder_old"))
    neon_row, bob_old_row = first.recipients
    _receipt(neon_row.snapshot_id, "accepted_by_bus", "m_inspector")
    _receipt(bob_old_row.snapshot_id, "failed", detail="agent offline")

    second = _send(entry.id, primary_agent, (_direct("a_builder_new"), "builder", "a_builder_new"))
    assert second.recipients[0].snapshot_id == neon_row.snapshot_id
    assert second.recipients[1].snapshot_id not in (neon_row.snapshot_id, bob_old_row.snapshot_id)
    rows = {r.recipient.target_id: r for r in _entries(thread.id)[0].recipients}
    assert set(rows) == {"a_inspector_old", json.dumps(["a_builder_old", None]), json.dumps(["a_builder_new", None])}
    assert rows["a_inspector_old"].delivery.state == "accepted_by_bus"
    assert rows[json.dumps(["a_builder_old", None])].delivery.state == "failed"


def test_each_send_builds_its_envelope_from_the_accepted_history_at_send(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the L6 frozen envelope bytes: no envelope is stored; each Send computes it."""
    project_id, task_id, _ = _seed_project_and_task(store)
    thread = _task_thread(task_id)
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", None)
    e1 = _note(thread.id, "one")
    first = _send(e1.id, primary_agent).recipients[0]
    e2 = _note(thread.id, "two")
    before = json.loads(_send(e2.id, primary_agent).recipients[0].message)["payload"]
    assert before["seq"] == 1 and "reply" in before, "no accepted comment yet: still the first"
    _receipt(first.snapshot_id, "accepted_by_bus", "m_one")
    after = json.loads(_send(e2.id, primary_agent).recipients[0].message)["payload"]
    assert after["seq"] == 1 and "reply" not in after
    with sqlite3.connect(store["db"]) as conn:
        assert conn.execute("SELECT COUNT(*) FROM comment_file_owner_envelopes").fetchone() == (0,)
        assert conn.execute("SELECT COUNT(*) FROM comment_dispatch_claims").fetchone() == (0,)


def test_a_legacy_row_without_a_saved_envelope_is_sent_with_a_fresh_one(
    store: dict[str, Any],  # noqa: F811
) -> None:
    """Replaces the L6 legacy no-envelope refusal (linked and direct, seq > 0)."""
    project_id, task_id, _ = _seed_project_and_task(store)
    thread = _task_thread(task_id)
    _note(thread.id, "first")
    e2 = _note(thread.id, "second")
    with sqlite3.connect(store["db"]) as conn:
        for row_id, ident, agent in (
            ("legacy-linked", ("nexus-agent", "a_inspector_old", project_id), None),
            ("legacy-direct", ("direct-agent:lens.nexus", json.dumps(["a_dora", None]), ""), "a_dora"),
        ):
            kind, target, pid = ident
            conn.execute(
                "INSERT INTO comment_entry_recipients (id, entry_id, origin, thread_recipient_id, project_id,"
                " kind, source, target_id, agent_id, admitted_at, label, admission_version)"
                " VALUES (?, ?, 'thread', 'legacy', ?, ?, ?, ?, ?, 1.0, ?, 2)",
                (row_id, e2.id, pid, kind, GATEWAY, target, agent, row_id),
            )
        conn.commit()
    sent = _send(e2.id, (_linked(project_id, "a_inspector_old"), "inspector", None), (_direct("a_dora"), "dora", "a_dora"))
    assert [r.snapshot_id for r in sent.recipients] == ["legacy-linked", "legacy-direct"]
    for row in sent.recipients:
        payload = json.loads(row.message)["payload"]
        assert (payload["seq"], payload["content"]) == (1, "second")


def test_a_linked_file_comment_names_its_current_location_at_each_send(
    store, monkeypatch,  # noqa: F811
):
    """Replaces the L6 r4 legacy number-one file replay refusal / frozen file bytes."""
    import os

    from lens.domains.comments.file_threads import comment_file_observe_impl
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas import CommentFileObserveArgs, CommentThreadOpenArgs, LinkProjectFolderArgs

    monkeypatch.setattr("lens.domains.comments.file_threads.emit_change", lambda *_args: None)
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *_args: None)
    handle = _FakeHandle()
    project_id, _, _ = _seed_project_and_task(store, with_project=True)
    folder = store["tmp"] / "l6-repo"
    folder.mkdir()
    run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=str(folder)), handle))
    file_path = folder / "notes.md"
    target_block = "| Step | Owner |\n| ---- | ----- |\n| Build | Analyst |"
    original_doc = f"# Plan\n\nIntro paragraph.\n\n{target_block}\n\nOutro line.\n"
    file_path.write_text(original_doc, encoding="utf-8")
    os.utime(file_path, ns=(1_000_000_000, 1_000_000_000))
    subject = {"kind": "file", "v": 1, "path": str(file_path), "startLine": 5, "endLine": 7,
               "block": "table", "anchor": target_block}
    thread = run(comment_thread_open_impl(CommentThreadOpenArgs(subject=subject), handle))
    assert thread.project_id == project_id
    entry = _note(thread.id, "File note #1")
    primary_agent = (_linked(project_id, "a_inspector_old"), "inspector", None)
    first = _send(entry.id, primary_agent).recipients[0]
    assert json.loads(first.message)["payload"]["at"] == f"{file_path}:5-7"
    _receipt(first.snapshot_id, "unknown", detail="lost ack")

    file_path.write_text("".join(f"Added line {i}\n" for i in range(1, 11)) + original_doc, encoding="utf-8")
    os.utime(file_path, ns=(2_000_000_000, 2_000_000_000))
    run(comment_file_observe_impl(CommentFileObserveArgs(path=str(file_path)), handle))
    again = _send(entry.id, primary_agent).recipients[0]
    assert again.snapshot_id == first.snapshot_id
    assert json.loads(again.message)["payload"]["at"] == f"{file_path}:15-17"
    assert _receipt_states(store["db"], first.snapshot_id) == ["unknown"]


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
                target_id="a_builder_old",
                role="peer",
                metadata={"label": "Builder"},
            ),
            handle,
        )
    )
    secondary_link_id = next(link.id for link in secondary_detail.runtime_links if link.target_id == "a_builder_old")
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
                    target_id="a_inspector_old",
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
                expected_target_id="a_inspector_old",
                new_target_id="a_inspector_new",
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
                expected_target_id="a_inspector_old",
                new_target_id="a_inspector_new",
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
    assert pm_after.link.target_id == "a_inspector_new"
    assert pm_after.revision == pm_rev + 1

    # Relinking a non-manager link (Reviewer) never overwrites or promotes over the designated manager.
    secondary_relinked = run(
        relink_project_runtime_link_impl(
            RelinkProjectRuntimeLinkArgs(
                project_id=project_id,
                link_id=secondary_link_id,
                expected_target_id="a_builder_old",
                new_target_id="a_builder_new",
            ),
            handle,
        )
    )
    assert secondary_relinked.updated is True
    pm_final = run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), handle))
    assert pm_final.status == "set"
    assert pm_final.link is not None
    assert pm_final.link.link_row_id == neon_link_id
    assert pm_final.link.target_id == "a_inspector_new"
    assert pm_final.revision == pm_rev + 1
