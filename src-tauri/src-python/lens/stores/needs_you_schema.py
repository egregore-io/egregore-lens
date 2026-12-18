"""Needs-you attention items & rate-limit tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA (T-1638). Holds open and resolved attention items
raised by agents or background jobs (``conversation``, ``action``, and
non-decision-row ``decision`` requests), plus a sliding-window rate-limit log.
Open ``action_decisions`` rows are projected live by ``lens.domains.projects.needs_you``
and are never duplicated here.

Migration rules match ``lens.stores.additive_schema``:
- Additive only (``CREATE TABLE/INDEX IF NOT EXISTS``).
- Transactional (one ``BEGIN IMMEDIATE`` transaction).
- Idempotent (read-only no-op once every object exists).
"""
from __future__ import annotations

from typing import Any

from lens.stores.additive_schema import ensure_steps

_NEEDS_YOU_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "needs_you_items",
        """
        CREATE TABLE IF NOT EXISTS needs_you_items (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL CHECK (type IN ('decision', 'conversation', 'action')),
            status TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'resolved', 'dismissed')),
            project_id TEXT,
            agent_id TEXT NOT NULL,
            agent_name TEXT NOT NULL DEFAULT '',
            reason TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT '',
            link TEXT NOT NULL DEFAULT '',
            dedupe_key TEXT NOT NULL,
            version_key TEXT NOT NULL DEFAULT '',
            action_kind TEXT NOT NULL DEFAULT ''
                CHECK (action_kind IN ('', 'command', 'sign_in', 'general')),
            command TEXT,
            cwd TEXT,
            sign_in_url TEXT,
            session_id TEXT,
            message_id TEXT,
            gateway_url TEXT,
            ask_user_json TEXT,
            metadata_json TEXT NOT NULL DEFAULT '{}',
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
            request_count INTEGER NOT NULL DEFAULT 1 CHECK (request_count >= 1),
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            last_notified_at REAL,
            resolved_at REAL,
            resolved_by TEXT,
            resolution_reason TEXT NOT NULL DEFAULT ''
        )
        """,
    ),
    (
        "index",
        "idx_needs_you_open_dedupe",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_needs_you_open_dedupe
        ON needs_you_items (dedupe_key)
        WHERE status = 'open'
        """,
    ),
    (
        "index",
        "idx_needs_you_status_created",
        """
        CREATE INDEX IF NOT EXISTS idx_needs_you_status_created
        ON needs_you_items (status, created_at, id)
        """,
    ),
    (
        "index",
        "idx_needs_you_agent_status",
        """
        CREATE INDEX IF NOT EXISTS idx_needs_you_agent_status
        ON needs_you_items (agent_id, status, type, created_at)
        """,
    ),
    (
        "index",
        "idx_needs_you_session_status",
        """
        CREATE INDEX IF NOT EXISTS idx_needs_you_session_status
        ON needs_you_items (session_id, status, type, created_at)
        WHERE session_id IS NOT NULL
        """,
    ),
    (
        "table",
        "needs_you_rate_events",
        """
        CREATE TABLE IF NOT EXISTS needs_you_rate_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent_id TEXT NOT NULL,
            dedupe_key TEXT NOT NULL,
            is_new INTEGER NOT NULL DEFAULT 1 CHECK (is_new IN (0, 1)),
            created_at REAL NOT NULL
        )
        """,
    ),
    (
        "index",
        "idx_needs_you_rate_agent_time",
        """
        CREATE INDEX IF NOT EXISTS idx_needs_you_rate_agent_time
        ON needs_you_rate_events (agent_id, created_at)
        """,
    ),
    (
        "column",
        "needs_you_items.gateway_url",
        "ALTER TABLE needs_you_items ADD COLUMN gateway_url TEXT",
    ),
    (
        "column",
        "needs_you_items.ask_user_json",
        "ALTER TABLE needs_you_items ADD COLUMN ask_user_json TEXT",
    ),
    (
        "table",
        "needs_you_push_subscriptions",
        """
        CREATE TABLE IF NOT EXISTS needs_you_push_subscriptions (
            endpoint_hash TEXT PRIMARY KEY,
            endpoint TEXT NOT NULL UNIQUE,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            last_success_at REAL,
            last_error TEXT NOT NULL DEFAULT ''
        )
        """,
    ),
    (
        "table",
        "needs_you_push_deliveries",
        """
        CREATE TABLE IF NOT EXISTS needs_you_push_deliveries (
            endpoint_hash TEXT NOT NULL,
            dedupe_token TEXT NOT NULL,
            item_id TEXT NOT NULL,
            sent_at REAL NOT NULL,
            PRIMARY KEY (endpoint_hash, dedupe_token)
        )
        """,
    ),
    (
        "index",
        "idx_needs_you_push_deliveries_sent",
        """
        CREATE INDEX IF NOT EXISTS idx_needs_you_push_deliveries_sent
        ON needs_you_push_deliveries (sent_at)
        """,
    ),
)


def ensure_needs_you_schema(conn: Any) -> None:
    """Additively create the Needs-you tables; idempotent, race-safe."""
    ensure_steps(conn, _NEEDS_YOU_OBJECTS)
