"""(G2) regression tests: CLI status/assign dedup, human labels, and board hook digests."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.board import hooks as board_hooks
from lens.domains.board import inbox as board_inbox
from lens.domains.board import store as board_store
from lens.domains.projects import action_item_updates as updates_mod
from lens.domains.projects import action_items as items_mod
from lens.domains.projects import role_policies
from lens.schemas import (
    ActionItem,
    ActionItemCreateArgs,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
    ActionItemUpdatesListArgs,
)
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db


class _FakeHandle:
    pass


def _run(coro):
    return asyncio.run(coro)


def _create_ticket(title: str, *, status: str = "todo") -> Any:
    now = int(time.time() * 1000)
    return _run(
        items_mod.action_item_create_impl(
            ActionItemCreateArgs(
                item=ActionItem(
                    id=f"item-{time.time_ns()}",
                    title=title,
                    status=status,
                    assignee={"type": "user", "id": ""},
                    createdAt=now,
                    updatedAt=now,
                )
            ),
            _FakeHandle(),
        )
    )


def test_redundant_cli_update_note_is_suppressed_while_real_notes_persist():
    item = _create_ticket("Dedup CLI status")

    # Simulates an older CLI sending both patch and redundant update_note.
    updated = _run(
        items_mod.action_item_update_impl(
            ActionItemUpdateArgs(
                id=item.id,
                patch={"status": "in_review"},
                update_author="validator",
                update_note="Status todo -> in_review",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    listed = _run(updates_mod.action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed.updates) == 1
    assert listed.updates[0].kind == "status_change"
    assert listed.updates[0].auto is True
    assert listed.updates[0].author == "validator"
    assert listed.updates[0].body == "Todo → In Review"
    assert updated.latestUpdate is not None
    assert updated.latestUpdate.kind == "status_change"
    assert updated.latestUpdate.body == "Todo → In Review"

    # Same for redundant assign note.
    _run(
        items_mod.action_item_update_impl(
            ActionItemUpdateArgs(
                id=item.id,
                patch={"assignee": {"type": "user", "id": "engineer"}},
                update_author="triager",
                update_note="Assigned - -> engineer",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    listed2 = _run(updates_mod.action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed2.updates) == 2
    assert listed2.updates[0].kind == "assignee_change"
    assert listed2.updates[0].body == "Assigned to engineer"

    # A substantive human note alongside a status change IS kept.
    _run(
        items_mod.action_item_update_impl(
            ActionItemUpdateArgs(
                id=item.id,
                patch={"status": "done"},
                update_author="engineer",
                update_note="All 295 tests green and merged.",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    listed3 = _run(updates_mod.action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed3.updates) == 4
    assert any(u.kind == "note" and u.body == "All 295 tests green and merged." for u in listed3.updates)


def test_historical_cli_duplicate_notes_are_folded_out_of_lists_and_summaries():
    item = _create_ticket("Historical duplicate fold")
    _run(
        updates_mod.action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=item.id,
                kind="sent_to_review",
                body="Ready for review with full test coverage.",
                author="engineer",
                source="cli",
            ),
            _FakeHandle(),
        )
    )
    # Inject legacy duplicate CLI notes directly as they exist in older SQLite DBs.
    conn = _connect_ui_cache_db()
    try:
        now_s = time.time() + 5.0
        conn.execute(
            """
            INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at)
            VALUES (?, ?, 'note', 'Status in_progress -> in_review', '[]', 'engineer', 'cli', 0, ?),
                   (?, ?, 'note', 'Assigned - -> engineer', '[]', 'triager', 'cli', 0, ?)
            """,
            ("upd_leg_1", item.id, now_s, "upd_leg_2", item.id, now_s + 1.0),
        )
        conn.commit()
        summaries = updates_mod.batch_update_summaries(conn, [item.id])
    finally:
        conn.close()

    latest, count = summaries[item.id]
    assert count == 1
    assert latest is not None
    assert latest.kind == "sent_to_review"
    assert latest.body == "Ready for review with full test coverage."

    listed = _run(updates_mod.action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert [u.kind for u in listed.updates] == ["sent_to_review"]


def test_board_hook_topics_short_shas_and_resolved_idle_alerts(tmp_path: Path):
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        proj_id = "proj-1467-uuid"
        conn.execute(
            "INSERT OR REPLACE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (proj_id, "Lens", 1000.0, 1000.0),
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO project_runtime_links (id, project_id, kind, target_id, role, metadata_json, created_at, updated_at)
            VALUES (?, ?, 'nexus-agent', ?, 'member', ?, 1000.0, 1000.0)
            """,
            ("lnk_agent_1", proj_id, "a_s_validator_durable", json.dumps({"label": "Validator"})),
        )
        item_id = "board-deadbeef1234"
        now_s = time.time()
        conn.execute(
            """
            INSERT INTO board_items (id, type, title, status, priority, owner, project_id, revision, created_at, updated_at, status_changed_at)
            VALUES (?, 'ticket', 'Humanize activity feed', 'in_review', 'high', 'engineer', ?, 1, ?, ?, ?)
            """,
            (item_id, proj_id, now_s, now_s, now_s),
        )
        conn.execute(
            "INSERT INTO board_aliases (scope_key, alias, item_id, is_primary, alias_kind, created_at) VALUES ('global', 'T-1467', ?, 1, 'legacy_ticket', ?)",
            (item_id, now_s),
        )
        conn.commit()
    finally:
        conn.close()

    role_policies.set_policy(
        proj_id,
        {
            "pm": "triager",
            "members": {
                "a_s_validator_durable": {"roles": ["builder"], "idleAlerts": True},
                "reviewer": {"roles": ["reviewer"]},
            },
        },
    )

    full_sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
    now_ms = int(time.time() * 1000)

    # 1. enters_review sets human topic and shortens 40-char pin SHA to 8 chars.
    board_hooks.process_event(
        {
            "id": "ev_review_1",
            "type": "review.started",
            "key": item_id,
            "payload": {
                "itemId": item_id,
                "itemRef": "T-1467",
                "title": "Humanize activity feed",
                "projectId": proj_id,
                "actor": "engineer",
                "reviewerId": "reviewer",
                "builderId": "engineer",
                "pin": full_sha,
            },
        },
        now_ms=now_ms,
    )
    # 2. Legacy intent without topic in payload_json still resolves + title on flush.
    conn = _connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT INTO board_hook_intents
            (delivery_key, event_id, item_id, recipient_id, rule, priority, payload_json,
             state, send_after_ms, attempts, created_at_ms, updated_at_ms)
            VALUES ('legacy-no-topic', 'ev_leg', ?, 'triager', 'pass', 'normal', ?, 'pending', ?, 0, ?, ?)
            """,
            (item_id, json.dumps({"body": "PASS on T-1467 (Humanize activity feed)", "rule": "pass", "priority": "normal"}), now_ms, now_ms, now_ms),
        )
        conn.commit()
    finally:
        conn.close()

    sent: list[dict[str, Any]] = []

    def _sender(recipient: str, body: str, **kwargs: Any) -> str:
        sent.append({"recipient": recipient, "body": body, **kwargs})
        return f"m_{len(sent)}"

    board_hooks.flush_due_intents(sender=_sender, now_ms=now_ms + 120_000, route_non_urgent_to_inbox=True)

    # Flush inbox digests and check zero raw `enters_review (board-...)`, zero 40-char SHA.
    board_inbox.evaluate_inbox_digests(
        runtime_facts={
            "reviewer": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0},
            "triager": {"fresh": True, "turnActive": True, "backgroundTasks": 0, "liveSubagents": 0},
        },
        sender=_sender,
        now_ms=now_ms + 2_000_000,
        digest_interval_sec=60,
        overflow_dir=tmp_path,
    )
    builder_msgs = [m["body"] for m in sent if m["recipient"] == "reviewer"]
    lead_msgs = [m["body"] for m in sent if m["recipient"] == "triager"]
    assert builder_msgs and all(full_sha not in m for m in builder_msgs)
    assert any("a1b2c3d4" in m and "Ready for review: T-1467" in m for m in builder_msgs)
    assert all("enters_review (" not in m and "board-deadbeef1234" not in m for m in builder_msgs)
    assert lead_msgs and all("pass (" not in m and "board-deadbeef1234" not in m for m in lead_msgs)

    # 3. Idle availability reminder resolves project name ("Lens") and agent label ("Worker").
    sent.clear()
    idle_facts = {
        "a_s_validator_durable": {
            "fresh": True,
            "turnActive": False,
            "backgroundTasks": 0,
            "liveSubagents": 0,
        }
    }
    board_hooks.evaluate_reminders(sender=_sender, runtime_facts=idle_facts, now_ms=now_ms)
    board_hooks.evaluate_reminders(sender=_sender, runtime_facts=idle_facts, now_ms=now_ms + 3_600_000)
    idle_msgs = [m["body"] for m in sent if "Idle availability" in m["body"]]
    assert idle_msgs
    assert "Idle availability (Lens): Validator" in idle_msgs[0]
    assert proj_id not in idle_msgs[0]
    assert "a_s_validator_durable" not in idle_msgs[0]
