"""Action Board product tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA. The tables and columns created here hold user
data (tracks, the task's track, the display-alias numbers, decisions and
their answer history). They live in the same SQLite file as
``projects`` and ``action_items`` so that every write which spans them is one
transaction, but they are not a cache projection: nothing can rebuild them.
Never drop, rebuild, reset or move them, and never treat the file as
disposable.

Migration rules:

- Additive only: ``CREATE TABLE``/``CREATE INDEX``/``CREATE TRIGGER IF NOT
  EXISTS`` and nullable ``ALTER TABLE ... ADD COLUMN``. Existing rows keep their ids and bytes. The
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
    # When the task last changed column (its "time in status"). Mirrors
    # ``statusChangedAt`` in ``item_json``; NULL on rows written before it
    # existed, which read it from their best stored time until their next
    # write stores it (``action_items._normalize_action_item_dict``).
    (
        "column",
        "action_items.status_changed_at",
        "ALTER TABLE action_items ADD COLUMN status_changed_at REAL",
    ),
)

# Decisions (contract C43): a question with frozen options and an
# append-only answer history, in their own tables (never action items).
# ``ref_number`` is the ``D-<n>`` alias from the dedicated ``decision``
# counter, allocated in the insert's transaction; no row predates it, so it
# is NOT NULL and there is no backfill. ``origin`` and ``source`` list the
# reserved names ``import`` and ``agent_door``; only ``local_user`` is
# written by any code in this tree. Project and track membership is checked
# in code inside the write transaction (no FK). These steps run after the
# shared counter table and never name a comment object.
_DECISION_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "action_decisions",
        """
        CREATE TABLE IF NOT EXISTS action_decisions (
            id TEXT PRIMARY KEY,
            ref_number INTEGER NOT NULL CHECK (ref_number >= 1),
            project_id TEXT,
            track_id TEXT,
            title TEXT NOT NULL,
            context TEXT NOT NULL DEFAULT '',
            area TEXT NOT NULL DEFAULT '',
            options_json TEXT NOT NULL DEFAULT '[]',
            recommended_key TEXT,
            recommendation TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL CHECK (state IN ('open', 'decided', 'withdrawn')),
            origin TEXT NOT NULL CHECK (origin IN ('local_user', 'import', 'agent_door')),
            origin_ref TEXT,
            asked_by_json TEXT NOT NULL,
            current_answer_id TEXT,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            decided_at REAL,
            CHECK (track_id IS NULL OR project_id IS NOT NULL),
            CHECK ((state = 'decided') = (current_answer_id IS NOT NULL)),
            CHECK ((state = 'decided') = (decided_at IS NOT NULL))
        )
        """,
    ),
    (
        "index",
        "idx_action_decisions_ref_number",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_decisions_ref_number
        ON action_decisions (ref_number)
        """,
    ),
    (
        "index",
        "idx_action_decisions_origin_ref",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_decisions_origin_ref
        ON action_decisions (origin_ref) WHERE origin_ref IS NOT NULL
        """,
    ),
    (
        "index",
        "idx_action_decisions_project",
        """
        CREATE INDEX IF NOT EXISTS idx_action_decisions_project
        ON action_decisions (project_id, ref_number)
        """,
    ),
    (
        "index",
        "idx_action_decisions_state",
        """
        CREATE INDEX IF NOT EXISTS idx_action_decisions_state
        ON action_decisions (state, ref_number)
        """,
    ),
    (
        "index",
        "idx_action_decisions_track",
        """
        CREATE INDEX IF NOT EXISTS idx_action_decisions_track
        ON action_decisions (track_id)
        """,
    ),
    # One row per answer, reopen or withdrawal. ``option_label`` is a copy of
    # the option's label at answer time. ``decision_revision`` is the revision
    # the decision reached with this row.
    (
        "table",
        "action_decision_events",
        """
        CREATE TABLE IF NOT EXISTS action_decision_events (
            id TEXT PRIMARY KEY,
            decision_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            action TEXT NOT NULL
                CHECK (action IN ('approve', 'change', 'reopen', 'withdraw', 'imported')),
            option_key TEXT,
            option_label TEXT,
            text TEXT,
            note TEXT NOT NULL DEFAULT '',
            by_json TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('local_user', 'import', 'agent_door')),
            decision_revision INTEGER NOT NULL CHECK (decision_revision >= 1),
            created_at REAL NOT NULL,
            CHECK ((option_key IS NULL) = (option_label IS NULL)),
            CHECK (action <> 'approve' OR (option_key IS NOT NULL AND text IS NULL)),
            CHECK (action <> 'change' OR ((option_key IS NULL) <> (text IS NULL))),
            CHECK (action NOT IN ('reopen', 'withdraw') OR (option_key IS NULL AND text IS NULL)),
            CHECK (action <> 'imported' OR text IS NOT NULL)
        )
        """,
    ),
    (
        "index",
        "idx_action_decision_events_number",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_decision_events_number
        ON action_decision_events (decision_id, number)
        """,
    ),
    # Append-only history: no row is ever changed or removed.
    (
        "trigger",
        "trg_action_decision_events_no_update",
        """
        CREATE TRIGGER IF NOT EXISTS trg_action_decision_events_no_update
        BEFORE UPDATE ON action_decision_events
        BEGIN
            SELECT RAISE(ABORT, 'action decision history is append-only');
        END
        """,
    ),
    (
        "trigger",
        "trg_action_decision_events_no_delete",
        """
        CREATE TRIGGER IF NOT EXISTS trg_action_decision_events_no_delete
        BEFORE DELETE ON action_decision_events
        BEGIN
            SELECT RAISE(ABORT, 'action decision history is append-only');
        END
        """,
    ),
    (
        "table",
        "action_decision_outcomes",
        """CREATE TABLE IF NOT EXISTS action_decision_outcomes (
            id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, answer_id TEXT NOT NULL UNIQUE,
            recipient_json TEXT NOT NULL, body TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending','accepted_by_bus','failed','unknown')),
            provider_id TEXT, message_id TEXT, detail TEXT NOT NULL DEFAULT '')""",
    ),
    (
        "column",
        "action_decision_outcomes.link_row_id",
        "ALTER TABLE action_decision_outcomes ADD COLUMN link_row_id TEXT",
    ),
    (
        "column",
        "action_decision_outcomes.asking_identity_json",
        "ALTER TABLE action_decision_outcomes ADD COLUMN asking_identity_json TEXT",
    ),
    (
        "column",
        "action_decisions.asker_json",
        "ALTER TABLE action_decisions ADD COLUMN asker_json TEXT",
    ),
    (
        "column",
        "action_decisions.linked_ticket_id",
        "ALTER TABLE action_decisions ADD COLUMN linked_ticket_id TEXT",
    ),
    (
        "column",
        "action_decisions.last_seq",
        "ALTER TABLE action_decisions ADD COLUMN last_seq INTEGER",
    ),
)

# User-defined columns (C37 "Columns"): project data keyed by
# ``(project_scope, id)``, where ``project_scope`` is a project id or ``""``
# for tickets with no project. A scope with no rows reads the seven built-in
# columns; its first column write stores them (never a backfill here). Each
# stored scope has one fallback column (kind ``not_started``) in
# ``action_column_scopes``. Membership is checked in code inside each write.
_COLUMN_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "action_columns",
        """
        CREATE TABLE IF NOT EXISTS action_columns (
            project_scope TEXT NOT NULL,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN (
                'not_started', 'active', 'waiting', 'review', 'done', 'dropped'
            )),
            colour TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            PRIMARY KEY (project_scope, id)
        )
        """,
    ),
    (
        "table",
        "action_column_scopes",
        """
        CREATE TABLE IF NOT EXISTS action_column_scopes (
            project_scope TEXT PRIMARY KEY,
            fallback_id TEXT NOT NULL,
            updated_at REAL NOT NULL
        )
        """,
    ),
    # "Count in metrics" per column: NULL (every row stored before the flag)
    # and 1 are counted, 0 is not. Its tickets stay on the board either way.
    (
        "column",
        "action_columns.counts_in_metrics",
        "ALTER TABLE action_columns ADD COLUMN counts_in_metrics INTEGER",
    ),
)

# Ticket updates: append-only progress log per action item, apart from
# Discussion. ``bus_message_id`` has a partial unique index for idempotent
# Nexus bus ingestion.
_UPDATE_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "action_item_updates",
        """
        CREATE TABLE IF NOT EXISTS action_item_updates (
            id TEXT PRIMARY KEY,
            item_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN (
                'started', 'sent_to_review', 'held', 'passed', 'shipped',
                'blocked', 'note', 'status_change', 'assignee_change'
            )),
            body TEXT NOT NULL,
            findings_json TEXT,
            author TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('ui', 'cli', 'bus', 'auto')),
            auto INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1)),
            created_at REAL NOT NULL,
            bus_message_id TEXT
        )
        """,
    ),
    (
        "index",
        "idx_action_item_updates_item_created",
        """
        CREATE INDEX IF NOT EXISTS idx_action_item_updates_item_created
        ON action_item_updates (item_id, created_at DESC)
        """,
    ),
    (
        "index",
        "idx_action_item_updates_bus_message_id",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_item_updates_bus_message_id
        ON action_item_updates (bus_message_id) WHERE bus_message_id IS NOT NULL
        """,
    ),
)

_ASSOCIATION_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "action_item_documents",
        """
        CREATE TABLE IF NOT EXISTS action_item_documents (
            id TEXT PRIMARY KEY,
            item_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('file', 'url')),
            target TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            created_by TEXT NOT NULL DEFAULT ''
        )
        """,
    ),
    (
        "index",
        "idx_action_item_documents_item_target",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_item_documents_item_target
        ON action_item_documents (item_id, target)
        """,
    ),
    (
        "index",
        "idx_action_item_documents_item",
        """
        CREATE INDEX IF NOT EXISTS idx_action_item_documents_item
        ON action_item_documents (item_id, created_at)
        """,
    ),
    (
        "table",
        "action_item_links",
        """
        CREATE TABLE IF NOT EXISTS action_item_links (
            id TEXT PRIMARY KEY,
            source_item_id TEXT NOT NULL,
            target_item_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('relates_to', 'blocks', 'duplicates', 'causes')),
            created_at REAL NOT NULL,
            created_by TEXT NOT NULL DEFAULT '',
            CHECK (source_item_id <> target_item_id)
        )
        """,
    ),
    (
        "index",
        "idx_action_item_links_source",
        """
        CREATE INDEX IF NOT EXISTS idx_action_item_links_source
        ON action_item_links (source_item_id)
        """,
    ),
    (
        "index",
        "idx_action_item_links_target",
        """
        CREATE INDEX IF NOT EXISTS idx_action_item_links_target
        ON action_item_links (target_item_id)
        """,
    ),
    (
        "index",
        "idx_action_item_links_pair",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_item_links_pair
        ON action_item_links (
            CASE WHEN source_item_id < target_item_id THEN source_item_id ELSE target_item_id END,
            CASE WHEN source_item_id < target_item_id THEN target_item_id ELSE source_item_id END
        )
        """,
    ),
)

_ARCHIVE_AND_DEDUPE_OBJECTS: tuple[tuple[str, str, str], ...] = (
    # (D-112a): non-destructive archive metadata on action_items (never delete).
    (
        "column",
        "action_items.archived_at",
        "ALTER TABLE action_items ADD COLUMN archived_at REAL",
    ),
    (
        "column",
        "action_items.archived_by",
        "ALTER TABLE action_items ADD COLUMN archived_by TEXT",
    ),
    (
        "column",
        "action_items.archive_reason",
        "ALTER TABLE action_items ADD COLUMN archive_reason TEXT",
    ),
    (
        "column",
        "action_items.canonical_item_id",
        "ALTER TABLE action_items ADD COLUMN canonical_item_id TEXT",
    ),
    (
        "index",
        "idx_action_items_archived",
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_archived
        ON action_items (archived_at)
        """,
    ),
    # (D-113a): duplicate sweep cluster proposals and decided-pair memory.
    (
        "table",
        "action_dedupe_sweep_decisions",
        """
        CREATE TABLE IF NOT EXISTS action_dedupe_sweep_decisions (
            cluster_hash TEXT PRIMARY KEY,
            project_id TEXT,
            decision_id TEXT,
            action_kind TEXT NOT NULL,
            canonical_item_id TEXT,
            duplicate_item_ids_json TEXT NOT NULL DEFAULT '[]',
            evidence_json TEXT NOT NULL DEFAULT '{}',
            resolution TEXT,
            decided_at REAL,
            executed_at REAL,
            ticket_hashes_json TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "index",
        "idx_action_dedupe_sweep_decision_id",
        """
        CREATE INDEX IF NOT EXISTS idx_action_dedupe_sweep_decision_id
        ON action_dedupe_sweep_decisions (decision_id) WHERE decision_id IS NOT NULL
        """,
    ),
)

_ACTION_BOARD_OBJECTS = (
    *_ACTION_BOARD_OBJECTS,
    *_COLUMN_OBJECTS,
    *_UPDATE_OBJECTS,
    *_ASSOCIATION_OBJECTS,
    # B3: the seq of the last lens.action-board/items event that changed the row.
    *(
        ("column", f"{table}.last_seq", f"ALTER TABLE {table} ADD COLUMN last_seq INTEGER")
        for table in (
            "action_items",
            "action_tracks",
            "action_columns",
            "action_item_documents",
            "action_item_links",
            "action_item_updates",
        )
    ),
    *_ARCHIVE_AND_DEDUPE_OBJECTS,
    ("trigger", "action_reserve_deleted_ticket", """
        CREATE TRIGGER IF NOT EXISTS action_reserve_deleted_ticket BEFORE INSERT ON action_items
        WHEN EXISTS (SELECT 1 FROM board_deleted_tickets WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT, 'Deleted ticket ID is reserved'); END
    """),
    # Decision steps stay last: they follow the shared counter table.
    *_DECISION_OBJECTS,
)


def ensure_action_board_schema(conn: Any) -> None:
    """Additively create the Action Board product tables; idempotent, race-safe.

    Requires ``action_items`` to exist already. When anything is missing the
    work runs inside ``BEGIN IMMEDIATE`` and re-checks under that lock. Any
    error rolls the whole step set back and propagates.
    """
    before = conn.execute("PRAGMA schema_version").fetchone()[0]
    ensure_steps(conn, _ACTION_BOARD_OBJECTS)
    if _ACTION_BOARD_OBJECTS:
        from lens.stores.board_schema import ensure_board_schema, _ensure_perf_indexes
        # A partial Board may already have the unified migration marker even
        # though the columns required by its indexes only just arrived.
        if conn.execute("PRAGMA schema_version").fetchone()[0] != before:
            _ensure_perf_indexes(conn)
        ensure_board_schema(conn)
