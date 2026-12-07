"""File-reader comment tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA beside the comment threads (never drop, rebuild
or reset them). A ``file`` comment thread's subject is its placement as
captured; these tables hold what changes after it:

- ``file_comment_anchors``: one row per ``file`` thread, where it is NOW
  (``start_line``/``end_line``) and whether its anchor text is still there
  (``placed``), was found rewritten (``edited``) or is gone (``drifted``).
  ``change_id`` names the change-log entry that last edited or drifted it.
- ``file_comment_baselines``: the last observed text of each commented file,
  REPLACED on every observed change. It is only the "before" of the next
  diff; no earlier version is kept.
- ``file_change_log``: one entry per observed change of a commented file:
  when (the file's modification time when known), the short diff of the
  affected lines, line counts, and the comments it moved. ``author`` is
  stored only when actually known, never guessed.
- ``comment_file_owner_envelopes``: exact standalone-owner delivery text
  frozen with each admitted recipient, independent of later anchor moves.

Not part of the C39 comment-table set (``comment_threads_v2_migration``
recognises only its own tables). Additive migrations, one transaction, a
read-only no-op when current (``lens.stores.additive_schema``).
"""
from __future__ import annotations

from typing import Any

from lens.stores.additive_schema import ensure_steps

FILE_COMMENT_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "file_comment_anchors",
        """
        CREATE TABLE IF NOT EXISTS file_comment_anchors (
            thread_id TEXT PRIMARY KEY,
            path TEXT NOT NULL,
            start_line INTEGER NOT NULL CHECK (start_line >= 1),
            end_line INTEGER NOT NULL CHECK (end_line >= start_line),
            state TEXT NOT NULL CHECK (state IN ('placed', 'edited', 'drifted')),
            change_id TEXT,
            updated_at REAL NOT NULL,
            drift_line INTEGER
        )
        """,
    ),
    (
        "index",
        "idx_file_comment_anchors_path",
        "CREATE INDEX IF NOT EXISTS idx_file_comment_anchors_path ON file_comment_anchors (path)",
    ),
    (
        "column",
        "file_comment_anchors.drift_line",
        "ALTER TABLE file_comment_anchors ADD COLUMN drift_line INTEGER",
    ),
    (
        "table",
        "file_comment_baselines",
        """
        CREATE TABLE IF NOT EXISTS file_comment_baselines (
            path TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            content TEXT NOT NULL,
            size INTEGER NOT NULL CHECK (size >= 0),
            mtime_ns INTEGER,
            observed_at REAL NOT NULL
        )
        """,
    ),
    (
        "table",
        "file_change_log",
        """
        CREATE TABLE IF NOT EXISTS file_change_log (
            id TEXT PRIMARY KEY,
            ref_number INTEGER NOT NULL UNIQUE,
            path TEXT NOT NULL,
            changed_at REAL NOT NULL,
            recorded_at REAL NOT NULL,
            author TEXT,
            before_hash TEXT NOT NULL,
            after_hash TEXT NOT NULL,
            added INTEGER NOT NULL CHECK (added >= 0),
            removed INTEGER NOT NULL CHECK (removed >= 0),
            diff TEXT NOT NULL,
            truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
            moved_json TEXT NOT NULL DEFAULT '[]'
        )
        """,
    ),
    (
        "index",
        "idx_file_change_log_path",
        "CREATE INDEX IF NOT EXISTS idx_file_change_log_path ON file_change_log (path, ref_number)",
    ),
    (
        "table",
        "file_owners",
        """
        CREATE TABLE IF NOT EXISTS file_owners (
            path TEXT PRIMARY KEY,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent', 'human', 'none')),
            owner_id TEXT NOT NULL,
            owner_label TEXT NOT NULL,
            project_id TEXT,
            recipient_kind TEXT,
            recipient_source TEXT,
            recipient_target_id TEXT,
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "table",
        "comment_delivery_batches",
        """
        CREATE TABLE IF NOT EXISTS comment_delivery_batches (
            id TEXT PRIMARY KEY,
            path TEXT NOT NULL,
            idempotency_key TEXT NOT NULL UNIQUE,
            project_id TEXT NOT NULL,
            recipient_kind TEXT NOT NULL,
            recipient_source TEXT NOT NULL,
            recipient_target_id TEXT NOT NULL,
            recipient_label TEXT NOT NULL,
            message_body TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'accepted_by_bus', 'failed', 'unknown')),
            provider_id TEXT,
            message_id TEXT,
            detail TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "table",
        "comment_delivery_batch_members",
        """
        CREATE TABLE IF NOT EXISTS comment_delivery_batch_members (
            batch_id TEXT NOT NULL REFERENCES comment_delivery_batches(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
            entry_recipient_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            PRIMARY KEY (batch_id, ordinal),
            UNIQUE (batch_id, entry_recipient_id)
        )
        """,
    ),
    (
        "index",
        "idx_comment_delivery_batch_members_snapshot",
        "CREATE INDEX IF NOT EXISTS idx_comment_delivery_batch_members_snapshot "
        "ON comment_delivery_batch_members (entry_recipient_id)",
    ),
    (
        "index",
        "idx_comment_delivery_batches_path",
        "CREATE INDEX IF NOT EXISTS idx_comment_delivery_batches_path "
        "ON comment_delivery_batches (path, state)",
    ),
    (
        "table",
        "comment_dispatch_claims",
        """
        CREATE TABLE IF NOT EXISTS comment_dispatch_claims (
            entry_recipient_id TEXT PRIMARY KEY,
            dispatch_key TEXT NOT NULL,
            batch_id TEXT REFERENCES comment_delivery_batches(id) ON DELETE CASCADE,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "table",
        "comment_file_owner_envelopes",
        """
        CREATE TABLE IF NOT EXISTS comment_file_owner_envelopes (
            entry_recipient_id TEXT NOT NULL PRIMARY KEY,
            message_body TEXT NOT NULL CHECK (typeof(message_body) = 'text' AND length(message_body) > 0)
        )
        """,
    ),
    (
        "trigger",
        "trg_comment_file_owner_envelopes_frozen",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_file_owner_envelopes_frozen
        BEFORE UPDATE ON comment_file_owner_envelopes
        BEGIN
            SELECT RAISE(ABORT, 'a file owner delivery envelope is frozen');
        END
        """,
    ),
    (
        "table",
        "comment_superseded_snapshots",
        """
        CREATE TABLE IF NOT EXISTS comment_superseded_snapshots (
            entry_recipient_id TEXT NOT NULL PRIMARY KEY,
            entry_id TEXT NOT NULL,
            dispatch_key TEXT NOT NULL,
            superseded_at REAL NOT NULL
        )
        """,
    ),
    (
        "index",
        "idx_comment_superseded_snapshots_entry",
        "CREATE INDEX IF NOT EXISTS idx_comment_superseded_snapshots_entry "
        "ON comment_superseded_snapshots (entry_id)",
    ),
)


def ensure_file_comments_schema(conn: Any) -> None:
    """Additively create the file-reader comment tables; idempotent, race-safe."""
    ensure_steps(conn, FILE_COMMENT_OBJECTS)
