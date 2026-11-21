"""Action Board product tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA. The tables and columns created here hold user
data (tracks, the task's track, task comment threads, their entries and
delivery receipts). They live in the same SQLite file as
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
# kind is "table", "index", "trigger" or "column"; a column's name is
# "table.column".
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
    # Local comment threads on a task. ``number`` is the per-task ordinal.
    (
        "table",
        "action_item_threads",
        """
        CREATE TABLE IF NOT EXISTS action_item_threads (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            title TEXT,
            state TEXT NOT NULL DEFAULT 'open'
                CHECK (state IN ('open', 'closed')),
            created_at REAL NOT NULL,
            closed_at REAL,
            CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
            UNIQUE (task_id, number)
        )
        """,
    ),
    # Append-only entries. Body and authorship are immutable. ``source`` is
    # the authorship provenance: local_user entries are always user-authored;
    # relay entries carry the provider message that delivered them.
    (
        "table",
        "action_item_thread_entries",
        """
        CREATE TABLE IF NOT EXISTS action_item_thread_entries (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            kind TEXT NOT NULL
                CHECK (kind IN ('note', 'ask', 'reply', 'system')),
            author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent')),
            author_id TEXT NOT NULL,
            author_label TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('local_user', 'relay')),
            relay_provider_id TEXT,
            relay_message_id TEXT,
            body TEXT NOT NULL,
            created_at REAL NOT NULL,
            CHECK (source = 'relay' OR author_type = 'user'),
            CHECK (source <> 'relay'
                OR (relay_provider_id IS NOT NULL AND relay_message_id IS NOT NULL)),
            CHECK (source <> 'local_user'
                OR (relay_provider_id IS NULL AND relay_message_id IS NULL)),
            UNIQUE (thread_id, number)
        )
        """,
    ),
    (
        "index",
        "idx_action_item_thread_entries_relay",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_item_thread_entries_relay
        ON action_item_thread_entries (relay_provider_id, relay_message_id)
        WHERE relay_message_id IS NOT NULL
        """,
    ),
    (
        "trigger",
        "trg_action_item_thread_entries_append_only",
        """
        CREATE TRIGGER IF NOT EXISTS trg_action_item_thread_entries_append_only
        BEFORE UPDATE ON action_item_thread_entries
        BEGIN
            SELECT RAISE(ABORT, 'action item thread entries are append-only');
        END
        """,
    ),
    # Delivery evidence for an entry: separate, append-only records; the
    # latest one (highest per-entry ``number``) is the entry's delivery.
    (
        "table",
        "action_item_thread_receipts",
        """
        CREATE TABLE IF NOT EXISTS action_item_thread_receipts (
            id TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            state TEXT NOT NULL
                CHECK (state IN ('not_sent', 'accepted_by_bus', 'failed', 'unknown')),
            target_json TEXT NOT NULL DEFAULT '{}',
            provider_id TEXT,
            message_id TEXT,
            detail TEXT NOT NULL DEFAULT '',
            recorded_at REAL NOT NULL,
            CHECK (state <> 'accepted_by_bus'
                OR (provider_id IS NOT NULL AND message_id IS NOT NULL)),
            CHECK (state <> 'not_sent' OR message_id IS NULL),
            UNIQUE (entry_id, number)
        )
        """,
    ),
    (
        "index",
        "idx_action_item_thread_receipts_message",
        """
        CREATE INDEX IF NOT EXISTS idx_action_item_thread_receipts_message
        ON action_item_thread_receipts (provider_id, message_id)
        WHERE message_id IS NOT NULL
        """,
    ),
    (
        "trigger",
        "trg_action_item_thread_receipts_append_only",
        """
        CREATE TRIGGER IF NOT EXISTS trg_action_item_thread_receipts_append_only
        BEFORE UPDATE ON action_item_thread_receipts
        BEGIN
            SELECT RAISE(ABORT, 'action item thread receipts are append-only');
        END
        """,
    ),
)


def _present(conn: Any) -> set[tuple[str, str]]:
    present = {
        (str(row[0]), str(row[1]))
        for row in conn.execute(
            "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')"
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
