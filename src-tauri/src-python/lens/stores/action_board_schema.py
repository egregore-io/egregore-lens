"""Action Board product tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA. The tables and columns created here hold user
data (tracks, the task's track, the display-alias numbers). They live in the same SQLite file as
``projects`` and ``action_items`` so that every write which spans them is one
transaction, but they are not a cache projection: nothing can rebuild them.
Never drop, rebuild, reset or move them, and never treat the file as
disposable.

Migration rules:

- Additive only: ``CREATE TABLE``/``CREATE INDEX IF NOT EXISTS`` and nullable
  ``ALTER TABLE ... ADD COLUMN``. Existing rows keep their ids and bytes. The
  one data step numbers rows that have no display alias yet; it writes only
  that new column and never renumbers a row.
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

from typing import Any

from lens.stores.additive_schema import ensure_steps
from lens.stores.ref_counters import REF_COUNTERS_STEP

# Steps for ``lens.stores.additive_schema.ensure_steps``, applied in order.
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
    # Display aliases: task ``T-<n>`` and track ``TR-<n>`` take ``n`` from a
    # dedicated counter (see ``lens.stores.ref_counters``). Rows stored before
    # the column existed are numbered once, in ``(created_at, id)`` order.
    REF_COUNTERS_STEP,
    ("column", "action_items.ref_number", "ALTER TABLE action_items ADD COLUMN ref_number INTEGER"),
    (
        "index",
        "idx_action_items_ref_number",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_items_ref_number
        ON action_items (ref_number)
        """,
    ),
    ("column", "action_tracks.ref_number", "ALTER TABLE action_tracks ADD COLUMN ref_number INTEGER"),
    (
        "index",
        "idx_action_tracks_ref_number",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_tracks_ref_number
        ON action_tracks (ref_number)
        """,
    ),
    ("backfill", "action_items.ref_number", "task"),
    ("backfill", "action_tracks.ref_number", "track"),
)


def ensure_action_board_schema(conn: Any) -> None:
    """Additively create the Action Board product tables; idempotent, race-safe.

    Requires ``action_items`` to exist already. When anything is missing the
    work runs inside ``BEGIN IMMEDIATE`` and re-checks under that lock. Any
    error rolls the whole step set back and propagates.
    """
    ensure_steps(conn, _ACTION_BOARD_OBJECTS)
