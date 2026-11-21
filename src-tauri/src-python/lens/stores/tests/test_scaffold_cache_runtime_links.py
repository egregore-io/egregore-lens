"""Additive migration of ``project_runtime_links``.

The UI cache store migrates per connection. These tests pin the runtime-link
part of that migration: three nullable columns (``source``, ``provider_id``,
``integration_id``) and a partial unique identity index over scoped rows.
Legacy rows must survive unchanged, including legacy duplicates.
"""
from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

import lens.stores.scaffold_cache as sc

_LEGACY_RUNTIME_LINKS_DDL = """
CREATE TABLE project_runtime_links (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'related',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
)
"""

# legacy-a and legacy-b share (project, kind, target): a legacy duplicate.
# legacy-c carries values the new write path would reject; they must be kept.
_LEGACY_ROWS = [
    ("legacy-a", "proj1", "nexus-thread", "ops", "related", "{}", 1.0, 2.0),
    ("legacy-b", "proj1", "nexus-thread", "ops", "related", '{"nested":{"deep":[1,2]}}', 3.0, 4.0),
    ("legacy-c", "proj2", "Weird Kind", "  spaced target  ", "Not A Token", "not json", 5.0, 6.0),
]

_ROW_SQL = """
SELECT id, project_id, kind, target_id, role, metadata_json, created_at, updated_at,
       source, provider_id, integration_id
FROM project_runtime_links
ORDER BY id
"""

_NEW_COLUMNS = ("source", "provider_id", "integration_id")
_IDENTITY_INDEX = "idx_project_runtime_links_identity"


@pytest.fixture
def db_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    return path


def _make_legacy_store(path: Path) -> None:
    """A store as the previous code left it: WAL mode, every other table
    current, and ``project_runtime_links`` in the OLD shape with rows.

    (A bare file is not a faithful old store: first-ever opens also race on
    the pre-existing ``journal_mode=WAL`` switch and ``projects`` column
    loop, which this migration does not own.)
    """
    assert sc.UI_CACHE_DB_PATH == path, "patch UI_CACHE_DB_PATH before building"
    sc._connect_ui_cache_db().close()
    conn = sqlite3.connect(path)
    try:
        conn.execute("DROP TABLE project_runtime_links")
        conn.execute(_LEGACY_RUNTIME_LINKS_DDL)
        conn.execute(
            "CREATE INDEX idx_project_runtime_links_project_kind"
            " ON project_runtime_links (project_id, kind)"
        )
        conn.execute(
            "CREATE INDEX idx_project_runtime_links_target"
            " ON project_runtime_links (kind, target_id)"
        )
        conn.executemany(
            "INSERT INTO project_runtime_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            _LEGACY_ROWS,
        )
        conn.commit()
    finally:
        conn.close()


def _open_store() -> None:
    conn = sc._connect_ui_cache_db()
    conn.close()


def _raw(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path)


def _rows(path: Path) -> list[tuple[Any, ...]]:
    conn = _raw(path)
    try:
        return conn.execute(_ROW_SQL).fetchall()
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


def _columns(path: Path) -> list[tuple[Any, ...]]:
    conn = _raw(path)
    try:
        return conn.execute("PRAGMA table_info(project_runtime_links)").fetchall()
    finally:
        conn.close()


def _expected_legacy_rows() -> list[tuple[Any, ...]]:
    return [(*row, None, None, None) for row in _LEGACY_ROWS]


def _identity_index(path: Path) -> tuple[list[str], str]:
    conn = _raw(path)
    try:
        info = conn.execute(f"PRAGMA index_info({_IDENTITY_INDEX})").fetchall()
        (sql,) = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
            (_IDENTITY_INDEX,),
        ).fetchone()
        unique = {
            row[1]: (row[2], row[4])
            for row in conn.execute("PRAGMA index_list(project_runtime_links)").fetchall()
        }[_IDENTITY_INDEX]
    finally:
        conn.close()
    assert unique == (1, 1), "identity index must be UNIQUE and PARTIAL"
    return [row[2] for row in info], " ".join(str(sql).split())


# ---------------------------------------------------------------------------
# Fresh store shape
# ---------------------------------------------------------------------------

def test_fresh_store_has_nullable_owner_and_source_columns(db_path: Path) -> None:
    _open_store()
    columns = {row[1]: row for row in _columns(db_path)}
    for name in _NEW_COLUMNS:
        assert name in columns, f"missing column {name}"
        _cid, _name, col_type, notnull, default, pk = columns[name]
        assert (col_type, notnull, default, pk) == ("TEXT", 0, None, 0)


def test_fresh_store_has_partial_unique_identity_index(db_path: Path) -> None:
    _open_store()
    columns, sql = _identity_index(db_path)
    assert columns == ["project_id", "kind", "source", "target_id"]
    assert sql.endswith("WHERE source IS NOT NULL")


def test_fresh_and_migrated_stores_have_identical_columns(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fresh = tmp_path / "fresh.sqlite3"
    legacy = tmp_path / "legacy.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", legacy)
    _make_legacy_store(legacy)
    assert "source" not in [row[1] for row in _columns(legacy)]
    for path in (fresh, legacy):
        monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
        _open_store()
    assert _columns(fresh) == _columns(legacy)


# ---------------------------------------------------------------------------
# Idempotence and legacy preservation
# ---------------------------------------------------------------------------

def test_store_initialisation_twice_is_a_noop(db_path: Path) -> None:
    _open_store()
    schema_once = _schema(db_path)
    _open_store()
    assert _schema(db_path) == schema_once


def test_legacy_rows_survive_migration_reopen_and_rerun_unchanged(db_path: Path) -> None:
    _make_legacy_store(db_path)

    _open_store()
    assert _rows(db_path) == _expected_legacy_rows()
    migrated_schema = _schema(db_path)

    # reopen through a plain connection: nothing is lazily rewritten
    assert _rows(db_path) == _expected_legacy_rows()

    # rerun the migration
    _open_store()
    _open_store()
    assert _rows(db_path) == _expected_legacy_rows()
    assert _schema(db_path) == migrated_schema


def test_partial_identity_index_ignores_unscoped_rows(db_path: Path) -> None:
    _make_legacy_store(db_path)
    _open_store()
    conn = _raw(db_path)
    try:
        # more NULL-source duplicates are still allowed
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, target_id, created_at, updated_at)"
            " VALUES ('legacy-d', 'proj1', 'nexus-thread', 'ops', 7, 7)"
        )
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, created_at, updated_at)"
            " VALUES ('scoped-1', 'proj1', 'nexus-thread', 'gw', 'ops', 8, 8)"
        )
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, created_at, updated_at)"
                " VALUES ('scoped-2', 'proj1', 'nexus-thread', 'gw', 'ops', 9, 9)"
            )
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Concurrency: several connections open an OLD-shape store at once
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("round_index", range(10))
def test_concurrent_first_open_of_legacy_store_converges(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    round_index: int,
) -> None:
    path = tmp_path / f"legacy-{round_index}.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    _make_legacy_store(path)
    assert "source" not in [row[1] for row in _columns(path)]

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
    names = [row[1] for row in _columns(path)]
    for name in _NEW_COLUMNS:
        assert names.count(name) == 1
    columns, sql = _identity_index(path)
    assert columns == ["project_id", "kind", "source", "target_id"]
    assert sql.endswith("WHERE source IS NOT NULL")
    assert _rows(path) == _expected_legacy_rows()


# ---------------------------------------------------------------------------
# Only the benign duplicate-column race is tolerated
# ---------------------------------------------------------------------------

class _Rows:
    def __init__(self, rows: list[tuple[Any, ...]]):
        self._rows = rows

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows[0] if self._rows else None


class _ConnProxy:
    """Delegates to a real connection; can fake a stale PRAGMA or a failing ALTER."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        hide_columns: tuple[str, ...] = (),
        alter_error: BaseException | None = None,
    ):
        self._conn = conn
        self._hide = set(hide_columns)
        self._alter_error = alter_error

    @property
    def in_transaction(self) -> bool:
        return self._conn.in_transaction

    def execute(self, sql: str, params: Any = ()) -> Any:
        normalized = " ".join(sql.split()).upper()
        if self._alter_error is not None and normalized.startswith(
            "ALTER TABLE PROJECT_RUNTIME_LINKS ADD COLUMN"
        ):
            raise self._alter_error
        cursor = self._conn.execute(sql, params)
        if self._hide and normalized.startswith("PRAGMA TABLE_INFO(PROJECT_RUNTIME_LINKS)"):
            return _Rows([row for row in cursor.fetchall() if row[1] not in self._hide])
        return cursor

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()


def test_duplicate_column_race_is_treated_as_success(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(f"DROP INDEX {_IDENTITY_INDEX}")
        proxy = _ConnProxy(conn, hide_columns=_NEW_COLUMNS)
        sc._ensure_project_runtime_link_columns(proxy)  # ALTERs hit "duplicate column name"
        assert not conn.in_transaction
    finally:
        conn.close()
    columns, _sql = _identity_index(db_path)
    assert columns == ["project_id", "kind", "source", "target_id"]


def test_other_schema_errors_propagate_and_roll_back(db_path: Path) -> None:
    _make_legacy_store(db_path)
    conn = _raw(db_path)
    try:
        proxy = _ConnProxy(
            conn,
            alter_error=sqlite3.OperationalError("database disk image is malformed"),
        )
        with pytest.raises(sqlite3.OperationalError, match="malformed"):
            sc._ensure_project_runtime_link_columns(proxy)
        assert not conn.in_transaction
    finally:
        conn.close()
    names = [row[1] for row in _columns(db_path)]
    assert "source" not in names
    assert _identity_index_absent(db_path)


def _identity_index_absent(path: Path) -> bool:
    conn = _raw(path)
    try:
        return (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?",
                (_IDENTITY_INDEX,),
            ).fetchone()
            is None
        )
    finally:
        conn.close()
