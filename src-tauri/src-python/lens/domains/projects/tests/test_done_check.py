import pytest

from lens.domains.projects.tests.test_action_columns import (
    _create,
    _list,
    _run,
    _FakeHandle,
    events,
)


def command(item, actor="builder", **fields):
    from lens.domains.projects.done_check import ticket_command_impl
    from lens.schemas.projects import (
        TicketDoneCheckArgs,
        TicketReviewArgs,
        TicketNudgeArgs,
    )

    cls = (
        TicketDoneCheckArgs
        if "answer" in fields
        else TicketReviewArgs
        if "verdict" in fields
        else TicketNudgeArgs
    )
    body = cls(
        item_id=item.id,
        expected_project_id=item.egregoreProjectId,
        expected_updated_at=item.updatedAt,
        **fields,
    )
    return _run(
        ticket_command_impl(
            body,
            _FakeHandle(),
            actor=actor,
            name=actor,
            role="service" if actor == "service" else "agent",
        )
    )


def ticket():
    return _create(
        "Check completion",
        status="in_progress",
        assignee={"type": "profile", "id": "builder"},
    )


@pytest.fixture(autouse=True)
def advance_clock(monkeypatch):
    import time

    original = time.time
    offset = 0

    def advance():
        nonlocal offset
        offset += 21

    monkeypatch.setattr(time, "time", lambda: original() + offset)
    return advance


def ask(item, request="initial"):
    command(
        item,
        "service",
        operation="ask",
        note="Idle after turn",
        request_id=request,
        assignee="builder",
    )
    return _list()[item.id]


def test_claim_is_only_a_review_and_rejection_resumes(events, advance_clock):
    item = ask(ticket())
    command(item, answer="no", note="still building")
    item = _list()[item.id]
    assert item.status == "in_progress"
    advance_clock()
    claim = command(ask(item, "next"), answer="yes", reviewer_id="reviewer")
    item = _list()[item.id]
    assert item.status == "in_review"
    command(item, "reviewer", verdict="reject", round_ref=claim["roundRef"])
    assert _list()[item.id].status == "in_progress"
    from lens.domains.board.store import list_review_rounds

    assert list_review_rounds(item.id)[-1]["verdict"] == "HOLD"


def test_first_answer_wins_and_expiry_is_enforced(events, monkeypatch, advance_clock):
    from lens.domains.projects import done_check

    item = ask(ticket())
    advance_clock()
    with pytest.raises(ValueError, match="already pending"):
        ask(item, "duplicate")
    with pytest.raises(ValueError, match="assignee"):
        command(item, "other", answer="yes")
    command(item, answer="no")
    with pytest.raises(ValueError, match="unexpired"):
        command(_list()[item.id], answer="yes", request_id="initial")
    item = ask(_list()[item.id], "again")
    with pytest.raises(ValueError, match="unexpired"):
        command(item, answer="yes", request_id="initial")
    future = done_check.time.time() + 901
    monkeypatch.setattr(done_check.time, "time", lambda: future)
    with pytest.raises(ValueError, match="unexpired"):
        command(item, answer="yes")
    command(
        item,
        "service",
        operation="expire",
        note="expired",
        request_id="again",
        assignee="builder",
    )
    ask(_list()[item.id], "replacement")


def test_close_requires_independent_verdict_and_merge(events, advance_clock):
    from lens.domains.projects.tests.test_action_columns import _update

    item = ask(ticket())
    claim = command(item, answer="yes", reviewer_id="reviewer")
    item = _list()[item.id]
    with pytest.raises(ValueError, match="independent"):
        command(item, verdict="pass", round_ref=claim["roundRef"])
    with pytest.raises(ValueError, match="PASS"):
        command(
            item,
            "reviewer",
            verdict="merge",
            round_ref=claim["roundRef"],
            merge_commit="a" * 40,
        )
    command(item, "reviewer", verdict="pass", round_ref=claim["roundRef"])
    with pytest.raises(ValueError, match="merge"):
        _update(item.id, {"status": "done"})
    with pytest.raises(ValueError, match="attributed"):
        command(
            _list()[item.id],
            "reviewer",
            verdict="merge",
            round_ref=claim["roundRef"],
            merge_commit="a" * 40,
        )
    from lens.domains.board import store

    store.add_link(
        from_id=item.id,
        kind="implemented_in",
        to_type="merge_commit",
        to_ref="a" * 40,
        origin="auto",
    )
    command(
        _list()[item.id],
        "reviewer",
        verdict="merge",
        round_ref=claim["roundRef"],
        merge_commit="a" * 40,
    )
    assert _update(item.id, {"status": "done"}).status == "done"


def test_request_history_and_rate_guard(events):
    from lens.domains.projects.action_item_updates import action_item_updates_list_impl
    from lens.schemas.projects import ActionItemUpdatesListArgs

    item = ask(ticket())
    command(item, answer="no", note="Finishing the build")
    with pytest.raises(ValueError, match="cooldown"):
        ask(_list()[item.id], "too_fast")
    result = _run(
        action_item_updates_list_impl(
            ActionItemUpdatesListArgs(item_id=item.id, include_done_check=True),
            _FakeHandle(),
        )
    )
    assert [entry["action"] for entry in result.doneCheck["events"]] == ["ask", "no"]
    assert result.doneCheck["events"][0]["allowed"] == ["yes", "no"]
    assert result.updates[0].body.endswith("Finishing the build")


def test_dispatch_binds_identity_and_persists_the_answer(events, monkeypatch):
    from lens.domains.projects.service import ProjectsService
    from lens.domains.projects.ticket_caller import caller
    from lens.runtime.command import dispatch

    monkeypatch.setattr(
        "lens.log_bridge.install_frontend_log_handler", lambda *args: None
    )
    ProjectsService()
    item = ask(ticket())
    payload = dict(
        item_id=item.id,
        expected_project_id="",
        expected_updated_at=item.updatedAt,
        request_id="initial",
        answer="no",
    )
    with pytest.raises(Exception, match="verified local caller"):
        _run(dispatch("projects.ticket_done_check", payload, _FakeHandle()))
    token = caller.set(("builder", "agent"))
    try:
        result = _run(dispatch("projects.ticket_done_check", payload, _FakeHandle()))
        assert result["action"] == "no"
    finally:
        caller.reset(token)


def test_caller_requires_live_process_ancestry(monkeypatch):
    from lens.domains.projects import ticket_caller
    from types import SimpleNamespace
    import json

    row = dict(
        agentId="builder", registryActive=True, observedPidAlive=True, registryOsPid=15
    )
    monkeypatch.setattr(
        ticket_caller, "_ancestors", lambda pid: [(pid, "start"), (15, "parent")]
    )
    monkeypatch.setattr(
        ticket_caller.subprocess,
        "run",
        lambda *a, **kw: SimpleNamespace(
            returncode=0, stdout=json.dumps({"agents": [row]})
        ),
    )
    assert ticket_caller.identify(20, False) == ("builder", "agent")
    row["registryOsPid"] = 17
    with pytest.raises(ValueError):
        ticket_caller.identify(20, False)


def test_request_can_designate_independent_reviewer_without_project(events):
    item = ticket()
    command(
        item,
        "service",
        assignee="builder",
        reviewer_id="checker",
        request_id="ask",
        note="idle",
    )
    result = command(_list()[item.id], answer="yes")
    command(_list()[item.id], "checker", verdict="reject", round_ref=result["roundRef"])
    assert _list()[item.id].status == "in_progress"


def test_custom_done_column_cannot_bypass_review(events):
    from lens.domains.projects.tests.test_action_columns import _add, _project
    from lens.domains.board.store import update_item

    project = _project("Test scope")
    custom = _add(project, "Shipped", "done").columns[-1].id
    item = ask(
        _create(
            "Work",
            egregoreProjectId=project,
            status="in_progress",
            assignee={"type": "profile", "id": "builder"},
        )
    )
    with pytest.raises(ValueError, match="merge"):
        update_item(item.id, status=custom)


def test_receipts_are_request_bound_and_single_use(events, monkeypatch):
    import time

    item = ticket()

    def op(operation, request="initial", **kw):
        return command(
            _list()[item.id],
            "service",
            operation=operation,
            request_id=request,
            assignee="builder",
            note="receipt",
            **kw,
        )

    with pytest.raises(ValueError, match="independent"):
        op("ask", reviewer_id=" builder ")
    op("ask")
    with pytest.raises(ValueError, match="request"):
        op("escalate", "missing")
    op("sent")
    with pytest.raises(ValueError, match="Duplicate"):
        op("sent")
    command(_list()[item.id], answer="no")
    op("escalate")
    with pytest.raises(ValueError, match="Duplicate"):
        op("escalate")
    later = time.time() + 1000
    monkeypatch.setattr(time, "time", lambda: later)
    op("ask", "another")
    monkeypatch.setattr(time, "time", lambda: later + 901)
    with pytest.raises(ValueError, match="expired"):
        op("sent", "another")


def test_named_reviewer_gives_verdict_without_builder_claim_or_round_for_third_agent(events):
    from lens.domains.board.store import list_review_rounds
    from lens.domains.projects.tests.test_action_columns import _update

    third_owner = _create(
        "Third agent ticket",
        status="in_progress",
        assignee={"type": "profile", "id": "worker_third"},
    )
    # Put into review directly by a coordinator/operator without any done-check builder claim.
    _update(third_owner.id, {"status": "in_review", "reviewerId": "checker"})
    in_rev = _list()[third_owner.id]

    # The ticket's own builder and unrelated bystanders are refused.
    with pytest.raises(ValueError, match="independent"):
        command(in_rev, "worker_third", verdict="pass")
    with pytest.raises(ValueError, match="independent"):
        command(in_rev, "bystander", verdict="pass")

    # Named reviewer gives reject without --round: finds open round automatically.
    rej = command(in_rev, "checker", verdict="reject", note="Missing edge test")
    assert rej["status"] == "in_progress"
    assert rej["roundRef"] == list_review_rounds(third_owner.id)[-1]["roundRef"]
    assert list_review_rounds(third_owner.id)[-1]["verdict"] == "HOLD"

    # Re-enter review and pass without --round or builder claim; closing to done works cleanly.
    _update(third_owner.id, {"status": "in_review", "reviewerId": "checker"})
    passed = command(_list()[third_owner.id], "checker", verdict="pass", note="Verified cleanly")
    assert passed["status"] == "in_review"
    assert list_review_rounds(third_owner.id)[-1]["verdict"] == "PASS"
    # A pass can still become a stop, by the same reviewer only.
    with pytest.raises(ValueError, match="independent"):
        command(_list()[third_owner.id], "bystander", verdict="reject")
    second = command(_list()[third_owner.id], "checker", verdict="reject", note="Found one more")
    assert second["status"] == "in_progress"
    assert list_review_rounds(third_owner.id)[-1]["verdict"] == "HOLD"
    _update(third_owner.id, {"status": "in_review", "reviewerId": "checker"})
    command(_list()[third_owner.id], "checker", verdict="pass")
    assert _update(third_owner.id, {"status": "done"}).status == "done"


def test_a_ticket_nobody_owns_or_that_is_blocked_still_takes_the_verdict(events):
    from lens.domains.board.store import list_review_rounds
    from lens.domains.board import store
    from lens.domains.projects.action_items import _write_transaction
    from lens.domains.projects.tests.test_action_columns import _update

    item, blocker = _create("Nobody's ticket", status="in_progress"), _create("In the way", status="todo")
    _update(item.id, {"status": "in_review", "reviewerId": "checker"})
    with _write_transaction() as conn:
        store._insert_link_conn(conn, from_id=blocker.id, kind="blocks", to_type="item", to_ref=item.id, to_version=None, metadata={}, now=1.0)
    assert command(_list()[item.id], "checker", verdict="pass")["status"] == "in_review"
    assert list_review_rounds(item.id)[-1]["verdict"] == "PASS"
