from __future__ import annotations

import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pytest

import lens.stores.board_schema as b2_mod
import lens.stores.comment_lifecycle as cl_mod
import lens.stores.file_comments_schema as fc_mod
import lens.stores.project_manager_schema as pms_mod
import lens.stores.scaffold_cache as sc


def test_fast_path_hits_when_current_and_misses_when_schema_or_unnumbered_rows_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)

    # First open warms the store and populates _UI_CACHE_INITIALIZED.
    sc._connect_ui_cache_db().close()

    # Second open with identical schema functions/steps and no unnumbered rows takes the fast path.
    conn = sc._connect_ui_cache_db()
    try:
        key = sc._ui_cache_file_key(db_path)
        assert key is not None
        assert key in sc._UI_CACHE_INITIALIZED
    finally:
        conn.close()

    # Replacing a schema step tuple changes the fingerprint and bypasses the fast path.
    with monkeypatch.context() as patch:
        calls: list[str] = []
        orig = sc.ensure_project_manager_schema

        def spy(c: sqlite3.Connection) -> None:
            calls.append("ran")
            orig(c)

        patch.setattr(sc, "ensure_project_manager_schema", spy)
        sc._connect_ui_cache_db().close()
        assert calls == ["ran"]

    # Inserting an unnumbered action_item after warmup forces backfill_refs on next open.
    raw = sqlite3.connect(db_path)
    try:
        raw.execute(
            "INSERT INTO action_items (id, title, description, status, priority, assignee_json,"
            " acceptance_criteria, origin_json, parent_id, project_id, repo, metadata_json,"
            " item_json, created_at, updated_at, completed_at, ref_number)"
            " VALUES ('late-1', 'Late', '', 'todo', 'medium', '{}', '', '{}', NULL, NULL,"
            " '', '{}', '{}', 1.0, 1.0, NULL, NULL)"
        )
        raw.commit()
    finally:
        raw.close()

    sc._connect_ui_cache_db().close()

    raw = sqlite3.connect(db_path)
    try:
        row = raw.execute("SELECT ref_number FROM action_items WHERE id = 'late-1'").fetchone()
        assert row is not None and row[0] == 1
    finally:
        raw.close()


def test_board_schema_ddl_does_not_redeclare_ref_counters() -> None:
    assert not any("CREATE TABLE IF NOT EXISTS ref_counters" in stmt for stmt in b2_mod._DDL_STATEMENTS)
    assert pms_mod._PROJECT_MANAGER_OBJECTS


def test_schema_fingerprint_tracks_file_comments_and_comment_lifecycle_objects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    baseline = sc._ui_cache_schema_fingerprint()
    assert id(None) not in baseline
    assert id(fc_mod.FILE_COMMENT_OBJECTS) in baseline
    assert id(cl_mod.COMMENT_LIFECYCLE_OBJECTS) in baseline

    with monkeypatch.context() as patch:
        patch.setattr(fc_mod, "FILE_COMMENT_OBJECTS", (*fc_mod.FILE_COMMENT_OBJECTS,))
        assert sc._ui_cache_schema_fingerprint() != baseline

    with monkeypatch.context() as patch:
        patch.setattr(cl_mod, "COMMENT_LIFECYCLE_OBJECTS", (*cl_mod.COMMENT_LIFECYCLE_OBJECTS,))
        assert sc._ui_cache_schema_fingerprint() != baseline


def test_concurrent_cold_opens_migrate_projects_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    # Start with an empty WAL database to isolate the column migration from journal setup.
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
    inspected = threading.Barrier(2, timeout=5)

    class ColumnCursor(sqlite3.Cursor):
        def fetchall(self):
            rows = super().fetchall()
            # Make both readers see the same pre-migration layout before either writes.
            if not self.connection.in_transaction and not self.connection.inspected:
                self.connection.inspected = True
                inspected.wait()
            return rows

    class Connection(sqlite3.Connection):
        inspected = False

        def execute(self, sql, *args):
            if sql == "PRAGMA table_info(projects)":
                return self.cursor(factory=ColumnCursor).execute(sql, *args)
            return super().execute(sql, *args)

    monkeypatch.setattr(sqlite3, "Connection", Connection)

    def open_once():
        with closing(sc._connect_ui_cache_db()) as conn:
            assert not conn.in_transaction
            conn.execute("SELECT description, status, metadata_json FROM projects").fetchall()

    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = [pool.submit(open_once) for _ in range(2)]
        for future in pending:
            future.result()
