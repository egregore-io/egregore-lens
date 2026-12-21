"""Creation of the comment thread tables (revision 2) on stores that have none.

Existing rows of other tables keep their ids and bytes, a rerun is a no-op, a
failure midway rolls back completely, and session-cache cleanup never touches
product rows. The revision 1 -> revision 2 reconstruction has its own suite
(``test_comment_threads_migration.py``).
"""
from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

import lens.stores.action_board_schema as abs_mod
import lens.stores.comment_threads_schema as cts_mod
import lens.stores.scaffold_cache as sc

_TABLES = (
    "comment_threads",
    "comment_thread_recipients",
    "comment_entries",
    "comment_entry_recipients",
    "comment_entry_receipts",
    "comment_entry_admissions",
    "comment_reply_capabilities",
    "lens_store_identity",
)
_OBJECTS = _TABLES + (
    "idx_comment_threads_subject",
    "idx_comment_threads_project",
    "uq_comment_thread_recipients_active",
    "idx_comment_thread_recipients_thread",
    "trg_comment_thread_recipients_tombstone_only",
    "uq_comment_entries_relay",
    "trg_comment_entries_append_only",
    "trg_comment_entry_recipients_frozen",
    "idx_comment_entry_receipts_message",
    "trg_comment_entry_receipts_append_only",
    "uq_comment_entries_reply_capability",
    "trg_comment_entry_admissions_frozen",
    "idx_comment_reply_capabilities_thread_state",
    "idx_comment_reply_capabilities_target",
    "idx_comment_reply_capabilities_link",
    "idx_comment_reply_capabilities_authority",
    "trg_comment_reply_capabilities_transition",
    "trg_lens_store_identity_immutable",
    "trg_lens_store_identity_permanent",
)
_ITEM_JSON = '{"createdAt":1000,"id":"item-a","title":"Old","updatedAt":2000}'


@pytest.fixture
def db_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    monkeypatch.setattr(sc, "CACHE_ROOT", tmp_path / "cache")
    return path


def _open_store() -> None:
    sc._connect_ui_cache_db().close()


def _raw(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path)


def _names(path: Path) -> set[str]:
    conn = _raw(path)
    try:
        return {str(row[0]) for row in conn.execute("SELECT name FROM sqlite_master")}
    finally:
        conn.close()


def _schema(path: Path) -> list[tuple[Any, ...]]:
    conn = _raw(path)
    try:
        return conn.execute("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").fetchall()
    finally:
        conn.close()


def _rows(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _raw(path)
    try:
        out = {
            "action_items": conn.execute(
                "SELECT id, item_json, CAST(item_json AS BLOB), project_id, created_at FROM action_items ORDER BY id"
            ).fetchall(),
            "project_runtime_links": conn.execute("SELECT * FROM project_runtime_links ORDER BY id").fetchall(),
        }
        for table in _TABLES:
            if table in _names(path):
                out[table] = conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
        return out
    finally:
        conn.close()


def _make_store(path: Path, monkeypatch: pytest.MonkeyPatch, *, with_action_board: bool) -> None:
    """A store from before comment threads: the pre-branch schema, or the
    schema the tracks/alias commits leave, holding user rows."""
    with monkeypatch.context() as patch:
        if not with_action_board:
            patch.setattr(abs_mod, "_ACTION_BOARD_OBJECTS", ())
        patch.setattr(sc, "ensure_comment_threads_schema", lambda conn: None)
        _open_store()
    conn = _raw(path)
    try:
        conn.execute(
            "INSERT INTO action_items (id, title, status, priority, item_json, created_at, updated_at)"
            " VALUES ('item-a', 'Old', 'todo', 'medium', ?, 1.0, 2.0)",
            (_ITEM_JSON,),
        )
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, created_at, updated_at)"
            " VALUES ('link-1', 'p1', 'nexus-agent', 'http://127.0.0.1:8765', 'planner', 1.0, 1.0)"
        )
        conn.commit()
    finally:
        conn.close()
    assert not any(name in _names(path) for name in _TABLES)


def test_fresh_store_creates_every_comment_object(db_path: Path) -> None:
    _open_store()
    assert set(_OBJECTS) <= _names(db_path)
    assert "ref_counters" in _names(db_path)


def test_subject_kind_needs_no_migration_to_grow(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(
            "INSERT INTO comment_threads (id, ref_number, subject_kind, subject_version, subject_key,"
            " subject_json, state, created_at) VALUES ('t', 1, 'some_future_kind', 1, 'k', '{}', 'open', 1)"
        )
    finally:
        conn.close()


@pytest.mark.parametrize("with_action_board", [False, True])
def test_upgrade_keeps_rows_and_bytes_and_rerun_is_a_noop(
    db_path: Path, monkeypatch: pytest.MonkeyPatch, with_action_board: bool
) -> None:
    _make_store(db_path, monkeypatch, with_action_board=with_action_board)
    before = _rows(db_path)
    before_schema = {row[1]: row for row in _schema(db_path)}

    _open_store()

    after = _rows(db_path)
    assert after["action_items"][0][:3] == before["action_items"][0][:3]
    assert after["action_items"][0][2] == _ITEM_JSON.encode()
    assert after["project_runtime_links"] == before["project_runtime_links"]
    after_schema = {row[1]: row for row in _schema(db_path)}
    if with_action_board:
        assert all(after_schema[name] == row for name, row in before_schema.items())
    assert set(_OBJECTS) <= set(after_schema)

    conn = _raw(db_path)
    try:
        version = conn.execute("PRAGMA schema_version").fetchone()[0]
    finally:
        conn.close()
    snapshot = _schema(db_path)
    _open_store()
    _open_store()
    conn = _raw(db_path)
    try:
        assert conn.execute("PRAGMA schema_version").fetchone()[0] == version
    finally:
        conn.close()
    assert _schema(db_path) == snapshot
    assert _rows(db_path) == after


def test_failure_midway_rolls_back_every_comment_step(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_store(db_path, monkeypatch, with_action_board=True)
    before_schema = _schema(db_path)
    before_rows = _rows(db_path)
    failing = ("index", "idx_comment_failing_step", "CREATE INDEX idx_comment_failing_step ON no_such_table (x)")
    with monkeypatch.context() as patch:
        patch.setattr(cts_mod, "_COMMENT_THREAD_OBJECTS", (*cts_mod._COMMENT_THREAD_OBJECTS, failing))
        with pytest.raises(sqlite3.OperationalError, match="no_such_table"):
            _open_store()
    assert _schema(db_path) == before_schema
    assert _rows(db_path) == before_rows
    _open_store()
    assert set(_OBJECTS) <= _names(db_path)


@pytest.mark.parametrize("round_index", range(4))
def test_concurrent_first_open_converges(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, round_index: int) -> None:
    path = tmp_path / f"store-{round_index}.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    _make_store(path, monkeypatch, with_action_board=False)
    before = _rows(path)
    workers = 8
    barrier = threading.Barrier(workers)
    errors: list[BaseException] = []

    def open_once() -> None:
        try:
            barrier.wait(timeout=10)
            _open_store()
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=open_once) for _ in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert errors == []
    assert set(_OBJECTS) <= _names(path)
    assert _rows(path)["action_items"][0][2] == before["action_items"][0][2]


def test_session_cache_cleanup_leaves_comment_rows_intact(db_path: Path) -> None:
    from lens.domains.sessions import session_admin

    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(
            "INSERT INTO comment_threads (id, ref_number, subject_kind, subject_version, subject_key,"
            " subject_json, state, created_at) VALUES ('th', 1, 'task', 1, 'item-a', '{}', 'open', 1)"
        )
        conn.execute(
            "INSERT INTO comment_thread_recipients (id, thread_id, project_id, kind, source, target_id, added_at)"
            " VALUES ('r', 'th', 'p1', 'nexus-agent', 'gw', 'planner', 1)"
        )
        conn.execute(
            "INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id, author_label,"
            " source, body, created_at) VALUES ('e', 'th', 1, 'note', 'user', 'user', 'User', 'local_user', 'hi', 2)"
        )
        conn.execute(
            "INSERT INTO comment_entry_recipients (id, entry_id, origin, thread_recipient_id, project_id, kind,"
            " source, target_id, label, admitted_at, admission_version)"
            " VALUES ('s', 'e', 'thread', 'r', 'p1', 'nexus-agent', 'gw', 'planner', 'Planner', 3, 2)"
        )
        conn.execute(
            "INSERT INTO comment_entry_admissions (entry_id, admission_version, thread_id, store_identity_id,"
            " authority_kind, authority_account_uid, request_digest, recipient_count, admitted_at_ms)"
            " VALUES ('e', 2, 'th', 'sid', 'host_local_user', 1000, 'd', 1, 3000)"
        )
        conn.execute(
            "INSERT INTO comment_reply_capabilities (id, request_id, entry_recipient_id, entry_id, thread_id,"
            " store_identity_id, profile_binding, authority_kind, authority_account_uid, project_id, kind,"
            " source, target_id, label, digest, issued_at_ms, expires_at_ms, state)"
            " VALUES ('c', 'rq', 's', 'e', 'th', 'sid', 'pb1:x', 'host_local_user', 1000, 'p1',"
            " 'nexus-agent', 'gw', 'planner', 'Planner', 'sha256:x', 3000, 86403000, 'issued')"
        )
        conn.execute(
            "INSERT INTO comment_entry_receipts (id, entry_recipient_id, number, state, recorded_at)"
            " VALUES ('rc', 's', 1, 'not_sent', 4)"
        )
        conn.execute(
            "INSERT INTO session_ui (session_id, title, archived_at, created_at, updated_at)"
            " VALUES ('sess-1', 'S', 9, 1, 1)"
        )
        conn.execute("INSERT INTO scaffold_cache_sessions (session_id, updated_at) VALUES ('sess-1', 1)")
        conn.commit()
    finally:
        conn.close()
    before = {table: rows for table, rows in _rows(db_path).items() if table in _TABLES}
    assert all(before[table] for table in _TABLES)
    assert "lens_store_identity" in before

    assert sc._delete_cached_scaffolds_sql("sess-1") is True
    assert session_admin._delete_session_ui("sess-1") is True

    assert {table: rows for table, rows in _rows(db_path).items() if table in _TABLES} == before
