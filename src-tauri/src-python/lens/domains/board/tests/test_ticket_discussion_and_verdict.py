"""Tests for ticket discussion targeting and exact-version review verdicts."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens.domains.board import hooks as board_hooks
from lens.domains.board import store as board_store
from lens.domains.projects import action_item_updates
from lens.domains.projects import done_check
from lens.domains.projects import role_policies
from lens.schemas.projects import ActionItemUpdateAddArgs, TicketReviewArgs
from lens.stores import scaffold_cache
from lens.stores.board_schema import ensure_board_schema


@pytest.fixture()
def temp_board_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", db_path)
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
    finally:
        conn.close()
    return db_path


def test_ticket_review_args_accepts_commit_sha_and_rejects_non_hex() -> None:
    short = TicketReviewArgs(
        item_id="i1",
        expected_project_id="p1",
        expected_updated_at=1,
        verdict="pass",
        commit="a1b2c3d",
    )
    assert short.commit == "a1b2c3d"
    full_sha = "a1b2c3d4" * 5
    full = TicketReviewArgs(
        item_id="i1",
        expected_project_id="p1",
        expected_updated_at=1,
        verdict="pass",
        commit=full_sha,
    )
    assert full.commit == full_sha
    with pytest.raises(Exception):
        TicketReviewArgs(
            item_id="i1",
            expected_project_id="p1",
            expected_updated_at=1,
            verdict="pass",
            commit="not-a-sha!",
        )


def test_pass_verdict_records_exact_commit_receipt_in_event_extra(temp_board_db: Path) -> None:
    ticket = board_store.create_item(
        title="Exact verdict version",
        item_type="ticket",
        project_id="proj_v",
        owner="builder_a",
        actor="pm_a",
    )
    round_res = board_store.start_review_round(
        item_id=ticket["id"],
        reviewer_id="reviewer_a",
        actor="builder_a",
    )
    full_sha = "deadbeef" * 5
    verdict_res = board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=round_res["roundRef"],
        verdict="PASS",
        body="Looks good",
        receipt=full_sha,
        actor="reviewer_a",
    )
    board_hooks.process_event(verdict_res["event"], now_ms=10_000)
    intents = board_hooks.list_hook_intents(item_id=ticket["id"])
    pass_intents = [i for i in intents if i["rule"] == "pass"]
    assert pass_intents
    for intent in pass_intents:
        assert "deadbeef" in intent["payload"]["body"]
        assert intent["payload"]["receipt"] == full_sha


def test_discussion_reply_notifies_only_counterparty_without_duplicates(temp_board_db: Path) -> None:
    ticket = board_store.create_item(
        title="Discussion routing",
        item_type="ticket",
        project_id="proj_d",
        owner="builder_d",
        actor="pm_d",
    )
    board_store.start_review_round(
        item_id=ticket["id"],
        reviewer_id="reviewer_d",
        actor="builder_d",
    )

    # 1. Builder posts a note without @mention -> notifies ONLY reviewer_d.
    board_hooks.process_event(
        {
            "id": "ev_disc_1",
            "type": "item.commented",
            "key": ticket["id"],
            "payload": {
                "itemId": ticket["id"],
                "projectId": "proj_d",
                "actor": "builder_d",
                "actorId": "builder_d",
                "body": "Pushed the requested fix.",
                "after": {"owner": "builder_d"},
                "mentions": [],
            },
        },
        now_ms=20_000,
    )
    disc_1 = [i for i in board_hooks.list_hook_intents(item_id=ticket["id"]) if i["rule"] == "discussion_reply"]
    assert [i["recipientId"] for i in disc_1] == ["reviewer_d"]
    assert "lens-cmd proj tickets note" in disc_1[0]["payload"]["body"]

    # 2. Reviewer replies without @mention -> notifies ONLY builder_d.
    board_hooks.process_event(
        {
            "id": "ev_disc_2",
            "type": "item.note",
            "key": ticket["id"],
            "payload": {
                "itemId": ticket["id"],
                "projectId": "proj_d",
                "actor": "reviewer_d",
                "actorId": "reviewer_d",
                "body": "One edge case left on line 42.",
                "after": {"owner": "builder_d"},
                "mentions": [],
            },
        },
        now_ms=21_000,
    )
    disc_2 = [
        i for i in board_hooks.list_hook_intents(item_id=ticket["id"])
        if i["rule"] == "discussion_reply" and i["recipientId"] == "builder_d"
    ]
    assert len(disc_2) == 1

    # 3. Multiple @mentions on a discussion note notify strictly ONE recipient (first non-self mention).
    board_hooks.process_event(
        {
            "id": "ev_disc_3",
            "type": "item.commented",
            "key": ticket["id"],
            "payload": {
                "itemId": ticket["id"],
                "projectId": "proj_d",
                "actor": "builder_d",
                "actorId": "builder_d",
                "body": "@other_agent @second_agent addressed line 42",
                "after": {"owner": "builder_d"},
                "mentions": ["other_agent", "second_agent"],
            },
        },
        now_ms=22_000,
    )
    all_intents = board_hooks.list_hook_intents(item_id=ticket["id"])
    mention_event_intents = [i for i in all_intents if i["eventId"] == "ev_disc_3"]
    assert [(i["rule"], i["recipientId"]) for i in mention_event_intents] == [("mention", "other_agent")]

    # 4. Auto / jira-sync notes notify nobody.
    board_hooks.process_event(
        {
            "id": "ev_disc_4",
            "type": "item.note",
            "key": ticket["id"],
            "cause": "jira.poll",
            "payload": {
                "itemId": ticket["id"],
                "projectId": "proj_d",
                "actor": "jira-sync",
                "body": "Imported note",
                "after": {"owner": "builder_d"},
                "mentions": [],
            },
        },
        now_ms=23_000,
    )
    assert [i for i in board_hooks.list_hook_intents(item_id=ticket["id"]) if i["eventId"] == "ev_disc_4"] == []


def test_done_check_review_passes_commit_receipt_and_blocks_commit_on_merge(temp_board_db: Path) -> None:
    ticket = board_store.create_item(
        title="Verdict receipt wiring",
        item_type="ticket",
        project_id="proj_r",
        owner="builder_r",
        status="in_review",
        actor="builder_r",
    )
    board_store.start_review_round(
        item_id=ticket["id"],
        reviewer_id="reviewer_r",
        actor="builder_r",
    )
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        full_sha = "cafebabe" * 5
        args = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_r",
            verdict="pass",
            round_ref=None,
            commit=full_sha,
            merge_commit=None,
            note="Verified exact commit",
        )
        item = {"id": ticket["id"], "egregoreProjectId": "proj_r", "status": "in_review", "assignee": {"id": "builder_r"}}
        status, round_ref = done_check._review(conn, args, item, "reviewer_r")
        conn.commit()
        assert status == "in_review"
        active = board_store.project_active_review_conn(conn, ticket["id"])
        assert active is not None
        assert active["roundRef"] == round_ref
        assert active["verdict"] == "PASS"
        assert active["receipt"] == full_sha

        bad_merge = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_r",
            verdict="merge",
            round_ref=round_ref,
            commit=full_sha,
            merge_commit="12345678" * 5,
            note="",
        )
        with pytest.raises(ValueError, match="Merge confirmation requires a recorded PASS"):
            done_check._review(conn, bad_merge, item, "reviewer_r")
    finally:
        conn.close()


def test_real_note_path_routes_with_durable_ids(temp_board_db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ticket = board_store.create_item(
        title="Real note flow",
        item_type="ticket",
        project_id="proj_real",
        owner="a_s_builder",
        actor="a_s_pm",
    )
    board_store.start_review_round(
        item_id=ticket["id"],
        reviewer_id="a_s_reviewer",
        actor="a_s_builder",
    )
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT OR REPLACE INTO action_items
            (id, title, description, status, priority, assignee_json, project_id, item_json, created_at, updated_at)
            VALUES (?, ?, '', 'in_review', 'medium', ?, 'proj_real', '{}', 1.0, 1.0)
            """,
            (ticket["id"], "Real note flow", json.dumps({"type": "profile", "id": "a_s_builder"})),
        )
        conn.commit()
    finally:
        conn.close()

    async def _no_live(_app_handle):
        return None

    from unittest import mock
    from lens import cli
    from lens.command_registry import translate_plugin_first_argv
    from lens.domains.projects import _agent_identity
    monkeypatch.setattr(_agent_identity, "fetch_live_nexus_agents", _no_live)

    captured_calls: list[tuple[str, dict]] = []

    class _FakeClient:
        async def invoke(self, method: str, payload: dict):
            captured_calls.append((method, payload))
            if method == "projects.ref_lookup":
                return {
                    "task": {
                        "id": ticket["id"],
                        "ref": "T-1",
                        "kind": "ticket",
                        "egregoreProjectId": "proj_real",
                        "updatedAt": 1.0,
                    }
                }
            if method == "projects.action_item_update_add":
                args = ActionItemUpdateAddArgs(**payload)
                created = await action_item_updates.action_item_update_add_impl(
                    args, SimpleNamespace(emit=lambda *a, **k: None)
                )
                return created.model_dump()
            raise AssertionError(f"unexpected method {method}")

    # Different durable ID and display name: CLI must send durable ID so hooks match owner.
    caller = cli.Caller(id="a_s_builder", name="FriendlyBuilder", session_id="s_b", kind="agent")
    with (
        mock.patch.object(cli, "resolve_caller", return_value=caller),
        mock.patch.object(cli, "_command_home", return_value=temp_board_db.parent),
        mock.patch.object(cli, "_supports_local_peer_transport", return_value=True),
        mock.patch.object(cli, "UnixSocketBoardClient", return_value=_FakeClient()),
    ):
        rc = cli.main(translate_plugin_first_argv(["proj", "tickets", "note", "T-1", "Ready for re-check."]))
    assert rc == 0
    update_payload = next(p for m, p in captured_calls if m == "projects.action_item_update_add")
    assert update_payload["author"] == "a_s_builder"

    intents = [
        i for i in board_hooks.list_hook_intents(item_id=ticket["id"])
        if i["rule"] == "discussion_reply"
    ]
    assert [i["recipientId"] for i in intents] == ["a_s_reviewer"]
    assert "Ready for re-check" in intents[0]["payload"]["body"]


def test_non_reviewer_pm_refused_and_code_verdict_requires_commit(temp_board_db: Path) -> None:
    role_policies.set_policy(
        "proj_strict",
        {
            "pm": "a_s_pm_only",
            "merger": "a_s_merger_only",
            "members": {
                "a_s_pm_only": {"roles": ["pm"]},
                "a_s_builder_only": {"roles": ["builder"]},
                "a_s_reviewer_only": {"roles": ["reviewer"]},
                "a_s_merger_only": {"roles": ["integrator"]},
            },
        },
    )
    ticket = board_store.create_item(
        title="Code verdict requires commit",
        item_type="ticket",
        project_id="proj_strict",
        owner="a_s_builder_only",
        status="in_review",
        actor="a_s_builder_only",
    )
    board_store.start_review_round(
        item_id=ticket["id"],
        reviewer_id="a_s_reviewer_only",
        pin="abc1234",
        actor="a_s_builder_only",
    )
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        item = {
            "id": ticket["id"],
            "egregoreProjectId": "proj_strict",
            "status": "in_review",
            "assignee": {"id": "a_s_builder_only"},
        }
        pm_args = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_strict",
            verdict="pass",
            round_ref=None,
            commit="deadbeef" * 5,
            merge_commit=None,
            note="PM trying to review",
        )
        with pytest.raises(ValueError, match="Only the named, independent reviewer"):
            done_check._review(conn, pm_args, item, "a_s_pm_only")

        missing_commit = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_strict",
            verdict="pass",
            round_ref=None,
            commit=None,
            merge_commit=None,
            note="Missing sha",
        )
        with pytest.raises(ValueError, match="require --commit"):
            done_check._review(conn, missing_commit, item, "a_s_reviewer_only")

        mismatch_args = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_strict",
            verdict="pass",
            round_ref=None,
            commit="deadbeef" * 5,
            merge_commit=None,
            note="Wrong sha",
        )
        with pytest.raises(ValueError, match="does not match the pinned round version"):
            done_check._review(conn, mismatch_args, item, "a_s_reviewer_only")

        matching_sha = "abc1234" + "0" * 33
        ok_args = SimpleNamespace(
            item_id=ticket["id"],
            expected_project_id="proj_strict",
            verdict="pass",
            round_ref=None,
            commit=matching_sha,
            merge_commit=None,
            note="Exact commit verified",
        )
        status, _ = done_check._review(conn, ok_args, item, "a_s_reviewer_only")
        conn.commit()
        assert status == "in_review"
        active = board_store.project_active_review_conn(conn, ticket["id"])
        assert active is not None and active["receipt"] == matching_sha

        # Full 40-char pin requires exact equality (rejects extra hex or shorter prefix).
        full_pin = "feedface" * 5
        full_ticket = board_store.create_item(
            title="Full pin exact match",
            item_type="ticket",
            project_id="proj_strict",
            owner="a_s_builder_only",
            status="in_review",
            actor="a_s_builder_only",
        )
        board_store.start_review_round(
            item_id=full_ticket["id"],
            reviewer_id="a_s_reviewer_only",
            pin=full_pin,
            actor="a_s_builder_only",
        )
        full_item = {
            "id": full_ticket["id"],
            "egregoreProjectId": "proj_strict",
            "status": "in_review",
            "assignee": {"id": "a_s_builder_only"},
        }
        for bad_sha in (full_pin[:7], full_pin + "aa"):
            bad_args = SimpleNamespace(
                item_id=full_ticket["id"],
                expected_project_id="proj_strict",
                verdict="pass",
                round_ref=None,
                commit=bad_sha,
                merge_commit=None,
                note="Bad full pin match",
            )
            with pytest.raises(ValueError, match="does not match the pinned round version"):
                done_check._review(conn, bad_args, full_item, "a_s_reviewer_only")

        exact_args = SimpleNamespace(
            item_id=full_ticket["id"],
            expected_project_id="proj_strict",
            verdict="pass",
            round_ref=None,
            commit=full_pin,
            merge_commit=None,
            note="Exact full pin match",
        )
        status, _ = done_check._review(conn, exact_args, full_item, "a_s_reviewer_only")
        conn.commit()
        assert status == "in_review"
    finally:
        conn.close()
