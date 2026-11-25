"""Link proofs, enforced in the store (explicit-choice successor 4, Bravo
2026-11-24): ``comments.recipient_add`` and a NEW ``comments.entry_admit``
take an optional ``expected_links``: the exact runtime links the person
chose at the click (link id and exact identity). Inside the write
transaction, before any mutation or event, each one must still be the
project's CURRENT link for that identity (a link replaced by another for the
same identity is not), the row being added or admitted must have one, and
the whole chosen set is checked on every write. Otherwise the write refuses
with ``comment_link_changed``: nothing is added or admitted, and no other
link is frozen in its place. A frozen admission's replay is not refused.
Omitted: the doors are unchanged."""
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


def _admit(entry_id: str, rows: list[dict[str, str]], links: list[dict[str, Any]] | None = None) -> Any:
    from lens.domains.comments.delivery import comment_entry_admit_impl
    from lens.schemas import CommentEntryAdmitArgs

    args: dict[str, Any] = {"entry_id": entry_id, "recipients": rows}
    if links is not None:
        args["expected_links"] = links
    return run(comment_entry_admit_impl(CommentEntryAdmitArgs(**args), _FakeHandle()))


def _setup(store: dict[str, Any]) -> dict[str, Any]:
    proj = project("Nexus")
    for target in ("a_ray", "a_bravo", "a_triage"):
        link(proj.id, target)
    work = task(proj.id, title="Fix it")
    thread = open_thread(work.id, [])
    entry = append(thread.id, "Please look", kind="note")
    ids = {target: _link_id(store["db"], proj.id, target) for target in ("a_ray", "a_bravo", "a_triage")}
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
    _swap(s, "a_bravo")
    before = len(store["events"])
    with pytest.raises(RuntimeError, match="comment_link_changed") as raised:
        _add(s["thread"].id, s["who"]["a_bravo"], [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])])
    assert getattr(raised.value, "code", None) == "comment_link_changed"
    assert thread_recipients(s["thread"].id) == []
    assert len(store["events"]) == before


def test_each_registration_checks_the_whole_chosen_set(store):
    s = _setup(store) | {"db": store["db"]}
    chosen = [_proof(s["ids"][t], s["who"][t]) for t in ("a_triage", "a_bravo")]
    _unlink(s["project"].id, s["ids"]["a_bravo"])
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _add(s["thread"].id, s["who"]["a_triage"], chosen)
    assert thread_recipients(s["thread"].id) == []


def test_a_registration_without_a_proof_for_its_identity_is_refused(store):
    s = _setup(store) | {"db": store["db"]}
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _add(s["thread"].id, s["who"]["a_ray"], [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])])
    assert thread_recipients(s["thread"].id) == []


def test_a_new_admission_whose_chosen_link_was_replaced_is_refused_and_freezes_no_link(store):
    s = _setup(store) | {"db": store["db"]}
    board = _add(s["thread"].id, s["who"]["a_bravo"])
    _swap(s, "a_bravo")
    before = len(store["events"])
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _admit(s["entry"].id, [{"thread_recipient_id": board.id, "label": "bravo"}], [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])])
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert _frozen_links(store["db"]) == []
    assert len(store["events"]) == before


def test_a_new_admission_needs_a_proof_for_every_row(store):
    s = _setup(store) | {"db": store["db"]}
    ray = _add(s["thread"].id, s["who"]["a_ray"])
    board = _add(s["thread"].id, s["who"]["a_bravo"])
    rows = [{"thread_recipient_id": ray.id, "label": "ray"}, {"thread_recipient_id": board.id, "label": "bravo"}]
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _admit(s["entry"].id, rows, [_proof(s["ids"]["a_ray"], s["who"]["a_ray"])])
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_current_proofs_add_and_admit_and_freeze_exactly_the_chosen_link(store):
    s = _setup(store) | {"db": store["db"]}
    proof = [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])]
    board = _add(s["thread"].id, s["who"]["a_bravo"], proof)
    admitted = _admit(s["entry"].id, [{"thread_recipient_id": board.id, "label": "bravo"}], proof)
    assert admitted.replayed is False
    assert _frozen_links(store["db"]) == [s["ids"]["a_bravo"]]


def test_a_frozen_replay_is_never_refused_for_its_links(store):
    s = _setup(store) | {"db": store["db"]}
    proof = [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])]
    board = _add(s["thread"].id, s["who"]["a_bravo"], proof)
    rows = [{"thread_recipient_id": board.id, "label": "bravo"}]
    _admit(s["entry"].id, rows, proof)
    _swap(s, "a_bravo")
    assert _admit(s["entry"].id, rows, proof).replayed is True
    assert _frozen_links(store["db"]) == [s["ids"]["a_bravo"]]


def test_a_row_only_retry_carries_no_link_so_only_a_frozen_admission_replays(store):
    s = _setup(store) | {"db": store["db"]}
    board = _add(s["thread"].id, s["who"]["a_bravo"])
    rows = [{"thread_recipient_id": board.id, "label": "bravo"}]
    # No chosen link: a NEW admission is refused, nothing is admitted.
    with pytest.raises(RuntimeError, match="comment_link_changed"):
        _admit(s["entry"].id, rows, [])
    assert db_rows(store["db"], "comment_entry_admissions") == []
    # Once admitted (with its link), the same row-only Retry replays.
    _admit(s["entry"].id, rows, [_proof(s["ids"]["a_bravo"], s["who"]["a_bravo"])])
    assert _admit(s["entry"].id, rows, []).replayed is True
