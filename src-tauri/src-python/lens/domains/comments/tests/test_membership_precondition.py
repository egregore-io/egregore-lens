"""Expected membership, enforced in the store (explicit-choice successor 3,
Bravo 2026-11-24): ``comments.recipient_add`` takes an optional
``expected_membership`` (the exact active thread-recipient ids and, when known,
the exact removed ones). Inside the write transaction, before any mutation or
event, a thread whose rows differ refuses with ``comment_membership_changed``:
nothing is added. Omitted: the door is unchanged.

A Send (``comments.entry_address``, T-981) carries no membership proof: it goes to
the agents the renderer resolved at the click, whatever the thread's rows are."""
from __future__ import annotations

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
    run,
    store,
    task,
    thread_recipients,
)


def _add(thread_id: str, who: dict[str, str], expected: dict[str, Any] | None = None) -> Any:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    args: dict[str, Any] = {"thread_id": thread_id, "recipient": who}
    if expected is not None:
        args["expected_membership"] = expected
    return run(comment_recipient_add_impl(CommentRecipientAddArgs(**args), _FakeHandle()))


def _send(entry_id: str, who: list[tuple[dict[str, str], str]]) -> Any:
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    args = CommentEntryAddressArgs(entry_id=entry_id, recipients=[{"recipient": r, "label": l} for r, l in who])
    return run(comment_entry_address_impl(args, _FakeHandle()))


def _setup() -> dict[str, Any]:
    proj = project("Nexus")
    link(proj.id, "a_ray")
    link(proj.id, "a_bravo")
    work = task(proj.id, title="Fix it")
    thread = open_thread(work.id, [])
    entry = append(thread.id, "Please look", kind="note")
    return {"project": proj, "thread": thread, "entry": entry}


def test_a_registration_against_a_stale_membership_is_refused_with_nothing_added(store):
    s = _setup()
    peer_member = _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    before = len(store["events"])
    with pytest.raises(RuntimeError, match="comment_membership_changed") as raised:
        _add(s["thread"].id, identity(s["project"].id, "a_ray"), {"active": [], "removed": []})
    assert getattr(raised.value, "code", None) == "comment_membership_changed"
    assert [row.id for row in thread_recipients(s["thread"].id)] == [peer_member.id]
    assert len(store["events"]) == before


def test_a_registration_against_the_current_membership_adds(store):
    s = _setup()
    peer_member = _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    ray = _add(s["thread"].id, identity(s["project"].id, "a_ray"), {"active": [peer_member.id], "removed": []})
    assert sorted(row.id for row in thread_recipients(s["thread"].id)) == sorted([peer_member.id, ray.id])


def test_a_removal_since_the_read_is_a_change_too(store):
    from lens.domains.comments.threads import comment_recipient_remove_impl
    from lens.schemas import CommentRecipientRemoveArgs

    s = _setup()
    peer_member = _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    run(comment_recipient_remove_impl(CommentRecipientRemoveArgs(thread_id=s["thread"].id, recipient_id=peer_member.id), _FakeHandle()))
    with pytest.raises(RuntimeError, match="comment_membership_changed"):
        _add(s["thread"].id, identity(s["project"].id, "a_ray"), {"active": [], "removed": []})
    # Without the removed rows known, only the active rows are compared.
    _add(s["thread"].id, identity(s["project"].id, "a_ray"), {"active": [], "removed": None})


def test_a_send_after_the_membership_changed_is_not_refused(store):
    """Replaces 'an admission against a superseded membership is refused'."""
    s = _setup()
    _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    (row,) = _send(s["entry"].id, [(identity(s["project"].id, "a_ray"), "ray")]).recipients
    assert row.recipient.target_id == "a_ray"
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_a_send_goes_only_to_the_resolved_agents_and_a_later_send_is_not_refused(store):
    """Replaces 'an admission against the current membership admits and a frozen replay is never refused'."""
    s = _setup()
    _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    first = _send(s["entry"].id, [(identity(s["project"].id, "a_ray"), "ray")])
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    again = _send(s["entry"].id, [(identity(s["project"].id, "a_ray"), "ray"), (identity(s["project"].id, "a_bravo"), "bravo")])
    assert again.recipients[0].snapshot_id == first.recipients[0].snapshot_id
    assert [r.recipient.target_id for r in again.recipients] == ["a_ray", "a_bravo"]


def test_no_expectation_keeps_the_registration_door_unchanged_and_a_send_needs_none(store):
    s = _setup()
    _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    assert len(_send(s["entry"].id, [(identity(s["project"].id, "a_ray"), "ray")]).recipients) == 1
