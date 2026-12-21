"""resolve decision and ticket owners by durable identity (agt_ / a_s_) at create and delivery."""
from __future__ import annotations

import json
import pytest

from lens.domains.comments.tests.test_comment_admission import GATEWAY, _FakeHandle, link, project, run, store


def _fake_members_dispatch(members, *, gateway_url=GATEWAY, connected=True):
    async def _dispatch(command: str, args: dict, app_handle):
        if command == "nexus.status":
            return {"connected": connected, "gatewayUrl": gateway_url}
        if command == "nexus.members":
            return {"members": members}
        raise RuntimeError(f"unexpected command: {command}")

    return _dispatch


def test_decision_create_and_metadata_resolve_name_to_live_headed_agent_id(store, monkeypatch):
    from lens.domains.projects.action_decisions import (
        action_decision_create_impl,
        action_decision_metadata_update_impl,
    )
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionMetadataUpdateArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {
                "agentId": "a_s_01234567008f2db411d777182ef90753",
                "name": "researcher",
                "sessionId": "s_01234567008f2db411d777182ef90753",
                "agent": "agy",
                "locality": "local",
                "presence": "online",
            },
            {
                "agentId": "agt_01JXYZ00000000000000000001",
                "name": "engineer",
                "sessionId": "s_engineer",
                "agent": "agy",
                "locality": "local",
                "presence": "online",
            },
        ]),
    )
    p = project()
    # Neither reviewer nor reviewer is linked in project_runtime_links, yet both resolve from live Nexus roster.
    created = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Delivery timeout?", asker={"kind": "agent", "id": "researcher"}),
            _FakeHandle(),
        )
    )
    assert created.asker is not None
    assert created.asker.id == "a_s_01234567008f2db411d777182ef90753"

    updated = run(
        action_decision_metadata_update_impl(
            ActionDecisionMetadataUpdateArgs(
                id=created.id, expected_revision=created.revision, asker={"kind": "agent", "id": "engineer"}
            ),
            _FakeHandle(),
        )
    )
    assert updated.status == "ok"
    assert updated.decision.asker is not None
    assert updated.decision.asker.id == "agt_01JXYZ00000000000000000001"


def test_decision_create_falls_back_to_runtime_links_and_fails_closed_on_ambiguity(store, monkeypatch):
    import sqlite3
    from lens.domains.projects.action_decisions import action_decision_create_impl
    from lens.schemas import ActionDecisionCreateArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()
    # Link reviewer with a durable a_s_ ID and label "reviewer".
    link(p.id, "a_s_01234567008f2db411d777182ef90753")
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE project_runtime_links SET metadata_json = ? WHERE project_id = ? AND target_id = ?",
            (json.dumps({"label": "researcher"}), p.id, "a_s_01234567008f2db411d777182ef90753"),
        )

    # Gateway offline -> resolves from project_runtime_links durable target_id.
    monkeypatch.setattr("lens.runtime.command.dispatch", _fake_members_dispatch([], connected=False))
    created = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Offline fallback?", asker={"kind": "agent", "id": "researcher"}),
            _FakeHandle(),
        )
    )
    assert created.asker is not None
    assert created.asker.id == "a_s_01234567008f2db411d777182ef90753"

    # Two live agents sharing the same name -> fail closed (do not guess either ID).
    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {"agentId": "agt_builder_1", "name": "builder", "agent": "agy", "presence": "online"},
            {"agentId": "agt_builder_2", "name": "builder", "agent": "claude", "presence": "online"},
        ]),
    )
    ambiguous = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Ambiguous?", asker={"kind": "agent", "id": "builder"}),
            _FakeHandle(),
        )
    )
    assert ambiguous.asker is not None
    assert ambiguous.asker.id == "builder"


def test_ticket_create_and_update_resolve_assignee_name_to_durable_agent_id(store, monkeypatch):
    from lens.domains.projects.action_items import action_item_create_impl, action_item_update_impl
    from lens.schemas import ActionItem, ActionItemAssignee, ActionItemCreateArgs, ActionItemUpdateArgs

    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {"agentId": "agt_researcher_live", "name": "researcher", "agent": "agy", "presence": "online"},
            {"agentId": "a_s_engineer_live", "name": "engineer", "agent": "agy", "presence": "online"},
        ]),
    )
    p = project()
    created = run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=ActionItem(
                    id="task-t1438-1",
                    title="Resolve owner identity for headed agents",
                    egregoreProjectId=p.id,
                    assignee=ActionItemAssignee(type="user", id="researcher"),
                    createdAt=1000,
                    updatedAt=1000,
                )
            ),
            _FakeHandle(),
        )
    )
    assert created.assignee.id == "agt_researcher_live"
    assert created.assignee.type == "profile"

    updated = run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=created.id,
                patch={"assignee": {"type": "user", "id": "engineer"}},
            ),
            _FakeHandle(),
        )
    )
    assert updated.assignee.id == "a_s_engineer_live"
    assert updated.assignee.type == "profile"

    # "agent" alias and existing legacy "user"-typed durable agent rows both become "profile".
    import sqlite3 as _sqlite3
    from lens.stores.scaffold_cache import _repair_agent_assignee_types

    with _sqlite3.connect(store["db"]) as conn:
        raw_item = json.loads(
            conn.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        raw_item["assignee"] = {"type": "user", "id": "a_s_engineer_live"}
        conn.execute(
            "UPDATE action_items SET assignee_json = ?, item_json = ? WHERE id = ?",
            (json.dumps(raw_item["assignee"]), json.dumps(raw_item), created.id),
        )
        assert _repair_agent_assignee_types(conn) == 1
        repaired_item = json.loads(
            conn.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        assert repaired_item["assignee"] == {"type": "profile", "id": "a_s_engineer_live"}
        assert _repair_agent_assignee_types(conn) == 0

        # End-to-end _connect_ui_cache_db() open with a legacy row must commit cleanly and
        # leave conn.in_transaction == False so ensure_comment_threads_schema succeeds.
        raw_item["assignee"] = {"type": "user", "id": "a_s_engineer_live"}
        conn.execute(
            "UPDATE action_items SET assignee_json = ?, item_json = ? WHERE id = ?",
            (json.dumps(raw_item["assignee"]), json.dumps(raw_item), created.id),
        )
        conn.commit()

    from lens.stores import scaffold_cache as _sc

    _sc._UI_CACHE_INITIALIZED.clear()
    reopened = _sc._connect_ui_cache_db()
    try:
        assert not reopened.in_transaction
        repaired_via_open = json.loads(
            reopened.execute("SELECT item_json FROM action_items WHERE id = ?", (created.id,)).fetchone()[0]
        )
        assert repaired_via_open["assignee"] == {"type": "profile", "id": "a_s_engineer_live"}
    finally:
        reopened.close()


def test_legacy_name_decision_outcome_resolves_to_linked_or_direct_unlinked_live_agent(store, monkeypatch):
    import sqlite3
    from lens.domains.projects.action_decisions import action_decision_answer_impl, action_decision_create_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionCreateArgs, DecisionOutcomePrepareArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()

    # Case 1: Existing legacy DB row with asker.id = "reviewer" (name), while reviewer IS linked with durable ID.
    link(p.id, "a_s_researcher_linked")
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE project_runtime_links SET metadata_json = ? WHERE project_id = ? AND target_id = ?",
            (json.dumps({"label": "researcher"}), p.id, "a_s_researcher_linked"),
        )
    monkeypatch.setattr("lens.runtime.command.dispatch", _fake_members_dispatch([], connected=False))
    d1 = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Legacy linked", asker={"kind": "agent", "id": "legacy"}),
            _FakeHandle(),
        )
    )
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("UPDATE action_decisions SET asker_json = ? WHERE id = ?", (json.dumps({"kind": "agent", "id": "researcher"}), d1.id))
    answered1 = run(
        action_decision_answer_impl(ActionDecisionAnswerArgs(id=d1.id, expected_revision=1, via="change", text="Ship"), _FakeHandle())
    ).decision
    msg1 = run(
        prepare_impl(
            DecisionOutcomePrepareArgs(
                id=d1.id,
                expected_revision=answered1.revision,
                recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "a_s_researcher_linked"},
            ),
            _FakeHandle(),
        )
    )
    assert msg1.recipient.target_id == "a_s_researcher_linked"

    # Case 2: Unlinked live headed agent (not in project_runtime_links at all) -> frozen as direct-agent recipient.
    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {"agentId": "agt_headed_reviewer", "name": "reviewer", "agent": "agy", "presence": "online"},
        ]),
    )
    d2 = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Unlinked headed", asker={"kind": "agent", "id": "reviewer"}),
            _FakeHandle(),
        )
    )
    assert d2.asker is not None and d2.asker.id == "agt_headed_reviewer"
    answered2 = run(
        action_decision_answer_impl(ActionDecisionAnswerArgs(id=d2.id, expected_revision=1, via="change", text="Approved"), _FakeHandle())
    ).decision
    direct_recipient = {
        "project_id": "",
        "kind": "direct-agent:lens.nexus",
        "source": GATEWAY,
        "target_id": json.dumps(["agt_headed_reviewer", None], separators=(",", ":")),
    }
    msg2 = run(
        prepare_impl(
            DecisionOutcomePrepareArgs(id=d2.id, expected_revision=answered2.revision, recipient=direct_recipient),
            _FakeHandle(),
        )
    )
    assert msg2.body == f"Decided {d2.ref}: Approved"
    assert msg2.recipient.kind == "direct-agent:lens.nexus"

    # Retargeting the frozen direct recipient to another agent is still refused.
    with pytest.raises(RuntimeError, match="cannot be changed"):
        run(
            prepare_impl(
                DecisionOutcomePrepareArgs(
                    id=d2.id,
                    expected_revision=answered2.revision,
                    recipient={**direct_recipient, "target_id": json.dumps(["agt_other", None], separators=(",", ":"))},
                ),
                _FakeHandle(),
            )
        )


def test_stale_project_link_does_not_shadow_live_headed_agent_on_outcome_freeze(store, monkeypatch):
    import sqlite3
    from lens.domains.projects.action_decisions import action_decision_answer_impl, action_decision_create_impl
    from lens.domains.projects.action_decision_outcomes import prepare_impl
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionCreateArgs, DecisionOutcomePrepareArgs

    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a: None, raising=False)
    p = project()
    # Stale project link for reviewer (a_s_reviewer_stale is absent from live Nexus members).
    link(p.id, "a_s_researcher_stale")
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE project_runtime_links SET metadata_json = ? WHERE project_id = ? AND target_id = ?",
            (json.dumps({"label": "researcher"}), p.id, "a_s_researcher_stale"),
        )

    # Legacy decision D-81 with name-only asker "reviewer".
    monkeypatch.setattr("lens.runtime.command.dispatch", _fake_members_dispatch([], connected=False))
    d = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Stale link shadow test", asker={"kind": "agent", "id": "temp"}),
            _FakeHandle(),
        )
    )
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("UPDATE action_decisions SET asker_json = ? WHERE id = ?", (json.dumps({"kind": "agent", "id": "researcher"}), d.id))

    # Live Nexus now has headed reviewer under agt_reviewer_headed (a_s_reviewer_stale is gone).
    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {"agentId": "agt_researcher_headed", "name": "researcher", "agent": "agy", "presence": "online"},
        ]),
    )
    answered = run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d.id, expected_revision=1, via="change", text="Proceed"),
            _FakeHandle(),
        )
    ).decision
    direct_recipient = {
        "project_id": "",
        "kind": "direct-agent:lens.nexus",
        "source": GATEWAY,
        "target_id": json.dumps(["agt_researcher_headed", None], separators=(",", ":")),
    }
    prepared = run(
        prepare_impl(
            DecisionOutcomePrepareArgs(id=d.id, expected_revision=answered.revision, recipient=direct_recipient),
            _FakeHandle(),
        )
    )
    assert prepared.recipient.kind == "direct-agent:lens.nexus"
    assert prepared.recipient.target_id == json.dumps(["agt_researcher_headed", None], separators=(",", ":"))

    # Ambiguous same-name live agents must fail closed (never guess or fall back to stale link).
    d_ambig = run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p.id, title="Ambiguous live shadow", asker={"kind": "agent", "id": "temp"}),
            _FakeHandle(),
        )
    )
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("UPDATE action_decisions SET asker_json = ? WHERE id = ?", (json.dumps({"kind": "agent", "id": "researcher"}), d_ambig.id))
    monkeypatch.setattr(
        "lens.runtime.command.dispatch",
        _fake_members_dispatch([
            {"agentId": "agt_researcher_1", "name": "researcher", "agent": "agy", "presence": "online"},
            {"agentId": "agt_researcher_2", "name": "researcher", "agent": "claude", "presence": "online"},
        ]),
    )
    ans_ambig = run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d_ambig.id, expected_revision=1, via="change", text="Wait"),
            _FakeHandle(),
        )
    ).decision
    with pytest.raises(RuntimeError, match="no deliverable asking identity"):
        run(
            prepare_impl(
                DecisionOutcomePrepareArgs(
                    id=d_ambig.id,
                    expected_revision=ans_ambig.revision,
                    recipient={"project_id": p.id, "kind": "nexus-agent", "source": GATEWAY, "target_id": "a_s_researcher_stale"},
                ),
                _FakeHandle(),
            )
        )
