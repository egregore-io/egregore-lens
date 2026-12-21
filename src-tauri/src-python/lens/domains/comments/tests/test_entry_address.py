"""``comments.entry_address``: "just a parser: check how many are mentioned,
send them all in Nexus".

The renderer resolves the owner and every @mention to a live identity at Send and hands the
list over. This verb only records one row per recipient (owner first, then mentions, de-duplicated)
and returns each one's message-thread envelope. It decides nothing about delivery: no admission,
freeze, replay, link or membership proof, and no name matching. ``comments.receipt_record`` keeps
Nexus's answer; an accepted row is what lets that agent's enveloped reply file on the thread.
"""
from __future__ import annotations

import json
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
)

PROVIDER = "lens.nexus"
DIRECT_KIND = f"direct-agent:{PROVIDER}"


def direct(agent: str) -> dict[str, str]:
    """A direct roster agent: no project, kind ``direct-agent:<provider>``."""
    return {"project_id": "", "kind": DIRECT_KIND, "source": GATEWAY, "target_id": json.dumps([agent, None])}


def address(entry_id: str, *recipients: tuple[dict[str, str], str, str | None]) -> Any:
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    return run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id,
        recipients=[{"recipient": r, "label": label, "agent_id": agent} for r, label, agent in recipients],
    ), _FakeHandle()))


def accept(snapshot_id: str, message_id: str) -> Any:
    from lens.domains.comments.delivery import comment_receipt_record_impl
    from lens.schemas import CommentReceiptArgs

    return run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=snapshot_id, state="accepted_by_bus", provider_id=PROVIDER, message_id=message_id,
    ), _FakeHandle()))


def receive(sender: str, body: str, message_id: str) -> bool:
    from lens.domains.comments.delivery import file_thread_reply

    return run(file_thread_reply(
        provider_id=PROVIDER, integration_id="agents", kind="nexus-agent", source=GATEWAY,
        sender_id=sender, message_id=message_id, body=body, app_handle=_FakeHandle(),
    ))


def reply_to(discussion: str, content: str) -> str:
    return json.dumps({"type": "message-thread", "source": "action-board",
                       "payload": {"id": discussion, "type": "task", "content": content}})


def entries(thread_id: str) -> list[Any]:
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread_id), _FakeHandle())).entries


def rows(db: Any) -> list[tuple[Any, ...]]:
    """(project_id, kind, source, target_id, agent_id, origin, thread_recipient_id, link_id, label)."""
    import sqlite3

    conn = sqlite3.connect(db)
    try:
        return conn.execute(
            "SELECT project_id, kind, source, target_id, agent_id, origin, thread_recipient_id, link_id, label,"
            " admission_version FROM comment_entry_recipients ORDER BY admitted_at, rowid"
        ).fetchall()
    finally:
        conn.close()


def link_id(db: Any, target: str) -> str:
    return next(row[0] for row in db_rows(db, "project_runtime_links") if target in row)


def linked_scenario() -> dict[str, Any]:
    proj = project("Nexus")
    for target in ("a_owner", "a_builder", "a_carol"):
        link(proj.id, target)
    work = task(proj.id, title="Fix the login redirect")
    thread = open_thread(work.id)
    entry = append(thread.id, "@owner please check, @builder and @carol too", kind="note")
    return {"project": proj, "thread": thread, "entry": entry}


def test_records_owner_then_mentions_in_request_order_deduplicated_with_one_envelope_each(store):
    s = linked_scenario()
    pid = s["project"].id
    owner, bob, carol = identity(pid, "a_owner"), identity(pid, "a_builder"), identity(pid, "a_carol")
    result = address(
        s["entry"].id,
        (owner, "owner", "a_owner"), (bob, "builder", "a_builder"), (owner, "owner again", "a_owner"),
        (carol, "carol", "a_carol"), (bob, "builder", "a_builder"),
    )
    assert (result.entry_id, result.entry_ref) == (s["entry"].id, "TH-1#1")
    assert [r.recipient.target_id for r in result.recipients] == ["a_owner", "a_builder", "a_carol"]
    assert [r.label for r in result.recipients] == ["owner", "builder", "carol"]
    assert all(r.delivery_state is None for r in result.recipients)
    for r in result.recipients:
        envelope = json.loads(r.message)
        assert (envelope["type"], envelope["source"]) == ("message-thread", "action-board")
        payload = envelope["payload"]
        assert (payload["id"], payload["type"], payload["seq"], payload["content"]) == (
            "T-1/TH-1", "task", 0, s["entry"].body,
        )
        assert "reply" in payload  # first comment to each recipient carries the reply command
    stored = rows(store["db"])
    assert [row[3] for row in stored] == ["a_owner", "a_builder", "a_carol"]
    # origin 'thread', no thread recipient, admission version 2, the label as sent
    assert {(row[5], row[6], row[9]) for row in stored} == {("thread", "", 2)}
    assert [row[8] for row in stored] == ["owner", "builder", "carol"]
    # Nothing of the removed machinery is written.
    for table in ("comment_entry_admissions", "comment_dispatch_claims", "comment_file_owner_envelopes",
                  "comment_reply_capabilities", "comment_thread_recipients"):
        assert db_rows(store["db"], table) == [], table
    assert [p.get("change") for _, p in thread_changes(store["lane"])].count("addressed") == 1


def test_a_second_send_with_a_different_set_is_not_refused_and_reuses_rows_already_addressed(store):
    s = linked_scenario()
    pid = s["project"].id
    owner, bob, carol = identity(pid, "a_owner"), identity(pid, "a_builder"), identity(pid, "a_carol")
    first = address(s["entry"].id, (owner, "owner", "a_owner"), (bob, "builder", "a_builder"))
    accept(first.recipients[1].snapshot_id, "m_builder_1")
    # The person edits nothing but presses Send again after @reviewer became someone else: no freeze.
    second = address(s["entry"].id, (owner, "owner", "a_owner"), (carol, "carol", "a_carol"), (bob, "builder", "a_builder"))
    by_target = {r.recipient.target_id: r for r in second.recipients}
    assert [r.recipient.target_id for r in second.recipients] == ["a_owner", "a_carol", "a_builder"]
    assert by_target["a_owner"].snapshot_id == first.recipients[0].snapshot_id
    assert by_target["a_builder"].snapshot_id == first.recipients[1].snapshot_id
    assert by_target["a_builder"].delivery_state == "accepted_by_bus"  # data, not a refusal
    assert by_target["a_carol"].snapshot_id not in {r.snapshot_id for r in first.recipients}
    assert [row[3] for row in rows(store["db"])] == ["a_owner", "a_builder", "a_carol"]


def test_linked_identity_records_its_current_link_and_direct_identity_none(store):
    s = linked_scenario()
    pid = s["project"].id
    unlinked = identity(pid, "a_nolink")
    result = address(
        s["entry"].id,
        (identity(pid, "a_owner"), "owner", "a_owner"), (direct("a_dora"), "dora", "a_dora"),
        (unlinked, "nolink", None),
    )
    stored = {row[3]: row for row in rows(store["db"])}
    assert stored["a_owner"][7] == link_id(store["db"], "a_owner")
    dora = stored[json.dumps(["a_dora", None])]
    assert (dora[0], dora[1], dora[4], dora[7]) == ("", DIRECT_KIND, "a_dora", None)
    # Not linked: still recorded verbatim (Nexus decides delivery), without a link.
    assert stored["a_nolink"][7] is None
    assert len(result.recipients) == 3


def test_no_name_matching_identity_and_label_are_stored_verbatim(store):
    s = linked_scenario()
    pid = s["project"].id
    # The body says @reviewer, the identity is carol's and the label is anything: stored as given.
    result = address(s["entry"].id, (identity(pid, "a_carol"), "Not Builder At All", "a_carol"))
    (row,) = rows(store["db"])
    assert (row[0], row[1], row[2], row[3], row[4], row[8]) == (
        pid, "nexus-agent", GATEWAY, "a_carol", "a_carol", "Not Builder At All",
    )
    assert result.recipients[0].label == "Not Builder At All"


def test_refuses_only_a_missing_entry_a_non_local_entry_or_a_closed_thread(store):
    from lens.domains.comments.threads import comment_thread_close_impl
    from lens.schemas import CommentThreadStateArgs

    s = linked_scenario()
    owner = (identity(s["project"].id, "a_owner"), "owner", "a_owner")
    with pytest.raises(RuntimeError, match="comment not found"):
        address("0" * 32, owner)
    system = append(s["thread"].id, "A system line", kind="system")
    with pytest.raises(RuntimeError, match="only local note and ask"):
        address(system.id, owner)
    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    with pytest.raises(RuntimeError, match="closed"):
        address(s["entry"].id, owner)
    assert rows(store["db"]) == []


def test_an_agent_reply_files_after_its_accepted_send_linked_and_direct(store):
    s = linked_scenario()
    pid = s["project"].id
    result = address(
        s["entry"].id, (identity(pid, "a_owner"), "owner", "a_owner"), (direct("a_dora"), "dora", "a_dora"),
    )
    owner_row, dora_row = result.recipients
    body = reply_to("T-1/TH-1", "On it.")
    # Addressed but not yet accepted: nothing files.
    assert not receive("a_owner", body, "r_owner_early")
    accept(owner_row.snapshot_id, "m_owner")
    accept(dora_row.snapshot_id, "m_dora")
    assert receive("a_owner", body, "r_owner")
    assert receive("a_dora", reply_to("T-1/TH-1", "Looks fine."), "r_dora")
    # reviewer is linked to the project but this comment was never addressed to him.
    assert not receive("a_builder", reply_to("T-1/TH-1", "Me too"), "r_builder")
    replies = [(e.author.id, e.author.label, e.body) for e in entries(s["thread"].id) if e.kind == "reply"]
    assert replies == [("a_owner", "owner", "On it."), ("a_dora", "dora", "Looks fine.")]


def test_a_later_comment_to_an_accepted_recipient_omits_the_reply_command(store):
    s = linked_scenario()
    owner = (identity(s["project"].id, "a_owner"), "owner", "a_owner")
    first = address(s["entry"].id, owner)
    second_entry = append(s["thread"].id, "Follow-up", kind="note")
    before = json.loads(address(second_entry.id, owner).recipients[0].message)["payload"]
    assert "reply" in before  # nothing accepted yet: still the first message this agent gets
    accept(first.recipients[0].snapshot_id, "m_first")
    third = append(s["thread"].id, "Another", kind="ask")
    payload = json.loads(address(third.id, owner).recipients[0].message)["payload"]
    assert (payload["seq"], payload["content"]) == (2, "Another")
    assert "reply" not in payload and "history" in payload


def test_a_legacy_row_a_retarget_once_hid_is_the_agents_row_again(store):
    import sqlite3

    s = linked_scenario()
    owner = (identity(s["project"].id, "a_owner"), "owner", "a_owner")
    (row,) = address(s["entry"].id, owner).recipients
    conn = sqlite3.connect(store["db"])
    try:
        conn.execute(
            "INSERT INTO comment_superseded_snapshots (entry_recipient_id, entry_id, dispatch_key, superseded_at)"
            " VALUES (?, ?, ?, 1.0)",
            (row.snapshot_id, s["entry"].id, "lens-comment:" + row.snapshot_id),
        )
        conn.commit()
    finally:
        conn.close()
    (again,) = address(s["entry"].id, owner).recipients
    assert again.snapshot_id == row.snapshot_id
    assert db_rows(store["db"], "comment_superseded_snapshots") == []
    assert [r.id for r in entries(s["thread"].id)[0].recipients] == [row.snapshot_id]


def test_a_projectless_task_comment_addresses_direct_agents_only(store):
    work = task("", title="Projectless")
    thread = open_thread(work.id)
    entry = append(thread.id, "@dora @eve look", kind="ask")
    result = address(entry.id, (direct("a_dora"), "dora", "a_dora"), (direct("a_eve"), "eve", "a_eve"))
    assert [r.label for r in result.recipients] == ["dora", "eve"]
    assert {row[7] for row in rows(store["db"])} == {None}
    accept(result.recipients[1].snapshot_id, "m_eve")
    ref = json.loads(result.recipients[0].message)["payload"]["id"]
    assert receive("a_eve", reply_to(ref, "Done"), "r_eve")
    assert not receive("a_dora", reply_to(ref, "Done too"), "r_dora")  # addressed, not accepted
