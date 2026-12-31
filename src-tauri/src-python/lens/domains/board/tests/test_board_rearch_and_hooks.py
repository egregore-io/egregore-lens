"""Action Board re-architecture (one core item + unified link model + zero-loss
local migration) and Action Board hooks (revision 2 spec: D3 immediate normal assignment,
D4 role-based PASS auto-assignment, D5 5s coalescing / 15m verified-idle reminders,
D6 reviewer as reviewed_by link, actor self-exclusion, replay idempotency)."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest


def _seed_legacy_board(db_path: Path) -> None:
    """Create a realistic legacy ui-cache.sqlite3 with tickets, subtasks, loose idea,
    decision + event, documents, links, and updates."""
    from lens.stores import scaffold_cache as sc
    from lens.stores.action_board_schema import ensure_action_board_schema

    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_action_board_schema(conn)
        now = 1_700_000_000.0
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_1", "Alpha", now, now),
        )
        # 1) Story / parent ticket
        conn.execute(
            """INSERT INTO action_items
               (id, project_id, status, priority, title, item_json, ref_number, status_changed_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "board-story-1",
                "proj_1",
                "in_progress",
                "high",
                "Parent story",
                json.dumps(
                    {
                        "id": "board-story-1",
                        "projectId": "proj_1",
                        "title": "Parent story",
                        "status": "in_progress",
                        "priority": "high",
                        "assignee": {"id": "builder_a", "label": "Builder A"},
                        "labels": ["type:feature"],
                        "acceptanceCriteria": ["All tests pass"],
                    }
                ),
                1,
                now,
                now,
                now,
            ),
        )
        # 2) Sub-task referencing parent_id
        conn.execute(
            """INSERT INTO action_items
               (id, project_id, status, priority, title, item_json, ref_number, status_changed_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "board-sub-2",
                "proj_1",
                "todo",
                "medium",
                "Sub-task item",
                json.dumps(
                    {
                        "id": "board-sub-2",
                        "projectId": "proj_1",
                        "title": "Sub-task item",
                        "status": "todo",
                        "priority": "medium",
                        "parentId": "board-story-1",
                        "linkedPullRequest": "https://github.com/org/repo/pull/42",
                    }
                ),
                2,
                now,
                now + 1,
                now + 1,
            ),
        )
        # 3) Loose standalone idea (project_id IS NULL)
        conn.execute(
            """INSERT INTO action_items
               (id, project_id, status, priority, title, item_json, ref_number, status_changed_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "board-idea-3",
                None,
                "backlog",
                "low",
                "Standalone idea",
                json.dumps(
                    {
                        "id": "board-idea-3",
                        "title": "Standalone idea",
                        "status": "backlog",
                        "priority": "low",
                        "idea": True,
                    }
                ),
                3,
                now,
                now + 2,
                now + 2,
            ),
        )
        # 4) Legacy decision linked to board-story-1 + decision event
        conn.execute(
            """INSERT INTO action_decisions
               (id, ref_number, project_id, title, context, area, options_json, recommended_key,
                recommendation, state, origin, asked_by_json, revision, created_at, updated_at, linked_ticket_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "dec-1",
                1,
                "proj_1",
                "Use SQLite for queue?",
                "Needs durability",
                "backend",
                json.dumps([{"key": "a", "label": "Yes"}, {"key": "b", "label": "No"}]),
                "a",
                "SQLite is local",
                "open",
                "local_user",
                json.dumps({"id": "builder_a", "label": "Builder A"}),
                1,
                now,
                now,
                "board-story-1",
            ),
        )
        conn.execute(
            """INSERT INTO action_decision_events
               (id, decision_id, number, action, option_key, option_label, text, note, by_json, source, decision_revision, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("devt-1", "dec-1", 1, "approve", "a", "Yes", None, "Approved", json.dumps({"id": "operator", "label": "Operator"}), "local_user", 1, now),
        )
        # 5) Legacy documents
        conn.execute(
            """INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            ("doc-1", "board-story-1", "file", "/tmp/alpha/spec.md", "Spec", now),
        )
        conn.execute(
            """INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            ("doc-2", "board-story-1", "url", "https://example.com/design", "Design", now),
        )
        # 6) Legacy item link
        conn.execute(
            """INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at)
               VALUES (?, ?, ?, ?, ?)""",
            ("lnk-legacy-1", "board-story-1", "board-sub-2", "blocks", now),
        )
        # 7) Legacy item update
        conn.execute(
            """INSERT INTO action_item_updates (id, item_id, author, kind, source, body, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            ("upd-1", "board-story-1", "builder_a", "started", "ui", "Started work", now),
        )
        # Simulate a pre-revision 2 database where board_v2_migrated has not been recorded yet.
        conn.execute("DELETE FROM board_meta WHERE key = 'board_v2_migrated'")
        conn.commit()
    finally:
        conn.close()


def test_zero_loss_migration_from_legacy_tables(tmp_path: Path):
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    _seed_legacy_board(db_path)

    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        # Idempotent second run must not duplicate or fail.
        ensure_board_schema(conn)

        items = {
            row[0]: {"type": row[1], "title": row[2], "project_id": row[3], "owner": row[4]}
            for row in conn.execute("SELECT id, type, title, project_id, owner FROM board_items").fetchall()
        }
        assert set(items.keys()) == {"board-story-1", "board-sub-2", "board-idea-3", "dec-1"}
        assert items["board-story-1"]["type"] == "ticket"
        assert items["board-story-1"]["owner"] == "builder_a"
        assert items["board-idea-3"]["type"] == "idea"
        assert items["board-idea-3"]["project_id"] is None
        assert items["dec-1"]["type"] == "decision"

        aliases = {
            row[0]: row[1]
            for row in conn.execute("SELECT alias, item_id FROM board_aliases").fetchall()
        }
        assert aliases["T-1"] == "board-story-1"
        assert aliases["T-2"] == "board-sub-2"
        assert aliases["T-3"] == "board-idea-3"
        assert aliases["D-1"] == "dec-1"

        links = [
            (row[0], row[1], row[2], row[3], row[4])
            for row in conn.execute(
                "SELECT id, from_id, kind, to_type, to_ref FROM board_links WHERE state = 'active'"
            ).fetchall()
        ]
        assert any(r[1:] == ("board-story-1", "parent_of", "item", "board-sub-2") for r in links)
        assert any(r[1:] == ("dec-1", "decides", "item", "board-story-1") for r in links)
        assert any(r[0] == "doc-1" and r[2] == "documented_by" and r[3] == "document" for r in links)
        assert any(r[0] == "doc-2" and r[2] == "documented_by" and r[3] == "url" for r in links)
        assert any(r[0] == "lnk-legacy-1" and r[2] == "blocks" for r in links)
        assert any(r[1:] == ("board-sub-2", "implemented_in", "pr", "https://github.com/org/repo/pull/42") for r in links)

        # No reviewer column on board_items (D6: reviewer is a link, not a field).
        cols = {row[1] for row in conn.execute("PRAGMA table_info(board_items)").fetchall()}
        assert "reviewer" not in cols
        assert "reviewer_id" not in cols
    finally:
        conn.close()


def test_review_round_links_preserve_history_and_project_reviewer(tmp_path: Path):
    from lens.domains.board import store as board_store
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
    finally:
        conn.close()

    item = board_store.create_item(
        title="Build feature X",
        item_type="ticket",
        owner="builder_a",
        required_role="builder-backend",
        turn_over_when=["Unit tests pass"],
        actor="pm_1",
    )
    first_round = board_store.start_review_round(
        item_id=item["id"],
        reviewer_id="reviewer_1",
        pin="sha_r1",
        actor="builder_a",
    )
    assert first_round["round"] == 1
    board_store.record_review_verdict(
        item_id=item["id"],
        round_ref=first_round["roundRef"],
        verdict="HOLD",
        body="Fails on empty input",
        receipt="records/r1-hold.md",
        repro="repro/r1-repro.patch",
        actor="reviewer_1",
    )

    second_round = board_store.start_review_round(
        item_id=item["id"],
        reviewer_id="reviewer_2",
        pin="sha_r2",
        actor="builder_a",
    )
    assert second_round["round"] == 2
    board_store.record_review_verdict(
        item_id=item["id"],
        round_ref=second_round["roundRef"],
        verdict="PASS",
        body="All green",
        receipt="records/r2-pass.md",
        actor="reviewer_2",
    )

    loaded = board_store.get_item(item["id"])
    # Builder stays owner; reviewer is projected from active round's reviewed_by link.
    assert loaded["owner"] == "builder_a"
    assert loaded["activeReview"]["reviewerId"] == "reviewer_2"
    assert loaded["activeReview"]["verdict"] == "PASS"
    assert loaded["activeReview"]["round"] == 2
    # Round 1 preserves its own reviewer, pin, verdict, receipt, and repro.
    rounds = board_store.list_review_rounds(item["id"])
    assert len(rounds) == 2
    assert rounds[0]["reviewerId"] == "reviewer_1"
    assert rounds[0]["verdict"] == "HOLD"
    assert rounds[0]["repro"] == "repro/r1-repro.patch"
    assert rounds[1]["reviewerId"] == "reviewer_2"
    assert rounds[1]["verdict"] == "PASS"


def test_hooks_rules_pass_auto_assign_and_verified_idle_reminders(tmp_path: Path):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_1", "Alpha", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    # Projects owns roles & policies (D5 settled: 5s coalesce, 15m = 900s idle).
    role_policies.set_policy(
        "proj_1",
        {
            "pm": "pm_1",
            "members": {
                "pm_1": {"roles": ["pm"]},
                "builder_a": {"roles": ["builder-backend"]},
                "builder_b": {"roles": ["builder-backend"]},
                "reviewer_1": {"roles": ["reviewer"]},
                "designer_1": {"roles": ["designer"]},
            },
            "coalesceWindowSec": 5,
            "idleThresholdSec": 600,
        },
    )

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append(
            {
                "to": recipient_id,
                "body": body,
                "priority": priority,
                "key": idempotency_key,
            }
        )
        return f"m_{len(sent)}"

    # Create candidate unassigned items for PASS auto-assignment (D4: oldest eligible by role).
    blocker = board_store.create_item(
        title="Active blocker", item_type="ticket", project_id="proj_1", status="in_progress", actor="pm_1"
    )
    blocked_cand = board_store.create_item(
        title="Blocked backend task",
        item_type="ticket",
        project_id="proj_1",
        required_role="builder-backend",
        turn_over_when=["Done"],
        actor="pm_1",
    )
    board_store.add_link(from_id=blocker["id"], kind="blocks", to_type="item", to_ref=blocked_cand["id"], actor="pm_1")

    wrong_role = board_store.create_item(
        title="UI task",
        item_type="ticket",
        project_id="proj_1",
        required_role="builder-ui",
        turn_over_when=["Done"],
        actor="pm_1",
    )
    oldest_eligible = board_store.create_item(
        title="Oldest eligible backend task",
        item_type="ticket",
        project_id="proj_1",
        required_role="builder-backend",
        turn_over_when=["All checks green"],
        actor="pm_1",
    )
    newer_eligible = board_store.create_item(
        title="Newer eligible backend task",
        item_type="ticket",
        project_id="proj_1",
        required_role="builder-backend",
        turn_over_when=["All checks green"],
        actor="pm_1",
    )
    assert wrong_role["id"] != oldest_eligible["id"]

    # Create main work item & assign to builder_a -> D3: immediate, Normal priority.
    work = board_store.create_item(
        title="Core work",
        item_type="ticket",
        project_id="proj_1",
        required_role="builder-backend",
        turn_over_when=["Green tests"],
        actor="pm_1",
    )
    now_ms = int(time.time() * 1000)
    ev_assign = board_store.update_item(work["id"], owner="builder_a", actor="pm_1")
    board_hooks.process_event(ev_assign["event"], now_ms=now_ms)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms)
    assert len(sent) == 1
    assert sent[0]["to"] == "builder_a"
    assert sent[0]["priority"] == "normal"
    assert "Green tests" in sent[0]["body"]

    # Actor self-exclusion: builder_a raising priority on own action does not notify builder_a.
    sent.clear()
    ev_self = board_store.update_item(work["id"], priority="urgent", actor="builder_a")
    board_hooks.process_event(ev_self["event"], now_ms=now_ms)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 10_000)
    assert sent == []

    # Start review round -> reviewer_1 notified (non-urgent goes into reviewer_1's inbox).
    first_round = board_store.start_review_round(item_id=work["id"], reviewer_id="reviewer_1", pin="sha1", actor="builder_a")
    board_hooks.process_event(first_round["event"], now_ms=now_ms)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 6_000, route_non_urgent_to_inbox=False)
    assert len(sent) == 1 and sent[0]["to"] == "reviewer_1" and sent[0]["priority"] == "normal"

    # HOLD -> builder_a gets Urgent notice immediately including repro!
    sent.clear()
    ev_hold = board_store.record_review_verdict(
        item_id=work["id"],
        round_ref=first_round["roundRef"],
        verdict="HOLD",
        body="Found bug",
        repro="repro/bug.patch",
        actor="reviewer_1",
    )
    board_hooks.process_event(ev_hold["event"], now_ms=now_ms)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 6_000)
    assert len(sent) == 1
    assert sent[0]["to"] == "builder_a"
    assert sent[0]["priority"] == "urgent"
    assert "repro/bug.patch" in sent[0]["body"]

    # PASS -> merger/PM AND builder receive PASS, AND builder_a is auto-assigned
    # oldest_eligible (skips inbox and delivers immediately because PASS released builder_a).
    sent.clear()
    second_round = board_store.start_review_round(item_id=work["id"], reviewer_id="reviewer_1", pin="sha2", actor="builder_a")
    ev_pass = board_store.record_review_verdict(
        item_id=work["id"],
        round_ref=second_round["roundRef"],
        verdict="PASS",
        body="Looks good",
        receipt="records/pass.md",
        actor="reviewer_1",
    )
    board_hooks.process_event(ev_pass["event"], now_ms=now_ms)
    # Replay PASS must be 100% idempotent (no second assignment, no duplicate notice).
    board_hooks.process_event(ev_pass["event"], now_ms=now_ms + 100)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=now_ms + 6_000, route_non_urgent_to_inbox=False)

    to_pm = [m for m in sent if m["to"] == "pm_1"]
    to_builder = [m for m in sent if m["to"] == "builder_a"]
    assert len(to_pm) == 1 and "PASS" in to_pm[0]["body"]
    assert len(to_builder) == 1
    assert any("Oldest eligible backend task" in m["body"] and m["priority"] == "normal" for m in to_builder)
    assert board_store.get_item(oldest_eligible["id"])["owner"] == "builder_a"
    assert board_store.get_item(newer_eligible["id"])["owner"] == ""

    # Verified-idle reminders (D5 corrected: 10 min = 600_000 ms):
    # Quiet reviewer with a running subagent receives NO reminder.
    sent.clear()
    t0 = 1_700_000_000_000
    runtime_with_subagent = {
        "reviewer_1": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 1},
        "builder_b": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
    }
    board_hooks.evaluate_reminders(runtime_facts=runtime_with_subagent, sender=fake_send, now_ms=t0)
    board_hooks.evaluate_reminders(
        runtime_facts=runtime_with_subagent, sender=fake_send, now_ms=t0 + 601_000
    )
    # reviewer_1 had a live subagent -> no reminder; builder_b has no work and is idle >= 10m -> PM notified, NOT builder_b!
    assert all(m["to"] != "reviewer_1" for m in sent)
    assert all(m["to"] != "builder_b" for m in sent)
    assert any(m["to"] == "pm_1" and "builder_b" in m["body"] for m in sent)


def test_unlinked_idea_isolation_missing_links_coalescing_mention_and_retry(tmp_path: Path):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_open", "Open Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_open",
        {
            "pm": "pm_open",
            "members": {
                "pm_open": {"roles": ["pm"]},
                "builder_1": {"roles": ["builder-backend"]},
                "reviewer_1": {"roles": ["reviewer"]},
            },
            "coalesceWindowSec": 5,
            "idleThresholdSec": 600,
        },
    )

    # 1. Unlinked standalone idea MUST NOT guess proj_open's PM when moved to done.
    idea = board_store.create_item(title="Loose idea", item_type="idea", project_id=None, actor="builder_1")
    now_ms = 1_700_000_000_000
    ev_done = board_store.update_item(idea["id"], status="done", actor="builder_1")
    board_hooks.process_event(ev_done["event"], now_ms=now_ms)
    intents = board_hooks.list_hook_intents(item_id=idea["id"])
    assert all(i["recipientId"] != "pm_open" for i in intents)
    assert any(i["state"] == "missing_link" for i in intents)

    # 2. Enters review without a reviewed_by link records missing_link instead of broadcasting.
    t = board_store.create_item(
        title="No reviewer yet", item_type="ticket", project_id="proj_open", owner="builder_1", actor="pm_open"
    )
    ev_rev = board_store.update_item(t["id"], status="in_review", actor="builder_1")
    board_hooks.process_event(ev_rev["event"], now_ms=now_ms)
    rev_intents = board_hooks.list_hook_intents(item_id=t["id"], state="missing_link")
    assert len(rev_intents) == 1 and rev_intents[0]["rule"] == "enters_review"

    # 3. 5s coalescing (D5): urgent priority + HOLD within 5s coalesce into 1 urgent message with repro.
    first_round = board_store.start_review_round(item_id=t["id"], reviewer_id="reviewer_1", pin="sha_a", actor="builder_1")
    ev_urg = board_store.update_item(t["id"], priority="urgent", actor="pm_open")
    ev_hold = board_store.record_review_verdict(
        item_id=t["id"], round_ref=first_round["roundRef"], verdict="HOLD", body="Fix edge", repro="repro/edge.patch", actor="reviewer_1"
    )
    board_hooks.process_event(ev_urg["event"], now_ms=now_ms)
    board_hooks.process_event(ev_hold["event"], now_ms=now_ms + 1_000)

    # Before 5s window expires, coalescing intents are NOT sent yet.
    delivered: list[dict[str, Any]] = []
    fail_once = {"flag": True}

    def flaky_sender(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        from lens.domains.board.delivery import BoardDeliveryRefusedError

        if fail_once["flag"] and recipient_id == "builder_1":
            fail_once["flag"] = False
            raise BoardDeliveryRefusedError("nexus offline")
        delivered.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(delivered)}"

    board_hooks.flush_due_intents(sender=flaky_sender, now_ms=now_ms + 3_000)
    assert all(m["to"] != "builder_1" for m in delivered)

    # First attempt after 5s fails (offline) -> retry reuses exact same idempotencyKey and succeeds!
    board_hooks.flush_due_intents(sender=flaky_sender, now_ms=now_ms + 6_500)
    failed_keys = [i["deliveryKey"] for i in board_hooks.list_hook_intents(item_id=t["id"], state="failed")]
    assert len(failed_keys) == 2

    board_hooks.flush_due_intents(sender=flaky_sender, now_ms=now_ms + 7_000)
    to_builder = [m for m in delivered if m["to"] == "builder_1"]
    assert len(to_builder) == 1
    assert to_builder[0]["priority"] == "urgent"
    assert "repro/edge.patch" in to_builder[0]["body"]
    assert "URGENT" in to_builder[0]["body"]

    # 4. Reviewer @mentions builder on PASS -> PM gets PASS, builder gets PASS + @mention coalesced in one message.
    delivered.clear()
    second_round = board_store.start_review_round(item_id=t["id"], reviewer_id="reviewer_1", pin="sha_b", actor="builder_1")
    ev_pass = board_store.record_review_verdict(
        item_id=t["id"],
        round_ref=second_round["roundRef"],
        verdict="PASS",
        body="Great work @builder_1",
        receipt="records/r2.md",
        actor="reviewer_1",
    )
    board_hooks.process_event(ev_pass["event"], now_ms=now_ms + 20_000)
    board_hooks.flush_due_intents(sender=flaky_sender, now_ms=now_ms + 26_000, route_non_urgent_to_inbox=False)
    pm_msgs = [m for m in delivered if m["to"] == "pm_open"]
    builder_msgs = [m for m in delivered if m["to"] == "builder_1"]
    assert len(pm_msgs) == 1 and "PASS" in pm_msgs[0]["body"]
    assert builder_msgs == []


def test_d5_inbox_rules_lens_msg_turn_end_15m_digest_and_overflow(tmp_path: Path):
    import os
    import stat

    from lens import cli as lens_cli
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import inbox as board_inbox
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_inbox", "Inbox Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_inbox",
        {
            "pm": "pm_inbox",
            "members": {
                "pm_inbox": {"roles": ["pm"]},
                "builder_free": {"roles": ["builder-backend"]},
                "builder_busy": {"roles": ["builder-backend"]},
                "builder_empty": {"roles": ["builder-backend"]},
            },
            "coalesceWindowSec": 5,
            "idleThresholdSec": 600,
            "inboxDigestSec": 900,
        },
    )

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    t0 = 1_700_100_000_000

    # --- Inbox Rule 1: Assignment skips inbox ONLY if agent has NO active tickets ---
    t1 = board_store.create_item(
        title="First ticket",
        item_type="ticket",
        project_id="proj_inbox",
        required_role="builder-backend",
        actor="pm_inbox",
    )
    first_event = board_store.update_item(t1["id"], owner="builder_free", actor="pm_inbox")
    board_hooks.process_event(first_event["event"], now_ms=t0)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0)
    assert len(sent) == 1
    assert sent[0]["to"] == "builder_free"
    assert "First ticket" in sent[0]["body"]
    assert len(board_inbox.list_inbox("builder_free", unread_only=True)) == 0

    # Second assignment to builder_free (who now has an active ticket) MUST go to inbox!
    sent.clear()
    t2 = board_store.create_item(
        title="Second ticket",
        item_type="ticket",
        project_id="proj_inbox",
        required_role="builder-backend",
        actor="pm_inbox",
    )
    second_event = board_store.update_item(t2["id"], owner="builder_free", actor="pm_inbox")
    board_hooks.process_event(second_event["event"], now_ms=t0 + 1_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 7_000)
    assert sent == []
    inbox_free = board_inbox.list_inbox("builder_free", unread_only=True)
    assert len(inbox_free) == 1
    assert "Second ticket" in inbox_free[0]["body"]

    # --- lens-cmd msg --priority urgent|normal --topic "..." -m "..." ---
    sent.clear()
    res_urg = board_inbox.send_message(
        to="builder_busy",
        sender_id="pm_inbox",
        body="Stop and check hotfix",
        topic="Hotfix",
        priority="urgent",
        sender=fake_send,
        now_ms=t0 + 2_000,
    )
    assert res_urg["delivered"] == "immediate"
    assert len(sent) == 1 and sent[0]["priority"] == "urgent" and "[Hotfix]" in sent[0]["body"]

    sent.clear()
    res_norm_b = board_inbox.send_message(
        to="builder_busy",
        sender_id="pm_inbox",
        body="Beta note",
        topic="Beta topic",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 3_000,
    )
    res_norm_a = board_inbox.send_message(
        to="builder_busy",
        sender_id="pm_inbox",
        body="Alpha note",
        topic="Alpha topic",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 4_000,
    )
    assert res_norm_b["delivered"] == "inbox" and res_norm_a["delivered"] == "inbox"
    assert sent == []
    # Listed by topic (Alpha topic before Beta topic)
    busy_inbox = board_inbox.list_inbox("builder_busy", unread_only=True)
    assert [row["topic"] for row in busy_inbox] == ["Alpha topic", "Beta topic"]

    # --- Inbox Rule 2: Idle agent WITH tickets gets immediate inbox notice;
    #     idle non-PM agent with NO tickets gets NO inbox notice (PM idle rule handles them);
    #     idle PM with NO builder tickets STILL gets their inbox notice! ---
    board_inbox.send_message(
        to="builder_empty",
        sender_id="pm_inbox",
        body="FYI while empty",
        topic="FYI",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 5_000,
    )
    board_inbox.send_message(
        to="pm_inbox",
        sender_id="builder_free",
        body="PASS verdict ready",
        topic="PASS notice",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 5_500,
    )
    # Give builder_busy an active ticket so Rule 2/3 apply to them too.
    t_busy = board_store.create_item(
        title="Busy work", item_type="ticket", project_id="proj_inbox", owner="builder_busy", actor="pm_inbox"
    )
    assert t_busy["owner"] == "builder_busy"

    sent.clear()
    # builder_free is idle WITH tickets -> gets immediate inbox notice.
    # pm_inbox is idle PM with 0 builder tickets -> gets PM inbox notice.
    # builder_empty is idle non-PM with NO tickets -> NO inbox notice.
    # builder_busy is BUSY (turnActive=True) -> held until turn end or 15m digest.
    board_inbox.evaluate_inbox_digests(
        runtime_facts={
            "builder_free": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
            "pm_inbox": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
            "builder_empty": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
            "builder_busy": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0},
        },
        sender=fake_send,
        now_ms=t0 + 10_000,
    )
    assert sorted(m["to"] for m in sent) == ["builder_free", "pm_inbox"]
    free_notice = next(m for m in sent if m["to"] == "builder_free")
    assert "1 unread message(s)" in free_notice["body"]

    # --- Inbox Rule 3a: Busy agent gets aggregated digest at TURN END ---
    sent.clear()
    board_inbox.evaluate_inbox_digests(
        runtime_facts={
            "builder_busy": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
        },
        sender=fake_send,
        now_ms=t0 + 20_000,
    )
    assert len(sent) == 1 and sent[0]["to"] == "builder_busy"
    assert "2 unread message(s)" in sent[0]["body"]
    assert "Alpha topic" in sent[0]["body"] and "Beta topic" in sent[0]["body"]

    # Anti-ping-pong regression: waking up for that digest (turnActive True -> False) with
    # unnotified == 0 MUST NOT re-fire a duplicate digest before the 15m interval!
    sent.clear()
    board_inbox.evaluate_inbox_digests(
        runtime_facts={"builder_busy": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0}},
        sender=fake_send,
        now_ms=t0 + 21_000,
    )
    board_inbox.evaluate_inbox_digests(
        runtime_facts={"builder_busy": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}},
        sender=fake_send,
        now_ms=t0 + 23_000,
    )
    assert sent == []

    # Per-recipient error isolation regression: if recipient B's send fails in the same tick,
    # recipient A's successful digest MUST still commit so tick 2 does not spam recipient A!
    board_inbox.send_message(
        to="builder_free",
        sender_id="pm_inbox",
        body="Isolated ok",
        topic="Iso A",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 24_000,
    )
    board_inbox.send_message(
        to="pm_inbox",
        sender_id="builder_free",
        body="Isolated fail",
        topic="Iso B",
        priority="normal",
        sender=fake_send,
        now_ms=t0 + 24_100,
    )
    sent.clear()

    def failing_for_pm(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        if recipient_id == "pm_inbox":
            raise RuntimeError("pm_inbox unreachable")
        return fake_send(recipient_id, body, priority=priority, idempotency_key=idempotency_key)

    board_inbox.evaluate_inbox_digests(
        runtime_facts={
            "builder_free": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
            "pm_inbox": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
        },
        sender=failing_for_pm,
        now_ms=t0 + 24_500,
    )
    assert [m["to"] for m in sent] == ["builder_free"]
    sent.clear()
    board_inbox.evaluate_inbox_digests(
        runtime_facts={
            "builder_free": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
            "pm_inbox": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0},
        },
        sender=failing_for_pm,
        now_ms=t0 + 24_900,
    )
    assert sent == []
    board_inbox.mark_inbox_read("pm_inbox", now_ms=t0 + 25_000)
    board_inbox.mark_inbox_read("builder_free", now_ms=t0 + 25_000)

    # Mark builder_busy inbox read -> no further digest.
    board_inbox.mark_inbox_read("builder_busy", now_ms=t0 + 25_000)
    assert len(board_inbox.list_inbox("builder_busy", unread_only=True)) == 0

    # --- Inbox Rule 3b: Busy agent stays busy for 15 minutes (900s) + OVERFLOW attachment ---
    sent.clear()
    for idx in range(6):
        board_inbox.send_message(
            to="builder_busy",
            sender_id="pm_inbox",
            body=f"Long message payload #{idx} " + ("x" * 180),
            topic=f"Topic {idx}",
            priority="normal",
            sender=fake_send,
            now_ms=t0 + 30_000 + idx * 100,
        )
    # Mark turnActive=True at t0+35_000 (not yet 15m since last digest at t0+20_000)
    board_inbox.evaluate_inbox_digests(
        runtime_facts={"builder_busy": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0}},
        sender=fake_send,
        now_ms=t0 + 35_000,
        overflow_max_chars=300,
        overflow_dir=tmp_path / "overflow",
    )
    assert sent == []

    # Advance past 15m (900_000 ms) while still busy -> 15m digest fires WITH 0600 overflow file!
    res_15m = board_inbox.evaluate_inbox_digests(
        runtime_facts={"builder_busy": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0}},
        sender=fake_send,
        now_ms=t0 + 20_000 + 901_000,
        overflow_max_chars=300,
        overflow_dir=tmp_path / "overflow",
    )
    assert len(res_15m) == 1
    assert res_15m[0]["reason"] == "digest_15m"
    overflow_path = Path(res_15m[0]["overflowPath"])
    assert overflow_path.exists()
    assert stat.S_IMODE(os.stat(overflow_path).st_mode) == 0o600
    overflow_text = overflow_path.read_text(encoding="utf-8")
    assert "Topic 0" in overflow_text and "Topic 5" in overflow_text
    assert str(overflow_path) in sent[0]["body"]

    # --- CLI parser check for `lens-cmd msg` and `lens-cmd inbox` ---
    parser = lens_cli.parser()
    ns_msg = parser.parse_args(["msg", "builder_busy", "--priority", "normal", "--topic", "Sync", "-m", "Ping"])
    assert ns_msg.plugin == "msg" and ns_msg.to == "builder_busy" and ns_msg.priority == "normal" and ns_msg.topic == "Sync"
    ns_inbox = parser.parse_args(["inbox", "list", "builder_busy"])
    assert ns_inbox.plugin == "inbox" and ns_inbox.verb == "list" and ns_inbox.recipient == "builder_busy"


def test_backend_scheduler_single_owner_periodic_ticks_and_wake(tmp_path: Path):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import inbox as board_inbox
    from lens.domains.board import scheduler as board_scheduler
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_sched", "Sched Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_sched",
        {
            "pm": "pm_s",
            "members": {
                "pm_s": {"roles": ["pm"]},
                "builder_s": {"roles": ["builder-backend"]},
            },
            "coalesceWindowSec": 1,
            "idleThresholdSec": 600,
        },
    )

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    facts = {"builder_s": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}}
    lock_file = tmp_path / "board-scheduler.lock"
    sched1 = board_scheduler.BoardScheduler(
        interval_sec=0.1,
        lock_path=lock_file,
        sender_factory=lambda: fake_send,
        runtime_facts_provider=lambda: facts,
        digest_interval_sec=1,
        overflow_max_chars=250,
        overflow_dir=tmp_path / "overflow",
    )
    sched2 = board_scheduler.BoardScheduler(
        interval_sec=0.1,
        lock_path=lock_file,
        sender_factory=lambda: fake_send,
        runtime_facts_provider=lambda: facts,
        digest_interval_sec=1,
        overflow_max_chars=250,
        overflow_dir=tmp_path / "overflow",
    )
    try:
        assert sched1.start() is True
        # Idempotent second start on same owner (multi-window) stays single owner.
        assert sched1.start() is True
        # Second scheduler instance competing for the same lock is refused (no duplicate firing).
        assert sched2.start() is False
        assert sched2.status()["running"] is False

        # Assign first ticket -> immediate delivery on wake without waiting for full interval.
        t1 = board_store.create_item(
            title="Scheduled task",
            item_type="ticket",
            project_id="proj_sched",
            required_role="builder-backend",
            actor="pm_s",
        )
        first_event = board_store.update_item(t1["id"], owner="builder_s", actor="pm_s")
        board_hooks.process_event(first_event["event"])
        sched1.wake()

        # Enqueue a large non-urgent message -> periodic tick fires digest with 0600 overflow file!
        board_inbox.send_message(
            to="builder_s",
            sender_id="pm_s",
            topic="Big Digest",
            body="Z" * 400,
            priority="normal",
            sender=fake_send,
        )

        deadline = time.time() + 3.0
        while time.time() < deadline:
            has_assign = any("Scheduled task" in m["body"] for m in sent)
            has_overflow = any("overflow attachment" in m["body"] for m in sent)
            if has_assign and has_overflow and sched1.status()["tickCount"] >= 1:
                break
            time.sleep(0.05)

        assert any("Scheduled task" in m["body"] for m in sent)
        assert any("overflow attachment" in m["body"] for m in sent)
        assert sched1.status()["tickCount"] >= 1
    finally:
        sched2.stop()
        sched1.stop()


def test_migration_and_repair_handle_iso8601_and_numeric_timestamps(tmp_path: Path):
    """Regression for 28540d5c0: legacy rows with ISO-8601 string timestamps (e.g.
    'T04:14:54Z') must migrate cleanly without crashing action_items_list,
    and already-migrated rows with text ISO timestamps must self-heal."""
    import asyncio
    from datetime import datetime, timezone

    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import action_items_list_impl
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    iso_str = "2026-12-09T04:14:54Z"
    expected_epoch = datetime(2026, 12, 9, 4, 14, 54, tzinfo=timezone.utc).timestamp()

    # 1. Seed a legacy action_items row with ISO-8601 text in updated_at (exact Operator DB failure shape)
    #    plus ISO strings in action_decisions and action_item_updates.
    conn = sc._connect_ui_cache_db()
    try:
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_iso", "ISO Project", now, now),
        )
        conn.execute(
            """
            INSERT INTO action_items (
                id, title, description, status, priority, assignee_json,
                acceptance_criteria, origin_json, parent_id, project_id, repo,
                metadata_json, item_json, created_at, updated_at, completed_at,
                track_id, ref_number, status_changed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "item_iso_1",
                "Legacy row with ISO updated_at",
                "",
                "todo",
                "medium",
                json.dumps({"type": "agent", "id": "builder_a"}),
                "",
                json.dumps({"type": "user", "id": "operator"}),
                None,
                "proj_iso",
                "",
                "{}",
                json.dumps(
                    {
                        "id": "item_iso_1",
                        "ref": "T-91",
                        "title": "Legacy row with ISO updated_at",
                        "status": "todo",
                        "priority": "medium",
                        "createdAt": int(now * 1000),
                        "updatedAt": int(expected_epoch * 1000),
                    }
                ),
                now,
                iso_str,
                iso_str,
                None,
                901,
                iso_str,
            ),
        )
        conn.execute(
            """
            INSERT INTO action_item_updates (id, item_id, kind, body, author, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            ("upd_iso_1", "item_iso_1", "note", "ISO update", "operator", "ui", iso_str),
        )
        # Simulate pre-revision 2 DB upgrade so migrate_legacy_board_schema runs on next connect.
        conn.execute("DELETE FROM board_items")
        conn.execute("DELETE FROM board_events")
        conn.execute("DELETE FROM board_aliases")
        conn.execute("DELETE FROM board_meta WHERE key = 'board_v2_migrated'")
        conn.commit()
    finally:
        conn.close()

    # Calling projects.action_items_list MUST succeed and migrate item_iso_1 with numeric epoch!
    listed = asyncio.run(action_items_list_impl(None))
    assert any(i.id == "item_iso_1" for i in listed.items)
    migrated = board_store.get_item("item_iso_1")
    assert migrated is not None
    assert abs(migrated["updatedAt"] - expected_epoch) < 1e-3
    assert abs(migrated["statusChangedAt"] - expected_epoch) < 1e-3
    assert abs(migrated["completedAt"] - expected_epoch) < 1e-3

    # 2. Simulate an already-migrated DB that still has ISO text in board_items/board_links
    #    and verify ensure_board_schema repairs it automatically.
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "UPDATE board_items SET updated_at = ?, status_changed_at = ? WHERE id = ?",
            (iso_str, iso_str, "item_iso_1"),
        )
        conn.execute("DELETE FROM board_meta WHERE key = 'board_v2_ts_repaired'")
        conn.commit()
        ensure_board_schema(conn)
        row = conn.execute(
            "SELECT typeof(updated_at), updated_at, typeof(status_changed_at), status_changed_at FROM board_items WHERE id = ?",
            ("item_iso_1",),
        ).fetchone()
        assert row[0] == "real" and abs(float(row[1]) - expected_epoch) < 1e-3
        assert row[2] == "real" and abs(float(row[3]) - expected_epoch) < 1e-3
    finally:
        conn.close()


def test_scheduler_reads_runtime_facts_through_registered_host(monkeypatch):
    import asyncio
    from lens.domains.board import delivery as board_delivery
    from lens.runtime import command

    class Host:
        def __init__(self, presence: str):
            self.presence = presence

        async def agent_list(self):
            return {"agents": [{"agentId": "a_worker", "presence": self.presence}]}

    async def dispatch(name, args, app_handle):
        assert name == "nexus.members"
        roster = await app_handle.agent_list()
        return {"members": roster["agents"]}

    monkeypatch.setattr(command, "dispatch", dispatch)
    previous = board_delivery.get_host_app_handle()
    board_delivery.set_host_app_handle(Host("busy"))
    try:
        background = asyncio.run(board_delivery.collect_nexus_runtime_facts_async(None))
        assert background["a_worker"]["fresh"] is True
        assert background["a_worker"]["turnActive"] is True
        explicit = asyncio.run(board_delivery.collect_nexus_runtime_facts_async(Host("online")))
        assert explicit["a_worker"]["turnActive"] is False
    finally:
        board_delivery.set_host_app_handle(previous)


def test_board_delivery_uses_automation_notification_identity_never_operator_dm():
    """sender identity: Action Board notifications must be delivered through Electron
    main's narrow board notice host (never choosing a daemon op, never operator DM)."""
    import asyncio
    from lens.domains.board import delivery as board_delivery

    calls: list[tuple[str, dict[str, Any]]] = []

    class FakeAppHandle:
        async def board_notice(self, action: str, args: dict[str, Any]) -> dict[str, Any]:
            calls.append((action, dict(args)))
            if action == "resolveRecipient":
                if args.get("recipient") == "engineer":
                    return {"agentId": "a_engineer_1", "name": "engineer"}
                return {"agentId": None, "name": None}
            if action == "deliverNotice":
                return {"status": "accepted", "messageId": "m_notif_1"}
            raise AssertionError(f"Unexpected board_notice action {action!r}: {args!r}")

    app_handle = FakeAppHandle()

    # 1. Name recipient resolves to durable agentId and delivers via board_notice (no caller source!)
    msg_id = asyncio.run(
        board_delivery.deliver_via_lens_nexus_async(
            app_handle,
            "engineer",
            "Reminder (active build): T-1248",
            priority="normal",
            idempotency_key="reminder-key-1",
            gateway_url="http://127.0.0.1:14791",
        )
    )
    assert msg_id == "m_notif_1"
    deliver_calls = [p for a, p in calls if a == "deliverNotice"]
    assert len(deliver_calls) == 1
    assert deliver_calls[0]["agentId"] == "a_engineer_1"
    assert "source" not in deliver_calls[0]
    assert deliver_calls[0]["idempotencyKey"] == "reminder-key-1"

    # 2. Unresolvable recipient refuses instead of falling back to operator DM!
    calls.clear()
    with pytest.raises(RuntimeError, match="agentId"):
        asyncio.run(
            board_delivery.deliver_via_lens_nexus_async(
                app_handle,
                "ghost_agent",
                "Reminder: T-9999",
                priority="normal",
                idempotency_key="reminder-key-2",
            )
        )
    assert [a for a, _ in calls] == ["resolveRecipient"]

    # 3. Registered host app handle delivers background scheduler notices when app_handle=None
    #    (preserving the durable idempotency key across restarts).
    calls.clear()
    board_delivery.set_host_app_handle(app_handle)
    try:
        bg_id = asyncio.run(
            board_delivery.deliver_via_lens_nexus_async(
                None,
                "a_engineer_1",
                "Queued before restart",
                priority="normal",
                idempotency_key="intent-restart-1",
            )
        )
        assert bg_id == "m_notif_1"
        assert calls == [
            (
                "deliverNotice",
                {
                    "agentId": "a_engineer_1",
                    "body": "Queued before restart",
                    "idempotencyKey": "intent-restart-1",
                },
            )
        ]
    finally:
        board_delivery.set_host_app_handle(None)

    # 4. Missing board_notice host refuses explicitly instead of falling back to operator DM!
    with pytest.raises(board_delivery.BoardDeliveryRefusedError, match="board notice host is unavailable"):
        asyncio.run(
            board_delivery.deliver_via_lens_nexus_async(
                None,
                "a_engineer_1",
                "Real board notice",
                priority="normal",
                idempotency_key="board-1",
            )
        )


def test_uncertain_board_delivery_pins_durable_agent_id_retains_inconclusive_and_reconciles(
    tmp_path: Path,
):
    """Covers lost ACK + restart, crash + name reuse, unavailable receipt lookup,
    and authoritative reconciliation without regrouping new same-item intents."""
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import hooks as board_hooks
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    sc.UI_CACHE_DB_PATH = tmp_path / "ui-cache.sqlite3"
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.commit()
    finally:
        conn.close()

    now_ms = 1_700_000_000_000
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_hook_intents
              (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
            """,
            (
                "k_urgent_1",
                "ev_1",
                "item_1",
                "engineer",
                "urgent",
                "urgent",
                json.dumps({"body": "First urgent update"}),
                now_ms - 1000,
                now_ms - 1000,
                now_ms - 1000,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    sent_calls: list[dict[str, Any]] = []
    reconcile_calls: list[tuple[str, str]] = []
    roster = {"engineer": "a_engineer_1"}
    mode = {"deliver": "unknown", "reconcile": "inconclusive"}

    class FakeHostHandle:
        async def board_notice(self, action: str, args: dict[str, Any]) -> dict[str, Any]:
            if action == "resolveRecipient":
                rec = str(args.get("recipient") or "")
                aid = roster.get(rec)
                return {"agentId": aid, "name": rec if aid else None}
            if action == "reconcileNotice":
                reconcile_calls.append((str(args.get("agentId")), str(args.get("idempotencyKey"))))
                if mode["reconcile"] == "delivered":
                    return {"status": "delivered", "messageId": "m_reconciled_1"}
                if mode["reconcile"] == "not_sent":
                    return {"status": "not_sent"}
                return {"status": "inconclusive", "reason": "daemon receipt unavailable"}
            if action == "deliverNotice":
                # Verify write-ahead durable pin ALREADY stores resolved agentId before IPC returns!
                pre_rows = board_hooks.list_hook_intents(state="uncertain")
                matching_pin = [
                    r["payload"].get("_uncertainAttempt")
                    for r in pre_rows
                    if (r["payload"].get("_uncertainAttempt") or {}).get("idempotencyKey")
                    == args.get("idempotencyKey")
                ]
                assert matching_pin and matching_pin[0]["recipientId"] == args.get("agentId")
                assert str(matching_pin[0]["recipientId"]).startswith("a_")
                sent_calls.append(dict(args))
                if mode["deliver"] == "unknown":
                    return {"status": "unknown", "reason": "ack lost"}
                return {"status": "accepted", "messageId": f"m_sent_{len(sent_calls)}"}
            raise AssertionError(f"unexpected action: {action}")

    sender = board_delivery.make_nexus_sender(FakeHostHandle())

    # 1. First flush resolves "engineer" -> durable "a_engineer_1" BEFORE write-ahead pin,
    #    then loses acknowledgement -> persisted as state='uncertain' with pinned agentId + key.
    res1 = board_hooks.flush_due_intents(sender=sender, now_ms=now_ms)
    assert res1 == []
    assert len(sent_calls) == 1
    first_key = sent_calls[0]["idempotencyKey"]
    assert sent_calls[0]["agentId"] == "a_engineer_1"
    uncertain_rows = board_hooks.list_hook_intents(item_id="item_1", state="uncertain")
    assert [r["deliveryKey"] for r in uncertain_rows] == ["k_urgent_1"]
    assert uncertain_rows[0]["payload"]["_uncertainAttempt"]["recipientId"] == "a_engineer_1"

    # 2. Simulate crash + name reuse: "engineer" now maps to a DIFFERENT agent ("a_engineer_2")!
    roster["engineer"] = "a_engineer_2"

    # 3. Unavailable/inconclusive receipt lookup MUST retain state='uncertain' and NEVER resend!
    mode["reconcile"] = "inconclusive"
    res_inc = board_hooks.flush_due_intents(sender=sender, now_ms=now_ms + 500)
    assert res_inc == []
    assert reconcile_calls == [("a_engineer_1", first_key)]
    assert len(sent_calls) == 1
    assert [r["deliveryKey"] for r in board_hooks.list_hook_intents(item_id="item_1", state="uncertain")] == ["k_urgent_1"]

    # 4. A second urgent update arrives for the SAME item while k_urgent_1 is uncertain.
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_hook_intents
              (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
            """,
            (
                "k_urgent_2",
                "ev_2",
                "item_1",
                "engineer",
                "urgent",
                "urgent",
                json.dumps({"body": "Second urgent update"}),
                now_ms + 1000,
                now_ms + 1000,
                now_ms + 1000,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    # 5. Authoritative reconciliation settles k_urgent_1 against pinned a_engineer_1 (NO resend!),
    #    while k_urgent_2 sends separately to the new "engineer" (a_engineer_2) with its OWN key.
    mode["reconcile"] = "delivered"
    mode["deliver"] = "accepted"
    res2 = board_hooks.flush_due_intents(sender=sender, now_ms=now_ms + 2000)
    assert reconcile_calls[-1] == ("a_engineer_1", first_key)
    assert len(sent_calls) == 2
    assert sent_calls[1]["agentId"] == "a_engineer_2"
    assert sent_calls[1]["idempotencyKey"] != first_key
    assert sent_calls[1]["body"] == "[URGENT] Second urgent update"
    assert any(r.get("reconciled") is True and r["messageId"] == "m_reconciled_1" for r in res2)
    assert board_hooks.list_hook_intents(item_id="item_1", state="uncertain") == []
    assert len(board_hooks.list_hook_intents(item_id="item_1", state="sent")) == 2

    # 6. Crash after write-ahead pin before reaching daemon + name reuse: authoritative `not_sent`
    #    retries ONCE strictly to the originally pinned durable agentId (a_engineer_1), NOT a_engineer_2!
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_hook_intents
              (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'uncertain', ?, 0, ?, ?)
            """,
            (
                "k_crash_pin",
                "ev_3",
                "item_2",
                "engineer",
                "urgent",
                "urgent",
                json.dumps(
                    {
                        "body": "Crash before IPC",
                        "_uncertainAttempt": {
                            "recipientId": "a_engineer_1",
                            "body": "[URGENT] Crash before IPC",
                            "priority": "urgent",
                            "idempotencyKey": "lens-board-hook:k_crash_pin",
                        },
                    }
                ),
                now_ms + 2500,
                now_ms + 2500,
                now_ms + 2500,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    mode["reconcile"] = "not_sent"
    res3 = board_hooks.flush_due_intents(sender=sender, now_ms=now_ms + 3000)
    assert len(res3) == 1
    assert sent_calls[-1]["agentId"] == "a_engineer_1"
    assert sent_calls[-1]["idempotencyKey"] == "lens-board-hook:k_crash_pin"
    assert board_hooks.list_hook_intents(item_id="item_2", state="sent")[0]["deliveryKey"] == "k_crash_pin"

    # 7. Plain TimeoutError (late ACK) AND post-dispatch sent-state persistence failure MUST both
    #    retain state='uncertain' with the exact durable pin (never mark failed or clear pin!).
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_hook_intents
              (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
            """,
            (
                "k_timeout_1",
                "ev_4",
                "item_3",
                "a_engineer_1",
                "urgent",
                "urgent",
                json.dumps({"body": "Late ACK timeout"}),
                now_ms + 3500,
                now_ms + 3500,
                now_ms + 3500,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    def timeout_sender(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        raise TimeoutError("15s timeout before 20s stdio wait")

    board_hooks.flush_due_intents(sender=timeout_sender, now_ms=now_ms + 4000)
    assert board_hooks.list_hook_intents(item_id="item_3", state="failed") == []
    timeout_uncertain = board_hooks.list_hook_intents(item_id="item_3", state="uncertain")
    assert len(timeout_uncertain) == 1
    assert timeout_uncertain[0]["payload"]["_uncertainAttempt"]["recipientId"] == "a_engineer_1"
    assert timeout_uncertain[0]["payload"]["_uncertainAttempt"]["idempotencyKey"] == "lens-board-hook:k_timeout_1"

    # Post-dispatch sent-state persistence failure retains write-ahead uncertain pin (never clears/fails).
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_hook_intents
              (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json, state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
            """,
            (
                "k_persist_fail",
                "ev_5",
                "item_4",
                "a_engineer_1",
                "urgent",
                "urgent",
                json.dumps({"body": "DB write fails after send"}),
                now_ms + 4500,
                now_ms + 4500,
                now_ms + 4500,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    orig_connect = board_hooks._connect_ui_cache_db
    fail_sent_update = {"armed": False}

    class FailingSentWriteConn:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def execute(self, sql, params=()):
            if fail_sent_update["armed"] and "SET state = ?" in sql and params and params[0] == "sent":
                raise RuntimeError("disk I/O error persisting sent state")
            return self._inner.execute(sql, params)

        def commit(self):
            return self._inner.commit()

        def close(self):
            return self._inner.close()

    def ok_sender_then_fail_persist(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        fail_sent_update["armed"] = True
        return "m_delivered_but_db_failed"

    board_hooks._connect_ui_cache_db = lambda: FailingSentWriteConn(orig_connect())  # type: ignore[assignment]
    try:
        board_hooks.flush_due_intents(sender=ok_sender_then_fail_persist, now_ms=now_ms + 5000)
    finally:
        board_hooks._connect_ui_cache_db = orig_connect

    assert board_hooks.list_hook_intents(item_id="item_4", state="failed") == []
    persist_uncertain = board_hooks.list_hook_intents(item_id="item_4", state="uncertain")
    assert len(persist_uncertain) == 1
    assert persist_uncertain[0]["payload"]["_uncertainAttempt"]["recipientId"] == "a_engineer_1"
    assert persist_uncertain[0]["payload"]["_uncertainAttempt"]["idempotencyKey"] == "lens-board-hook:k_persist_fail"

    # 8. Reconcile response with `done` and NO messageId (real 0.3.9 command_intents receipt) must stay uncertain.
    class DoneWithoutMessageIdHandle:
        async def board_notice(self, action: str, args: dict[str, Any]) -> dict[str, Any]:
            if action == "reconcileNotice":
                return {"status": "delivered", "commandId": str(args.get("idempotencyKey"))}
            raise AssertionError(f"must not deliver on missing messageId: {action}")

    rec_missing_mid = asyncio.run(
        board_delivery.reconcile_board_notice_async(
            DoneWithoutMessageIdHandle(),
            recipient_id="a_engineer_1",
            idempotency_key="lens-board-hook:k_persist_fail",
        )
    )
    assert rec_missing_mid["status"] == "inconclusive"


def test_blocked_reminder_fires_once_then_pauses_daily_and_owner_note_acknowledges(tmp_path: Path):
    """PA blocked-reminder spam regression:
    - A blocked ticket fires ONE reminder after the idle threshold, then pauses for the
      daily repeat window (24h = 86_400s), NOT every 10 minutes.
    - Waking up and going idle again does NOT re-arm the blocked reminder.
    - An owner note on the blocked ticket counts as an acknowledgement (extends pause for
      the daily window), NEVER re-arming a 10-minute reminder.
    - Leaving blocked and re-entering blocked (or changing owner) resets the clock."""
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_blk", "Blocked Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_blk",
        {
            "pm": "triager",
            "members": {
                "triager": {"roles": ["pm"]},
                "pa": {"roles": ["pa"]},
            },
            "coalesceWindowSec": 5,
            "idleThresholdSec": 600,
        },
    )

    t_blk = board_store.create_item(
        title="Blocked waiting on vendor",
        item_type="ticket",
        project_id="proj_blk",
        status="blocked",
        owner="pa",
        actor="triager",
    )

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    idle_pa = {"pa": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}}
    busy_pa = {"pa": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0}}
    # Keep the repeat and re-block in the same UTC day.
    t0 = (int(time.time()) // 86_400 + 1) * 86_400_000

    # 1. Start idle clock at t0, fire ONE reminder at t0 + 11m.
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0)
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 660_000)
    assert len(sent) == 1 and sent[0]["to"] == "pa" and "blocked/waiting" in sent[0]["body"]

    # 2. Must NOT re-fire at +25m, +1h, or after PA wakes up (busy) and goes idle again!
    sent.clear()
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 1_500_000)
    board_hooks.evaluate_reminders(runtime_facts=busy_pa, sender=fake_send, now_ms=t0 + 1_600_000)
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 1_700_000)
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 3_600_000)
    assert sent == [], f"Blocked reminder must pause daily, got: {sent}"

    # 3. Owner posts a blocker note at +20h -> counts as acknowledgement, extending pause past +24h!
    note_ts_ms = t0 + 20 * 3_600_000
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO action_item_updates (id, item_id, kind, body, author, source, created_at)
            VALUES (?, ?, 'note', ?, 'PA', 'cli', ?)
            """,
            ("upd_pa_ack", t_blk["id"], "Rechecked: still waiting on vendor", note_ts_ms / 1000.0),
        )
        conn.commit()
    finally:
        conn.close()

    # At +25h (5h after PA's note): still paused!
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 25 * 3_600_000)
    assert sent == [], f"Owner note must acknowledge and pause for daily window, got: {sent}"

    # At +45h (25h after PA's note): daily repeat fires once!
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t0 + 45 * 3_600_000)
    assert len(sent) == 1 and sent[0]["to"] == "pa"

    repeat_key = sent[0]["key"]

    # 4. Status changes out of blocked and back into blocked -> resets reminder clock cleanly!
    sent.clear()
    reblk_ms = t0 + 46 * 3_600_000 + 10_000
    ev_unblk = board_store.update_item(t_blk["id"], status="in_progress", actor="triager")
    board_hooks.process_event(ev_unblk["event"], now_ms=t0 + 46 * 3_600_000)
    ev_reblk = board_store.update_item(t_blk["id"], status="blocked", actor="triager")
    board_hooks.process_event(ev_reblk["event"], now_ms=reblk_ms)
    # Align status_changed_at with the simulated +46h clock so the earlier +20h note predates re-block.
    conn = sc._connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("UPDATE board_items SET status_changed_at = ? WHERE id = ?", (reblk_ms / 1000.0, t_blk["id"]))
        conn.commit()
    finally:
        conn.close()
    # New idle window starts fresh and fires after 10m!
    t_fresh = t0 + 47 * 3_600_000
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t_fresh)
    board_hooks.evaluate_reminders(runtime_facts=idle_pa, sender=fake_send, now_ms=t_fresh + 660_000)
    assert len(sent) == 1 and sent[0]["to"] == "pa"
    assert sent[0]["key"] != repeat_key


@pytest.mark.parametrize("overflow", [False, True])
def test_assignment_digests_distinguish_messages_and_retry_after_lost_ack(tmp_path: Path, monkeypatch, overflow):
    from lens.domains.board import inbox, store
    from lens.stores import scaffold_cache as sc

    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    facts = {"builder": {"fresh": True, "turnActive": False}}
    deliveries: dict[str, str] = {}
    attempts: list[str] = []

    def send(recipient, body, *, priority, idempotency_key):
        attempts.append(idempotency_key)
        assert deliveries.setdefault(idempotency_key, body) == body
        if len(attempts) == 2:
            raise TimeoutError("accepted but acknowledgement lost")
        return idempotency_key

    def tick(stamp):
        return inbox.evaluate_inbox_digests(
            runtime_facts=facts, sender=send, now_ms=stamp,
            overflow_max_chars=1 if overflow else 4096, overflow_dir=tmp_path,
        )

    start = int(time.time() // 900) * 900_000 + 780_000
    for offset, title in enumerate(("Repair search", "Repair alerts")):
        item = store.create_item(title=title, item_type="ticket", status="in_progress", owner="builder")
        stamp = start + offset * 60_000
        conn = sc._connect_ui_cache_db()
        try:
            inbox.enqueue_inbox_message_conn(
                conn, recipient_id="builder", sender_id="triager", priority="normal",
                topic=f"Assigned: {title}", body=title, item_id=item["id"], rule="assigned", now_ms=stamp,
            )
            conn.commit()
        finally:
            conn.close()
        tick(stamp + 1000)

    # Still in backoff at 40s. After 61s the retry falls in the next window.
    assert tick(start + 101_000) == []
    assert len(attempts) == 2
    assert len(tick(start + 122_000)) == 1
    assert tick(start + 123_000) == []
    assert len(attempts) == 3
    assert attempts[0] != attempts[1] == attempts[2]
    assert len(deliveries) == 2
    assert "Repair search" in deliveries[attempts[0]]
    assert "Repair alerts" in deliveries[attempts[1]]


def test_inbox_digest_only_notifies_new_unread_items_not_every_15m(tmp_path: Path):
    """inbox digest regression:
    - Once an unread item has been notified, the 15-minute digest MUST NOT re-nag about it
      when no new unread items have arrived.
    - When a new unread item arrives later, the digest includes ONLY the new unnotified item(s),
      not previously notified unread items."""
    from lens.domains.board import inbox as board_inbox
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_dig", "Digest Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_dig",
        {
            "pm": "triager",
            "members": {"triager": {"roles": ["pm"]}},
            "coalesceWindowSec": 5,
            "idleThresholdSec": 600,
        },
    )

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    idle_lead = {"triager": {"fresh": True, "turnActive": False, "backgroundTasks": 0, "liveSubagents": 0}}
    t0 = int(time.time() * 1000) + 60_000

    # 1. Unread item #1 arrives -> notified once immediately.
    board_inbox.send_message(
        to="triager",
        topic="Mentioned on T-1055",
        body="First unread item",
        priority="normal",
        sender_id="lens.action-board",
        now_ms=t0,
    )
    res1 = board_inbox.evaluate_inbox_digests(runtime_facts=idle_lead, sender=fake_send, now_ms=t0 + 1_000)
    assert len(res1) == 1 and len(sent) == 1
    assert "Mentioned on T-1055" in sent[0]["body"]

    # 2. Still unread 16m, 32m, 60m later with NO new items -> MUST NOT re-nag!
    sent.clear()
    for delta_min in (16, 32, 60):
        res = board_inbox.evaluate_inbox_digests(
            runtime_facts=idle_lead, sender=fake_send, now_ms=t0 + delta_min * 60_000
        )
        assert res == [] and sent == [], (
            f"Digest must not re-nag at +{delta_min}m for already-notified unread item, got: {sent}"
        )

    # 3. New unread item #2 arrives at +61m -> digest mentions ONLY the new item!
    board_inbox.send_message(
        to="triager",
        topic="Review ready on T-1297",
        body="Second unread item",
        priority="normal",
        sender_id="engineer",
        now_ms=t0 + 61 * 60_000,
    )
    res2 = board_inbox.evaluate_inbox_digests(
        runtime_facts=idle_lead, sender=fake_send, now_ms=t0 + 61 * 60_000 + 1_000
    )
    assert len(res2) == 1 and res2[0]["count"] == 1 and len(sent) == 1
    assert "Review ready on T-1297" in sent[0]["body"]
    assert "Mentioned on T-1055" not in sent[0]["body"]

    # 4. Still no new items at +80m -> silent!
    sent.clear()
    res3 = board_inbox.evaluate_inbox_digests(
        runtime_facts=idle_lead, sender=fake_send, now_ms=t0 + 80 * 60_000
    )
    assert res3 == [] and sent == []


def test_review_verdict_delivery_recipients_coalescing_and_withdraw(tmp_path: Path):
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects import role_policies
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("proj_verdict", "Verdict Project", now, now),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        "proj_verdict",
        {
            "pm": "lead_pm",
            "members": {
                "lead_pm": {"roles": ["pm"]},
                "ticket_owner": {"roles": ["builder"]},
                "change_builder": {"roles": ["builder"]},
                "reviewer_a": {"roles": ["reviewer"]},
                "merger_a": {"roles": ["integrator"]},
            },
            "coalesceWindowSec": 5,
        },
    )

    ticket = board_store.create_item(
        title="Verify verdict routing",
        item_type="ticket",
        project_id="proj_verdict",
        owner="ticket_owner",
        actor="lead_pm",
    )
    rnd = board_store.start_review_round(
        item_id=ticket["id"], reviewer_id="reviewer_a", pin="abc1234", actor="change_builder"
    )
    change_link = "lens://project/proj_verdict/change/repo1/branch/feat/example"

    sent: list[dict[str, Any]] = []

    def fake_send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        sent.append({"to": recipient_id, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    t0 = 1_700_000_000_000
    ev_hold_1 = board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=rnd["roundRef"],
        verdict="HOLD",
        body="First missing guard",
        actor="reviewer_a",
        actor_name="Reviewer",
        change_link=change_link,
        change_builder_id="change_builder",
        change_key="repo1:branch:feat/example",
    )
    ev_hold_2 = board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=rnd["roundRef"],
        verdict="HOLD",
        body="Second missing guard",
        actor="reviewer_a",
        actor_name="Reviewer",
        change_link=change_link,
        change_builder_id="change_builder",
        change_key="repo1:branch:feat/example",
    )
    # Two verdicts within one second coalesce into a single message per recipient even if
    # flushed partway through the window.
    board_hooks.process_event(ev_hold_1["event"], now_ms=t0)
    board_hooks.process_event(ev_hold_2["event"], now_ms=t0 + 400)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 5_100)
    assert sent == []
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 5_500)

    by_to = {m["to"]: m for m in sent}
    assert set(by_to.keys()) == {"change_builder"}
    assert len(sent) == 1
    for msg in by_to.values():
        assert msg["priority"] == "urgent"
        assert "First missing guard" in msg["body"]
        assert "Second missing guard" in msg["body"]
        assert change_link in msg["body"]

    # Withdrawing removes the verdict from activeReview and lastVerdict.
    ev_wd = board_store.withdraw_review_verdict(
        item_id=ticket["id"],
        round_ref=rnd["roundRef"],
        actor="reviewer_a",
        change_key="repo1:branch:feat/example",
    )
    assert ev_wd["withdrawnCount"] == 1
    loaded_after_wd = board_store.get_item(ticket["id"])
    assert loaded_after_wd["activeReview"]["verdict"] is None
    assert loaded_after_wd["activeReview"]["lastVerdict"] is None

    # PASS goes to the builder and the PM until a merger is configured, then to the merger.
    sent.clear()
    ev_pass_pm = board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=rnd["roundRef"],
        verdict="PASS",
        body="Verified clean",
        actor="reviewer_a",
        actor_name="Reviewer",
        change_link=change_link,
        change_builder_id="change_builder",
        change_key="repo1:branch:feat/example",
    )
    board_hooks.process_event(ev_pass_pm["event"], now_ms=t0 + 20_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 26_000, route_non_urgent_to_inbox=False)
    pm_targets = {m["to"] for m in sent}
    assert pm_targets == {"lead_pm"}
    assert all(change_link in m["body"] and "PASS" in m["body"] for m in sent)

    # Configuring merger on the project routes PASS to merger instead of PM.
    role_policies.set_policy(
        "proj_verdict",
        {
            "pm": "lead_pm",
            "merger": "merger_a",
            "members": {
                "lead_pm": {"roles": ["pm"]},
                "ticket_owner": {"roles": ["builder"]},
                "change_builder": {"roles": ["builder"]},
                "reviewer_a": {"roles": ["reviewer"]},
                "merger_a": {"roles": ["integrator"]},
            },
            "coalesceWindowSec": 5,
        },
    )
    sent.clear()
    ev_pass_merger = board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=rnd["roundRef"],
        verdict="PASS",
        body="Ready to merge",
        actor="reviewer_a",
        actor_name="Reviewer",
        change_link=change_link,
        change_builder_id="change_builder",
        change_key="repo1:branch:feat/example",
    )
    board_hooks.process_event(ev_pass_merger["event"], now_ms=t0 + 40_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 46_000, route_non_urgent_to_inbox=False)
    merger_targets = {m["to"] for m in sent}
    assert merger_targets == {"merger_a"}
    assert "lead_pm" not in merger_targets

    # Regression: withdrawing an unrelated change key must NEVER erase a ticket-only PASS
    # (no changeKey) or another change's PASS by the same reviewer.
    r_only = board_store.start_review_round(
        item_id=ticket["id"], reviewer_id="reviewer_a", pin="def5678", actor="change_builder"
    )
    board_store.record_review_verdict(
        item_id=ticket["id"],
        round_ref=r_only["roundRef"],
        verdict="PASS",
        body="Ticket-only approval",
        actor="reviewer_a",
    )
    wd_other = board_store.withdraw_review_verdict(
        item_id=ticket["id"],
        round_ref=r_only["roundRef"],
        actor="reviewer_a",
        change_key="repo1:branch:feat/unrelated",
    )
    assert wd_other["withdrawnCount"] == 0
    still_passed = board_store.get_item(ticket["id"])
    assert still_passed["activeReview"]["verdict"] == "PASS"

    # Regression: two distinct durable agent IDs sharing the same display name MUST both get notices.
    same_name_a = "a_s_" + "1" * 32
    same_name_b = "a_s_" + "2" * 32
    conn = sc._connect_ui_cache_db()
    try:
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT OR REPLACE INTO project_runtime_links
            (id, project_id, kind, target_id, role, metadata_json, created_at, updated_at)
            VALUES (?, ?, 'nexus-agent', ?, 'builder', '{"name":"SharedName"}', ?, ?)
            """,
            ("lnk_same_a", "proj_verdict", same_name_a, now, now),
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO project_runtime_links
            (id, project_id, kind, target_id, role, metadata_json, created_at, updated_at)
            VALUES (?, ?, 'nexus-agent', ?, 'builder', '{"name":"SharedName"}', ?, ?)
            """,
            ("lnk_same_b", "proj_verdict", same_name_b, now, now),
        )
        conn.commit()
    finally:
        conn.close()

    t_same = board_store.create_item(
        title="Same display name recipients",
        item_type="ticket",
        project_id="proj_verdict",
        owner=same_name_a,
        actor="lead_pm",
    )
    r_same = board_store.start_review_round(
        item_id=t_same["id"], reviewer_id="reviewer_a", pin="999aaaa", actor=same_name_b
    )
    ev_same = board_store.record_review_verdict(
        item_id=t_same["id"],
        round_ref=r_same["roundRef"],
        verdict="HOLD",
        body="Both distinct agents must hear this",
        actor="reviewer_a",
        change_builder_id=same_name_b,
        change_link=change_link,
        change_key="repo1:branch:feat/same-name",
    )
    sent.clear()
    board_hooks.process_event(ev_same["event"], now_ms=t0 + 60_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 66_000)
    assert {m["to"] for m in sent} == {same_name_b}

    # Regression: an owner sharing the reviewer's display name (different durable ID)
    # MUST still receive HOLD notices (self-exclusion compares durable IDs, not names).
    ev_same_reviewer = board_store.record_review_verdict(
        item_id=t_same["id"],
        round_ref=r_same["roundRef"],
        verdict="HOLD",
        body="Distinct reviewer with same display name",
        actor=same_name_b,
        change_builder_id=same_name_a,
        change_link=change_link,
        change_key="repo1:branch:feat/same-name",
    )
    sent.clear()
    board_hooks.process_event(ev_same_reviewer["event"], now_ms=t0 + 80_000)
    board_hooks.flush_due_intents(sender=fake_send, now_ms=t0 + 86_000)
    assert {m["to"] for m in sent} == {same_name_a}

    # Regression: opening a review round while the ticket stays in_progress must NOT
    # close the builder's active work slot.
    t_slot = board_store.create_item(
        title="Active slot ticket",
        item_type="ticket",
        project_id="proj_verdict",
        owner="change_builder",
        status="in_progress",
        actor="lead_pm",
    )
    conn = sc._connect_ui_cache_db()
    try:
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_active_windows
            (id, agent_id, item_id, started_at_ms, ended_at_ms, end_reason, started_by, ended_by)
            VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)
            """,
            ("win_slot_1", "change_builder", t_slot["id"], int(now * 1000), "lead_pm"),
        )
        board_store.start_review_round_conn(
            conn,
            item_id=t_slot["id"],
            reviewer_id="reviewer_a",
            actor="lead_pm",
            status="in_progress",
        )
        ended = conn.execute(
            "SELECT ended_at_ms FROM board_active_windows WHERE id = 'win_slot_1'"
        ).fetchone()[0]
        conn.commit()
    finally:
        conn.close()
    assert ended is None







