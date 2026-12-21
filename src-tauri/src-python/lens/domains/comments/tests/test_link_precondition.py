"""Link proofs, enforced in the store (explicit-choice successor 4, Reviewer
): ``comments.recipient_add`` takes an optional ``expected_links``:
the exact runtime links the person chose at the click (link id and exact
identity). Inside the write transaction, before any mutation or event, each
one must still be the project's CURRENT link for that identity (a link
replaced by another for the same identity is not), the row being added must
have one, and the whole chosen set is checked on every write. Otherwise the
write refuses with ``comment_link_changed``: nothing is added. Omitted: the
door is unchanged.

A Send (``comments.entry_address``) carries no link proof: each row records
the project's current link for the resolved identity at Send, or none.
"""
from __future__ import annotations

import sqlite3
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


def _link_id(db: Any, project_id: str, target: str) -> str:
    conn = sqlite3.connect(db)
    try:
        return str(conn.execute(
            "SELECT id FROM project_runtime_links WHERE project_id = ? AND target_id = ?", (project_id, target)
        ).fetchone()[0])
    finally:
        conn.close()


def _unlink(project_id: str, link_id: str) -> None:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    run(remove_project_runtime_link_impl(RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id), _FakeHandle()))


def _proof(link_id: str, who: dict[str, str]) -> dict[str, Any]:
    return {"link_id": link_id, "recipient": who}


def _add(thread_id: str, who: dict[str, str], links: list[dict[str, Any]] | None = None) -> Any:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    args: dict[str, Any] = {"thread_id": thread_id, "recipient": who}
    if links is not None:
        args["expected_links"] = links
    return run(comment_recipient_add_impl(CommentRecipientAddArgs(**args), _FakeHandle()))


def _send(entry_id: str, who: list[tuple[dict[str, str], str]]) -> Any:
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    args = CommentEntryAddressArgs(entry_id=entry_id, recipients=[{"recipient": r, "label": l} for r, l in who])
    return run(comment_entry_address_impl(args, _FakeHandle()))


def _setup(store: dict[str, Any]) -> dict[str, Any]:
    proj = project("Nexus")
    for target in ("a_ray", "a_builder", "a_triager"):
        link(proj.id, target)
    work = task(proj.id, title="Fix it")
    thread = open_thread(work.id, [])
    entry = append(thread.id, "Please look", kind="note")
    ids = {target: _link_id(store["db"], proj.id, target) for target in ("a_ray", "a_builder", "a_triager")}
    who = {target: identity(proj.id, target) for target in ids}
    return {"project": proj, "thread": thread, "entry": entry, "ids": ids, "who": who}


def _swap(s: dict[str, Any], target: str) -> str:
    """Replace the link for ``target`` by another link with the same identity."""
    _unlink(s["project"].id, s["ids"][target])
    link(s["project"].id, target)
    fresh = _link_id(s["db"], s["project"].id, target)
    assert fresh != s["ids"][target]
    return fresh


def _frozen_links(db: Any) -> list[str]:
    conn = sqlite3.connect(db)
    try:
        return [str(row[0]) for row in conn.execute("SELECT link_id FROM comment_entry_recipients ORDER BY rowid")]
    finally:
        conn.close()


def test_a_registration_whose_chosen_link_was_replaced_is_refused_with_nothing_added(store):
    s = _setup(store) | {"db": store["db"]}
    _swap(s, "a_builder")
    before = len(store["events"])
    with pytest.raises(RuntimeError, match="comment_link_changed") as raised:
        _add(s["thread"].id, s["who"]["a_builder"], [_proof(s["ids"]["a_builder"], s["who"]["a_builder"])])
    assert getattr(raised.value, "code", None) == "comment_link_changed"
    assert thread_recipients(s["thread"].id) == []
    assert len(store["events"]) == before


def test_each_registration_checks_the_whole_chosen_set(store):
    s = _setup(store) | {"db": store["db"]}
    chosen = [_proof(s["ids"][t], s["who"][t]) for t in ("a_triager", "a_builder")]
    _unlink(s["project"].id, s["ids"]["a_builder"])
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _add(s["thread"].id, s["who"]["a_triager"], chosen)
    assert thread_recipients(s["thread"].id) == []


def test_a_registration_without_a_proof_for_its_identity_is_refused(store):
    s = _setup(store) | {"db": store["db"]}
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _add(s["thread"].id, s["who"]["a_ray"], [_proof(s["ids"]["a_builder"], s["who"]["a_builder"])])
    assert thread_recipients(s["thread"].id) == []


def test_a_send_after_the_link_was_replaced_records_the_current_link(store):
    """Replaces 'a new admission whose chosen link was replaced is refused and freezes no link'."""
    s = _setup(store) | {"db": store["db"]}
    _add(s["thread"].id, s["who"]["a_builder"])
    fresh = _swap(s, "a_builder")
    _send(s["entry"].id, [(s["who"]["a_builder"], "builder")])
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert _frozen_links(store["db"]) == [fresh]


def test_a_send_needs_no_link_proof_for_any_recipient(store):
    """Replaces 'a new admission needs a proof for every row'."""
    s = _setup(store) | {"db": store["db"]}
    result = _send(s["entry"].id, [(s["who"]["a_ray"], "ray"), (s["who"]["a_builder"], "builder")])
    assert [r.recipient.target_id for r in result.recipients] == ["a_ray", "a_builder"]
    assert _frozen_links(store["db"]) == [s["ids"]["a_ray"], s["ids"]["a_builder"]]


def test_a_current_proof_adds_and_the_send_records_that_current_link(store):
    """Replaces 'current proofs add and admit and freeze exactly the chosen link'."""
    s = _setup(store) | {"db": store["db"]}
    proof = [_proof(s["ids"]["a_builder"], s["who"]["a_builder"])]
    _add(s["thread"].id, s["who"]["a_builder"], proof)
    _send(s["entry"].id, [(s["who"]["a_builder"], "builder")])
    assert _frozen_links(store["db"]) == [s["ids"]["a_builder"]]


def test_a_later_send_after_a_link_swap_reuses_the_row_and_its_recorded_link(store):
    """Replaces 'a frozen replay is never refused for its links'."""
    s = _setup(store) | {"db": store["db"]}
    first = _send(s["entry"].id, [(s["who"]["a_builder"], "builder")])
    _swap(s, "a_builder")
    again = _send(s["entry"].id, [(s["who"]["a_builder"], "builder")])
    assert again.recipients[0].snapshot_id == first.recipients[0].snapshot_id
    assert _frozen_links(store["db"]) == [s["ids"]["a_builder"]]


def test_a_send_to_an_agent_without_a_link_is_recorded_without_one(store):
    """Replaces 'a row-only retry carries no link so only a frozen admission replays'."""
    s = _setup(store) | {"db": store["db"]}
    _unlink(s["project"].id, s["ids"]["a_builder"])
    (row,) = _send(s["entry"].id, [(s["who"]["a_builder"], "builder")]).recipients
    assert row.recipient.target_id == "a_builder"
    assert _frozen_links(store["db"]) == ["None"]
    assert db_rows(store["db"], "comment_entry_admissions") == []
