"""Comment thread tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA: comment threads, their append-only comments,
their explicit recipients, and the shapes for delivery (a frozen per-comment
recipient snapshot and append-only receipts). They live in the same SQLite
file as ``projects`` and ``action_items`` (one transaction can span them),
but they are not a cache projection: never drop, rebuild, reset or move them.

Migrations follow ``lens.stores.additive_schema`` (additive, one transaction,
a read-only no-op when current). Foreign keys are not enforced by this
store's connector; membership is checked in code inside each write.

``subject_kind`` has no CHECK on purpose: a new subject kind is a code
change (its validator), never a migration. Kept in its own module so the
tables can move to another store without touching the cache connector.
"""
from __future__ import annotations

from typing import Any

from lens.stores.additive_schema import ensure_steps
from lens.stores.ref_counters import REF_COUNTERS_STEP

_COMMENT_THREAD_OBJECTS: tuple[tuple[str, str, str], ...] = (
    REF_COUNTERS_STEP,
    # One thread about one subject. ``ref_number`` is the TH-<n> display
    # alias from the "thread" counter. ``subject_json`` is the validated,
    # versioned subject; ``subject_key`` its canonical lookup key.
    (
        "table",
        "comment_threads",
        """
        CREATE TABLE IF NOT EXISTS comment_threads (
            id TEXT PRIMARY KEY,
            ref_number INTEGER NOT NULL UNIQUE,
            subject_kind TEXT NOT NULL,
            subject_version INTEGER NOT NULL CHECK (subject_version >= 1),
            subject_key TEXT NOT NULL,
            subject_json TEXT NOT NULL,
            project_id TEXT,
            title TEXT,
            state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
            created_at REAL NOT NULL,
            closed_at REAL,
            CHECK ((state = 'closed') = (closed_at IS NOT NULL))
        )
        """,
    ),
    (
        "index",
        "idx_comment_threads_subject",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_threads_subject
        ON comment_threads (subject_kind, subject_key, ref_number)
        """,
    ),
    (
        "index",
        "idx_comment_threads_project",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_threads_project
        ON comment_threads (project_id, ref_number)
        """,
    ),
    # The thread's explicit recipient selection. Only change: a tombstone.
    (
        "table",
        "comment_thread_recipients",
        """
        CREATE TABLE IF NOT EXISTS comment_thread_recipients (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            added_at REAL NOT NULL,
            removed_at REAL
        )
        """,
    ),
    (
        "index",
        "uq_comment_thread_recipients_active",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_thread_recipients_active
        ON comment_thread_recipients (thread_id, project_id, kind, source, target_id)
        WHERE removed_at IS NULL
        """,
    ),
    (
        "index",
        "idx_comment_thread_recipients_thread",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_thread_recipients_thread
        ON comment_thread_recipients (thread_id, added_at)
        """,
    ),
    (
        "trigger",
        "trg_comment_thread_recipients_tombstone_only",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_thread_recipients_tombstone_only
        BEFORE UPDATE ON comment_thread_recipients
        WHEN OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL
            OR NEW.id IS NOT OLD.id OR NEW.thread_id IS NOT OLD.thread_id
            OR NEW.project_id IS NOT OLD.project_id OR NEW.kind IS NOT OLD.kind
            OR NEW.source IS NOT OLD.source OR NEW.target_id IS NOT OLD.target_id
            OR NEW.added_at IS NOT OLD.added_at
        BEGIN
            SELECT RAISE(ABORT, 'comment thread recipients change only by tombstone');
        END
        """,
    ),
    # Append-only comments. ``number`` is the ordinal in the thread
    # (TH-<n>#<number>). ``source`` is the authorship provenance.
    (
        "table",
        "comment_entries",
        """
        CREATE TABLE IF NOT EXISTS comment_entries (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            kind TEXT NOT NULL CHECK (kind IN ('note', 'ask', 'reply', 'system')),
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
        "uq_comment_entries_relay",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_entries_relay
        ON comment_entries (relay_provider_id, relay_message_id)
        WHERE relay_message_id IS NOT NULL
        """,
    ),
    (
        "trigger",
        "trg_comment_entries_append_only",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_entries_append_only
        BEFORE UPDATE ON comment_entries
        BEGIN
            SELECT RAISE(ABORT, 'comments are append-only');
        END
        """,
    ),
    # Frozen per-comment recipient snapshot, written once at send admission.
    (
        "table",
        "comment_entry_recipients",
        """
        CREATE TABLE IF NOT EXISTS comment_entry_recipients (
            id TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL,
            thread_recipient_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            agent_id TEXT,
            session_id TEXT,
            admitted_at REAL NOT NULL,
            UNIQUE (entry_id, project_id, kind, source, target_id)
        )
        """,
    ),
    (
        "trigger",
        "trg_comment_entry_recipients_frozen",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_entry_recipients_frozen
        BEFORE UPDATE ON comment_entry_recipients
        BEGIN
            SELECT RAISE(ABORT, 'a comment recipient snapshot is frozen');
        END
        """,
    ),
    # Delivery evidence per snapshot recipient; the highest number is latest.
    (
        "table",
        "comment_entry_receipts",
        """
        CREATE TABLE IF NOT EXISTS comment_entry_receipts (
            id TEXT PRIMARY KEY,
            entry_recipient_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            state TEXT NOT NULL
                CHECK (state IN ('not_sent', 'accepted_by_bus', 'failed', 'unknown')),
            provider_id TEXT,
            message_id TEXT,
            detail TEXT NOT NULL DEFAULT '',
            recorded_at REAL NOT NULL,
            CHECK (state <> 'accepted_by_bus'
                OR (provider_id IS NOT NULL AND message_id IS NOT NULL)),
            CHECK (state <> 'not_sent' OR message_id IS NULL),
            UNIQUE (entry_recipient_id, number)
        )
        """,
    ),
    (
        "index",
        "idx_comment_entry_receipts_message",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_entry_receipts_message
        ON comment_entry_receipts (provider_id, message_id)
        WHERE message_id IS NOT NULL
        """,
    ),
    (
        "trigger",
        "trg_comment_entry_receipts_append_only",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_entry_receipts_append_only
        BEFORE UPDATE ON comment_entry_receipts
        BEGIN
            SELECT RAISE(ABORT, 'comment receipts are append-only');
        END
        """,
    ),
)


def ensure_comment_threads_schema(conn: Any) -> None:
    """Additively create the comment thread tables; idempotent, race-safe."""
    ensure_steps(conn, _COMMENT_THREAD_OBJECTS)
