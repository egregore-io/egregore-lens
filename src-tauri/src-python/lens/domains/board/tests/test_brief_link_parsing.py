"""T-1685: Deterministic tests for zero-config brief-link parsing, Design mock-ups,
idempotent save sync, manual-link & tombstone preservation, and one-time backfill.
"""
from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

import pytest

from lens.domains.board import brief_links
from lens.domains.board import store as board_store
from lens.stores import board_schema as bv2
from lens.stores import scaffold_cache as sc


@pytest.fixture
def isolated_board_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    return db_path


def test_extract_real_brief_shape() -> None:
    brief = (
        "One-to-one visual reproduction required. Owner approved the exact T-1558 Design Runs V2 interface.\n\n"
        "Approved mock-up (T-1558): /home/developer/Downloads/temp/t1558-design-run-mockups/design-run-v2.html "
        "(screens and notes.md in the same folder).\n\n"
        "Provide matched mock/build captures. "
        "[Full plan and approved mock-up](lens://project/58838ccc278b435c9cb1a7142f505dad/plans/design-runs-in-mock-ups)\n\n"
        "Evidence: /home/developer/Downloads/temp/t1561-evidence/INDEX.md\n"
        "Self reference T-1561 should be ignored."
    )
    parsed = brief_links.extract_brief_links(brief, self_ref="T-1561", mockup_search_roots=[])

    mockups = [c for c in parsed if c.to_type == "mockup"]
    assert len(mockups) == 1
    assert mockups[0].kind == "approved_mockup"
    assert mockups[0].to_ref == "/home/developer/Downloads/temp/t1558-design-run-mockups/design-run-v2.html"
    assert mockups[0].metadata["briefOrder"] == 0
    assert mockups[0].metadata["label"] == "design-run-v2.html"
    assert mockups[0].metadata["rule"] == "brief_parse"

    urls = [c for c in parsed if c.to_type == "url"]
    assert len(urls) == 1
    assert urls[0].kind == "documented_by"
    assert urls[0].to_ref == "lens://project/58838ccc278b435c9cb1a7142f505dad/plans/design-runs-in-mock-ups"
    assert urls[0].metadata["docKind"] == "plan"
    assert urls[0].metadata["label"] == "Full plan and approved mock-up"

    files = [c for c in parsed if c.to_type == "file"]
    assert [f.to_ref for f in files] == ["/home/developer/Downloads/temp/t1561-evidence/INDEX.md"]
    assert files[0].metadata["docKind"] == "file"

    tickets = [c for c in parsed if c.to_type == "item"]
    assert [t.to_ref for t in tickets] == ["T-1558"]

    # Project UUID inside lens:// must never be mistaken for a commit SHA.
    commits = [c for c in parsed if c.to_type == "commit"]
    assert commits == []


def test_extract_multiple_mockups_in_order_and_mockup_owner_marker(tmp_path: Path) -> None:
    # 1. Sibling mock-ups in brief order (Owner's T-1632 example) resolved against search root
    analytics_dir = tmp_path / "analytics-mockups"
    analytics_dir.mkdir()
    checker = analytics_dir / "checker-v1.html"
    usage = analytics_dir / "usage-blocks-v1.html"
    checker.write_text("<html>checker</html>", encoding="utf-8")
    usage.write_text("<html>usage</html>", encoding="utf-8")

    brief_multi = "Design: analytics-mockups/checker-v1.html + usage-blocks-v1.html"
    parsed_multi = brief_links.extract_brief_links(brief_multi, mockup_search_roots=[tmp_path])
    mockups_multi = [c for c in parsed_multi if c.to_type == "mockup"]
    assert [(m.to_ref, m.metadata["briefOrder"], m.metadata["label"]) for m in mockups_multi] == [
        (str(checker), 0, "checker-v1.html"),
        (str(usage), 1, "usage-blocks-v1.html"),
    ]

    # 2. Non-'mockup'-named folder with a .mockup-owner marker
    custom_dir = tmp_path / "profile-v7-review"
    custom_dir.mkdir()
    (custom_dir / ".mockup-owner").write_text("orbit\n", encoding="utf-8")
    sub = custom_dir / "screens"
    sub.mkdir()
    a_html = sub / "first.html"
    b_html = sub / "second.html"
    a_html.write_text("<html>1</html>", encoding="utf-8")
    b_html.write_text("<html>2</html>", encoding="utf-8")

    brief_owner = f"Screens: {a_html} and {b_html}"
    parsed_owner = brief_links.extract_brief_links(brief_owner, mockup_search_roots=[])
    mockups_owner = [c for c in parsed_owner if c.to_type == "mockup"]
    assert [(m.to_ref, m.metadata["briefOrder"]) for m in mockups_owner] == [
        (str(a_html), 0),
        (str(b_html), 1),
    ]

    # 3. Prose "<file>.html in <mockup-dir>" (relative & absolute)
    brief_prose = "See checker-v1.html in analytics-mockups and usage-blocks-v1.html"
    parsed_prose = brief_links.extract_brief_links(brief_prose, mockup_search_roots=[tmp_path])
    mockups_prose = [c for c in parsed_prose if c.to_type == "mockup"]
    assert [m.to_ref for m in mockups_prose] == [str(checker), str(usage)]

    brief_abs_prose = f"See `checker-v1.html` in {analytics_dir}"
    parsed_abs_prose = brief_links.extract_brief_links(brief_abs_prose, mockup_search_roots=[])
    assert [c.to_ref for c in parsed_abs_prose if c.to_type == "mockup"] == [str(checker)]
    # Folder itself must not be duplicated as a separate documented_by file/folder link.
    assert [c for c in parsed_abs_prose if c.to_type == "file"] == []

    # 4. Backticked sibling mock-ups with '+' and ','
    overview = analytics_dir / "overview-v1.html"
    overview.write_text("<html>overview</html>", encoding="utf-8")
    brief_backticks = (
        "Designs: `analytics-mockups/checker-v1.html` + `usage-blocks-v1.html`, `overview-v1.html`"
    )
    parsed_bt = brief_links.extract_brief_links(brief_backticks, mockup_search_roots=[tmp_path])
    mockups_bt = [c for c in parsed_bt if c.to_type == "mockup"]
    assert [(m.to_ref, m.metadata["briefOrder"]) for m in mockups_bt] == [
        (str(checker), 0),
        (str(usage), 1),
        (str(overview), 2),
    ]

    # 5. Chained siblings must NOT fabricate a phantom mock-up over a subsequent "<file>.html in <dir>"
    card_mockup = custom_dir / "card-v2.html"
    card_mockup.write_text("<html>card</html>", encoding="utf-8")
    brief_mixed = (
        f"Approved designs: analytics-mockups/checker-v1.html + usage-blocks-v1.html "
        f"and card-v2.html in {custom_dir}."
    )
    parsed_mixed = brief_links.extract_brief_links(brief_mixed, mockup_search_roots=[tmp_path])
    mockups_mixed = [c for c in parsed_mixed if c.to_type == "mockup"]
    assert [(m.to_ref, m.metadata["briefOrder"]) for m in mockups_mixed] == [
        (str(checker), 0),
        (str(usage), 1),
        (str(card_mockup), 2),
    ]
    assert [c for c in parsed_mixed if c.to_type == "file"] == []

    # And a bare .html followed by "in <non-mockup-dir>" must not be chained onto the preceding mock-up folder.
    brief_non_mockup_tail = (
        "Approved designs: analytics-mockups/checker-v1.html and report.html in plain-notes"
    )
    parsed_tail = brief_links.extract_brief_links(brief_non_mockup_tail, mockup_search_roots=[tmp_path])
    assert [c.to_ref for c in parsed_tail if c.to_type == "mockup"] == [str(checker)]


def test_extract_files_folders_decisions_branches_commits_and_safety() -> None:
    brief = (
        "Part of T-1626 under D-119.\n"
        "Touches `src/ui/workbench/chrome/TitleBar.tsx:173-249`, `src/ui/features/sessionBrief/`, "
        "`src/schemas`, and `plugins/lens.nexus/ui/agentBrief.tsx`.\n"
        "Branch: `feat/t1685-brief-link-parsing-vector` @ `40aee9a2f` (base fe504767).\n"
        "Also calls GET /api/v1/capabilities and https://example.com/docs/T-9999/deadbeef1.\n"
        "Traversal attempt /tmp/../etc/passwd must be dropped.\n"
        "```\n"
        "src/ignored/inside_code_block.ts\n"
        "feat/ignored-branch @ 1234abcd\n"
        "T-8888 D-777\n"
        "```\n"
    )
    parsed = brief_links.extract_brief_links(brief, mockup_search_roots=[])

    files = {c.to_ref: c.metadata["docKind"] for c in parsed if c.to_type == "file"}
    assert files == {
        "src/ui/workbench/chrome/TitleBar.tsx": "file",
        "src/ui/features/sessionBrief": "folder",
        "src/schemas": "folder",
        "plugins/lens.nexus/ui/agentBrief.tsx": "file",
    }
    assert [c.to_ref for c in parsed if c.to_type == "item"] == ["T-1626"]
    assert [c.to_ref for c in parsed if c.to_type == "decision"] == ["D-119"]
    assert [c.to_ref for c in parsed if c.to_type == "branch"] == ["feat/t1685-brief-link-parsing-vector"]
    assert [c.to_ref for c in parsed if c.to_type == "commit"] == ["40aee9a2f", "fe504767"]


def test_sync_on_create_and_update_is_idempotent_preserves_manual_and_prunes_stale(
    isolated_board_db: Path,
) -> None:
    target = board_store.create_item(title="Parent design spec", actor="triage")
    target_ref = target["ref"]

    initial_brief = (
        f"Implements {target_ref} (and ignores non-existent T-999999).\n"
        "Mock-ups: analytics-mockups/checker-v1.html + usage-blocks-v1.html\n"
        "Plan: [Analytics plan](lens://project/proj-1/plans/analytics-v1)\n"
        "Branch: feat/t1685-demo-vector @ 40aee9a2f"
    )
    ticket = board_store.create_item(
        title="Wire analytics UI",
        description=initial_brief,
        actor="triage",
    )

    def active_summary(item: dict) -> list[tuple[str, str, str, str]]:
        return sorted(
            (l["kind"], l["toType"], l["toRef"], str(l["metadata"].get("rule") or l["origin"]))
            for l in item["boardLinks"]
            if l["fromId"] == item["id"] and l["state"] == "active"
        )

    assert active_summary(ticket) == sorted([
        ("relates_to", "item", target["id"], "brief_parse"),
        ("approved_mockup", "mockup", "analytics-mockups/checker-v1.html", "brief_parse"),
        ("approved_mockup", "mockup", "analytics-mockups/usage-blocks-v1.html", "brief_parse"),
        ("documented_by", "url", "lens://project/proj-1/plans/analytics-v1", "brief_parse"),
        ("implemented_in", "branch", "feat/t1685-demo-vector", "brief_parse"),
        ("implemented_in", "commit", "40aee9a2f", "brief_parse"),
    ])

    # Preserve briefOrder on the two mock-ups.
    mockups = sorted(
        (l for l in ticket["boardLinks"] if l["toType"] == "mockup"),
        key=lambda l: l["metadata"]["briefOrder"],
    )
    assert [m["toRef"] for m in mockups] == [
        "analytics-mockups/checker-v1.html",
        "analytics-mockups/usage-blocks-v1.html",
    ]

    # Add a manual file link and a non-brief auto link (git attribution).
    board_store.add_link(
        from_id=ticket["id"],
        kind="documented_by",
        to_type="document",
        to_ref="/home/developer/notes/manual-spec.md",
        metadata={"docKind": "spec"},
        origin="manual",
        actor="owner",
    )
    board_store.add_link(
        from_id=ticket["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="feat/manual-git-branch",
        origin="auto",
        rule="branch_name",
        actor="system",
    )

    # Re-saving identical description is completely idempotent (no duplicates).
    unchanged = board_store.update_item(ticket["id"], description=initial_brief, actor="triage")
    assert len([l for l in unchanged["boardLinks"] if l["state"] == "active"]) == 8

    # Editing the brief removes usage-blocks-v1.html & feat/t1685-demo-vector, adds v2 mock-up.
    updated_brief = (
        f"Implements {target_ref}.\n"
        "Mock-ups: analytics-mockups/checker-v1.html + overview-v2.html\n"
        "Also references /home/developer/notes/manual-spec.md"
    )
    updated = board_store.update_item(ticket["id"], description=updated_brief, actor="triage")
    got = active_summary(updated)
    assert ("approved_mockup", "mockup", "analytics-mockups/checker-v1.html", "brief_parse") in got
    assert ("approved_mockup", "mockup", "analytics-mockups/overview-v2.html", "brief_parse") in got
    # Stale brief_parse links were pruned.
    assert ("approved_mockup", "mockup", "analytics-mockups/usage-blocks-v1.html", "brief_parse") not in got
    assert ("implemented_in", "branch", "feat/t1685-demo-vector", "brief_parse") not in got
    # Manual link was preserved untouched and NOT duplicated by brief_parse!
    manual_matches = [l for l in updated["boardLinks"] if l["toRef"] == "/home/developer/notes/manual-spec.md"]
    assert len(manual_matches) == 1
    assert manual_matches[0]["origin"] == "manual"
    # Non-brief auto link was preserved untouched.
    assert ("implemented_in", "branch", "feat/manual-git-branch", "branch_name") in got


def test_tombstone_blocks_readding_removed_brief_link(isolated_board_db: Path) -> None:
    brief = "Mock-up: analytics-mockups/checker-v1.html + usage-blocks-v1.html"
    ticket = board_store.create_item(title="Tombstone test", description=brief, actor="triage")
    usage_link = next(
        l for l in ticket["boardLinks"] if l["toRef"] == "analytics-mockups/usage-blocks-v1.html"
    )
    board_store.remove_link(
        item_id=ticket["id"],
        link_id=usage_link["id"],
        suppress_auto=True,
        actor="owner",
    )

    # Re-saving brief with an edit still mentioning usage-blocks-v1.html must NOT resurrect it.
    refreshed = board_store.update_item(
        ticket["id"],
        description=brief + "\nUpdated note.",
        actor="triage",
    )
    active_refs = {l["toRef"] for l in refreshed["boardLinks"] if l["state"] == "active"}
    assert "analytics-mockups/checker-v1.html" in active_refs
    assert "analytics-mockups/usage-blocks-v1.html" not in active_refs


def test_legacy_sync_preserves_explicit_manual_links_without_collision(
    isolated_board_db: Path,
) -> None:
    conn = sqlite3.connect(str(isolated_board_db))
    try:
        bv2.ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_id = "legacy-item-1"
        now_ms = int(time.time() * 1000)
        item_dict = {
            "id": item_id,
            "title": "Legacy create with explicit mockup link",
            "description": "Mock-ups: analytics-mockups/checker-v1.html + usage-blocks-v1.html",
            "status": "todo",
            "priority": "medium",
            "createdAt": now_ms,
            "updatedAt": now_ms,
            "statusChangedAt": now_ms,
        }
        board_store.sync_legacy_action_item(conn, item_dict, 401, sync_brief_links=False)
        # Caller inserts explicit manual link first (just like action_item_create_impl with board_links).
        board_store._insert_link_conn(
            conn,
            from_id=item_id,
            kind="approved_mockup",
            to_type="mockup",
            to_ref="analytics-mockups/checker-v1.html",
            to_version="v1",
            metadata={"origin": "manual", "approved": True, "docType": "mockup"},
        )
        res = brief_links.sync_brief_links_conn(
            conn,
            item_id=item_id,
            description=item_dict["description"],
            ref="T-401",
        )
        conn.commit()

        assert res["added"] == 1  # usage-blocks-v1.html
        assert res["skipped"] == 1  # manual checker-v1.html preserved
        proj = board_store._project_item_links_conn(conn, item_id)
        by_ref = {l["toRef"]: l for l in proj["boardLinks"]}
        assert by_ref["analytics-mockups/checker-v1.html"]["origin"] == "manual"
        assert by_ref["analytics-mockups/checker-v1.html"]["toVersion"] == "v1"
        assert by_ref["analytics-mockups/usage-blocks-v1.html"]["origin"] == "auto"
        assert by_ref["analytics-mockups/usage-blocks-v1.html"]["metadata"]["rule"] == "brief_parse"
    finally:
        conn.close()


def test_one_time_open_ticket_backfill_skips_closed_and_runs_once(
    isolated_board_db: Path,
) -> None:
    conn = sqlite3.connect(str(isolated_board_db))
    try:
        bv2.ensure_board_v2_schema(conn)
        now = time.time()
        # Simulate pre-T-1685 existing tickets by inserting rows directly & clearing backfill flag.
        conn.execute("DELETE FROM board_meta WHERE key = 'board_v2_brief_links_backfilled'")
        for iid, status, desc in (
            ("open-1", "in_review", "Approved mock-up: /home/developer/Downloads/temp/t1558-design-run-mockups/design-run-v2.html"),
            ("open-2", "todo", "Design: analytics-mockups/checker-v1.html + usage-blocks-v1.html"),
            ("closed-done", "done", "Design: analytics-mockups/done-v1.html"),
            ("closed-dropped", "dropped", "Design: analytics-mockups/dropped-v1.html"),
        ):
            conn.execute(
                """
                INSERT INTO board_items
                (id, type, subtype, title, description, status, priority, owner, required_role,
                 turn_over_when_json, labels_json, metadata_json, item_json, revision, created_at, updated_at)
                VALUES (?, 'ticket', '', ?, ?, ?, 'medium', '', '', '[]', '[]', '{}', '{}', 1, ?, ?)
                """,
                (iid, f"Ticket {iid}", desc, status, now, now),
            )
        conn.commit()

        # Running ensure_board_v2_schema executes the one-time open-ticket backfill.
        bv2.ensure_board_v2_schema(conn)

        flag = conn.execute(
            "SELECT value FROM board_meta WHERE key = 'board_v2_brief_links_backfilled'"
        ).fetchone()
        assert flag == ("1",)

        open1_links = board_store._project_item_links_conn(conn, "open-1")["boardLinks"]
        assert [l["toRef"] for l in open1_links] == [
            "/home/developer/Downloads/temp/t1558-design-run-mockups/design-run-v2.html"
        ]

        open2_links = board_store._project_item_links_conn(conn, "open-2")["boardLinks"]
        assert [(l["toRef"], l["metadata"]["briefOrder"]) for l in open2_links] == [
            ("analytics-mockups/checker-v1.html", 0),
            ("analytics-mockups/usage-blocks-v1.html", 1),
        ]

        # Closed tickets must not be touched by the open-ticket backfill.
        assert board_store._project_item_links_conn(conn, "closed-done")["boardLinks"] == []
        assert board_store._project_item_links_conn(conn, "closed-dropped")["boardLinks"] == []

        # Insert another raw row and call ensure_board_v2_schema again: fast path skips re-backfilling.
        conn.execute(
            """
            INSERT INTO board_items
            (id, type, subtype, title, description, status, priority, owner, required_role,
             turn_over_when_json, labels_json, metadata_json, item_json, revision, created_at, updated_at)
            VALUES ('after-flag', 'ticket', '', 'After', 'Design: analytics-mockups/late-v1.html', 'todo', 'medium', '', '', '[]', '[]', '{}', '{}', 1, ?, ?)
            """,
            (now, now),
        )
        conn.commit()
        bv2.ensure_board_v2_schema(conn)
        assert board_store._project_item_links_conn(conn, "after-flag")["boardLinks"] == []
    finally:
        conn.close()
