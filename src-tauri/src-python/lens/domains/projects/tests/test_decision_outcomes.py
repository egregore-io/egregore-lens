from lens.domains.comments.tests.test_comment_admission import store, run, project, link, GATEWAY, _FakeHandle
from lens.domains.comments.tests.test_decision_threads import open_decision_thread
from lens.domains.comments.tests.test_comment_threads import _entries
import pytest


def test_decide_then_notify_uses_a_durable_direct_message_without_an_open_thread(store, monkeypatch):
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl, receipt_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, DecisionOutcomePrepareArgs, DecisionOutcomeReceiptArgs
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project(); link(p.id, "triager")
    d = run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=p.id, title="Pick", asker={"kind":"agent", "id":"triager"}), _FakeHandle()))
    thread = open_decision_thread(d.id)
    answered = run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text="Yes"), _FakeHandle())).decision
    assert _entries(thread.id).entries[-1].kind == "system"
    args = DecisionOutcomePrepareArgs(id=d.id, expected_revision=answered.revision, recipient={"project_id":p.id,"kind":"nexus-agent","source":GATEWAY,"target_id":"triager"})
    message = run(prepare_impl(args, _FakeHandle()))
    assert message.body == f"Decided {d.ref}: Yes"
    assert message.delivery_key and message.status == "pending"
    failed = run(receipt_impl(DecisionOutcomeReceiptArgs(id=message.id, status="failed", detail="offline"), _FakeHandle()))
    assert failed.status == "failed"
    retry = run(prepare_impl(args, _FakeHandle()))
    assert retry.id == message.id and retry.body == message.body and retry.delivery_key == message.delivery_key
    sent = run(receipt_impl(DecisionOutcomeReceiptArgs(id=message.id, status="accepted_by_bus", provider_id="lens.nexus", message_id="m1"), _FakeHandle()))
    assert sent.status == "accepted_by_bus"
    # An older failure arriving last cannot downgrade acceptance.
    assert run(receipt_impl(DecisionOutcomeReceiptArgs(id=message.id, status="failed", detail="late"), _FakeHandle())).status == "accepted_by_bus"
    with pytest.raises(RuntimeError, match="asking identity|linked"):
        run(prepare_impl(args.model_copy(update={"recipient":args.recipient.model_copy(update={"target_id":"builder"})}), _FakeHandle()))


def test_answer_owns_its_original_asker_even_after_metadata_and_a_later_answer(store, monkeypatch):
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl, action_decision_metadata_update_impl, action_decision_reopen_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, ActionDecisionMetadataUpdateArgs, ActionDecisionReopenArgs, DecisionOutcomePrepareArgs
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project(); link(p.id, "alpha"); link(p.id, "beta")
    d = run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=p.id, title="Pick", asker={"kind":"agent","id":"alpha"}), _FakeHandle()))
    answered = run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text="Original"), _FakeHandle())).decision
    changed = run(action_decision_metadata_update_impl(ActionDecisionMetadataUpdateArgs(id=d.id, expected_revision=2, asker={"kind":"agent","id":"beta"}), _FakeHandle())).decision
    recipient = {"project_id":p.id,"kind":"nexus-agent","source":GATEWAY,"target_id":"alpha"}
    args = DecisionOutcomePrepareArgs(id=d.id, expected_revision=answered.revision, recipient=recipient)
    with pytest.raises(RuntimeError, match="asking identity|target"):
        run(prepare_impl(args.model_copy(update={"recipient":args.recipient.model_copy(update={"target_id":"beta"})}), _FakeHandle()))
    original = run(prepare_impl(args, _FakeHandle()))
    assert original.recipient.target_id == "alpha" and original.body.endswith("Original")
    reopened = run(action_decision_reopen_impl(ActionDecisionReopenArgs(id=d.id, expected_revision=changed.revision), _FakeHandle())).decision
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id, expected_revision=reopened.revision, via="change", text="Later"), _FakeHandle()))
    recovered = run(prepare_impl(args.model_copy(update={"answer_id":answered.answer.id}), _FakeHandle()))
    assert recovered.id == original.id and recovered.answer_id == answered.answer.id and recovered.body == original.body


def test_later_metadata_cannot_assign_an_asker_to_an_answer_with_no_target(store, monkeypatch):
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl, action_decision_metadata_update_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, ActionDecisionMetadataUpdateArgs, DecisionOutcomePrepareArgs
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p=project(); link(p.id,"alpha")
    d=run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=p.id,title="Pick"),_FakeHandle()))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id,expected_revision=1,via="change",text="Yes"),_FakeHandle()))
    run(action_decision_metadata_update_impl(ActionDecisionMetadataUpdateArgs(id=d.id,expected_revision=2,asker={"kind":"agent","id":"alpha"}),_FakeHandle()))
    with pytest.raises(RuntimeError,match="captured"):
        run(prepare_impl(DecisionOutcomePrepareArgs(id=d.id,expected_revision=2,recipient={"project_id":p.id,"kind":"nexus-agent","source":GATEWAY,"target_id":"alpha"}),_FakeHandle()))


def test_parent_format_notification_without_a_captured_link_never_becomes_sendable(store, monkeypatch):
    import sqlite3
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, DecisionOutcomePrepareArgs
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change",lambda *a:None, raising=False)
    p=project();link(p.id,"alpha")
    d=run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=p.id,title="Pick",asker={"kind":"agent","id":"alpha"}),_FakeHandle()))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id,expected_revision=1,via="change",text="Yes"),_FakeHandle()))
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("UPDATE action_decision_outcomes SET link_row_id = NULL WHERE decision_id = ?",(d.id,))
        conn.execute("DELETE FROM project_runtime_links WHERE project_id = ?",(p.id,))
    with pytest.raises(RuntimeError,match="captured|linked"):
        run(prepare_impl(DecisionOutcomePrepareArgs(id=d.id,expected_revision=2,recipient={"project_id":p.id,"kind":"nexus-agent","source":GATEWAY,"target_id":"alpha"}),_FakeHandle()))


def test_scheduler_flushes_pending_and_failed_decision_outcomes(store, monkeypatch):
    from lens.domains.board.scheduler import BoardScheduler
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, DecisionOutcomePrepareArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()
    link(p.id, "alpha")
    d = run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=p.id, title="Ship", asker={"kind": "agent", "id": "alpha"}), _FakeHandle()))
    answered = run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text="Go"), _FakeHandle())).decision
    outcome = run(prepare_impl(DecisionOutcomePrepareArgs(id=d.id, expected_revision=answered.revision, recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "alpha"}), _FakeHandle()))

    calls = []
    def failing_sender(target, body, *, priority, idempotency_key):
        calls.append((target, body, priority, idempotency_key))
        raise RuntimeError("offline")

    sender = failing_sender
    scheduler = BoardScheduler(sender_factory=lambda: sender, runtime_facts_provider=lambda: {})
    scheduler.run_once(now_ms=1000)
    assert len(calls) == 1
    assert calls[0][0] == "alpha" and calls[0][3] == outcome.delivery_key

    def ok_sender(target, body, *, priority, idempotency_key):
        calls.append((target, body, priority, idempotency_key))
        return "msg-99"

    sender = ok_sender
    scheduler.run_once(now_ms=6000)
    scheduler.delivery_ready("other")
    scheduler.run_once(now_ms=11000)
    assert len(calls) == 1
    scheduler.delivery_ready("alpha")
    scheduler.run_once(now_ms=11001)
    assert len(calls) == 2
    assert calls[1][3] == outcome.delivery_key
    assert run(prepare_impl(DecisionOutcomePrepareArgs(id=d.id, expected_revision=answered.revision, recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "alpha"}), _FakeHandle())).status == "accepted_by_bus"


def test_stale_recipient_links_are_marked_unknown_and_never_block_valid_answers(store, monkeypatch):
    import sqlite3
    from lens.domains.board.scheduler import BoardScheduler
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, DecisionOutcomePrepareArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()
    link(p.id, "alpha")
    stale_ids = []
    for idx in range(20):
        d = run(action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title=f"Stale {idx}", asker={"kind": "agent", "id": "alpha"}),
            _FakeHandle(),
        ))
        answered = run(action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text=f"Old {idx}"),
            _FakeHandle(),
        )).decision
        outcome = run(prepare_impl(
            DecisionOutcomePrepareArgs(
                id=d.id,
                expected_revision=answered.revision,
                recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "alpha"},
            ),
            _FakeHandle(),
        ))
        stale_ids.append(outcome.id)
    with sqlite3.connect(store["db"]) as conn:
        conn.executemany(
            "UPDATE action_decision_outcomes SET link_row_id = 'retired-link' WHERE id = ?",
            [(oid,) for oid in stale_ids],
        )

    valid_keys = []
    for idx in range(5):
        d = run(action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title=f"Valid {idx}", asker={"kind": "agent", "id": "alpha"}),
            _FakeHandle(),
        ))
        answered = run(action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text=f"Now {idx}"),
            _FakeHandle(),
        )).decision
        outcome = run(prepare_impl(
            DecisionOutcomePrepareArgs(
                id=d.id,
                expected_revision=answered.revision,
                recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "alpha"},
            ),
            _FakeHandle(),
        ))
        valid_keys.append(outcome.delivery_key)

    sent_keys = []
    def ok_sender(target, body, *, priority, idempotency_key):
        sent_keys.append(idempotency_key)
        return f"msg-{len(sent_keys)}"

    BoardScheduler(sender_factory=lambda: ok_sender, runtime_facts_provider=lambda: {}).run_once(now_ms=1000)
    assert sent_keys == valid_keys
    with sqlite3.connect(store["db"]) as conn:
        stale_statuses = {
            row[0]
            for row in conn.execute(
                "SELECT status FROM action_decision_outcomes WHERE link_row_id = 'retired-link'"
            ).fetchall()
        }
    assert stale_statuses == {"unknown"}


def test_scheduler_routes_decision_outcomes_to_their_captured_source_gateway(store, monkeypatch):
    from lens.domains.board.scheduler import BoardScheduler
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs, AddProjectRuntimeLinkArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "https://wrong-current.example")
    first_source = "https://first-gateway.example"
    second_source = "https://second-gateway.example"
    p = project()
    run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=p.id, kind="nexus-agent", source=first_source, target_id="alpha",
    ), _FakeHandle()))
    run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=p.id, kind="nexus-agent", source=second_source, target_id="beta",
    ), _FakeHandle()))
    d1 = run(action_decision_create_impl(
        ActionDecisionCreateArgs(project_id=p.id, title="One", asker={"kind": "agent", "id": "alpha"}),
        _FakeHandle(),
    ))
    d2 = run(action_decision_create_impl(
        ActionDecisionCreateArgs(project_id=p.id, title="Two", asker={"kind": "agent", "id": "beta"}),
        _FakeHandle(),
    ))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d1.id, expected_revision=1, via="change", text="A"), _FakeHandle()))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d2.id, expected_revision=1, via="change", text="B"), _FakeHandle()))

    routed = []
    def fake_make_sender(_app, *, gateway_url=None):
        def _send(target, body, *, priority, idempotency_key):
            routed.append((gateway_url, target, body))
            return f"msg-{target}"
        return _send

    monkeypatch.setattr("lens.domains.board.delivery.make_nexus_sender", fake_make_sender)
    BoardScheduler(runtime_facts_provider=lambda: {}).run_once(now_ms=1000)
    assert routed == [
        (first_source, "alpha", f"Decided {d1.ref}: A"),
        (second_source, "beta", f"Decided {d2.ref}: B"),
    ]


def test_unlinking_second_recipient_while_first_sends_never_delivers_to_second(store, monkeypatch):
    import sqlite3
    from lens.domains.board.scheduler import BoardScheduler
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()
    link(p.id, "alpha")
    link(p.id, "beta")
    d1 = run(action_decision_create_impl(
        ActionDecisionCreateArgs(project_id=p.id, title="First", asker={"kind": "agent", "id": "alpha"}),
        _FakeHandle(),
    ))
    d2 = run(action_decision_create_impl(
        ActionDecisionCreateArgs(project_id=p.id, title="Second", asker={"kind": "agent", "id": "beta"}),
        _FakeHandle(),
    ))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d1.id, expected_revision=1, via="change", text="A"), _FakeHandle()))
    run(action_decision_answer_impl(ActionDecisionAnswerArgs(id=d2.id, expected_revision=1, via="change", text="B"), _FakeHandle()))

    delivered = []
    def sender(target, body, *, priority, idempotency_key):
        delivered.append(target)
        if target == "alpha":
            with sqlite3.connect(store["db"]) as conn:
                conn.execute("DELETE FROM project_runtime_links WHERE project_id = ? AND target_id = 'beta'", (p.id,))
        return f"msg-{target}"

    BoardScheduler(sender_factory=lambda: sender, runtime_facts_provider=lambda: {}).run_once(now_ms=1000)
    assert delivered == ["alpha"]
    with sqlite3.connect(store["db"]) as conn:
        beta_status = conn.execute(
            "SELECT status FROM action_decision_outcomes WHERE decision_id = ?",
            (d2.id,),
        ).fetchone()[0]
    assert beta_status == "unknown"
