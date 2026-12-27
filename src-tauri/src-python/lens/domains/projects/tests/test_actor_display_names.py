"""resolve durable agent IDs (a_s_* / agt_*) to human display names for ticket actors."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import use_data_home
from lens.domains.projects._agent_identity import (
    LiveAgentSnapshot,
    LiveNexusAgent,
    resolve_agent_display_name,
    resolve_agent_display_names_batch,
)
from lens.domains.projects.action_item_updates import (
    action_item_update_add_impl,
    batch_update_summaries,
    insert_update,
    list_updates_for_item,
)
from lens.domains.projects.action_items import (
    action_item_create_impl,
    action_item_update_impl,
)
from lens.schemas import (
    ActionItemCreateArgs,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db


class _FakeHandle:
    def emit(self, *_args: Any, **_kwargs: Any) -> None:
        pass


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _seed_project_and_link(
    conn: Any,
    project_id: str,
    project_name: str,
    *,
    agent_id: str | None = None,
    label: str | None = None,
) -> None:
    conn.execute(
        """
        INSERT OR IGNORE INTO projects (id, name, description, status, created_at, updated_at)
        VALUES (?, ?, '', 'active', 1.0, 1.0)
        """,
        (project_id, project_name),
    )
    if agent_id is not None and label is not None:
        conn.execute(
            """
            INSERT INTO project_runtime_links
                (id, project_id, kind, source, target_id, role, metadata_json, created_at, updated_at)
            VALUES (?, ?, 'nexus-agent', 'http://127.0.0.1:4100', ?, 'builder', ?, 1.0, 1.0)
            """,
            (f"lnk_{project_id}_{agent_id}", project_id, agent_id, json.dumps({"label": label})),
        )


@pytest.fixture(autouse=True)
def _isolated_data_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    return use_data_home(tmp_path / "lens-home", monkeypatch)


def test_resolve_agent_display_name_precedence_and_cross_project() -> None:
    conn = _connect_ui_cache_db()
    try:
        _seed_project_and_link(
            conn,
            "proj_lens",
            "Lens",
            agent_id="a_s_01234567008ea7b72ef002acd12835d9",
            label="engineer",
        )
        _seed_project_and_link(
            conn,
            "proj_nexus",
            "Nexus",
            agent_id="agt_01JXYZ00000000000000000001",
            label="validator",
        )
        conn.commit()

        # Cross-project fallback: reviewer is linked on Lens, editing a Nexus ticket.
        assert (
            resolve_agent_display_name(
                conn,
                "a_s_01234567008ea7b72ef002acd12835d9",
                project_id="proj_nexus",
            )
            == "engineer"
        )
        assert (
            resolve_agent_display_name(
                conn,
                "agt_01JXYZ00000000000000000001",
                project_id="proj_lens",
            )
            == "validator"
        )

        # Live Nexus member name overrides stale link label.
        snap = LiveAgentSnapshot(
            gateway_url="http://127.0.0.1:4100",
            agents=(
                LiveNexusAgent(
                    agent_id="a_s_01234567008ea7b72ef002acd12835d9",
                    name="engineer-live",
                    presence="online",
                ),
            ),
        )
        assert (
            resolve_agent_display_name(
                conn,
                "a_s_01234567008ea7b72ef002acd12835d9",
                project_id="proj_nexus",
                snapshot=snap,
            )
            == "engineer-live"
        )

        # Plain names pass through untouched.
        assert resolve_agent_display_name(conn, "triager", project_id="proj_nexus") == "triager"
        assert resolve_agent_display_name(conn, "user", project_id="proj_nexus") == "user"

        # Batch resolver maps both durable IDs in one call and ignores plain strings.
        batch = resolve_agent_display_names_batch(
            conn,
            ["a_s_01234567008ea7b72ef002acd12835d9", "agt_01JXYZ00000000000000000001", "triager"],
            project_id="proj_nexus",
        )
        assert batch == {
            "a_s_01234567008ea7b72ef002acd12835d9": "engineer",
            "agt_01JXYZ00000000000000000001": "validator",
        }
    finally:
        conn.close()


def test_status_and_update_writes_store_display_name_and_reads_resolve_legacy_rows() -> None:
    builder_id = "a_s_01234567008ea7b72ef002acd12835d9"
    conn = _connect_ui_cache_db()
    try:
        # reviewer is linked on Lens, while the ticket belongs to Nexus.
        _seed_project_and_link(conn, "proj_lens", "Lens", agent_id=builder_id, label="engineer")
        _seed_project_and_link(conn, "proj_nexus", "Nexus")
        conn.commit()
    finally:
        conn.close()

    created = _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": "item-display-1",
                    "title": "Verify actor display name normalization",
                    "egregoreProjectId": "proj_nexus",
                    "status": "todo",
                    "createdAt": 1_000,
                    "updatedAt": 1_000,
                }
            ),
            _FakeHandle(),
        )
    )

    # 1. Status change via action_item_update_impl with durable ID in update_author.
    updated = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=created.id,
                patch={"status": "in_progress"},
                update_author=builder_id,
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert updated.latestUpdate is not None
    assert updated.latestUpdate.author == "engineer"

    # 2. Manual update via action_item_update_add_impl with durable ID in author.
    added = _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=created.id,
                kind="sent_to_review",
                body="Ready for reviewer verification.",
                author=builder_id,
                source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert added.author == "engineer"

    # Verify stored SQLite rows (what pm-notice reads directly!) AND board_events store "reviewer".
    conn = _connect_ui_cache_db()
    try:
        stored_authors = [
            row[0]
            for row in conn.execute(
                "SELECT author FROM action_item_updates WHERE item_id = ?",
                (created.id,),
            ).fetchall()
        ]
        assert stored_authors == ["engineer", "engineer"]

        event_rows = conn.execute(
            "SELECT origin_json, payload_json FROM board_events WHERE item_key = ?",
            (created.id,),
        ).fetchall()
        assert event_rows
        for origin_raw, payload_raw in event_rows:
            assert builder_id not in str(origin_raw)
            assert builder_id not in str(payload_raw)

        # 3. Direct insert_update with durable ID also resolves on write.
        direct = insert_update(
            conn,
            item_id=created.id,
            kind="note",
            body="Direct helper write.",
            author=builder_id,
            source="cli",
        )
        assert direct is not None and direct.author == "engineer"

        # 4. Existing legacy row already containing raw durable ID resolves on read.
        conn.execute(
            """
            INSERT INTO action_item_updates
                (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
            VALUES ('upd_legacy_raw', ?, 'status_change', 'In Progress → In Review', NULL, ?, 'auto', 1, 9999999999.0, NULL)
            """,
            (created.id, builder_id),
        )
        conn.commit()

        listed = list_updates_for_item(conn, created.id)
        legacy_row = next(u for u in listed if u.id == "upd_legacy_raw")
        assert legacy_row.author == "engineer"

        latest, count = batch_update_summaries(conn, [created.id])[created.id]
        assert count == 4
        assert latest is not None and latest.id == "upd_legacy_raw" and latest.author == "engineer"
    finally:
        conn.close()


def test_board_hooks_resolve_cross_project_actor_and_builder_labels_and_self_guard() -> None:
    from lens.domains.board import hooks, store as board_store
    from lens.stores.board_schema import ensure_board_schema

    builder_id = "a_s_01234567008ea7b72ef002acd12835d9"
    reviewer_id = "agt_reviewer_01"
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        _seed_project_and_link(conn, "proj_lens", "Lens", agent_id=builder_id, label="engineer")
        _seed_project_and_link(conn, "proj_lens", "Lens", agent_id=reviewer_id, label="reviewer")
        _seed_project_and_link(conn, "proj_nexus", "Nexus")
        conn.commit()

        # Cross-project label resolution works even when project_id is proj_nexus.
        assert hooks._resolve_agent_label_conn(conn, "proj_nexus", builder_id) == "engineer"
        assert hooks._resolve_agent_label_conn(conn, "proj_nexus", reviewer_id) == "reviewer"

        # Self-notification guard matches normalized actor name against durable recipient ID.
        hooks._enqueue_signal(
            conn,
            event_id="ev_self_1",
            item_id="item_self",
            actor="engineer",
            recipient_id=builder_id,
            rule="assigned",
            priority="normal",
            body="Should be suppressed",
            policy=None,
            now_ms=1_000,
        )
        assert (
            conn.execute("SELECT COUNT(*) FROM board_hook_intents WHERE event_id = 'ev_self_1'").fetchone()[0]
            == 0
        )

        # Done notification resolves actor ID to display name ("reviewer"), never raw a_s_*.
        conn.execute(
            """
            INSERT INTO project_role_policies (project_id, policy_json, updated_at)
            VALUES ('proj_nexus', ?, 1.0)
            """,
            (json.dumps({"pm": "triager", "members": {"triager": {"roles": ["pm"]}}}),),
        )
        conn.commit()
    finally:
        conn.close()

    item = board_store.create_item(
        title="Hook actor formatting check",
        owner=builder_id,
        project_id="proj_nexus",
        actor="triager",
    )
    done_ev = {
        "id": "ev_done_display",
        "type": "item.status_changed",
        "key": item["id"],
        "payload": {
            "itemId": item["id"],
            "itemRef": item["ref"],
            "title": item["title"],
            "projectId": "proj_nexus",
            "actor": builder_id,
            "before": {"status": "in_review", "owner": builder_id},
            "after": {"status": "done", "owner": builder_id},
        },
    }
    review_ev = {
        "id": "ev_review_display",
        "type": "review.started",
        "key": item["id"],
        "payload": {
            "itemId": item["id"],
            "itemRef": item["ref"],
            "title": item["title"],
            "projectId": "proj_nexus",
            "actor": builder_id,
            "reviewerId": reviewer_id,
            "builderId": builder_id,
            "pin": "abcdef1234567890",
        },
    }
    hooks.process_event(done_ev, now_ms=2_000)
    hooks.process_event(review_ev, now_ms=2_100)
    conn = _connect_ui_cache_db()
    try:
        done_row = conn.execute(
            "SELECT payload_json FROM board_hook_intents WHERE event_id = 'ev_done_display' AND rule = 'done'"
        ).fetchone()
        assert done_row is not None
        done_body = json.loads(done_row[0])["body"]
        assert "(by engineer)" in done_body
        assert builder_id not in done_body

        review_row = conn.execute(
            "SELECT payload_json FROM board_hook_intents WHERE event_id = 'ev_review_display' AND rule = 'enters_review'"
        ).fetchone()
        assert review_row is not None
        review_body = json.loads(review_row[0])["body"]
        assert "(builder: engineer)" in review_body
        assert builder_id not in review_body
    finally:
        conn.close()


def test_project_doc_write_resolves_durable_author_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens.domains.projects import docs
    from lens.schemas import ProjectDocWriteArgs

    builder_id = "a_s_01234567008ea7b72ef002acd12835d9"
    conn = _connect_ui_cache_db()
    try:
        _seed_project_and_link(conn, "proj_lens", "Lens", agent_id=builder_id, label="engineer")
        conn.commit()
    finally:
        conn.close()

    emitted: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(docs, "emit_change", lambda _h, name, payload: emitted.append((name, payload)))

    _run(
        docs.project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id="proj_lens",
                kind="docs",
                slug="actor-resolution-note",
                content="---\ntitle: Actor resolution note\n---\n\n## Summary\n\nChecks resolved author.\n",
                author=builder_id,
                create_only=True,
            ),
            _FakeHandle(),
        )
    )
    assert emitted
    assert emitted[-1][1].get("author") == "engineer"
