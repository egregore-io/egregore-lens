"""Expected membership, enforced in the store (explicit-choice successor 3,
Bravo 2026-11-24): ``comments.recipient_add`` and a NEW ``comments.entry_admit``
take an optional ``expected_membership`` (the exact active thread-recipient
ids and, when known, the exact removed ones). Inside the write transaction,
before any mutation or event, a thread whose rows differ refuses with
``comment_membership_changed``: nothing is added or admitted. Omitted: the
doors are unchanged. A replay of a frozen admission is not refused."""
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


def _admit(entry_id: str, rows: list[dict[str, str]], expected: dict[str, Any] | None = None) -> Any:
    from lens.domains.comments.delivery import comment_entry_admit_impl
    from lens.schemas import CommentEntryAdmitArgs

    args: dict[str, Any] = {"entry_id": entry_id, "recipients": rows}
    if expected is not None:
        args["expected_membership"] = expected
    return run(comment_entry_admit_impl(CommentEntryAdmitArgs(**args), _FakeHandle()))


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


def test_an_admission_against_a_superseded_membership_is_refused_with_nothing_admitted(store):
    s = _setup()
    ray = _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    before = len(store["events"])
    with pytest.raises(RuntimeError, match="comment_membership_changed"):
        _admit(s["entry"].id, [{"thread_recipient_id": ray.id, "label": "ray"}], {"active": [ray.id], "removed": []})
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert len(store["events"]) == before


def test_an_admission_against_the_current_membership_admits_and_a_frozen_replay_is_never_refused(store):
    s = _setup()
    ray = _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    rows = [{"thread_recipient_id": ray.id, "label": "ray"}]
    first = _admit(s["entry"].id, rows, {"active": [ray.id], "removed": []})
    assert first.replayed is False
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    # The frozen admission replays whatever the thread became (a Retry).
    again = _admit(s["entry"].id, rows, {"active": [ray.id], "removed": []})
    assert again.replayed is True


def test_no_expectation_keeps_both_doors_unchanged(store):
    s = _setup()
    ray = _add(s["thread"].id, identity(s["project"].id, "a_ray"))
    _add(s["thread"].id, identity(s["project"].id, "a_bravo"))
    assert _admit(s["entry"].id, [{"thread_recipient_id": ray.id, "label": "ray"}]).replayed is False
