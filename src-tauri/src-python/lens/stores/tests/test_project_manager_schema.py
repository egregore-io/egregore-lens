"""Additive migration of the project manager designation table.

Same rules as the Action Board and comment thread tables: additive and
transactional, existing rows keep their ids and bytes, a rerun is a no-op, a
failure midway rolls back completely, the table survives a reopen, and
session-cache cleanup never touches product rows.
"""
from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

import lens.stores.project_manager_schema as pms_mod
import lens.stores.scaffold_cache as sc

_TABLE = "project_manager"
_ITEM_JSON = '{"createdAt":1000,"id":"item-a","title":"Old","updatedAt":2000}'
_PM_INSERT = (
    "INSERT INTO project_manager (project_id, policy, link_row_id, link_kind, link_source,"
    " link_target_id, evidence_observed_at, evidence_source, revision, promoted_from_row_id,"
    " promoted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
)
_GW = "http://127.0.0.1:8765"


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
        return conn.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
        ).fetchall()
    finally:
        conn.close()


def _rows(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    """Every user row, with the raw bytes of the text columns that matter."""
    conn = _raw(path)
    try:
        out = {
            "projects": conn.execute(
                "SELECT *, CAST(name AS BLOB), CAST(metadata_json AS BLOB) FROM projects ORDER BY id"
            ).fetchall(),
            "project_runtime_links": conn.execute(
                "SELECT *, CAST(source AS BLOB), CAST(target_id AS BLOB), CAST(metadata_json AS BLOB)"
                " FROM project_runtime_links ORDER BY id"
            ).fetchall(),
            "action_items": conn.execute(
                "SELECT id, item_json, CAST(item_json AS BLOB) FROM action_items ORDER BY id"
            ).fetchall(),
        }
        if _TABLE in _names(path):
            out[_TABLE] = conn.execute(f"SELECT * FROM {_TABLE} ORDER BY project_id").fetchall()
        return out
    finally:
        conn.close()


def _make_previous_store(path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A store created by the schema before this table existed, holding user rows."""
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", ())
        _open_store()
    conn = _raw(path)
    try:
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, metadata_json)"
            " VALUES ('p1', 'Nexus', 1.0, 2.0, '{\"k\":\"v\"}')"
        )
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, role,"
            " metadata_json, created_at, updated_at, provider_id, integration_id)"
            " VALUES ('link-1', 'p1', 'nexus-agent', ?, 'planner', 'related', '{\"label\":\"Planner\"}',"
            " 1.0, 1.0, 'lens.nexus', 'nexus')",
            (_GW,),
        )
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, target_id, created_at, updated_at)"
            " VALUES ('legacy-1', 'p1', 'nexus-thread', 'ops', 0.5, 0.5)"
        )
        conn.execute(
            "INSERT INTO action_items (id, title, status, priority, item_json, created_at, updated_at)"
            " VALUES ('item-a', 'Old', 'todo', 'medium', ?, 1.0, 2.0)",
            (_ITEM_JSON,),
        )
        conn.commit()
    finally:
        conn.close()
    assert _TABLE not in _names(path)


def test_fresh_store_creates_the_project_manager_table(db_path: Path) -> None:
    _open_store()
    assert _TABLE in _names(db_path)
    conn = _raw(db_path)
    try:
        columns = [str(row[1]) for row in conn.execute(f"PRAGMA table_info({_TABLE})")]
        pk = [str(row[1]) for row in conn.execute(f"PRAGMA table_info({_TABLE})") if row[5]]
    finally:
        conn.close()
    assert columns == [
        "project_id",
        "policy",
        "link_row_id",
        "link_kind",
        "link_source",
        "link_target_id",
        "evidence_observed_at",
        "evidence_source",
        "revision",
        "promoted_from_row_id",
        "promoted_at",
        "updated_at",
        "vacated_from_row_id",
        "vacated_at",
        "removal_history_unknown",
    ]
    assert pk == ["project_id"]


def test_upgrade_keeps_rows_and_bytes_and_rerun_is_a_noop(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _make_previous_store(db_path, monkeypatch)
    before = _rows(db_path)
    before_schema = {row[1]: row for row in _schema(db_path)}

    _open_store()

    after = _rows(db_path)
    assert {table: rows for table, rows in after.items() if table != _TABLE} == before
    assert after[_TABLE] == []  # nothing is backfilled: existing projects read as auto
    after_schema = {row[1]: row for row in _schema(db_path)}
    assert all(after_schema[name] == row for name, row in before_schema.items())
    assert set(after_schema) - set(before_schema) == {_TABLE, f"sqlite_autoindex_{_TABLE}_1"}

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


def _make_slice_one_store(path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, ...]]:
    """A store whose ``project_manager`` table predates the vacated columns."""
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", pms_mod._PROJECT_MANAGER_OBJECTS[:1])
        _open_store()
    conn = _raw(path)
    try:
        conn.execute(
            _PM_INSERT,
            ("p1", "explicit", "link-1", "nexus-agent", _GW, "triager", 1700, _GW, 3, None, None, 9.5),
        )
        conn.execute(_PM_INSERT, ("p2", "auto", None, None, None, None, None, None, 2, None, None, 9.0))
        conn.execute(_PM_INSERT, ("p3", "cleared", None, None, None, None, None, None, 1, None, None, 8.0))
        conn.commit()
        rows = conn.execute(f"SELECT * FROM {_TABLE} ORDER BY project_id").fetchall()
    finally:
        conn.close()
    assert "vacated_from_row_id" not in _columns(path)
    return rows


def _columns(path: Path) -> list[str]:
    conn = _raw(path)
    try:
        return [str(row[1]) for row in conn.execute(f"PRAGMA table_info({_TABLE})")]
    finally:
        conn.close()


def _table_sql(path: Path) -> str:
    conn = _raw(path)
    try:
        return str(conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", (_TABLE,)
        ).fetchone()[0])
    finally:
        conn.close()


def test_upgrade_adds_the_vacated_columns_keeping_rows_and_bytes(
    tmp_path: Path, db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = _make_slice_one_store(db_path, monkeypatch)
    others = {table: rows for table, rows in _rows(db_path).items() if table != _TABLE}

    _open_store()

    after = _rows(db_path)
    assert [row[:12] for row in after[_TABLE]] == before
    assert [row[12:14] for row in after[_TABLE]] == [(None, None)] * 3
    assert {table: rows for table, rows in after.items() if table != _TABLE} == others
    snapshot = _schema(db_path)
    _open_store()
    assert _schema(db_path) == snapshot
    assert _rows(db_path) == after

    # A fresh store and an upgraded store end with the same table definition.
    fresh = tmp_path / "fresh.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", fresh)
    _open_store()
    assert _table_sql(fresh) == _table_sql(db_path)


def test_failure_while_adding_the_vacated_columns_rolls_back(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = _make_slice_one_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    failing = ("index", "idx_project_manager_failing_step", "CREATE INDEX idx_project_manager_failing_step ON no_such_table (x)")
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", (*pms_mod._PROJECT_MANAGER_OBJECTS, failing))
        with pytest.raises(sqlite3.OperationalError, match="no_such_table"):
            _open_store()
    assert _schema(db_path) == before_schema
    assert _rows(db_path)[_TABLE] == before
    assert "vacated_from_row_id" not in _columns(db_path)


_PM_INSERT_VACATED = (
    "INSERT INTO project_manager (project_id, policy, link_row_id, link_kind, link_source,"
    " link_target_id, evidence_observed_at, evidence_source, revision, updated_at,"
    " vacated_from_row_id, vacated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, 1.0, ?, ?)"
)


@pytest.mark.parametrize("upgraded", [False, True])
@pytest.mark.parametrize(
    ("row", "valid"),
    [
        (("p9", "auto", None, None, None, None, None, None, "old", 5.0), True),
        (("p9", "explicit", None, None, None, None, None, None, "old", 5.0), True),
        # vacated only beside no reference
        (("p9", "auto", "l", "k", "s", "t", 1, "s", "old", 5.0), False),
        # cleared is never vacated
        (("p9", "cleared", None, None, None, None, None, None, "old", 5.0), False),
        # the pair is both fields or neither
        (("p9", "auto", None, None, None, None, None, None, "old", None), False),
        (("p9", "auto", None, None, None, None, None, None, None, 5.0), False),
    ],
)
def test_vacated_checks_hold_on_fresh_and_upgraded_stores(
    db_path: Path, monkeypatch: pytest.MonkeyPatch, upgraded: bool, row: tuple[Any, ...], valid: bool
) -> None:
    if upgraded:
        _make_slice_one_store(db_path, monkeypatch)
    _open_store()
    conn = _raw(db_path)
    try:
        if valid:
            conn.execute(_PM_INSERT_VACATED, row)
        else:
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(_PM_INSERT_VACATED, row)
    finally:
        conn.close()


def test_designation_rows_survive_a_reopen(db_path: Path) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(
            _PM_INSERT,
            ("p1", "explicit", "link-1", "nexus-agent", _GW, "triager", 1700, _GW, 3, None, None, 9.5),
        )
        conn.execute(_PM_INSERT, ("p2", "cleared", None, None, None, None, None, None, 1, None, None, 9.0))
        conn.commit()
    finally:
        conn.close()
    before = _rows(db_path)[_TABLE]

    _open_store()
    _open_store()

    assert _rows(db_path)[_TABLE] == before


def test_failure_midway_rolls_back_every_step(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_previous_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    before_rows = _rows(db_path)
    failing = ("index", "idx_project_manager_failing_step", "CREATE INDEX idx_project_manager_failing_step ON no_such_table (x)")
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", (*pms_mod._PROJECT_MANAGER_OBJECTS, failing))
        with pytest.raises(sqlite3.OperationalError, match="no_such_table"):
            _open_store()
    assert _schema(db_path) == before_schema
    assert _rows(db_path) == before_rows
    assert _TABLE not in _names(db_path)

    _open_store()
    assert _TABLE in _names(db_path)


@pytest.mark.parametrize("round_index", range(3))
def test_concurrent_first_open_converges(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, round_index: int) -> None:
    path = tmp_path / f"store-{round_index}.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", path)
    _make_previous_store(path, monkeypatch)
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
    assert _TABLE in _names(path)
    assert {table: rows for table, rows in _rows(path).items() if table != _TABLE} == before


@pytest.mark.parametrize(
    "row",
    [
        # policy outside the three states
        ("p1", "manual", None, None, None, None, None, None, 1, None, None, 1.0),
        # cleared never holds a reference
        ("p1", "cleared", "l", "k", "s", "t", 1, "s", 1, None, None, 1.0),
        # the reference is all four identity fields or none
        ("p1", "explicit", "l", "k", None, "t", 1, "s", 1, None, None, 1.0),
        ("p1", "auto", None, "k", "s", "t", None, None, 1, None, None, 1.0),
        # evidence exists exactly when a reference does
        ("p1", "explicit", "l", "k", "s", "t", None, None, 1, None, None, 1.0),
        ("p1", "auto", None, None, None, None, 1, "s", 1, None, None, 1.0),
        # a promotion record is both fields, and only beside a reference
        ("p1", "auto", "l", "k", "s", "t", 1, "s", 1, "old", None, 1.0),
        ("p1", "auto", None, None, None, None, None, None, 1, "old", 2.0, 1.0),
        # a stored row has revision >= 1 (an absent row reads as revision 0)
        ("p1", "auto", None, None, None, None, None, None, 0, None, None, 1.0),
    ],
)
def test_table_checks_refuse_inconsistent_rows(db_path: Path, row: tuple[Any, ...]) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(_PM_INSERT, row)
    finally:
        conn.close()


def test_session_cache_cleanup_leaves_designation_rows_intact(db_path: Path) -> None:
    from lens.domains.sessions import session_admin

    _open_store()
    conn = _raw(db_path)
    try:
        conn.execute(
            _PM_INSERT,
            ("p1", "auto", "link-1", "nexus-agent", _GW, "planner", 1700, _GW, 1, None, None, 2.0),
        )
        conn.execute(
            "INSERT INTO session_ui (session_id, title, archived_at, created_at, updated_at)"
            " VALUES ('sess-1', 'S', 9, 1, 1)"
        )
        conn.execute("INSERT INTO scaffold_cache_sessions (session_id, updated_at) VALUES ('sess-1', 1)")
        conn.commit()
    finally:
        conn.close()
    before = _rows(db_path)[_TABLE]
    assert before

    assert sc._delete_cached_scaffolds_sql("sess-1") is True
    assert session_admin._delete_session_ui("sess-1") is True

    assert _rows(db_path)[_TABLE] == before


# ---------------------------------------------------------------------------
# rows that predate vacated tracking: removal history unknown
# ---------------------------------------------------------------------------

def _history(path: Path) -> dict[str, int]:
    conn = _raw(path)
    try:
        return {
            str(project_id): flag
            for project_id, flag in conn.execute(
                f"SELECT project_id, removal_history_unknown FROM {_TABLE} ORDER BY project_id"
            )
        }
    finally:
        conn.close()


def _make_vacated_columns_store(path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A store at the step set before the history marker (vacated columns only)."""
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", pms_mod._PROJECT_MANAGER_OBJECTS[:3])
        _open_store()
    conn = _raw(path)
    try:
        conn.execute(_PM_INSERT_VACATED, ("v1", "auto", None, None, None, None, None, None, None, None))
        conn.execute(_PM_INSERT_VACATED, ("v2", "auto", None, None, None, None, None, None, "gone", 3.0))
        conn.execute(_PM_INSERT_VACATED, ("v3", "explicit", "l", "k", "s", "t", 1, "s", None, None))
        conn.commit()
    finally:
        conn.close()
    assert "removal_history_unknown" not in _columns(path)


@pytest.mark.parametrize("previous", ["slice one", "vacated columns"])
def test_upgrade_marks_every_previous_row_as_predating_removal_history(
    db_path: Path, monkeypatch: pytest.MonkeyPatch, previous: str
) -> None:
    if previous == "slice one":
        _make_slice_one_store(db_path, monkeypatch)
        ids = ["p1", "p2", "p3"]
    else:
        _make_vacated_columns_store(db_path, monkeypatch)
        ids = ["v1", "v2", "v3"]
    before = _rows(db_path)[_TABLE]

    _open_store()

    after = _rows(db_path)[_TABLE]
    width = len(before[0])
    assert [row[:width] for row in after] == before  # earlier columns keep their bytes
    assert _history(db_path) == dict.fromkeys(ids, 1)


def test_the_history_marker_is_never_reapplied_to_rows_written_after_the_upgrade(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _make_slice_one_store(db_path, monkeypatch)
    _open_store()
    conn = _raw(db_path)
    try:
        # Rows the application writes after the upgrade state 0 explicitly.
        conn.execute(
            "INSERT INTO project_manager (project_id, policy, revision, updated_at,"
            " removal_history_unknown) VALUES ('p4', 'auto', 1, 9.0, 0)"
        )
        conn.execute("UPDATE project_manager SET removal_history_unknown = 0 WHERE project_id = 'p2'")
        conn.commit()
        version = conn.execute("PRAGMA schema_version").fetchone()[0]
    finally:
        conn.close()
    snapshot = _schema(db_path)

    _open_store()
    _open_store()

    assert _history(db_path) == {"p1": 1, "p2": 0, "p3": 1, "p4": 0}
    assert _schema(db_path) == snapshot
    conn = _raw(db_path)
    try:
        assert conn.execute("PRAGMA schema_version").fetchone()[0] == version
    finally:
        conn.close()


def test_failure_while_adding_the_history_marker_rolls_back_everything(
    db_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = _make_slice_one_store(db_path, monkeypatch)
    before_schema = _schema(db_path)
    failing = ("index", "idx_project_manager_failing_step", "CREATE INDEX idx_project_manager_failing_step ON no_such_table (x)")
    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", (*pms_mod._PROJECT_MANAGER_OBJECTS, failing))
        with pytest.raises(sqlite3.OperationalError, match="no_such_table"):
            _open_store()
    assert _schema(db_path) == before_schema
    assert _rows(db_path)[_TABLE] == before
    assert not {"vacated_from_row_id", "removal_history_unknown"} & set(_columns(db_path))

    _open_store()
    assert _history(db_path) == {"p1": 1, "p2": 1, "p3": 1}


@pytest.mark.parametrize("value", [2, -1, None])
def test_the_history_marker_is_a_strict_flag(db_path: Path, value: Any) -> None:
    _open_store()
    conn = _raw(db_path)
    try:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO project_manager (project_id, policy, revision, updated_at,"
                " removal_history_unknown) VALUES ('p9', 'auto', 1, 1.0, ?)",
                (value,),
            )
    finally:
        conn.close()
