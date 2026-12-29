"""Tests for ticket discussion targeting and exact-version review verdicts."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens.domains.board import hooks as board_hooks
from lens.domains.board import store as board_store
from lens.domains.projects import done_check
from lens.schemas.projects import TicketReviewArgs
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

    # 3. Builder explicitly @mentions reviewer_d -> NO duplicate discussion_reply intent.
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
                "body": "@reviewer_d addressed line 42",
                "after": {"owner": "builder_d"},
                "mentions": ["reviewer_d"],
            },
        },
        now_ms=22_000,
    )
    all_intents = board_hooks.list_hook_intents(item_id=ticket["id"])
    mention_event_intents = [i for i in all_intents if i["eventId"] == "ev_disc_3"]
    assert [i["rule"] for i in mention_event_intents] == ["mention"]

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
