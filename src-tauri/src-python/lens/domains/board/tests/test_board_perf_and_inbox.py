"""Regression tests for (Lens bridge contention, inbox digests, SQLite plans, and read-only review polls)."""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import time
from pathlib import Path

from lens import appspace
from lens.domains.board import inbox as board_inbox
from lens.domains.board import store as board_store
from lens.domains.comments import review as comments_review
from lens.domains.projects.action_items import action_items_list_impl
from lens.domains.workspace import tree as workspace_tree
from lens.schemas.reviews import ReviewOpenArgs
from lens.stores import scaffold_cache as sc
from lens.stores.board_schema import ensure_board_schema

_IDEM_RE = re.compile(r"^[A-Za-z0-9._:-]+$")


def test_inbox_digest_sanitizes_at_skips_unassigned_releases_lock_and_backs_off(tmp_path: Path):
    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    now_ms = int(time.time() * 1000)

    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        now_s = time.time()
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            ("p1", "Proj", now_s, now_s),
        )
        conn.execute(
            """
            INSERT INTO board_items (
                id, type, title, status, priority, owner, project_id, created_at, updated_at
            ) VALUES (?, 'ticket', ?, 'in_progress', 'high', ?, 'p1', ?, ?)
            """,
            ("item-watcher", "Work for remote agent", "Watcher@other-computer", now_s, now_s),
        )
        conn.execute(
            """
            INSERT INTO board_items (
                id, type, title, status, priority, owner, project_id, created_at, updated_at
            ) VALUES (?, 'ticket', ?, 'in_progress', 'high', ?, 'p1', ?, ?)
            """,
            ("item-flaky", "Work for flaky agent", "flaky", now_s, now_s),
        )
        board_inbox.enqueue_inbox_message_conn(
            conn,
            recipient_id="Watcher@other-computer",
            sender_id="user",
            priority="normal",
            topic="Assigned",
            body="Check item-watcher",
            item_id="item-watcher",
            rule="assigned",
            now_ms=now_ms,
        )
        board_inbox.enqueue_inbox_message_conn(
            conn,
            recipient_id="unassigned",
            sender_id="user",
            priority="normal",
            topic="Assigned",
            body="Should be skipped",
            rule="assigned",
            now_ms=now_ms,
        )
        board_inbox.enqueue_inbox_message_conn(
            conn,
            recipient_id="flaky",
            sender_id="user",
            priority="normal",
            topic="Assigned",
            body="Transient failure",
            item_id="item-flaky",
            rule="assigned",
            now_ms=now_ms,
        )
        conn.commit()
    finally:
        conn.close()

    sent_calls: list[tuple[str, str]] = []
    mid_flight_msg_id: list[str] = []

    def fake_sender(recipient: str, body: str, *, priority: str = "normal", idempotency_key: str = "") -> str:
        assert _IDEM_RE.match(idempotency_key), f"invalid idempotency_key: {idempotency_key!r}"
        # Prove SQLite BEGIN IMMEDIATE write lock is NOT held during network send,
        # AND enqueue a concurrent message for `Sender@other-computer` mid-flight to verify
        # post-send marking never stamps newly arrived, unsent messages as notified.
        other = sqlite3.connect(db_path, timeout=0.05)
        try:
            other.execute("BEGIN IMMEDIATE")
            if recipient == "Watcher@other-computer" and not mid_flight_msg_id:
                added = board_inbox.enqueue_inbox_message_conn(
                    other,
                    recipient_id="Watcher@other-computer",
                    sender_id="user",
                    priority="normal",
                    topic="Mid-flight",
                    body="Arrived while digest send was in flight",
                    item_id="item-watcher",
                    rule="dm",
                    now_ms=now_ms + 500,
                )
                mid_flight_msg_id.append(added["id"])
                other.commit()
            else:
                other.rollback()
        finally:
            other.close()
        sent_calls.append((recipient, idempotency_key))
        if recipient == "flaky":
            raise RuntimeError("temporary bus error")
        return f"m_{recipient}"

    facts = {
        "Watcher@other-computer": {"fresh": True, "turnActive": False},
        "unassigned": {"fresh": True, "turnActive": False},
        "flaky": {"fresh": True, "turnActive": False},
    }
    delivered = board_inbox.evaluate_inbox_digests(
        runtime_facts=facts,
        sender=fake_sender,
        now_ms=now_ms + 1_000,
    )
    assert [d["recipientId"] for d in delivered] == ["Watcher@other-computer"]
    assert [r for r, _ in sent_calls] == ["Watcher@other-computer", "flaky"]
    assert len(mid_flight_msg_id) == 1

    # Verify ONLY the sent message was stamped; the mid-flight message must still have notified_at_ms IS NULL.
    check = sqlite3.connect(db_path)
    try:
        rows = dict(
            check.execute(
                "SELECT id, notified_at_ms FROM board_inbox_messages WHERE recipient_id = 'Watcher@other-computer'"
            ).fetchall()
        )
    finally:
        check.close()
    assert rows[mid_flight_msg_id[0]] is None
    sent_only = [v for k, v in rows.items() if k != mid_flight_msg_id[0]]
    assert sent_only == [now_ms + 1_000]

    # Immediate second tick (5s later) must back off `flaky`, never retry `unassigned`,
    # and deliver the mid-flight message for `Sender@other-computer`.
    sent_calls.clear()
    delivered_2 = board_inbox.evaluate_inbox_digests(
        runtime_facts=facts,
        sender=fake_sender,
        now_ms=now_ms + 6_000,
    )
    assert [d["recipientId"] for d in delivered_2] == ["Watcher@other-computer"]
    assert [r for r, _ in sent_calls] == ["Watcher@other-computer"]


def test_action_items_list_uses_updated_created_index_without_temp_btree(tmp_path: Path):
    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    conn = sc._connect_ui_cache_db()
    try:
        plan_rows = conn.execute(
            "EXPLAIN QUERY PLAN SELECT item_json, ref_number FROM action_items ORDER BY updated_at DESC, created_at DESC"
        ).fetchall()
    finally:
        conn.close()
    plan_text = " ".join(str(r[-1]) for r in plan_rows)
    assert "idx_action_items_updated_created" in plan_text
    assert "TEMP B-TREE" not in plan_text.upper()

    # Verify action_items_list_impl still works via run_blocking.
    listed = asyncio.run(action_items_list_impl(None))
    assert listed.items == []


def test_review_open_unchanged_poll_uses_readonly_path_under_concurrent_writer(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    html = tmp_path / "demo.html"
    html.write_text("<html><body><h1>Demo</h1></body></html>", encoding="utf-8")

    # Initial open records the file.
    first = comments_review.open_review(ReviewOpenArgs(path=str(html)))
    assert len(first.versions) == 1

    # Hold BEGIN IMMEDIATE on a separate connection; unchanged poll must still succeed read-only!
    writer = sqlite3.connect(db_path, timeout=0.05)
    try:
        writer.execute("BEGIN IMMEDIATE")
        second = comments_review.open_review(ReviewOpenArgs(path=str(html)))
        assert len(second.versions) == 1
        assert second.versions[0].source_hash == first.versions[0].source_hash
    finally:
        writer.rollback()
        writer.close()


def test_workspace_tree_single_path_probe_skips_git_status(tmp_path: Path, monkeypatch):
    marker = tmp_path / ".mockup-owner"
    marker.write_text("validator\n", encoding="utf-8")

    called = False

    def fail_git_status(_cwd: Path):
        nonlocal called
        called = True
        raise AssertionError("git_status_map must not run for max_depth=0, max_items=1 probes")

    monkeypatch.setattr(workspace_tree, "git_status_map", fail_git_status)
    res = workspace_tree.workspace_tree_payload(str(marker), max_depth=0, max_items=1)
    assert not called
    assert res.root.name == ".mockup-owner"
    assert res.root.is_dir is False


def test_inbox_digest_pauses_missing_agent_and_delivers_all_when_returned(tmp_path: Path, caplog):
    from lens.domains.board import inbox as board_inbox

    db_path = tmp_path / "ui-cache.sqlite3"
    sc.UI_CACHE_DB_PATH = db_path
    with board_inbox._DELIVERY_FAILURE_BACKOFF_LOCK:
        board_inbox._DELIVERY_FAILURE_BACKOFF.clear()
        board_inbox._PAUSED_MISSING_RECIPIENTS.clear()

    conn = sc._connect_ui_cache_db()
    try:
        board_inbox.ensure_board_schema(conn)
        # Give Vox@other-computer an active ticket so not-fresh digest triggers while away.
        conn.execute(
            """
            INSERT INTO board_items (id, type, title, status, owner, priority, created_at, updated_at)
            VALUES ('item-vox', 'ticket', 'Remote task', 'in_progress', 'Vox@other-computer', 'normal', 1, 1)
            """
        )
        board_inbox.enqueue_inbox_message_conn(
            conn,
            recipient_id="Vox@other-computer",
            sender_id="lens.action-board",
            priority="normal",
            topic="Assigned",
            body="T-1",
            now_ms=1_000,
        )
        conn.commit()
    finally:
        conn.close()

    delivered: list[tuple[str, str]] = []
    attempts: list[str] = []
    available = {"Vox@other-computer": False}

    def flaky_sender(recipient_id: str, notice: str, **_kwargs: object) -> str:
        attempts.append(recipient_id)
        if not available.get(recipient_id):
            raise RuntimeError("nexus.notify_board_agent refused (refused): Nexus refused the message (404): not found: agent id a_s_dead")
        delivered.append((recipient_id, notice))
        return "m_ok"

    with caplog.at_level("WARNING", logger="lens.domains.board.inbox"):
        # Away from roster: fails once, pauses recipient, leaves items un-notified.
        board_inbox.evaluate_inbox_digests(
            runtime_facts={},
            sender=flaky_sender,
            now_ms=100_000,
            digest_interval_sec=60,
        )
        # Second item arrives while still away; subsequent tick must NOT retry or log again.
        conn = sc._connect_ui_cache_db()
        try:
            board_inbox.enqueue_inbox_message_conn(
                conn,
                recipient_id="Vox@other-computer",
                sender_id="lens.action-board",
                priority="normal",
                topic="Mentioned",
                body="T-2",
                now_ms=120_000,
            )
            conn.commit()
        finally:
            conn.close()
        board_inbox.evaluate_inbox_digests(
            runtime_facts={},
            sender=flaky_sender,
            now_ms=300_000,
            digest_interval_sec=60,
        )
        assert attempts == ["Vox@other-computer"]
        assert delivered == []

        # Agent returns in the live roster -> pause lifts and exactly one digest carries BOTH items.
        available["Vox@other-computer"] = True
        board_inbox.evaluate_inbox_digests(
            runtime_facts={"Vox@other-computer": {"fresh": True, "turnActive": False}},
            sender=flaky_sender,
            now_ms=305_000,
            digest_interval_sec=60,
        )

    assert len(delivered) == 1
    assert delivered[0][0] == "Vox@other-computer"
    assert "T-1" in delivered[0][1] and "T-2" in delivered[0][1]
    paused_logs = [r.message for r in caplog.records if "inbox notifications paused for missing agent" in r.message]
    assert len(paused_logs) == 1
