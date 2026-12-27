"""Regression tests for backend performance & parity optimizations."""
from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path

from lens.domains.board import store as board_store
from lens.domains.board.service import _hydrate_single_lens_item_sync, _project_lens_items
from lens.domains.projects.docs import _project_doc_summaries
from lens.domains.workspace.tree import workspace_tree_payload
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db


def test_rows_to_items_batch_exact_parity_with_row_to_item(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    conn = sqlite3.connect(str(db_path))
    try:
        ensure_board_schema(conn)
        now = time.time()
        conn.execute(
            """
            INSERT INTO board_items (id, type, subtype, title, description, status, priority, owner,
                required_role, project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                created_at, updated_at)
            VALUES
                ('item-parent', 'ticket', '', 'Parent ticket', 'desc p', 'in_progress', 'high', 'validator',
                 'eng', 'proj-1', NULL, '[]', '["perf"]', '{"sortOrder": 1}', NULL, '{}', ?, NULL, 1, 1, ?, ?),
                ('item-child', 'ticket', '', 'Child ticket', 'desc c', 'todo', 'medium', 'maintainer',
                 'eng', 'proj-1', NULL, '[]', '[]', '{}', NULL, '{}', ?, NULL, 1, 2, ?, ?)
            """,
            (now, now, now, now, now, now),
        )
        conn.execute(
            """
            INSERT INTO board_aliases (scope_key, alias, item_id, is_primary, alias_kind, created_at)
            VALUES
                ('lens.project:proj-1', 'T-10', 'item-parent', 1, 'legacy_ticket', ?),
                ('lens.project:proj-1', 'T-11', 'item-child', 1, 'legacy_ticket', ?)
            """,
            (now, now),
        )
        conn.execute(
            """
            INSERT INTO board_links (id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at)
            VALUES
                ('lnk-1', 'item-parent', 'parent_of', 'item', 'item-child', NULL, 'active', '{}', ?, ?),
                ('lnk-2', 'item-parent', 'documented_by', 'doc', 'plans/perf.md', NULL, 'active', '{"docKind":"plan"}', ?, ?),
                ('lnk-3', 'item-parent', 'review_round', 'round', 'r1', 'abc123', 'active', '{"round":1}', ?, ?),
                ('lnk-4', 'item-parent', 'reviewed_by', 'agent', 'reviewer', NULL, 'active', '{"roundRef":"r1"}', ?, ?),
                ('lnk-5', 'item-parent', 'verdict', 'verdict', 'PASS', NULL, 'active', '{"roundRef":"r1","verdict":"PASS"}', ?, ?)
            """,
            (now, now, now, now, now, now, now, now, now, now),
        )
        conn.commit()

        rows = conn.execute(
            """
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items
            ORDER BY id ASC
            """
        ).fetchall()

        single_projected = [board_store._row_to_item(conn, r) for r in rows]
        batch_full = board_store._rows_to_items_batch(conn, rows, full_board=True)
        batch_subset = board_store._rows_to_items_batch(conn, rows, full_board=False)

        assert batch_full == single_projected
        assert batch_subset == single_projected
        parent = next(it for it in batch_full if it["id"] == "item-parent")
        child = next(it for it in batch_full if it["id"] == "item-child")
        assert parent["childIds"] == ["item-child"]
        assert child["parentId"] == "item-parent"
        assert parent["activeReview"]["verdict"] == "PASS"
        assert parent["activeReview"]["reviewerId"] == "reviewer"
        assert len(parent["linkedDocs"]) == 1
    finally:
        conn.close()


def test_board_perf_indexes_migration_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "perf-idx.sqlite3"
    conn = sqlite3.connect(str(db_path))
    try:
        ensure_board_schema(conn)
        # Re-running hits in-process cache cleanly and remains idempotent.
        ensure_board_schema(conn)
        idx_names = {
            str(r[0])
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index'"
            ).fetchall()
        }
        assert "idx_board_items_last_seq" in idx_names
        assert "idx_board_links_kind_to_ref" in idx_names
        assert "idx_board_links_kind_created" in idx_names
        meta = dict(
            conn.execute(
                "SELECT key, value FROM board_meta WHERE key = 'board_v2_perf_indexes_v1'"
            ).fetchall()
        )
        assert meta.get("board_v2_perf_indexes_v1") == "1"
    finally:
        conn.close()


def test_single_lens_item_hydration_matches_full_list_projection() -> None:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
    finally:
        conn.close()

    created = board_store.create_item(
        title="Verify single-item lens projection parity",
        description="Ensures single-item lookup matches full list projection.",
        status="todo",
        priority="high",
        owner="validator",
    )
    single = _hydrate_single_lens_item_sync(created["id"])
    full = _project_lens_items([])
    matched = next(it for it in full if it["id"] == created["id"])
    assert single == matched


def test_project_doc_summary_cache_invalidates_on_file_and_comment_change(tmp_path: Path) -> None:
    conn = _connect_ui_cache_db()
    pid = "projdoccache00000001"
    now = time.time()
    try:
        conn.execute(
            """
            INSERT OR REPLACE INTO projects (
                id, name, created_at, updated_at, description, status,
                purpose, instructions, color, icon, trust_policy_json, metadata_json
            ) VALUES (?, 'Cache Test Project', ?, ?, '', 'active', '', '', NULL, NULL, '{}', '{}')
            """,
            (pid, now, now),
        )
        conn.commit()
    finally:
        conn.close()

    from lens.domains.projects.docs import _project_doc_dir

    plans_dir = _project_doc_dir(pid, "plans")
    plan_file = plans_dir / "sample-plan.md"
    plan_file.write_text("# Original Plan Title\n\n- [ ] Task one\n", encoding="utf-8")

    docs1 = _project_doc_summaries(pid, "plans")
    p1 = next(d for d in docs1 if d.slug == "sample-plan")
    assert p1.title == "Original Plan Title"
    assert p1.metadata.get("open_comments") == 0

    # Add an open plan comment file and verify cache immediately picks it up.
    comments_dir = plans_dir / ".comments"
    comments_dir.mkdir(parents=True, exist_ok=True)
    comment_file = comments_dir / "sample-plan.json"
    comment_file.write_text(
        json.dumps(
            {
                "round": 1,
                "comments": [
                    {
                        "id": "c1",
                        "resolved": False,
                        "body": "check",
                        "created_at": 1700000000000,
                        "updated_at": 1700000000000,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    docs2 = _project_doc_summaries(pid, "plans")
    p2 = next(d for d in docs2 if d.slug == "sample-plan")
    assert p2.metadata.get("open_comments") == 1

    # Update the markdown file itself and verify title updates.
    plan_file.write_text("# Updated Plan Title\n\n- [x] Task one\n", encoding="utf-8")
    os.utime(plan_file, ns=(time.time_ns() + 1_000_000_000, time.time_ns() + 1_000_000_000))
    docs3 = _project_doc_summaries(pid, "plans")
    p3 = next(d for d in docs3 if d.slug == "sample-plan")
    assert p3.title == "Updated Plan Title"
    assert p3.checklist_done == 1

    # Calling _project_doc_summary(..., raw=bytes) while comments exist must NOT poison the
    # (comment_mtime_ns=0, comment_size=0) cache key after the comment file is deleted.
    from lens.domains.projects.docs import _project_doc_summary

    raw_summary = _project_doc_summary(pid, "plans", plan_file, raw=plan_file.read_bytes())
    assert raw_summary.metadata.get("open_comments") == 1
    comment_file.unlink()
    docs4 = _project_doc_summaries(pid, "plans")
    p4 = next(d for d in docs4 if d.slug == "sample-plan")
    assert p4.metadata.get("open_comments") == 0


def test_workspace_tree_scandir_ordering_and_hidden_names(tmp_path: Path) -> None:
    (tmp_path / "node_modules").mkdir()
    (tmp_path / ".hidden_dir").mkdir()
    (tmp_path / ".hidden_dir" / "inside.txt").write_text("x", encoding="utf-8")
    (tmp_path / "beta_dir").mkdir()
    (tmp_path / "alpha_dir").mkdir()
    (tmp_path / "z.txt").write_text("hello", encoding="utf-8")
    (tmp_path / "a.txt").write_text("hi", encoding="utf-8")

    result = workspace_tree_payload(str(tmp_path), max_depth=2, max_items=100)
    root = result.root
    assert root.is_dir is True
    assert root.hidden_child_count == 1
    assert root.hidden_child_names == ["node_modules"]
    children = root.children or []
    names = [c.name for c in children]
    # Directories first (alphabetical), then files (alphabetical).
    assert names == [".hidden_dir", "alpha_dir", "beta_dir", "a.txt", "z.txt"]
    hidden_node = children[0]
    assert hidden_node.truncated is True
    assert not hidden_node.children
    z_node = children[-1]
    assert z_node.size == 5


def test_a_lean_list_says_what_it_left_out_and_never_writes_it_back() -> None:
    import asyncio

    from lens.domains.board.service import BoardService, _AnyArgs, _lean_lens_item

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute(
            """
            INSERT OR REPLACE INTO projects (
                id, name, created_at, updated_at, description, status,
                purpose, instructions, color, icon, trust_policy_json, metadata_json
            ) VALUES ('leanlistproject0001', 'Lean list', 1, 1, '', 'active', '', '', NULL, NULL, '{}', '{}')
            """
        )
        conn.commit()
    finally:
        conn.close()
    service = BoardService()

    def ask(verb: str, **args):
        return asyncio.run(getattr(service, verb)(_AnyArgs(projection="lens", **args), None))

    made = ask("item_create", item={"id": "lean-ticket", "title": "A ticket", "description": "The whole text", "status": "todo",
                                    "priority": "medium", "owner": "human", "egregoreProjectId": "leanlistproject0001", "metadata": {"ticketType": "issue"},
                                    "createdAt": 1, "updatedAt": 1})
    whole = next(it for it in ask("items_list")["items"] if it["id"] == made["id"])
    lean = next(it for it in ask("items_list", lean=True)["items"] if it["id"] == made["id"])
    assert whole["description"] == "The whole text"
    assert lean["lean"] is True and "description" not in lean and "linkedDocs" not in lean
    # What is there is as it was, and what is missing without a word was empty.
    assert all(whole[key] == value for key, value in lean.items() if key != "lean")
    assert all(not whole[key] for key in whole.keys() - lean.keys() - {"description", "boardLinks", "linkedDocs"})

    mine = ask("items_list", assigned=True)["items"]
    assert [it["title"] for it in mine if it["id"] == made["id"]] == ["A ticket"]
    assert "description" not in mine[0] and "metadata" not in mine[0]

    ask("item_update", id=made["id"], patch={**lean, "description": "", "priority": "high"})
    after = ask("item_get", id=made["id"])
    assert (after["description"], after["priority"]) == ("The whole text", "high")

    # The list of ideas edits their text; an untitled ticket is named by it.
    assert _lean_lens_item({"id": "a", "title": "An idea", "idea": True, "description": "x"}) == {
        "id": "a", "title": "An idea", "idea": True, "description": "x"}
    assert _lean_lens_item({"id": "b", "title": "", "description": "x", "boardLinks": [1]}) == {
        "id": "b", "description": "x", "lean": True}
