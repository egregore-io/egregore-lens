"""Additive migration of the Action Board product tables.

The Lens store (``ui-cache.sqlite3``) migrates on every connection. These
tests pin the Action Board part of that migration against the owner's rules:
additive and transactional only, existing rows keep their ids and exact
bytes, a rerun is a no-op, a failure midway rolls back completely and leaves
the previous schema readable, and the store's session-cache cleanup paths
never touch product rows. The decision tables (C43) join the same step set
after the shared counter table; their history rejects UPDATE and DELETE, and
a store whose comment schema is refused still gets working decisions.

"Previous schema" is produced by the real connector with the Action Board
step list emptied, which is exactly what the code before this migration
created.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

import lens.stores.action_board_schema as abs_mod
import lens.stores.additive_schema as additive_mod
import lens.stores.scaffold_cache as sc

_DECISION_TABLES = ("action_decisions", "action_decision_events")
_DECISION_INDEXES = (
    "idx_action_decisions_ref_number",
    "idx_action_decisions_origin_ref",
    "idx_action_decisions_project",
    "idx_action_decisions_state",
    "idx_action_decisions_track",
    "idx_action_decision_events_number",
)
_DECISION_TRIGGERS = (
    "trg_action_decision_events_no_update",
    "trg_action_decision_events_no_delete",
)
_COLUMN_TABLES = ("action_columns", "action_column_scopes")
_UPDATE_TABLES = ("action_item_updates",)
_UPDATE_INDEXES = (
    "idx_action_item_updates_item_created",
    "idx_action_item_updates_bus_message_id",
)
_NEW_TABLES = ("action_tracks", "ref_counters", *_COLUMN_TABLES, *_DECISION_TABLES, *_UPDATE_TABLES)
_NEW_INDEXES = (
    "idx_action_tracks_project_position",
    "idx_action_items_track",
    "idx_action_items_ref_number",
    "idx_action_tracks_ref_number",
    *_DECISION_INDEXES,
    *_UPDATE_INDEXES,
)
_NEW_TRIGGERS = _DECISION_TRIGGERS
_PREVIOUS_ACTION_ITEM_COLUMNS = [
    "id", "title", "description", "status", "priority", "assignee_json",
    "acceptance_criteria", "origin_json", "parent_id", "project_id", "repo",
    "metadata_json", "item_json", "created_at", "updated_at", "completed_at",
]

# item_json exactly as the previous code serialised it (sorted keys, compact).
_LEGACY_ITEM_A = {
    "id": "item-a",
    "title": "Legacy loose task",
    "description": "",
    "status": "todo",
    "priority": "medium",
    "egregoreProjectId": "",
    "createdAt": 1000,
    "updatedAt": 2000,
    "metadata": {"waiting_on": "Owner"},
}
_LEGACY_ITEM_B = {
    "id": "item-b",
    "title": "Legacy project task",
    "description": "line one\nline two",
    "status": "in_progress",
    "priority": "high",
    "egregoreProjectId": "proj-1",
    "createdAt": 3000,
    "updatedAt": 4000,
    "metadata": {},
}


def _item_json(item: dict[str, Any]) -> str:
    return json.dumps(item, separators=(",", ":"), sort_keys=True)


_LEGACY_ACTION_ROWS = [
    (
        "item-a", "Legacy loose task", "", "todo", "medium",
        '{"id":"","type":"user"}', "", '{"id":"","type":"user"}', None,
        None, "", '{"waiting_on":"Owner"}', _item_json(_LEGACY_ITEM_A),
        1.0, 2.0, None,
    ),
    (
        "item-b", "Legacy project task", "line one\nline two", "in_progress", "high",
        '{"id":"builder","type":"user"}', "", '{"id":"","type":"user"}', "item-a",
        "proj-1", "", "{}", _item_json(_LEGACY_ITEM_B),
        3.0, 4.0, None,
    ),
]
_LEGACY_PROJECT_ROWS = [
    ("proj-1", "Project One", 1.0, 2.0),
]
_LEGACY_RUNTIME_LINK_ROWS = [
    ("link-legacy", "proj-1", "nexus-thread", None, "ops", "related", "{}", 1.0, 2.0, None, None),
    ("link-scoped", "proj-1", "nexus-agent", "http://127.0.0.1:8765", "triage", "related",
     '{"nested":{"k":[1,2]}}', 3.0, 4.0, "lens.nexus", "agents"),
]

_PRESERVED_TABLE_SQL = {
    # Every column the previous schema had, in its order.
    "action_items": (
        "SELECT id, title, description, status, priority, assignee_json,"
        " acceptance_criteria, origin_json, parent_id, project_id, repo,"
        " metadata_json, item_json, created_at, updated_at, completed_at"
        " FROM action_items ORDER BY id"
    ),
    "projects": "SELECT id, name, created_at, updated_at FROM projects ORDER BY id",
    "project_runtime_links": (
        "SELECT id, project_id, kind, source, target_id, role, metadata_json,"
        " created_at, updated_at, provider_id, integration_id"
        " FROM project_runtime_links ORDER BY id"
    ),
}


@pytest.fixture
def db_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    return path


def _open_store() -> None:
    sc._connect_ui_cache_db().close()


def _raw(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path)


def _make_previous_store(path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A store exactly as the previous code left it, holding user rows."""
    assert sc.UI_CACHE_DB_PATH == path
    with monkeypatch.context() as patch:
        patch.setattr(abs_mod, "_ACTION_BOARD_OBJECTS", ())
        patch.setattr(sc, "ensure_comment_threads_schema", lambda conn: None)
        _open_store()
    conn = _raw(path)
    try:
        conn.executemany(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            _LEGACY_PROJECT_ROWS,
        )
        conn.executemany(
            """
            INSERT INTO action_items (
                id, title, description, status, priority,
                assignee_json, acceptance_criteria, origin_json, parent_id,
                project_id, repo, metadata_json, item_json,
                created_at, updated_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            _LEGACY_ACTION_ROWS,
        )
        conn.executemany(
            """
            INSERT INTO project_runtime_links (
                id, project_id, kind, source, target_id, role, metadata_json,
                created_at, updated_at, provider_id, integration_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            _LEGACY_RUNTIME_LINK_ROWS,
        )
        conn.commit()
    finally:
        conn.close()
    present = _names(path)
    assert not any(name in present for name in _NEW_TABLES + _NEW_INDEXES + _NEW_TRIGGERS)


def _names(path: Path) -> set[str]:
    conn = _raw(path)
    try:
        return {str(row[0]) for row in conn.execute("SELECT name FROM sqlite_master")}
    finally:
        conn.close()


def _schema(path: Path) -> list[tuple[Any, ...]]:
    conn = _raw(path)
    try:
        return conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
        ).fetchall()
    finally:
        conn.close()


def _schema_version(path: Path) -> int:
    conn = _raw(path)
    try:
        return int(conn.execute("PRAGMA schema_version").fetchone()[0])
    finally:
        conn.close()


def _preserved(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _raw(path)
    try:
        return {name: conn.execute(sql).fetchall() for name, sql in _PRESERVED_TABLE_SQL.items()}
    finally:
        conn.close()


def _item_json_bytes(path: Path) -> dict[str, bytes]:
    conn = _raw(path)
    try:
        return {
            str(row[0]): bytes(row[1])
            for row in conn.execute(
                "SELECT id, CAST(item_json AS BLOB) FROM action_items ORDER BY id"
            )
        }
    finally:
        conn.close()


def _columns(path: Path, table: str) -> list[tuple[Any, ...]]:
    conn = _raw(path)
    try:
        return conn.execute(f"PRAGMA table_info({table})").fetchall()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Fresh store
# ---------------------------------------------------------------------------

def test_fresh_store_creates_action_board_tables(db_path: Path) -> None:
    _open_store()
    names = _names(db_path)
    for name in _NEW_TABLES + _NEW_INDEXES + _NEW_TRIGGERS:
        assert name in names, f"missing {name}"
    columns = [row[1] for row in _columns(db_path, "action_tracks")]
    assert columns == [
        "id", "project_id", "name", "summary", "position", "state", "created_at", "updated_at",
        "ref_number", "last_seq",
    ]


def test_fresh_store_gives_action_items_a_nullable_track_column(db_path: Path) -> None:
    _open_store()
    columns = _columns(db_path, "action_items")
    # T-1170 B3 adds last_seq (nullable INTEGER); T-1335 adds nullable archive metadata columns.
    assert [row[1] for row in columns] == [
        *_PREVIOUS_ACTION_ITEM_COLUMNS,
        "track_id",
        "ref_number",
        "status_changed_at",
        "last_seq",
        "archived_at",
        "archived_by",
        "archive_reason",
        "canonical_item_id",
    ]
    by_name = {row[1]: row for row in columns}
    _cid, _name, col_type, notnull, default, pk = by_name["track_id"]
    assert (col_type, notnull, default, pk) == ("TEXT", 0, None, 0)
    _cid, _name, col_type, notnull, default, pk = by_name["ref_number"]
    assert (col_type, notnull, default, pk) == ("INTEGER", 0, None, 0)
    # Time in status: nullable, no default (a row from before reads its best stored time).
    _cid, _name, col_type, notnull, default, pk = by_name["status_changed_at"]
    assert (col_type, notnull, default, pk) == ("REAL", 0, None, 0)
    _cid, _name, col_type, notnull, default, pk = by_name["last_seq"]
    assert (col_type, notnull, default, pk) == ("INTEGER", 0, None, 0)
    for col_name, expected_type in (
        ("archived_at", "REAL"),
        ("archived_by", "TEXT"),
        ("archive_reason", "TEXT"),
        ("canonical_item_id", "TEXT"),
    ):
        _cid, _name, col_type, notnull, default, pk = by_name[col_name]
        assert (col_type, notnull, default, pk) == (expected_type, 0, None, 0)
    conn = _raw(db_path)
    try:
        info = conn.execute("PRAGMA index_info(idx_action_items_track)").fetchall()
    finally:
        conn.close()
    assert [row[2] for row in info] == ["track_id"]


def test_track_state_is_checked_by_the_table(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO action_tracks (id, project_id, name, position, state, created_at, updated_at)"
                " VALUES ('t', 'p', 'n', 0, 'deleted', 1, 1)"
            )
    finally:
        conn.close()


def test_fresh_and_upgraded_stores_have_identical_action_board_schema(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fresh = tmp_path / "fresh.sqlite3"
    upgraded = tmp_path / "upgraded.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", upgraded)
    _make_previous_store(upgraded, monkeypatch)
    for path in (fresh, upgraded):
        monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
        _open_store()
    assert _schema(fresh) == _schema(upgraded)


# ---------------------------------------------------------------------------
# Upgrade from the previous schema
# ---------------------------------------------------------------------------

def test_upgrade_keeps_previous_rows_ids_and_bytes(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_previous_store(db_path, monkeypatch)
    before_rows = _preserved(db_path)
    before_bytes = _item_json_bytes(db_path)
    before_schema = {row[1]: row for row in _schema(db_path)}

    _open_store()

    assert _preserved(db_path) == before_rows
    assert _item_json_bytes(db_path) == before_bytes
    after_schema = {row[1]: row for row in _schema(db_path)}
    for name, row in before_schema.items():
        if name == "action_items":
            continue  # the only pre-existing object an ALTER may touch
        assert after_schema[name] == row, f"{name} changed"
    for name in _NEW_TABLES + _NEW_INDEXES:
        assert name in after_schema
    columns = _columns(db_path, "action_items")
    assert [row[1] for row in columns] == [
        *_PREVIOUS_ACTION_ITEM_COLUMNS,
        "track_id",
        "ref_number",
        "status_changed_at",
        "last_seq",
        "archived_at",
        "archived_by",
        "archive_reason",
        "canonical_item_id",
    ]
    conn = _raw(db_path)
    try:
        assert conn.execute(
            "SELECT id, track_id, ref_number FROM action_items ORDER BY id"
        ).fetchall() == [("item-a", None, 1), ("item-b", None, 2)]
        assert conn.execute("SELECT name, value FROM ref_counters ORDER BY name").fetchall() == [
            ("task", 2),
        ]
    finally:
        conn.close()


def _add_legacy_items(path: Path, rows: list[tuple[str, float]]) -> None:
    conn = _raw(path)
    try:
        for item_id, created_at in rows:
            item = {"id": item_id, "title": item_id, "createdAt": int(created_at * 1000)}
            conn.execute(
                "INSERT INTO action_items (id, title, status, priority, item_json, created_at, updated_at)"
                " VALUES (?, ?, 'todo', 'medium', ?, ?, ?)",
                (item_id, item_id, _item_json(item), created_at, created_at),
            )
        conn.commit()
    finally:
        conn.close()


def test_alias_backfill_is_deterministic(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Existing items get T-numbers by (created_at, id); identical stores agree."""
    extra = [("item-0", 3.0), ("item-z", 0.5), ("item-c", 3.0)]
    numbered = []
    for name in ("one", "two"):
        path = tmp_path / f"{name}.sqlite3"
        monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
        _make_previous_store(path, monkeypatch)
        _add_legacy_items(path, extra)
        before = _item_json_bytes(path)
        _open_store()
        _open_store()
        assert _item_json_bytes(path) == before
        conn = _raw(path)
        try:
            numbered.append(conn.execute("SELECT ref_number, id FROM action_items ORDER BY ref_number").fetchall())
        finally:
            conn.close()
    assert numbered[0] == numbered[1] == [
        (1, "item-z"), (2, "item-a"), (3, "item-0"), (4, "item-b"), (5, "item-c"),
    ]


def test_rows_written_without_an_alias_are_numbered_on_the_next_open(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row inserted by code that predates aliases gets the next number."""
    _make_previous_store(db_path, monkeypatch)
    _open_store()
    _add_legacy_items(db_path, [("late-b", 9.0), ("late-a", 9.0)])
    _open_store()
    conn = _raw(db_path)
    try:
        assert conn.execute(
            "SELECT id, ref_number FROM action_items WHERE id LIKE 'late-%' ORDER BY ref_number"
        ).fetchall() == [("late-a", 3), ("late-b", 4)]
        assert conn.execute("SELECT value FROM ref_counters WHERE name = 'task'").fetchone() == (4,)
    finally:
        conn.close()


def test_tracks_from_before_aliases_are_numbered_deterministically(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _make_previous_store(db_path, monkeypatch)
    names = [step[1] for step in abs_mod._ACTION_BOARD_OBJECTS]
    with monkeypatch.context() as patch:
        patch.setattr(abs_mod, "_ACTION_BOARD_OBJECTS", abs_mod._ACTION_BOARD_OBJECTS[: names.index("ref_counters")])
        _open_store()
    conn = _raw(db_path)
    try:
        conn.executemany(
            "INSERT INTO action_tracks (id, project_id, name, position, created_at, updated_at)"
            " VALUES (?, 'proj-1', ?, 0, ?, ?)",
            [("tr-b", "b", 2.0, 2.0), ("tr-a", "a", 2.0, 2.0), ("tr-0", "0", 1.0, 1.0)],
        )
        conn.commit()
    finally:
        conn.close()
    _open_store()
    conn = _raw(db_path)
    try:
        assert conn.execute("SELECT id, ref_number FROM action_tracks ORDER BY ref_number").fetchall() == [
            ("tr-0", 1), ("tr-a", 2), ("tr-b", 3),
        ]
    finally:
        conn.close()


def test_a_failing_backfill_rolls_back_every_step(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_previous_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    before_rows = _preserved(db_path)
    real = additive_mod.backfill_refs
    calls = {"n": 0}

    def failing(conn: Any, table: str, counter: str) -> None:
        calls["n"] += 1
        real(conn, table, counter)
        raise sqlite3.OperationalError("database or disk is full")

    with monkeypatch.context() as patch:
        patch.setattr(additive_mod, "backfill_refs", failing)
        with pytest.raises(sqlite3.OperationalError, match="disk is full"):
            _open_store()
    assert calls["n"] == 1
    assert _schema(db_path) == before_schema
    assert _preserved(db_path) == before_rows


def test_previous_action_items_read_back_with_no_track(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    from lens.domains.projects.action_items import action_items_list_impl

    _make_previous_store(db_path, monkeypatch)
    before_bytes = _item_json_bytes(db_path)

    loop = asyncio.new_event_loop()
    try:
        items = loop.run_until_complete(action_items_list_impl(object())).items
    finally:
        loop.close()

    by_id = {item.id: item for item in items}
    assert set(by_id) == {"item-a", "item-b"}
    assert by_id["item-a"].trackId is None
    assert by_id["item-a"].egregoreProjectId == ""
    assert by_id["item-a"].metadata == {"waiting_on": "Owner"}
    assert by_id["item-b"].trackId is None
    assert by_id["item-b"].egregoreProjectId == "proj-1"
    assert by_id["item-b"].description == "line one\nline two"
    # Reading never rewrites a stored row.
    assert _item_json_bytes(db_path) == before_bytes


def test_reopening_a_migrated_store_is_a_noop(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_previous_store(db_path, monkeypatch)
    _open_store()
    schema = _schema(db_path)
    version = _schema_version(db_path)
    rows = _preserved(db_path)

    _open_store()
    _open_store()

    assert _schema_version(db_path) == version
    assert _schema(db_path) == schema
    assert _preserved(db_path) == rows


def test_current_schema_check_writes_nothing(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    statements: list[str] = []
    conn.set_trace_callback(statements.append)
    try:
        abs_mod.ensure_action_board_schema(conn)
    finally:
        conn.close()
    assert statements, "the trace callback saw nothing"
    assert all(
        " ".join(sql.split()).upper().startswith(("SELECT", "PRAGMA")) for sql in statements
    ), statements


@pytest.mark.parametrize("applied", range(1, len(abs_mod._ACTION_BOARD_OBJECTS)))
def test_a_partially_migrated_store_completes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, applied: int
) -> None:
    """A store left by an earlier step set (fewer objects) finishes migrating."""
    fresh = tmp_path / "fresh.sqlite3"
    partial = tmp_path / "partial.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", fresh)
    _open_store()
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", partial)
    _make_previous_store(partial, monkeypatch)
    rows = _preserved(partial)
    with monkeypatch.context() as patch:
        patch.setattr(abs_mod, "_ACTION_BOARD_OBJECTS", abs_mod._ACTION_BOARD_OBJECTS[:applied])
        _open_store()
    _open_store()
    assert _schema(partial) == _schema(fresh)
    assert _preserved(partial) == rows


# ---------------------------------------------------------------------------
# Failure midway rolls back completely
# ---------------------------------------------------------------------------

def test_failure_midway_rolls_back_and_previous_schema_stays_readable(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _make_previous_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    before_rows = _preserved(db_path)
    failing_last_step = (
        "index",
        "idx_action_board_failing_step",
        "CREATE INDEX idx_action_board_failing_step ON no_such_table (x)",
    )
    with monkeypatch.context() as patch:
        patch.setattr(
            abs_mod,
            "_ACTION_BOARD_OBJECTS",
            (*abs_mod._ACTION_BOARD_OBJECTS, failing_last_step),
        )
        with pytest.raises(sqlite3.OperationalError, match="no_such_table"):
            _open_store()

    assert _schema(db_path) == before_schema
    assert _preserved(db_path) == before_rows

    # The next open migrates normally.
    _open_store()
    assert _preserved(db_path) == before_rows
    assert all(name in _names(db_path) for name in _NEW_TABLES + _NEW_INDEXES)


class _ConnProxy:
    """Delegates to a real connection; raises on the CREATE of one named object."""

    def __init__(self, conn: sqlite3.Connection, fail_name: str) -> None:
        self._conn = conn
        self._fail_name = fail_name.upper()
        self.executed: list[str] = []

    @property
    def in_transaction(self) -> bool:
        return self._conn.in_transaction

    def execute(self, sql: str, params: Any = ()) -> Any:
        normalized = " ".join(sql.split()).upper()
        self.executed.append(normalized)
        if normalized.startswith("CREATE") and f" {self._fail_name} " in f"{normalized} ":
            raise sqlite3.OperationalError("database disk image is malformed")
        return self._conn.execute(sql, params)

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()


def test_error_on_the_last_step_undoes_earlier_steps(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_previous_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    _kind, last_name, _sql = next(
        step for step in reversed(abs_mod._ACTION_BOARD_OBJECTS) if step[0] in ("table", "index", "trigger")
    )
    conn = _raw(db_path)
    try:
        proxy = _ConnProxy(conn, last_name)
        with pytest.raises(sqlite3.OperationalError, match="malformed"):
            abs_mod.ensure_action_board_schema(proxy)
        assert not conn.in_transaction
        assert "BEGIN IMMEDIATE" in proxy.executed
        assert len([sql for sql in proxy.executed if sql.startswith("CREATE")]) >= 2
    finally:
        conn.close()
    assert _schema(db_path) == before_schema


# ---------------------------------------------------------------------------
# Concurrency: several connections open a previous-schema store at once
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("round_index", range(6))
def test_concurrent_first_open_of_previous_store_converges(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, round_index: int
) -> None:
    path = tmp_path / f"previous-{round_index}.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    _make_previous_store(path, monkeypatch)
    rows = _preserved(path)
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
    assert all(name in _names(path) for name in _NEW_TABLES + _NEW_INDEXES)
    assert _preserved(path) == rows


# ---------------------------------------------------------------------------
# Session-cache cleanup never touches product rows
# ---------------------------------------------------------------------------

def _product_rows(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _raw(path)
    try:
        out = _preserved(path)
        for table in _NEW_TABLES:
            out[table] = conn.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
        return out
    finally:
        conn.close()


def test_session_cache_cleanup_leaves_product_rows_intact(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.sessions import session_admin

    monkeypatch.setattr(sc, "CACHE_ROOT", db_path.parent / "cache")
    _make_previous_store(db_path, monkeypatch)
    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(
            "INSERT INTO action_tracks (id, project_id, name, summary, position, state, created_at,"
            " updated_at, ref_number) VALUES ('track-1', 'proj-1', 'Daemon', '', 0, 'active', 5, 5, 1)"
        )
        conn.execute(
            "INSERT INTO action_decisions (id, ref_number, project_id, title, state, origin, asked_by_json,"
            " current_answer_id, revision, created_at, updated_at, decided_at)"
            " VALUES ('dec-1', 1, 'proj-1', 'Q', 'decided', 'local_user', '{}', 'ev-1', 2, 5, 6, 6)"
        )
        conn.execute(
            "INSERT INTO action_decision_events (id, decision_id, number, action, option_key, option_label,"
            " by_json, source, decision_revision, created_at)"
            " VALUES ('ev-1', 'dec-1', 1, 'approve', 'a', 'Yes', '{}', 'local_user', 2, 6)"
        )
        conn.execute(
            "INSERT INTO session_ui (session_id, title, project_id, archived_at, created_at, updated_at)"
            " VALUES ('sess-1', 'A session', 'proj-1', 9, 1, 1)"
        )
        conn.execute(
            "INSERT INTO scaffold_cache_sessions (session_id, updated_at) VALUES ('sess-1', 1)"
        )
        conn.execute(
            "INSERT INTO scaffold_cache (session_id, scaffold_key, ordinal, payload_json, updated_at)"
            " VALUES ('sess-1', 'notes', 0, '{}', 1)"
        )
        conn.execute(
            "INSERT INTO scaffold_state_heads (session_id, scaffold_key, ordinal, revision, deleted, updated_at)"
            " VALUES ('sess-1', 'notes', 0, 0, 0, 1)"
        )
        conn.commit()
    finally:
        conn.close()
    before = _product_rows(db_path)

    # The two cleanup paths that delete rows from this store: the scaffold
    # display cache for a session, and the session_ui row on session delete.
    assert sc._delete_cached_scaffolds_sql("sess-1") is True
    assert session_admin._delete_session_ui("sess-1") is True

    assert _product_rows(db_path) == before
    conn = _raw(db_path)
    try:
        assert conn.execute("SELECT COUNT(*) FROM session_ui").fetchone()[0] == 0
        assert conn.execute(
            "SELECT COUNT(*) FROM scaffold_cache WHERE session_id = 'sess-1'"
        ).fetchone()[0] == 0
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Decisions (C43): two additive tables after the shared counter table
# ---------------------------------------------------------------------------

def _steps_before_decisions() -> tuple[tuple[str, str, str], ...]:
    """The Action Board step set as main 9a178bf9 had it (no decision steps)."""
    return tuple(step for step in abs_mod._ACTION_BOARD_OBJECTS if step not in abs_mod._DECISION_OBJECTS)


def _make_store_before_decisions(path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A store exactly as main 9a178bf9 left it (every other step, comments
    included), holding user rows: only the decision objects are missing."""
    assert sc.UI_CACHE_DB_PATH == path
    with monkeypatch.context() as patch:
        patch.setattr(abs_mod, "_ACTION_BOARD_OBJECTS", _steps_before_decisions())
        _open_store()
    conn = _raw(path)
    try:
        conn.executemany(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            _LEGACY_PROJECT_ROWS,
        )
        conn.execute(
            "INSERT INTO action_tracks (id, project_id, name, summary, position, state, created_at,"
            " updated_at, ref_number) VALUES ('track-1', 'proj-1', 'Daemon', '', 0, 'active', 5, 5, 1)"
        )
        conn.execute("INSERT INTO ref_counters (name, value) VALUES ('track', 1)")
        conn.commit()
    finally:
        conn.close()
    present = _names(path)
    assert not any(name in present for name in _DECISION_TABLES + _DECISION_INDEXES + _DECISION_TRIGGERS)
    assert "comment_entries" in present and "project_manager" in present


def test_decision_steps_follow_the_shared_counter_table() -> None:
    names = [name for _kind, name, _sql in abs_mod._ACTION_BOARD_OBJECTS]
    decision_names = [name for _kind, name, _sql in abs_mod._DECISION_OBJECTS]
    assert names[-len(decision_names):] == decision_names
    assert names.index("ref_counters") < names.index("action_decisions")
    # The decision steps never touch comment objects.
    assert not any("comment" in sql.lower() for _kind, _name, sql in abs_mod._DECISION_OBJECTS)


def test_fresh_store_creates_the_decision_tables(db_path: Path) -> None:
    _open_store()
    assert [row[1] for row in _columns(db_path, "action_decisions")] == [
        "id", "ref_number", "project_id", "track_id", "title", "context", "area", "options_json",
        "recommended_key", "recommendation", "state", "origin", "origin_ref", "asked_by_json",
        "current_answer_id", "revision", "created_at", "updated_at", "decided_at",
        "asker_json", "linked_ticket_id", "last_seq",
    ]
    assert [row[1] for row in _columns(db_path, "action_decision_events")] == [
        "id", "decision_id", "number", "action", "option_key", "option_label", "text", "note",
        "by_json", "source", "decision_revision", "created_at",
    ]
    names = _names(db_path)
    assert all(name in names for name in _DECISION_TABLES + _DECISION_INDEXES + _DECISION_TRIGGERS)


def _insert_decision(conn: sqlite3.Connection, **overrides: Any) -> None:
    row = {
        "id": "d1", "ref_number": 1, "project_id": None, "track_id": None, "title": "t",
        "state": "open", "origin": "local_user", "asked_by_json": "{}", "current_answer_id": None,
        "revision": 1, "created_at": 1.0, "updated_at": 1.0, "decided_at": None, **overrides,
    }
    columns = ", ".join(row)
    conn.execute(f"INSERT INTO action_decisions ({columns}) VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))


def _insert_event(conn: sqlite3.Connection, **overrides: Any) -> None:
    row = {
        "id": "e1", "decision_id": "d1", "number": 1, "action": "approve", "option_key": "a",
        "option_label": "A", "text": None, "by_json": "{}", "source": "local_user",
        "decision_revision": 2, "created_at": 1.0, **overrides,
    }
    columns = ", ".join(row)
    conn.execute(
        f"INSERT INTO action_decision_events ({columns}) VALUES ({', '.join('?' for _ in row)})", tuple(row.values())
    )


@pytest.mark.parametrize(
    "overrides",
    [
        {"state": "closed"},
        {"origin": "renderer"},
        {"revision": 0},
        {"ref_number": 0},
        {"track_id": "track-1"},  # a track needs a project
        {"state": "decided"},  # decided needs an answer and a decided time
        {"state": "decided", "current_answer_id": "e1"},
        {"state": "decided", "decided_at": 2.0},
        {"state": "open", "current_answer_id": "e1"},
        {"state": "withdrawn", "decided_at": 2.0},
        {"title": None},
        {"asked_by_json": None},
    ],
)
def test_decision_rows_are_checked_by_the_table(db_path: Path, overrides: dict[str, Any]) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        with pytest.raises(sqlite3.IntegrityError):
            _insert_decision(conn, **overrides)
        _insert_decision(conn)
        _insert_decision(conn, id="d2", ref_number=2, state="decided", current_answer_id="e1", decided_at=2.0)
        for duplicate in ({"id": "d1", "ref_number": 3}, {"id": "d3", "ref_number": 1}):
            with pytest.raises(sqlite3.IntegrityError):
                _insert_decision(conn, **duplicate)
    finally:
        conn.close()


@pytest.mark.parametrize(
    "overrides",
    [
        {"action": "choose"},
        {"source": "renderer"},
        {"number": 0},
        {"decision_revision": 0},
        {"option_key": None, "option_label": None},  # approve names its option
        {"text": "and words"},  # approve has no text
        {"option_label": None},  # a key always carries its label copy
        {"action": "change", "text": "both"},
        {"action": "change", "option_key": None, "option_label": None},
        {"action": "reopen"},
        {"action": "withdraw", "option_key": None, "option_label": None, "text": "why"},
        {"action": "imported", "option_key": None, "option_label": None},
        {"by_json": None},
    ],
)
def test_history_rows_are_checked_by_the_table(db_path: Path, overrides: dict[str, Any]) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        with pytest.raises(sqlite3.IntegrityError):
            _insert_event(conn, **overrides)
        _insert_event(conn)
        _insert_event(conn, id="e2", number=2, action="change", option_key=None, option_label=None, text="t")
        _insert_event(conn, id="e3", number=3, action="reopen", option_key=None, option_label=None)
        _insert_event(conn, id="e4", number=4, action="imported", option_key=None, option_label=None, text="s")
        with pytest.raises(sqlite3.IntegrityError):
            _insert_event(conn, id="e5", number=1)  # one number per decision
    finally:
        conn.close()


def test_history_rejects_update_and_delete_at_the_store(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        _insert_event(conn)
        conn.commit()
        for statement in (
            "UPDATE action_decision_events SET note = 'x'",
            "UPDATE action_decision_events SET number = 9",
            "DELETE FROM action_decision_events",
            "DELETE FROM action_decision_events WHERE id = 'e1'",
        ):
            with pytest.raises(sqlite3.IntegrityError, match="action decision history is append-only"):
                conn.execute(statement)
        conn.rollback()
        assert conn.execute("SELECT id, note, number FROM action_decision_events").fetchall() == [("e1", "", 1)]
    finally:
        conn.close()


def test_upgrade_adds_the_decision_tables_and_keeps_every_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fresh = tmp_path / "fresh.sqlite3"
    upgraded = tmp_path / "upgraded.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", fresh)
    _open_store()
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", upgraded)
    _make_store_before_decisions(upgraded, monkeypatch)
    before_rows = _product_rows_without_decisions(upgraded)
    before_schema = {row[1]: row for row in _schema(upgraded)}

    _open_store()

    assert _product_rows_without_decisions(upgraded) == before_rows
    after_schema = {row[1]: row for row in _schema(upgraded)}
    for name, row in before_schema.items():
        assert after_schema[name] == row, f"{name} changed"
    assert _schema(upgraded) == _schema(fresh)
    conn = _raw(upgraded)
    try:
        assert conn.execute("SELECT COUNT(*) FROM action_decisions").fetchone() == (0,)
        assert conn.execute("SELECT name, value FROM ref_counters ORDER BY name").fetchall() == [("track", 1)]
    finally:
        conn.close()


def _product_rows_without_decisions(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = _raw(path)
    try:
        return {
            table: conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            for table in ("projects", "action_items", "action_tracks", "ref_counters", "project_runtime_links")
        }
    finally:
        conn.close()


def test_reopening_a_store_with_decisions_is_a_noop(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_store_before_decisions(db_path, monkeypatch)
    _open_store()
    schema, version = _schema(db_path), _schema_version(db_path)
    conn = _raw(db_path)
    statements: list[str] = []
    conn.set_trace_callback(statements.append)
    try:
        abs_mod.ensure_action_board_schema(conn)
    finally:
        conn.close()
    _open_store()
    _open_store()
    assert _schema_version(db_path) == version
    assert _schema(db_path) == schema
    assert all(" ".join(sql.split()).upper().startswith(("SELECT", "PRAGMA")) for sql in statements), statements


@pytest.mark.parametrize("fail_on", _DECISION_TABLES + _DECISION_TRIGGERS[-1:])
def test_a_failure_in_the_decision_steps_rolls_back_every_step(
    db_path: Path, monkeypatch: pytest.MonkeyPatch, fail_on: str
) -> None:
    _make_store_before_decisions(db_path, monkeypatch)
    before_schema = _schema(db_path)
    before_rows = _product_rows_without_decisions(db_path)
    conn = _raw(db_path)
    try:
        proxy = _ConnProxy(conn, fail_on)
        with pytest.raises(sqlite3.OperationalError, match="malformed"):
            abs_mod.ensure_action_board_schema(proxy)
        assert not conn.in_transaction
    finally:
        conn.close()
    assert _schema(db_path) == before_schema
    assert _product_rows_without_decisions(db_path) == before_rows

    # The previous schema stays readable and the next open migrates.
    _open_store()
    assert all(name in _names(db_path) for name in _DECISION_TABLES + _DECISION_INDEXES + _DECISION_TRIGGERS)
    assert _product_rows_without_decisions(db_path) == before_rows


def test_a_refused_comment_store_still_gets_working_decisions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Decisions migrate before the comment step, so the refusal is decided at
    the open's final schema version: examined and logged once, never again
    because of the decision steps, and decisions work in that store."""
    import asyncio
    import logging

    import lens.appspace as appspace_mod
    import lens.stores.comment_threads_schema as cts
    from lens.domains.comments import availability
    from lens.domains.comments.availability import CommentStoreUnavailable, require_available
    from lens.domains.projects.action_decisions import (
        action_decision_answer_impl,
        action_decision_create_impl,
        action_decisions_list_impl,
    )
    from lens.schemas import ActionDecisionAnswerArgs, ActionDecisionCreateArgs, ActionDecisionsListArgs

    data_home = tmp_path / "data-home"
    data_home.mkdir(mode=0o700)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", data_home)
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)
    path = tmp_path / "refused.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    availability.reset_for_tests()
    try:
        _make_store_before_decisions(path, monkeypatch)
        conn = _raw(path)
        try:
            conn.execute("CREATE INDEX idx_stranger ON comment_entries (body)")
            conn.commit()
        finally:
            conn.close()
        availability.reset_for_tests()
        comment_objects = [row for row in _schema(path) if str(row[2]).startswith("comment_")]
        attempts: list[int] = []
        real = cts._recognise_in_snapshot

        def counting(conn: Any) -> Any:
            attempts.append(1)
            return real(conn)

        monkeypatch.setattr(cts, "_recognise_in_snapshot", counting)

        def comments_unavailable() -> bool:
            conn = sc._connect_ui_cache_db()
            try:
                require_available(conn)
                return False
            except CommentStoreUnavailable:
                return True
            finally:
                conn.close()

        def run(coro: Any) -> Any:
            loop = asyncio.new_event_loop()
            try:
                return loop.run_until_complete(coro)
            finally:
                loop.close()

        with caplog.at_level(logging.ERROR):
            for _ in range(4):
                assert comments_unavailable()
            created = run(action_decision_create_impl(
                ActionDecisionCreateArgs(title="Still works", options=[{"label": "Yes"}], recommended_key="a"),
                object(),
            ))
            answered = run(action_decision_answer_impl(
                ActionDecisionAnswerArgs(id=created.id, expected_revision=1, via="approve"), object()
            ))
            assert answered.status == "ok" and answered.decision.state == "decided"
            assert [d.ref for d in run(action_decisions_list_impl(ActionDecisionsListArgs(), object())).decisions] == [
                "D-1"
            ]
            assert comments_unavailable()

        assert all(name in _names(path) for name in _DECISION_TABLES + _DECISION_INDEXES + _DECISION_TRIGGERS)
        assert [row for row in _schema(path) if str(row[2]).startswith("comment_")] == comment_objects
        assert len(attempts) == 1
        assert len([r for r in caplog.records if "comment store unavailable" in r.getMessage()]) == 1
    finally:
        availability.reset_for_tests()
