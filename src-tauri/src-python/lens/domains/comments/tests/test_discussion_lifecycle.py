"""Discussions follow their subject's lifecycle.

A ticket that is done or dropped (a decision decided or withdrawn) closes
every open discussion on it in the same write; a closed discussion is
readable and takes nothing new; nothing new opens on a terminal subject;
reopening the subject revives nothing; a one-time catch-up closes what was
already terminal before these rules.
"""
from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle,
    append,
    open_thread,
    project,
    run,
    store,  # noqa: F401  (fixture)
    task,
)
from lens.domains.comments.tests.test_comment_threads import _entries, _reopen
from lens.domains.comments.tests.test_decision_threads import decision, list_threads, open_decision_thread


@pytest.fixture(autouse=True)
def _quiet(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)
    monkeypatch.setattr("lens.domains.projects.action_columns.emit_change", lambda *a, **k: None, raising=False)


def move(task_id: str, status: str) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return run(action_item_update_impl(ActionItemUpdateArgs(id=task_id, patch={"status": status}), _FakeHandle()))


def threads_of(subject: dict[str, Any]) -> dict[str, Any]:
    return {page.thread.id: page.thread for page in list_threads(subject=subject).threads}


def task_subject(task_id: str) -> dict[str, Any]:
    return {"kind": "task", "v": 1, "taskId": task_id}


def decision_subject(decision_id: str) -> dict[str, Any]:
    return {"kind": "decision", "v": 1, "decisionId": decision_id}


def closures(db: Any) -> dict[str, tuple[Any, ...]]:
    with closing(sqlite3.connect(db)) as conn:
        return {row[0]: row[1:] for row in conn.execute(
            "SELECT thread_id, reason, cause, subject_ref FROM comment_thread_closures")}


def thread_events(store: dict[str, Any]) -> list[tuple[str | None, str]]:
    """Ticket and decision discussion changes, queued on the board lane (B3)."""
    return [(p.get("threadId"), p["change"]) for _key, p in thread_changes(store["lane"])]


def thread_notices(store: dict[str, Any]) -> list[dict[str, Any]]:
    return [p for name, p in store["events"] if name == "comment_threads_changed"]


# ---------------------------------------------------------------------------
# Rule 1: entering a terminal state closes every open discussion, same write
# ---------------------------------------------------------------------------

def test_a_task_moved_to_done_closes_both_open_discussions_with_a_reason(store) -> None:
    work = task()
    first, second = open_thread(work.id), open_thread(work.id)
    append(first.id, "Status?")
    store["events"].clear()
    store["lane"].clear()
    move(work.id, "done")
    shown = threads_of(task_subject(work.id))
    assert {shown[t.id].state for t in (first, second)} == {"closed"}
    assert all(shown[t.id].closed_at is not None for t in (first, second))
    assert {shown[t.id].closed_reason for t in (first, second)} == {"ticket done"}
    assert closures(store["db"]) == {
        first.id: ("ticket done", "subject", work.ref), second.id: ("ticket done", "subject", work.ref),
    }
    # Each closed discussion and the subject itself are queued on the board
    # lane in the same write (delivered after commit), with no notice.
    changes = thread_events(store)
    assert (first.id, "closed") in changes and (second.id, "closed") in changes
    assert (None, "subject_state") in changes
    assert thread_notices(store) == []


def test_cancelled_and_custom_dropped_or_done_columns_close_discussions_too(store) -> None:
    from lens.domains.projects.action_columns import action_column_create_impl
    from lens.schemas import ActionColumnCreateArgs

    owner = project()
    cancelled, wont, shipped = (task(owner.id, title) for title in ("A", "B", "C"))
    threads = {item.id: open_thread(item.id) for item in (cancelled, wont, shipped)}
    columns = run(action_column_create_impl(
        ActionColumnCreateArgs(project_scope=owner.id, name="Won't do", kind="dropped"), _FakeHandle()))
    wont_id = next(c.id for c in columns.columns if c.name == "Won't do")
    columns = run(action_column_create_impl(
        ActionColumnCreateArgs(project_scope=owner.id, name="Shipped", kind="done"), _FakeHandle()))
    shipped_id = next(c.id for c in columns.columns if c.name == "Shipped")
    move(cancelled.id, "cancelled")
    move(wont.id, wont_id)
    move(shipped.id, shipped_id)
    reasons = {item.id: threads_of(task_subject(item.id))[threads[item.id].id].closed_reason
               for item in (cancelled, wont, shipped)}
    assert reasons == {cancelled.id: "ticket cancelled", wont.id: "ticket cancelled", shipped.id: "ticket done"}


def test_re_kinding_or_deleting_a_column_into_done_closes_its_tickets_discussions(store) -> None:
    from lens.domains.projects.action_columns import (
        action_column_create_impl,
        action_column_delete_impl,
        action_column_update_impl,
    )
    from lens.schemas import ActionColumnCreateArgs, ActionColumnDeleteArgs, ActionColumnUpdateArgs

    owner = project()
    columns = run(action_column_create_impl(
        ActionColumnCreateArgs(project_scope=owner.id, name="Parked", kind="waiting"), _FakeHandle()))
    parked = next(c.id for c in columns.columns if c.name == "Parked")
    rekinded, deleted = task(owner.id, "A"), task(owner.id, "B")
    move(rekinded.id, parked)
    first = open_thread(rekinded.id)
    run(action_column_update_impl(
        ActionColumnUpdateArgs(project_scope=owner.id, id=parked, kind="done"), _FakeHandle()))
    assert threads_of(task_subject(rekinded.id))[first.id].state == "closed"
    move(deleted.id, "in_review")
    second = open_thread(deleted.id)
    run(action_column_delete_impl(
        ActionColumnDeleteArgs(project_scope=owner.id, id="in_review", destination_id="done"), _FakeHandle()))
    assert threads_of(task_subject(deleted.id))[second.id].state == "closed"


def test_moves_between_open_columns_close_nothing(store) -> None:
    work = task()
    thread = open_thread(work.id)
    for status in ("in_progress", "in_review", "blocked", "todo"):
        move(work.id, status)
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    assert closures(store["db"]) == {}


def test_a_decision_decided_or_withdrawn_closes_its_discussions(store) -> None:
    from lens.domains.projects.action_decisions import action_decision_answer_impl, action_decision_withdraw_impl
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionWithdrawArgs

    decided, withdrawn = decision(title="Pick a database"), decision(title="Pick a queue")
    first, second = open_decision_thread(decided.id), open_decision_thread(withdrawn.id)
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(
        id=decided.id, expected_revision=decided.revision, via="change", text="Postgres"), _FakeHandle()))
    run(action_decision_withdraw_impl(ActionDecisionWithdrawArgs(
        id=withdrawn.id, expected_revision=withdrawn.revision), _FakeHandle()))
    assert threads_of(decision_subject(decided.id))[first.id].closed_reason == "decision decided"
    assert threads_of(decision_subject(withdrawn.id))[second.id].closed_reason == "decision withdrawn"


# ---------------------------------------------------------------------------
# Rules 2-4: closed stays readable; nothing new on a terminal subject; no revival
# ---------------------------------------------------------------------------

def test_a_closed_discussion_stays_readable_and_refuses_new_entries_naming_the_reason(store) -> None:
    work = task()
    thread = open_thread(work.id)
    append(thread.id, "Kept")
    move(work.id, "done")
    assert [e.body for e in _entries(thread.id).entries] == ["Kept"]
    with pytest.raises(RuntimeError, match=r"is closed \(ticket done\)"):
        append(thread.id, "Late")
    assert [e.body for e in _entries(thread.id).entries] == ["Kept"]


def test_no_new_or_reopened_discussion_on_a_done_task(store) -> None:
    work = task()
    thread = open_thread(work.id)
    move(work.id, "done")
    with pytest.raises(RuntimeError, match=rf"^{work.ref} is done: reopen it to start a discussion$"):
        open_thread(work.id)
    with pytest.raises(RuntimeError, match=rf"^{work.ref} is done: reopen it to start a discussion$"):
        _reopen(thread.id)
    listed = list_threads(subject=task_subject(work.id))
    assert [page.thread.id for page in listed.threads] == [thread.id]
    assert listed.subject_closed == f"{work.ref} is done: reopen it to start a discussion"


def test_reopening_the_task_revives_nothing_and_allows_a_new_discussion(store) -> None:
    work = task()
    old = open_thread(work.id)
    move(work.id, "done")
    move(work.id, "in_progress")
    assert threads_of(task_subject(work.id))[old.id].state == "closed"
    with pytest.raises(RuntimeError, match="start a new discussion"):
        _reopen(old.id)
    fresh = open_thread(work.id)
    listed = list_threads(subject=task_subject(work.id))
    assert listed.subject_closed is None
    assert {page.thread.id: page.thread.state for page in listed.threads} == {old.id: "closed", fresh.id: "open"}
    append(fresh.id, "Back on it")


def test_a_decided_decision_allows_a_new_discussion_without_reopening(store) -> None:
    from lens.domains.projects.action_decisions import action_decision_answer_impl, action_decision_reopen_impl
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionReopenArgs

    asked = decision()
    old = open_decision_thread(asked.id)
    answered = run(action_decision_answer_impl(ActionDecisionAnswerArgs(
        id=asked.id, expected_revision=asked.revision, via="change", text="Postgres"), _FakeHandle()))
    fresh = open_decision_thread(asked.id)
    assert fresh.state == "open"
    run(action_decision_reopen_impl(ActionDecisionReopenArgs(
        id=asked.id, expected_revision=answered.decision.revision), _FakeHandle()))
    states = {t: s.state for t, s in threads_of(decision_subject(asked.id)).items()}
    assert states == {old.id: "closed", fresh.id: "open"}


def test_a_hand_closed_discussion_on_an_open_task_still_reopens(store) -> None:
    from lens.domains.comments.tests.test_comment_threads import _close

    work = task()
    thread = open_thread(work.id)
    _close(thread.id)
    assert _reopen(thread.id).state == "open"
    assert threads_of(task_subject(work.id))[thread.id].closed_reason is None


# ---------------------------------------------------------------------------
# Rule 5: the one-time, idempotent catch-up
# ---------------------------------------------------------------------------

def _seed_before_the_rules(db: Any) -> tuple[Any, ...]:
    """Open discussions on subjects that became terminal before these rules
    (written as an older Lens would have: no closure, still open)."""
    done, live = task(title="Done before"), task(title="Still open")
    kept = [open_thread(done.id), open_thread(done.id), open_thread(live.id)]
    asked = decision()
    kept.append(open_decision_thread(asked.id))
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE action_items SET status = 'done' WHERE id = ?", (done.id,))
        conn.execute("UPDATE action_decisions SET state = 'withdrawn' WHERE id = ?", (asked.id,))
        conn.execute("DELETE FROM comment_lifecycle_catch_up")
    return done, live, asked, kept


def test_the_catch_up_closes_already_terminal_discussions_once_and_records_the_count(store) -> None:
    from lens.stores.comment_lifecycle import count_catch_up
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    done, live, asked, (a, b, c, d) = _seed_before_the_rules(store["db"])
    with closing(sqlite3.connect(f"file:{store['db']}?mode=ro", uri=True)) as ro:
        assert count_catch_up(ro) == 3
    _connect_ui_cache_db().close()
    with closing(sqlite3.connect(store["db"])) as conn:
        assert conn.execute("SELECT closed_count FROM comment_lifecycle_catch_up").fetchall() == [(3,)]
        states = dict(conn.execute("SELECT id, state FROM comment_threads").fetchall())
    assert (states[a.id], states[b.id], states[c.id], states[d.id]) == ("closed", "closed", "open", "closed")
    assert {k: v[:2] for k, v in closures(store["db"]).items()} == {
        a.id: ("ticket done", "catch_up"), b.id: ("ticket done", "catch_up"), d.id: ("decision withdrawn", "catch_up"),
    }
    # Idempotent: later starts read one row and close nothing, even a new case.
    with closing(sqlite3.connect(store["db"])) as conn, conn:
        conn.execute("UPDATE action_items SET status = 'done' WHERE id = ?", (live.id,))
    _connect_ui_cache_db().close()
    with closing(sqlite3.connect(store["db"])) as conn:
        assert conn.execute("SELECT state FROM comment_threads WHERE id = ?", (c.id,)).fetchone() == ("open",)
        assert conn.execute("SELECT closed_count FROM comment_lifecycle_catch_up").fetchall() == [(3,)]


def test_a_fresh_store_records_a_catch_up_of_nothing(store) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    _connect_ui_cache_db().close()
    with closing(sqlite3.connect(store["db"])) as conn:
        assert conn.execute("SELECT closed_count FROM comment_lifecycle_catch_up").fetchall() == [(0,)]


def test_file_comments_have_no_terminal_state(store) -> None:
    from lens.stores.comment_lifecycle import subject_terminal

    with closing(sqlite3.connect(store["db"])) as conn:
        assert subject_terminal(conn, "file", "/tmp/a.md") == (None, None)


def test_deleting_a_task_with_its_discussions_removes_their_closure_records(store) -> None:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    work = task()
    open_thread(work.id)
    move(work.id, "done")
    assert len(closures(store["db"])) == 1
    run(action_item_delete_impl(ActionItemDeleteArgs(id=work.id, delete_threads=True), _FakeHandle()))
    assert closures(store["db"]) == {}


@pytest.mark.parametrize("decision", ["approved", "deferred"])
def test_install_window_review_survives_readback_and_leaves_its_discussion_open(store, decision):
    from lens.domains.projects.action_items import action_item_update_impl, action_items_list_impl
    from lens.schemas import ActionItemUpdateArgs

    work = task(project().id, "Update recorder")
    thread = open_thread(work.id)
    start = "2099-04-05T22:00"
    metadata = {
        "installWindowDecision": decision, "installWindowRequest": "Install the recorder.",
        "installWindowStart": start, "installWindowEnd": "",
        "installWindowDeferredUntil": 4079109600000 if decision == "deferred" else None,
    }
    note = "Install window approved." if decision == "approved" else "Install window moved."
    review = ActionItemUpdateArgs(id=work.id, expected_project_id=work.egregoreProjectId,
                                  expected_updated_at=work.updatedAt, update_note=note,
                                  patch={"scheduledStart": start, "metadata": metadata})
    run(action_item_update_impl(review, _FakeHandle()))
    reloaded = next(row for row in run(action_items_list_impl(_FakeHandle())).items if row.id == work.id)
    assert reloaded.metadata == metadata
    assert reloaded.scheduledStart == start
    assert reloaded.latestUpdate.body == note
    assert reloaded.status == work.status
    assert threads_of(task_subject(work.id))[thread.id].state == "open"


def test_followup_reply_reopens_decided_discussion_without_undoing_the_answer(store):
    from lens.domains.projects.action_decisions import action_decision_answer_impl, action_decisions_list_impl
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionsListArgs
    asked = decision(title="Database")
    thread = open_decision_thread(asked.id)
    answered = run(action_decision_answer_impl(ActionDecisionAnswerArgs(
        id=asked.id, expected_revision=asked.revision, via="change", text="Postgres"), _FakeHandle())).decision
    append(thread.id, "One more note")
    assert threads_of(decision_subject(asked.id))[thread.id].state == "open"
    current = run(action_decisions_list_impl(ActionDecisionsListArgs(), _FakeHandle())).decisions[0]
    assert current.answer == answered.answer and current.revision == answered.revision and current.state == "decided"
    assert _entries(thread.id).entries[-1].body == "One more note"


def test_replayed_agent_reply_does_not_reopen_a_decided_discussion(store):
    from lens.domains.projects.action_decisions import action_decision_answer_impl
    from lens.schemas import ActionDecisionAnswerArgs
    from lens.stores.comment_replies import append_agent_reply
    asked = decision(); thread = open_decision_thread(asked.id)
    with sqlite3.connect(store["db"]) as conn:
        append_agent_reply(conn, thread.id, "triager", "triager", "Before", provider_id="fake", message_id="one")
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=asked.id, expected_revision=1, via="change", text="Yes"), _FakeHandle()))
    with sqlite3.connect(store["db"]) as conn:
        assert append_agent_reply(conn, thread.id, "triager", "triager", "Before", provider_id="fake", message_id="one") is None
    assert threads_of(decision_subject(asked.id))[thread.id].state == "closed"
    with sqlite3.connect(store["db"]) as conn:
        assert append_agent_reply(conn, thread.id, "triager", "triager", "After", provider_id="fake", message_id="two")
    assert threads_of(decision_subject(asked.id))[thread.id].state == "open"


def test_board_close_item_closes_open_discussions_and_queues_thread_events(store) -> None:
    from lens.domains.board import store as board_store

    done_task = task(title="Board close done")
    abandoned_task = task(title="Board close abandon")
    t1, t2 = open_thread(done_task.id), open_thread(done_task.id)
    t3 = open_thread(abandoned_task.id)
    append(t1.id, "Ready for close")
    store["events"].clear()
    store["lane"].clear()

    board_store.close_item(item_id=done_task.id, actor="operator", actor_role="operator", outcome="done")
    board_store.close_item(item_id=abandoned_task.id, actor="operator", actor_role="operator", outcome="abandoned")

    shown_done = threads_of(task_subject(done_task.id))
    assert {shown_done[t.id].state for t in (t1, t2)} == {"closed"}
    assert {shown_done[t.id].closed_reason for t in (t1, t2)} == {"ticket done"}
    shown_abandoned = threads_of(task_subject(abandoned_task.id))
    assert shown_abandoned[t3.id].state == "closed"
    assert shown_abandoned[t3.id].closed_reason == "ticket cancelled"
    assert closures(store["db"]) == {
        t1.id: ("ticket done", "subject", done_task.ref),
        t2.id: ("ticket done", "subject", done_task.ref),
        t3.id: ("ticket cancelled", "subject", abandoned_task.ref),
    }
    changes = thread_events(store)
    assert (t1.id, "closed") in changes
    assert (t2.id, "closed") in changes
    assert (t3.id, "closed") in changes
    assert (None, "subject_state") in changes


def test_board_update_item_status_transitions_drive_discussion_lifecycle(store) -> None:
    from lens.domains.board import store as board_store

    work = task(title="Board update lifecycle")
    old = open_thread(work.id)
    store["lane"].clear()

    board_store.update_item(work.id, status="done")
    assert threads_of(task_subject(work.id))[old.id].state == "closed"
    assert closures(store["db"])[old.id] == ("ticket done", "subject", work.ref)
    assert (old.id, "closed") in thread_events(store)

    store["lane"].clear()
    board_store.update_item(work.id, status="todo")
    assert threads_of(task_subject(work.id))[old.id].state == "closed"
    assert (None, "subject_state") in thread_events(store)
    fresh = open_thread(work.id)
    assert fresh.state == "open"


def test_deferred_done_undo_preserves_open_discussion_and_reply_capability(store) -> None:
    from pathlib import Path
    from lens.domains.comments import lifecycle
    from lens.domains.comments.tests.test_comment_admission import admit, defaults, read_token, reply, scenario
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    ctx = scenario(store)
    work = ctx["task"]
    thread = ctx["thread"]
    entry = append(thread.id, "Check before accept")
    admitted = admit(store["db"], entry.id, defaults=defaults(ctx, "planner"))
    recipient = admitted.recipients[0]
    token = read_token(recipient.credential_path)

    # Accept writes terminal status immediately while deferring discussion close.
    run(action_item_update_impl(
        ActionItemUpdateArgs(
            id=work.id,
            patch={"status": "done"},
            defer_discussion_close_ms=10_000,
        ),
        _FakeHandle(),
    ))
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    assert Path(recipient.credential_path).is_file()

    # Undo restores status and cancels pending close; reply rights stay intact.
    run(action_item_update_impl(
        ActionItemUpdateArgs(id=work.id, patch={"status": "in_review"}),
        _FakeHandle(),
    ))
    assert lifecycle.flush_due_closes(now=9_999_999_999.0) == 0
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    receipt = reply(store["db"], recipient.request_id, token, body="Still able to reply")
    assert receipt.request_id == recipient.request_id


def test_deferred_done_flushes_closure_and_revokes_capability_after_grace(store) -> None:
    import time
    from pathlib import Path
    from lens.domains.comments import lifecycle
    from lens.domains.comments.capabilities import ReplyRefused
    from lens.domains.comments.tests.test_comment_admission import admit, defaults, read_token, reply, scenario
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    ctx = scenario(store)
    work = ctx["task"]
    thread = ctx["thread"]
    entry = append(thread.id, "Check before accept")
    admitted = admit(store["db"], entry.id, defaults=defaults(ctx, "planner"))
    recipient = admitted.recipients[0]
    token = read_token(recipient.credential_path)

    run(action_item_update_impl(
        ActionItemUpdateArgs(
            id=work.id,
            patch={"status": "done"},
            defer_discussion_close_ms=10_000,
        ),
        _FakeHandle(),
    ))
    # Before grace expires, nothing closes.
    assert lifecycle.flush_due_closes(now=time.time() + 1.0) == 0
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    # After grace expires without Undo, discussion closes and capability is revoked.
    assert lifecycle.flush_due_closes(now=time.time() + 20.0) == 1
    assert threads_of(task_subject(work.id))[thread.id].state == "closed"
    assert not Path(recipient.credential_path).exists()
    with pytest.raises(ReplyRefused):
        reply(store["db"], recipient.request_id, token, body="Too late")


def test_editing_title_during_deferred_done_preserves_scheduled_close_and_refuses_stale_undo(store) -> None:
    import time
    from pathlib import Path
    from lens.domains.comments import lifecycle
    from lens.domains.comments.capabilities import ReplyRefused
    from lens.domains.comments.tests.test_comment_admission import admit, defaults, read_token, reply, scenario
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    ctx = scenario(store)
    work = ctx["task"]
    thread = ctx["thread"]
    entry = append(thread.id, "Check before accept")
    admitted = admit(store["db"], entry.id, defaults=defaults(ctx, "planner"))
    recipient = admitted.recipients[0]
    token = read_token(recipient.credential_path)

    accepted = run(action_item_update_impl(
        ActionItemUpdateArgs(id=work.id, patch={"status": "done"}, defer_discussion_close_ms=5_000),
        _FakeHandle(),
    ))
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    assert Path(recipient.credential_path).is_file()

    # Editing the title while still terminal inside the grace window must NOT close early.
    renamed = run(action_item_update_impl(
        ActionItemUpdateArgs(id=work.id, patch={"title": "Renamed after accept"}),
        _FakeHandle(),
    ))
    assert threads_of(task_subject(work.id))[thread.id].state == "open"
    assert Path(recipient.credential_path).is_file()

    # Undo against the pre-edit revision is refused.
    with pytest.raises(RuntimeError, match="changed"):
        run(action_item_update_impl(
            ActionItemUpdateArgs(
                id=work.id,
                patch={"status": "in_review"},
                expected_updated_at=accepted.updatedAt,
            ),
            _FakeHandle(),
        ))

    # Once the original grace deadline passes, the scheduled close runs and revokes replies.
    assert lifecycle.flush_due_closes(now=time.time() + 10.0) == 1
    assert threads_of(task_subject(work.id))[thread.id].state == "closed"
    assert not Path(recipient.credential_path).exists()
    with pytest.raises(ReplyRefused):
        reply(store["db"], recipient.request_id, token, body="Too late")

    # A delayed Undo after the close already ran is refused; ticket stays done and thread stays closed.
    with pytest.raises(RuntimeError, match="Undo window ended"):
        run(action_item_update_impl(
            ActionItemUpdateArgs(
                id=work.id,
                patch={"status": "in_review"},
                expected_updated_at=renamed.updatedAt,
                require_pending_discussion_close=True,
            ),
            _FakeHandle(),
        ))
    assert threads_of(task_subject(work.id))[thread.id].state == "closed"
