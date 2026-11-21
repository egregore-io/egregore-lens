"""Action Board product tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA. The tables and columns created here hold user
data (tracks, the task's track). They live in the same SQLite file as
``projects`` and ``action_items`` so that every write which spans them is one
transaction, but they are not a cache projection: nothing can rebuild them.
Never drop, rebuild, reset or move them, and never treat the file as
disposable.

Migration rules:

- Additive only: ``CREATE TABLE``/``CREATE INDEX IF NOT EXISTS`` and nullable
  ``ALTER TABLE ... ADD COLUMN``. Existing rows keep their ids and bytes; no
  backfill, no rewrite.
- Transactional: the whole step set runs inside one ``BEGIN IMMEDIATE`` (the
  store's write lock) and either commits completely or rolls back
  completely, leaving the previous schema readable.
- Idempotent: the store migrates on every connection. When everything is
  present the check is read-only and nothing is written.
- Foreign keys are not enforced by this store's connector. Membership
  (track -> project, task -> track) is validated in code inside each write
  transaction, not by FK declarations.

Kept in its own module so the tables can be relocated to another store
without touching the cache code that opens the connection.
"""

from __future__ import annotations

import sqlite3
from typing import Any

# (kind, name, sql), applied in order; each is skipped when already present.
# kind is "table", "index" or "column"; a column's name is "table.column".
_ACTION_BOARD_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "action_tracks",
        """
        CREATE TABLE IF NOT EXISTS action_tracks (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            name TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'active'
                CHECK (state IN ('active', 'archived')),
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "index",
        "idx_action_tracks_project_position",
        """
        CREATE INDEX IF NOT EXISTS idx_action_tracks_project_position
        ON action_tracks (project_id, position)
        """,
    ),
    # The task's optional track. Mirrors ``trackId`` in ``item_json``; NULL on
    # every row written before it existed (those rows are never rewritten).
    (
        "column",
        "action_items.track_id",
        "ALTER TABLE action_items ADD COLUMN track_id TEXT",
    ),
    (
        "index",
        "idx_action_items_track",
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_track
        ON action_items (track_id)
        """,
    ),
)


def _present(conn: Any) -> set[tuple[str, str]]:
    present = {
        (str(row[0]), str(row[1]))
        for row in conn.execute(
            "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')"
        ).fetchall()
    }
    tables = {name.split(".", 1)[0] for kind, name, _sql in _ACTION_BOARD_OBJECTS if kind == "column"}
    for table in sorted(tables):
        for row in conn.execute(f"PRAGMA table_info({table})").fetchall():
            present.add(("column", f"{table}.{row[1]}"))
    return present


def _schema_is_current(conn: Any) -> bool:
    present = _present(conn)
    return all((kind, name) in present for kind, name, _sql in _ACTION_BOARD_OBJECTS)


def _apply_missing(conn: Any) -> None:
    present = _present(conn)
    for kind, name, sql in _ACTION_BOARD_OBJECTS:
        if (kind, name) in present:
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


def ensure_action_board_schema(conn: Any) -> None:
    """Additively create the Action Board product tables; idempotent, race-safe.

    Requires ``action_items`` to exist already. When anything is missing the
    work runs inside ``BEGIN IMMEDIATE`` and re-checks under that lock. Any
    error rolls the whole step set back and propagates.
    """
    if _schema_is_current(conn):
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        _apply_missing(conn)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
