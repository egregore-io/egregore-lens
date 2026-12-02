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
            updated_at REAL NOT NULL
        )
        """,
    ),
    (
        "index",
        "idx_file_comment_anchors_path",
        "CREATE INDEX IF NOT EXISTS idx_file_comment_anchors_path ON file_comment_anchors (path)",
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
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent', 'human')),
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
)


def ensure_file_comments_schema(conn: Any) -> None:
    """Additively create the file-reader comment tables; idempotent, race-safe."""
    ensure_steps(conn, FILE_COMMENT_OBJECTS)
