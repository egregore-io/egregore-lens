"""T-1481: Finish the Lens event bus (core lanes, out-of-process CLI nudge, compact board delta)."""
from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from lens.bridge_events import emit_change
from lens.bus import LaneBus
from lens.bus.core_events import publish_core
from lens.domains.projects import board_lane


def _init_ui_cache_db(db_path: Path, monkeypatch) -> None:
    import lens.appspace as appspace
    import lens.stores.scaffold_cache as sc_mod

    home = db_path.parent.parent
    db_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", home)
    monkeypatch.setattr(appspace, "CACHE_ROOT", db_path.parent)
    monkeypatch.setattr(appspace, "resolve_lens_data_home", lambda: home)
    conn = sc_mod._connect_ui_cache_db()
    conn.close()


def _register_board_lane(bus: LaneBus) -> None:
    from lens.bus.declarations import parse_manifest_lanes

    lanes, uses = parse_manifest_lanes(
        "lens.action-board",
        [
            {
                "name": "items",
                "kind": "event",
                "types": {
                    "board.changed": {"type": "object"},
                    "thread.changed": {"type": "object"},
                },
            }
        ],
        [],
    )
    bus.registry.register("lens.action-board", lanes, uses)


def test_core_lanes_declare_sessions_projects_comments_controls(tmp_path: Path, monkeypatch) -> None:
    import lens.bus as bus_mod

    bus = LaneBus(tmp_path, deliver="sync")
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)
    try:
        names = {decl.full_name for decl in bus.registry.lanes()}
        assert "lens.core/settings" in names
        assert "lens.core/sessions" in names
        assert "lens.core/projects" in names
        assert "lens.core/comments" in names
        assert "lens.core/controls" in names

        seen: list[tuple[str, str, dict]] = []
        for lane in (
            "lens.core/sessions",
            "lens.core/projects",
            "lens.core/comments",
            "lens.core/controls",
        ):
            bus.subscribe(
                "lens.core",
                lane,
                lambda env, _lane=lane: seen.append((_lane, env.type, env.payload)),
            )

        publish_core("lens.core/sessions", "session.changed", {"session_id": "s1"}, by="lens.sessions")
        publish_core("lens.core/sessions", "session.file_restored", {"session_id": "s1", "path": "/a"}, by="lens.sessions")
        publish_core("lens.core/projects", "project.changed", {"key": "p1", "id": "p1"}, by="lens.projects")
        publish_core("lens.core/projects", "doc.changed", {"key": "p1/docs/x", "id": "p1", "doc_kind": "docs", "slug": "x"}, by="lens.projects")
        publish_core("lens.core/projects", "plan_comment.changed", {"key": "p1/plans/y", "id": "p1", "comment_id": "c1"}, by="lens.projects")
        publish_core("lens.core/comments", "thread.changed", {"threadId": "th1", "subjectKind": "file", "subjectKey": "/a"}, by="lens.comments")
        publish_core("lens.core/comments", "review.changed", {"threadId": "/a", "subjectKind": "file", "subjectKey": "/a", "action": "edited"}, by="lens.comments")
        publish_core("lens.core/controls", "control.request", {"requestId": "r1", "request_id": "r1"}, by="lens.controls")
        publish_core("lens.core/controls", "control.resolved", {"requestId": "r1", "request_id": "r1", "success": True}, by="lens.controls")

        assert [(l, t) for l, t, _ in seen] == [
            ("lens.core/sessions", "session.changed"),
            ("lens.core/sessions", "session.file_restored"),
            ("lens.core/projects", "project.changed"),
            ("lens.core/projects", "doc.changed"),
            ("lens.core/projects", "plan_comment.changed"),
            ("lens.core/comments", "thread.changed"),
            ("lens.core/comments", "review.changed"),
            ("lens.core/controls", "control.request"),
            ("lens.core/controls", "control.resolved"),
        ]
    finally:
        bus.close()


def test_emit_change_routes_to_core_lanes_without_agui_duplication(tmp_path: Path, monkeypatch) -> None:
    import lens.bus as bus_mod

    bus = LaneBus(tmp_path, deliver="sync")
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)

    class _FakeApp:
        def __init__(self) -> None:
            self.agui_calls: list[tuple[str, object]] = []

        def emit(self, channel: str, payload: object) -> None:
            self.agui_calls.append((channel, payload))

    fake_app = _FakeApp()
    seen: list[tuple[str, str, dict]] = []
    for lane in ("lens.core/sessions", "lens.core/projects", "lens.core/comments"):
        bus.subscribe(
            "lens.core",
            lane,
            lambda env, _lane=lane: seen.append((_lane, env.type, env.payload)),
        )

    try:
        emit_change(fake_app, "sessions_changed", {"id": "sess-1", "loaded": True})
        emit_change(fake_app, "session_file_restored", {"session_id": "sess-1", "path": "/tmp/a.txt"})
        emit_change(fake_app, "projects_changed", {"id": "proj-1", "doc_kind": "plans", "slug": "roadmap"})
        emit_change(fake_app, "projects_changed", {"id": "proj-1", "comment_id": "pc-1"})
        emit_change(fake_app, "projects_changed", {"id": "proj-1"})
        emit_change(fake_app, "comment_threads_changed", {"threadId": "th-9", "subjectKind": "file", "subjectKey": "/tmp/a.txt"})
        emit_change(fake_app, "comment_threads_changed", {"subjectKind": "file", "subjectKey": "/tmp/a.txt", "action": "review_saved"})

        assert fake_app.agui_calls == []
        assert [(l, t) for l, t, _ in seen] == [
            ("lens.core/sessions", "session.changed"),
            ("lens.core/sessions", "session.file_restored"),
            ("lens.core/projects", "doc.changed"),
            ("lens.core/projects", "plan_comment.changed"),
            ("lens.core/projects", "project.changed"),
            ("lens.core/comments", "thread.changed"),
            ("lens.core/comments", "review.changed"),
        ]
    finally:
        bus.close()


def test_out_of_process_stage_and_nudge_deliver_to_live_board_lane(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    _init_ui_cache_db(db_path, monkeypatch)
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO action_items (
                id, title, description, status, priority, assignee_json,
                acceptance_criteria, origin_json, parent_id, project_id, repo,
                metadata_json, item_json, created_at, updated_at, ref_number
            ) VALUES (?, ?, '', 'todo', 'medium', 'null', '', 'null', '', 'p1', '', '{}', ?, ?, ?, 42)
            """,
            ("item-1", "Ticket 42", '{"id":"item-1","title":"Ticket 42","status":"todo","createdAt":1000,"updatedAt":1000}', 1.0, 1.0),
        )
        conn.commit()

    bus = LaneBus(tmp_path, deliver="thread")
    _register_board_lane(bus)
    bus.bind_store(board_lane.LANE, db_path)
    received: list[tuple[str, dict]] = []
    bus.subscribe("lens.core", board_lane.LANE, lambda env: received.append((env.type, env.payload)))
    bus.start()

    try:
        deadline = time.monotonic() + 2.0
        while not bus.nudge_path.exists() and time.monotonic() < deadline:
            time.sleep(0.01)

        with sqlite3.connect(db_path) as cli_conn:
            board_lane.ensure_out_of_process_schema(cli_conn)
            cli_conn.execute("BEGIN IMMEDIATE")
            cli_conn.execute(
                """
                INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at)
                VALUES ('upd-cli-1', 'item-1', 'note', 'CLI note', '[]', 'vector', 'cli', 0, ?)
                """,
                (time.time(),),
            )
            seq = board_lane.stage_out_of_process(
                cli_conn,
                "update",
                "upd-cli-1",
                {"kind": "update", "change": "created", "itemId": "item-1", "updateId": "upd-cli-1"},
            )
            cli_conn.commit()

        assert seq == 1
        assert board_lane.nudge_out_of_process(tmp_path) is True

        deadline = time.monotonic() + 2.0
        while not received and time.monotonic() < deadline:
            time.sleep(0.01)

        assert received == [
            ("board.changed", {"kind": "update", "change": "created", "itemId": "item-1", "updateId": "upd-cli-1"})
        ]
    finally:
        bus.close()


def test_hydrated_changes_since_returns_only_delta_and_tombstones(tmp_path: Path, monkeypatch) -> None:
    import lens.bus as bus_mod

    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    _init_ui_cache_db(db_path, monkeypatch)

    bus = LaneBus(tmp_path, deliver="sync")
    _register_board_lane(bus)
    bus.bind_store(board_lane.LANE, db_path)
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)

    try:
        with sqlite3.connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            for idx in (1, 2):
                item_id = f"item-{idx}"
                conn.execute(
                    """
                    INSERT INTO action_items (
                        id, title, description, status, priority, assignee_json,
                        acceptance_criteria, origin_json, parent_id, project_id, repo,
                        metadata_json, item_json, created_at, updated_at, ref_number
                    ) VALUES (?, ?, '', 'todo', 'medium', 'null', '', 'null', '', '', '', '{}', ?, ?, ?, ?)
                    """,
                    (
                        item_id,
                        f"Task {idx}",
                        f'{{"id":"{item_id}","title":"Task {idx}","status":"todo","createdAt":1000,"updatedAt":1000}}',
                        1.0,
                        1.0,
                        idx,
                    ),
                )
                board_lane.stage(conn, "item", item_id, {"kind": "item", "id": item_id})
            conn.commit()

        initial = board_lane.hydrated_changes_since(0)
        assert initial["fullReload"] is True
        assert initial["headSeq"] == 2

        with sqlite3.connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "UPDATE action_items SET title = 'Task 2 updated', item_json = ? WHERE id = 'item-2'",
                ('{"id":"item-2","title":"Task 2 updated","status":"in_progress","createdAt":1000,"updatedAt":2000}',),
            )
            board_lane.stage(conn, "item", "item-2", {"kind": "item", "id": "item-2"})
            conn.execute("DELETE FROM action_items WHERE id = 'item-1'")
            board_lane.stage(conn, "item", "item-1", {"kind": "item", "id": "item-1", "deleted": True}, deleted=True)
            conn.commit()

        delta = board_lane.hydrated_changes_since(2)
        assert delta["fullReload"] is False
        assert delta["headSeq"] == 4
        assert [it["id"] for it in delta["items"]] == ["item-2"]
        assert delta["items"][0]["title"] == "Task 2 updated"
        assert delta["deletedItemIds"] == ["item-1"]
    finally:
        bus.close()
