"""Additive, transactional, idempotent schema steps for Lens product tables.

A step is ``(kind, name, sql)``, applied in order and skipped when already
present. ``kind`` is ``table``, ``index`` or ``trigger`` (``sql`` creates it
with ``IF NOT EXISTS``), ``column`` (``name`` is ``table.column``, ``sql``
adds it with ``ALTER TABLE ... ADD COLUMN``) or ``backfill`` (``name`` is
``table.ref_number``, ``sql`` is the counter name; rows without a number get
the next numbers from that counter in ``(created_at, id)`` order).

Rules: existing rows keep their ids and bytes (a backfill writes only its new
column and never renumbers a row); the whole missing step set runs in one
``BEGIN IMMEDIATE`` transaction that re-checks under the lock and either
commits completely or rolls back completely; a store that is already current
is only read.
"""
from __future__ import annotations

import sqlite3
from typing import Any, Iterable

from lens.stores.ref_counters import allocate_ref_number

Step = tuple[str, str, str]


def _columns(conn: Any, table: str) -> set[str]:
    return {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _backfill_done(conn: Any, table: str) -> bool:
    if "ref_number" not in _columns(conn, table):
        return False
    return conn.execute(f"SELECT 1 FROM {table} WHERE ref_number IS NULL LIMIT 1").fetchone() is None


def backfill_refs(conn: Any, table: str, counter: str) -> None:
    """Number rows that have no ``ref_number`` yet, in ``(created_at, id)`` order."""
    rows = conn.execute(
        f"SELECT id FROM {table} WHERE ref_number IS NULL ORDER BY created_at, id"
    ).fetchall()
    for (row_id,) in rows:
        conn.execute(
            f"UPDATE {table} SET ref_number = ? WHERE id = ?",
            (allocate_ref_number(conn, counter), row_id),
        )


def _present(conn: Any, steps: Iterable[Step]) -> set[tuple[str, str]]:
    steps = tuple(steps)
    present = {
        (str(row[0]), str(row[1]))
        for row in conn.execute(
            "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')"
        ).fetchall()
    }
    tables = {name.split(".", 1)[0] for kind, name, _sql in steps if kind == "column"}
    for table in sorted(tables):
        for column in _columns(conn, table):
            present.add(("column", f"{table}.{column}"))
    for kind, name, _sql in steps:
        if kind == "backfill" and _backfill_done(conn, name.split(".", 1)[0]):
            present.add((kind, name))
    return present


def schema_is_current(conn: Any, steps: Iterable[Step]) -> bool:
    steps = tuple(steps)
    present = _present(conn, steps)
    return all((kind, name) in present for kind, name, _sql in steps)


def _apply_missing(conn: Any, steps: tuple[Step, ...]) -> None:
    present = _present(conn, steps)
    for kind, name, sql in steps:
        if (kind, name) in present:
            continue
        if kind == "backfill":
            backfill_refs(conn, name.split(".", 1)[0], sql)
            continue
        if kind != "column":
            conn.execute(sql)
            continue
        column = name.split(".", 1)[1]
        try:
            conn.execute(sql)
        except sqlite3.OperationalError as exc:
            # The one benign race: another connection added it first.
            if str(exc).strip().lower() != f"duplicate column name: {column}":
                raise


def apply_missing_in_transaction(conn: Any, steps: Iterable[Step]) -> None:
    """Apply every missing step inside a transaction the caller already holds."""
    _apply_missing(conn, tuple(steps))


def ensure_steps(conn: Any, steps: Iterable[Step]) -> None:
    """Apply every missing step in one transaction; a no-op read when current."""
    steps = tuple(steps)
    if schema_is_current(conn, steps):
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        _apply_missing(conn, steps)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
