"""Unified Action Board revision 2 core schema and zero-loss local migration.

Additive, transactional (BEGIN IMMEDIATE), idempotent, NO SQLite FOREIGN KEY constraints
(per C37). Lives in ``ui-cache.sqlite3`` alongside legacy tables so every cutover and
dual-sync write commits atomically with zero data loss.

Primitives:
- ``board_items``: one core item inherited by ``ticket``, ``idea``, ``decision``
  (NO ``reviewer`` column — reviewer is projected from the active round's ``reviewed_by`` link).
- ``board_aliases``: project-scoped or standalone display refs (``T-<n>``, ``D-<n>``, base62).
- ``board_link_kinds`` + ``board_links``: one unified link model whose far end can be anything.
- ``board_events``: append-only history sharing the bus event ID & envelope.
- ``board_hook_intents``, ``board_pass_assignments``, ``board_reminder_state``: Action Board
  hook delivery ledger, once-per-round PASS auto-assignment ledger, and verified-idle reminder state.
- ``project_role_policies``: owned by Projects; read by Action Board hooks via the project link.
"""
from __future__ import annotations

import json
import math
import os
import threading
import time
from datetime import datetime, timezone
from typing import Any

_BOARD_SCHEMA_CACHE_LOCK = threading.Lock()
_BOARD_SCHEMA_READY: dict[tuple[int, int], int] = {}
_BOARD_SCHEMA_CACHE_MAX = 32


def _conn_file_key(conn: Any) -> tuple[int, int] | None:
    try:
        rows = conn.execute("PRAGMA database_list").fetchall()
    except Exception:
        return None
    for row in rows:
        if len(row) >= 3 and row[1] == "main":
            path = str(row[2] or "").strip()
            if not path or path == ":memory:":
                return None
            try:
                st = os.stat(path)
                return (int(st.st_dev), int(st.st_ino))
            except OSError:
                return None
    return None


def _ensure_perf_indexes(conn: Any) -> None:
    """Create missing read/delta performance indexes.

    Runs strictly AFTER all ``ALTER TABLE`` statements and checks table/column
    existence so standalone board-only test databases never fail.
    """
    candidates: tuple[tuple[str, str, tuple[str, ...]], ...] = (
        ("idx_board_items_last_seq", "board_items", ("last_seq",)),
        ("idx_board_links_kind_to_ref", "board_links", ("kind", "to_type", "to_ref")),
        ("idx_board_links_kind_created", "board_links", ("kind", "created_at")),
        ("idx_action_items_last_seq", "action_items", ("last_seq",)),
        ("idx_action_items_archived_updated", "action_items", ("archived_at", "updated_at", "created_at")),
        ("idx_action_item_updates_last_seq", "action_item_updates", ("last_seq",)),
        ("idx_action_item_updates_item_created", "action_item_updates", ("item_id", "created_at")),
        ("idx_action_item_updates_kind_item_created", "action_item_updates", ("kind", "item_id", "created_at")),
        ("idx_action_item_documents_last_seq", "action_item_documents", ("last_seq",)),
        ("idx_action_item_links_last_seq", "action_item_links", ("last_seq",)),
        ("idx_action_tracks_last_seq", "action_tracks", ("last_seq",)),
        ("idx_action_columns_last_seq", "action_columns", ("last_seq",)),
        ("idx_action_decisions_last_seq", "action_decisions", ("last_seq",)),
    )
    cols_by_table: dict[str, set[str]] = {}
    for idx_name, table, cols in candidates:
        if table not in cols_by_table:
            if not _table_exists(conn, table):
                cols_by_table[table] = set()
            else:
                cols_by_table[table] = {
                    str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})").fetchall()
                }
        existing = cols_by_table[table]
        if existing and all(c in existing for c in cols):
            if idx_name == "idx_action_items_archived_updated":
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_action_items_archived_updated "
                    "ON action_items (archived_at, updated_at DESC, created_at DESC)"
                )
            elif idx_name == "idx_action_item_updates_item_created":
                # Partial upgrades can reach this step before the owning index step.
                from lens.stores.action_board_schema import _UPDATE_OBJECTS
                conn.execute(next(sql for _, name, sql in _UPDATE_OBJECTS if name == idx_name))
            elif idx_name == "idx_action_item_updates_kind_item_created":
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_action_item_updates_kind_item_created "
                    "ON action_item_updates (kind, item_id, created_at DESC)"
                )
            else:
                col_sql = ", ".join(cols)
                conn.execute(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table} ({col_sql})")


def coerce_epoch_seconds(value: Any, default: float | None = None) -> float | None:
    """Coerce epoch numbers, numeric strings, or ISO-8601 timestamps to float epoch seconds.

    Never raises on malformed text; falls back to ``default``.
    """
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        v = float(value)
        return v if math.isfinite(v) else default
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return default
        try:
            v = float(s)
            return v if math.isfinite(v) else default
        except ValueError:
            pass
        try:
            iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return float(dt.timestamp())
        except ValueError:
            return default
    return default


def coerce_epoch_seconds_required(value: Any, fallback: float) -> float:
    res = coerce_epoch_seconds(value, default=None)
    return fallback if res is None else res

DEFAULT_LINK_KINDS: tuple[tuple[str, str, str, str | None, str], ...] = (
    # (kind, relationship_type, inverse, owner_plugin, target_types_json)
    ("parent_of", "hierarchy", "sub_task_of", None, '["item"]'),
    ("blocks", "dependency", "blocked_by", None, '["item"]'),
    ("relates_to", "association", "relates_to", None, '["item"]'),
    ("duplicates", "association", "duplicated_by", None, '["item"]'),
    ("causes", "association", "caused_by", None, '["item"]'),
    ("follow_up_of", "association", "has_follow_up", None, '["item","comment_thread"]'),
    ("promoted_from", "association", "promoted_to", None, '["item"]'),
    ("supersedes", "association", "superseded_by", None, '["item","document"]'),
    ("regression_of", "association", "regressed_by", None, '["item"]'),
    ("decides", "association", "decided_by", None, '["item"]'),
    ("review_round", "association", "review_round_of", "lens.action-board", '["review_round"]'),
    ("reviewed_by", "association", "reviews", "lens.action-board", '["agent","review_round"]'),
    ("verdict", "association", "verdict_of", "lens.action-board", '["verdict","review_round"]'),
    ("implemented_in", "association", "implements", "lens.git", '["worktree","branch","pin","merge_commit","push","pr"]'),
    ("documented_by", "association", "documents", "lens.docs", '["document","url","file"]'),
    ("approved_mockup", "association", "mockup_for", "lens.docs", '["mockup","document","file","url"]'),
    ("built_by", "association", "builds", "lens.build-queue", '["build_run"]'),
    ("tested_by", "association", "tests", "lens.testing", '["test_case","stale_test_report"]'),
    ("evidenced_by", "association", "evidences", "lens.evidence", '["evidence","document","url"]'),
    ("discussed_in", "association", "discusses", "lens.comments", '["comment_thread"]'),
    ("shipped_in", "association", "ships", "lens.release", '["release"]'),
    ("in_project", "association", "contains_item", "lens.project", '["project"]'),
)

_DDL_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS board_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at REAL NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_items (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('ticket', 'idea', 'decision')),
        subtype TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium',
        owner TEXT NOT NULL DEFAULT '',
        required_role TEXT NOT NULL DEFAULT '',
        project_id TEXT,
        track_id TEXT,
        turn_over_when_json TEXT NOT NULL DEFAULT '[]',
        labels_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        decision_json TEXT,
        item_json TEXT NOT NULL DEFAULT '{}',
        status_changed_at REAL,
        completed_at REAL,
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        last_seq INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_items_type_status ON board_items (type, status, updated_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_board_items_project ON board_items (project_id, type, status)",
    "CREATE INDEX IF NOT EXISTS idx_board_items_owner ON board_items (owner, status) WHERE owner <> ''",
    "CREATE INDEX IF NOT EXISTS idx_board_items_role ON board_items (required_role, status, created_at ASC) WHERE owner = ''",
    """
    CREATE TABLE IF NOT EXISTS board_deleted_tickets (
        id TEXT PRIMARY KEY NOT NULL,
        deletion TEXT NOT NULL UNIQUE,
        records TEXT NOT NULL
    )
    """,
    """
    CREATE TRIGGER IF NOT EXISTS board_reserve_deleted_ticket BEFORE INSERT ON board_items
    WHEN EXISTS (SELECT 1 FROM board_deleted_tickets WHERE id=NEW.id)
    BEGIN SELECT RAISE(ABORT, 'Deleted ticket ID is reserved'); END
    """,
    """
    CREATE TABLE IF NOT EXISTS board_aliases (
        scope_key TEXT NOT NULL,
        alias TEXT NOT NULL,
        item_id TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 1 CHECK (is_primary IN (0, 1)),
        alias_kind TEXT NOT NULL CHECK (alias_kind IN ('base62', 'legacy_ticket', 'legacy_decision')),
        created_at REAL NOT NULL,
        PRIMARY KEY (scope_key, alias)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_aliases_item ON board_aliases (item_id)",
    "CREATE INDEX IF NOT EXISTS idx_board_aliases_alias ON board_aliases (alias)",
    """
    CREATE TABLE IF NOT EXISTS board_link_kinds (
        kind TEXT PRIMARY KEY,
        relationship_type TEXT NOT NULL CHECK (relationship_type IN ('hierarchy', 'dependency', 'association')),
        inverse TEXT NOT NULL,
        owner_plugin TEXT,
        target_types_json TEXT NOT NULL DEFAULT '["item"]',
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_links (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_type TEXT NOT NULL,
        to_ref TEXT NOT NULL,
        to_version TEXT,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'superseded', 'pruned')),
        metadata_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        last_seq INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        CHECK (to_type <> 'item' OR from_id <> to_ref)
    )
    """,
    """
    CREATE UNIQUE INDEX IF NOT EXISTS idx_board_links_active_unique
    ON board_links (from_id, kind, to_type, to_ref, COALESCE(to_version, ''))
    WHERE state = 'active'
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_links_from ON board_links (from_id, kind, state)",
    "CREATE INDEX IF NOT EXISTS idx_board_links_to ON board_links (to_type, to_ref, kind, state)",
    """
    CREATE TABLE IF NOT EXISTS board_events (
        id TEXT PRIMARY KEY,
        lane TEXT NOT NULL DEFAULT 'lens.action-board/items',
        event_type TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        origin_json TEXT NOT NULL DEFAULT '{}',
        hlc TEXT NOT NULL DEFAULT '',
        at TEXT NOT NULL DEFAULT '',
        cause TEXT,
        corr TEXT,
        item_key TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        bus_message_id TEXT,
        created_at REAL NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_events_item ON board_events (item_key, created_at DESC, seq DESC)",
    "CREATE INDEX IF NOT EXISTS idx_board_events_type ON board_events (item_key, event_type, created_at DESC)",
    """
    CREATE UNIQUE INDEX IF NOT EXISTS idx_board_events_bus_msg
    ON board_events (bus_message_id)
    WHERE bus_message_id IS NOT NULL
    """,
    """
    CREATE TRIGGER IF NOT EXISTS trg_board_events_no_update
    BEFORE UPDATE ON board_events
    BEGIN
        SELECT RAISE(ABORT, 'board_events is append-only');
    END
    """,
    """
    CREATE TRIGGER IF NOT EXISTS trg_board_events_no_delete_decision
    BEFORE DELETE ON board_events
    WHEN OLD.event_type IN ('decision.answered', 'decision.reopened', 'decision.withdrawn')
    BEGIN
        SELECT RAISE(ABORT, 'decision history events cannot be deleted');
    END
    """,
    """
    CREATE TABLE IF NOT EXISTS board_hook_intents (
        delivery_key TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        rule TEXT NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('normal', 'urgent')),
        payload_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL CHECK (state IN ('pending', 'coalescing', 'sent', 'failed', 'missing_link', 'uncertain')),
        send_after_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_hook_intents_due ON board_hook_intents (state, send_after_ms)",
    "CREATE INDEX IF NOT EXISTS idx_board_hook_intents_item ON board_hook_intents (item_id, recipient_id)",
    """
    CREATE TABLE IF NOT EXISTS board_pass_assignments (
        item_id TEXT NOT NULL,
        round_ref TEXT NOT NULL,
        pass_event_id TEXT NOT NULL,
        builder_id TEXT NOT NULL,
        assigned_item_id TEXT,
        assignment_event_id TEXT,
        created_at REAL NOT NULL,
        PRIMARY KEY (item_id, round_ref)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_reminder_state (
        item_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        situation TEXT NOT NULL,
        idle_since_ms INTEGER,
        last_reminded_ms INTEGER,
        last_reset_reason TEXT,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (item_id, recipient_id, situation)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS project_role_policies (
        project_id TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        updated_at REAL NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_inbox_messages (
        id TEXT PRIMARY KEY,
        recipient_id TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT 'lens.action-board',
        priority TEXT NOT NULL CHECK (priority IN ('normal', 'urgent')),
        topic TEXT NOT NULL,
        body TEXT NOT NULL,
        item_id TEXT,
        rule TEXT,
        delivery_key TEXT UNIQUE,
        read_at_ms INTEGER,
        notified_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_inbox_unread ON board_inbox_messages (recipient_id, read_at_ms, created_at_ms ASC)",
    "CREATE INDEX IF NOT EXISTS idx_board_inbox_topic ON board_inbox_messages (recipient_id, topic, created_at_ms ASC)",
    """
    CREATE TABLE IF NOT EXISTS board_inbox_digest_state (
        recipient_id TEXT PRIMARY KEY,
        last_digest_ms INTEGER,
        last_turn_active INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_msg_infractions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        message_id TEXT,
        reason TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        issued_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_msg_infractions_agent ON board_msg_infractions (agent_id, created_at_ms DESC)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_board_msg_infractions_agent_msg ON board_msg_infractions (agent_id, message_id) WHERE message_id IS NOT NULL AND message_id <> ''",
    """
    CREATE TABLE IF NOT EXISTS board_msg_shadow_bans (
        agent_id TEXT PRIMARY KEY,
        banned_at_ms INTEGER NOT NULL,
        infraction_count INTEGER NOT NULL DEFAULT 0,
        lifted_at_ms INTEGER,
        lifted_by TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_msg_attention_queue (
        id TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        reason TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT NOT NULL DEFAULT '',
        answer_expected INTEGER NOT NULL DEFAULT 0,
        reply_with TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        reported_at_ms INTEGER
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_msg_attention_unreported ON board_msg_attention_queue (recipient_id, reported_at_ms, created_at_ms ASC)",
    """
    CREATE TABLE IF NOT EXISTS board_active_windows (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        ended_at_ms INTEGER,
        started_by TEXT NOT NULL,
        ended_by TEXT,
        end_reason TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_active_windows_agent ON board_active_windows (agent_id, ended_at_ms, started_at_ms DESC)",
    "CREATE INDEX IF NOT EXISTS idx_board_active_windows_item ON board_active_windows (item_id, ended_at_ms)",
    """
    CREATE TABLE IF NOT EXISTS board_link_tombstones (
        item_id TEXT NOT NULL,
        link_kind TEXT NOT NULL,
        target_key TEXT NOT NULL,
        removed_by TEXT NOT NULL,
        removed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (item_id, link_kind, target_key)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_activity_events (
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        item_id TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail_lines_json TEXT NOT NULL DEFAULT '[]',
        exit_code INTEGER,
        duration_ms INTEGER,
        test_totals_json TEXT,
        source TEXT NOT NULL DEFAULT '',
        rule TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_activity_item ON board_activity_events (item_id, timestamp_ms DESC, event_id DESC)",
    """
    CREATE TABLE IF NOT EXISTS board_activity_effects_pending (
        idempotency_key TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_worktree_lifecycle (
        item_id TEXT NOT NULL,
        worktree TEXT NOT NULL,
        added_at_ms INTEGER NOT NULL DEFAULT 0,
        removed_at_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (item_id, worktree)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_unattributed_queue (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        path_or_ref TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        seen_at_ms INTEGER NOT NULL,
        reason TEXT NOT NULL,
        envelope_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'linked', 'dismissed')),
        resolved_item_id TEXT,
        resolved_by TEXT,
        resolved_at_ms INTEGER
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_board_unattributed_state ON board_unattributed_queue (state, seen_at_ms ASC)",
    """
    CREATE TABLE IF NOT EXISTS board_reminder_rate_limit (
        session_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        trigger_id TEXT NOT NULL,
        last_sent_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, ticket_id, trigger_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_audit_state (
        id TEXT PRIMARY KEY,
        last_run_at_ms INTEGER NOT NULL,
        last_result_json TEXT NOT NULL DEFAULT '{}'
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS board_pact_git_cursors (
        pact_path TEXT PRIMARY KEY,
        file_size INTEGER NOT NULL DEFAULT 0,
        mtime_ns INTEGER NOT NULL DEFAULT 0,
        last_trace_index INTEGER NOT NULL DEFAULT 0,
        last_revision INTEGER NOT NULL DEFAULT 0,
        ext_cursor_json TEXT,
        pending_inputs_json TEXT NOT NULL DEFAULT '{}',
        updated_at_ms INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS jira_connections (
        project_id TEXT PRIMARY KEY,
        site_url TEXT NOT NULL,
        email TEXT NOT NULL,
        account_name TEXT NOT NULL DEFAULT '',
        project_key TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        polling INTEGER NOT NULL DEFAULT 0 CHECK (polling IN (0, 1)),
        last_sync_at_ms INTEGER,
        last_error TEXT,
        status_mapping_json TEXT NOT NULL DEFAULT '{}',
        cached_statuses_json TEXT NOT NULL DEFAULT '[]',
        auth_state TEXT NOT NULL DEFAULT 'ok',
        auth_error TEXT,
        last_pushed_count INTEGER NOT NULL DEFAULT 0,
        last_pulled_count INTEGER NOT NULL DEFAULT 0,
        total_pushed_count INTEGER NOT NULL DEFAULT 0,
        total_pulled_count INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS jira_configs (
        connection_id TEXT PRIMARY KEY,
        label TEXT NOT NULL DEFAULT '',
        site_url TEXT NOT NULL,
        email TEXT NOT NULL,
        account_name TEXT NOT NULL DEFAULT '',
        auth_state TEXT NOT NULL DEFAULT 'ok',
        auth_error TEXT,
        polling INTEGER NOT NULL DEFAULT 1 CHECK (polling IN (0, 1)),
        last_sync_at_ms INTEGER,
        last_check_at_ms INTEGER,
        last_successful_check_at_ms INTEGER,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS jira_project_links (
        project_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        jira_project_key TEXT NOT NULL DEFAULT '',
        jira_project_name TEXT NOT NULL DEFAULT '',
        status_mapping_json TEXT NOT NULL DEFAULT '{}',
        cached_statuses_json TEXT NOT NULL DEFAULT '[]',
        inbound_enabled INTEGER NOT NULL DEFAULT 0 CHECK (inbound_enabled IN (0, 1)),
        inbound_since_ms INTEGER,
        inbound_receiver INTEGER NOT NULL DEFAULT 0 CHECK (inbound_receiver IN (0, 1)),
        last_sync_at_ms INTEGER,
        last_error TEXT,
        last_pushed_count INTEGER NOT NULL DEFAULT 0,
        last_pulled_count INTEGER NOT NULL DEFAULT 0,
        total_pushed_count INTEGER NOT NULL DEFAULT 0,
        total_pulled_count INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_jira_project_links_conn ON jira_project_links (connection_id)",
    "CREATE INDEX IF NOT EXISTS idx_jira_project_links_key ON jira_project_links (connection_id, jira_project_key)",
    """
    CREATE TABLE IF NOT EXISTS jira_issue_links (
        item_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL DEFAULT '',
        connection_id TEXT NOT NULL DEFAULT '',
        issue_key TEXT NOT NULL DEFAULT '',
        issue_id TEXT NOT NULL DEFAULT '',
        issue_url TEXT NOT NULL DEFAULT '',
        sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('synced', 'pending', 'error')),
        pending_push INTEGER NOT NULL DEFAULT 0 CHECK (pending_push IN (0, 1)),
        remote_status TEXT NOT NULL DEFAULT '',
        remote_status_id TEXT NOT NULL DEFAULT '',
        remote_updated TEXT NOT NULL DEFAULT '',
        remote_title TEXT NOT NULL DEFAULT '',
        remote_description_md TEXT NOT NULL DEFAULT '',
        remote_description_adf_hash TEXT NOT NULL DEFAULT '',
        remote_description_lossy INTEGER NOT NULL DEFAULT 0 CHECK (remote_description_lossy IN (0, 1)),
        remote_priority TEXT NOT NULL DEFAULT '',
        base_title TEXT NOT NULL DEFAULT '',
        base_description TEXT NOT NULL DEFAULT '',
        base_priority TEXT NOT NULL DEFAULT '',
        conflict_json TEXT NOT NULL DEFAULT '',
        external_reporter_json TEXT NOT NULL DEFAULT '',
        remote_assignee_account_id TEXT NOT NULL DEFAULT '',
        remote_assignee_name TEXT NOT NULL DEFAULT '',
        remote_assignee_avatar_url TEXT NOT NULL DEFAULT '',
        base_assignee_account_id TEXT NOT NULL DEFAULT '',
        base_owner TEXT NOT NULL DEFAULT '',
        last_synced_at_ms INTEGER,
        last_pushed_hash TEXT NOT NULL DEFAULT '',
        last_error TEXT,
        updated_at_ms INTEGER NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_jira_issue_links_project ON jira_issue_links (project_id, issue_key)",
    "CREATE INDEX IF NOT EXISTS idx_jira_issue_links_pending ON jira_issue_links (pending_push, updated_at_ms) WHERE pending_push = 1",
    """
    CREATE TABLE IF NOT EXISTS jira_seen_issues (
        site_url TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        issue_key TEXT NOT NULL DEFAULT '',
        item_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'jira',
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (site_url, issue_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_jira_seen_issues_item ON jira_seen_issues (item_id)",
    """
    CREATE TABLE IF NOT EXISTS project_people (
        project_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'contact' CHECK (kind IN ('contact', 'member')),
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (project_id, person_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_project_people_project ON project_people (project_id)",
    """
    CREATE TABLE IF NOT EXISTS jira_person_links (
        project_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        jira_account_id TEXT NOT NULL,
        jira_display_name TEXT NOT NULL DEFAULT '',
        jira_avatar_url TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (project_id, person_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_jira_person_links_conn ON jira_person_links (project_id, connection_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_jira_person_links_account ON jira_person_links (project_id, connection_id, jira_account_id) WHERE jira_account_id <> ''",
)


def _table_exists(conn: Any, name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
        ).fetchone()
        is not None
    )


def _seed_link_kinds(conn: Any, now: float) -> None:
    for kind, rel_type, inverse, owner_plugin, target_types_json in DEFAULT_LINK_KINDS:
        conn.execute(
            """
            INSERT OR IGNORE INTO board_link_kinds
            (kind, relationship_type, inverse, owner_plugin, target_types_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (kind, rel_type, inverse, owner_plugin, target_types_json, now, now),
        )
    # Additive target_types upgrades for existing DBs.
    for link_kind, required_target in (("implemented_in", "push"), ("documented_by", "file")):
        row = conn.execute(
            "SELECT target_types_json FROM board_link_kinds WHERE kind = ?",
            (link_kind,),
        ).fetchone()
        if row is not None:
            try:
                existing_types = json.loads(row[0]) if row[0] else []
            except ValueError:
                existing_types = []
            if isinstance(existing_types, list) and required_target not in existing_types:
                existing_types.append(required_target)
                conn.execute(
                    "UPDATE board_link_kinds SET target_types_json = ?, updated_at = ? WHERE kind = ?",
                    (json.dumps(existing_types, ensure_ascii=False), now, link_kind),
                )


def _extract_owner(item_obj: dict[str, Any]) -> str:
    assignee = item_obj.get("assignee")
    if isinstance(assignee, dict):
        aid = assignee.get("id")
        if isinstance(aid, str) and aid.strip():
            return aid.strip()
    if isinstance(assignee, str) and assignee.strip():
        return assignee.strip()
    owner = item_obj.get("owner")
    if isinstance(owner, str) and owner.strip():
        return owner.strip()
    return ""


def _extract_subtype(item_obj: dict[str, Any]) -> str:
    subtype = item_obj.get("subtype")
    if isinstance(subtype, str) and subtype.strip():
        return subtype.strip().lower()
    labels = item_obj.get("labels")
    if isinstance(labels, list):
        for raw in labels:
            if isinstance(raw, str) and raw.startswith("type:"):
                val = raw[5:].strip().lower()
                if val:
                    return val
    return ""


def _extract_turn_over_when(item_obj: dict[str, Any]) -> list[dict[str, Any]]:
    raw = item_obj.get("turnOverWhen") or item_obj.get("acceptanceCriteria") or []
    out: list[dict[str, Any]] = []
    if isinstance(raw, list):
        for idx, entry in enumerate(raw):
            if isinstance(entry, dict) and str(entry.get("text", "")).strip():
                out.append(
                    {
                        "id": str(entry.get("id") or f"tow_{idx + 1}"),
                        "text": str(entry["text"]).strip(),
                        "proven": bool(entry.get("proven", False)),
                    }
                )
            elif isinstance(entry, str) and entry.strip():
                out.append({"id": f"tow_{idx + 1}", "text": entry.strip(), "proven": False})
    return out


def migrate_legacy_board_schema(conn: Any) -> None:
    """Zero-loss, idempotent local cutover from legacy Action Board tables into board_items,
    board_aliases, board_links, and board_events. Must be called inside an open transaction."""
    now = time.time()
    _seed_link_kinds(conn, now)

    # 1. Migrate action_items -> board_items + board_aliases + structural links
    if _table_exists(conn, "action_items"):
        cols = {row[1] for row in conn.execute("PRAGMA table_info(action_items)").fetchall()}
        has_ref = "ref_number" in cols
        has_track = "track_id" in cols
        has_sca = "status_changed_at" in cols
        has_comp = "completed_at" in cols
        has_seq = "last_seq" in cols
        rows = conn.execute(
            f"""
            SELECT id, project_id, status, priority, title, item_json, created_at, updated_at,
                   {"ref_number" if has_ref else "NULL"},
                   {"track_id" if has_track else "NULL"},
                   {"status_changed_at" if has_sca else "NULL"},
                   {"completed_at" if has_comp else "NULL"},
                   {"last_seq" if has_seq else "NULL"}
            FROM action_items
            """
        ).fetchall()
        for (
            item_id,
            project_id,
            status,
            priority,
            title,
            raw_json,
            created_at,
            updated_at,
            ref_number,
            track_id,
            status_changed_at,
            col_completed_at,
            last_seq,
        ) in rows:
            try:
                obj = json.loads(raw_json) if raw_json else {}
                if not isinstance(obj, dict):
                    obj = {}
            except ValueError:
                obj = {}
            is_idea = bool(obj.get("idea") is True)
            item_type = "idea" if is_idea else "ticket"
            owner = _extract_owner(obj)
            subtype = _extract_subtype(obj)
            required_role = str(obj.get("requiredRole") or "").strip()
            description = str(obj.get("description") or "")
            labels = obj.get("labels") if isinstance(obj.get("labels"), list) else []
            metadata = obj.get("metadata") if isinstance(obj.get("metadata"), dict) else {}
            turn_over_when = _extract_turn_over_when(obj)
            created_val = coerce_epoch_seconds_required(created_at, now)
            updated_val = coerce_epoch_seconds_required(updated_at, created_val)
            completed_raw = col_completed_at if col_completed_at is not None else obj.get("completedAt")
            completed_val = coerce_epoch_seconds(completed_raw, default=None)
            eff_sca = coerce_epoch_seconds_required(status_changed_at, updated_val)
            eff_track = track_id or (obj.get("trackId") if isinstance(obj.get("trackId"), str) else None)
            conn.execute(
                """
                INSERT OR IGNORE INTO board_items
                (id, type, subtype, title, description, status, priority, owner, required_role,
                 project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                 decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                 created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?, ?)
                """,
                (
                    str(item_id),
                    item_type,
                    subtype,
                    str(title or ""),
                    description,
                    str(status or "todo"),
                    str(priority or "medium"),
                    owner,
                    required_role,
                    str(project_id) if project_id else None,
                    str(eff_track) if eff_track else None,
                    json.dumps(turn_over_when, ensure_ascii=False),
                    json.dumps(labels, ensure_ascii=False),
                    json.dumps(metadata, ensure_ascii=False),
                    str(raw_json or "{}"),
                    eff_sca,
                    completed_val,
                    int(last_seq) if last_seq is not None else None,
                    created_val,
                    updated_val,
                ),
            )
            if ref_number is not None:
                scope_key = f"lens.project:{project_id}" if project_id else ""
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_aliases
                    (scope_key, alias, item_id, is_primary, alias_kind, created_at)
                    VALUES (?, ?, ?, 1, 'legacy_ticket', ?)
                    """,
                    (scope_key, f"T-{int(ref_number)}", str(item_id), created_val),
                )
            parent_id = obj.get("parentId") or obj.get("parent_id")
            if isinstance(parent_id, str) and parent_id.strip() and parent_id.strip() != str(item_id):
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_links
                    (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                     revision, created_at, updated_at)
                    VALUES (?, ?, 'item', ?, NULL, 'parent_of', 'active', '{"autoSource":"migration"}', 1, ?, ?)
                    """,
                    (
                        f"lnk_mig_parent_{parent_id.strip()}_{item_id}",
                        parent_id.strip(),
                        str(item_id),
                        created_val,
                        updated_val,
                    ),
                )
            linked_pr = obj.get("linkedPullRequest")
            if isinstance(linked_pr, str) and linked_pr.strip():
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_links
                    (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                     revision, created_at, updated_at)
                    VALUES (?, ?, 'pr', ?, NULL, 'implemented_in', 'active', '{"autoSource":"migration"}', 1, ?, ?)
                    """,
                    (
                        f"lnk_mig_pr_{item_id}",
                        str(item_id),
                        linked_pr.strip(),
                        created_val,
                        updated_val,
                    ),
                )

    # 2. Migrate action_decisions -> board_items (type='decision') + board_aliases + decides link
    if _table_exists(conn, "action_decisions"):
        dcols = {row[1] for row in conn.execute("PRAGMA table_info(action_decisions)").fetchall()}
        has_linked_ticket = "linked_ticket_id" in dcols
        has_asker = "asker_json" in dcols
        has_dseq = "last_seq" in dcols
        drows = conn.execute(
            f"""
            SELECT id, ref_number, project_id, track_id, title, context, area, options_json,
                   recommended_key, recommendation, state, origin, origin_ref, asked_by_json,
                   current_answer_id, revision, created_at, updated_at, decided_at,
                   {"linked_ticket_id" if has_linked_ticket else "NULL"},
                   {"asker_json" if has_asker else "NULL"},
                   {"last_seq" if has_dseq else "NULL"}
            FROM action_decisions
            """
        ).fetchall()
        for (
            dec_id,
            ref_num,
            project_id,
            track_id,
            title,
            context,
            area,
            options_json,
            rec_key,
            rec_text,
            state,
            origin,
            origin_ref,
            asked_by_json,
            current_answer_id,
            revision,
            created_at,
            updated_at,
            decided_at,
            linked_ticket_id,
            asker_json,
            last_seq,
        ) in drows:
            decision_blob = {
                "options": json.loads(options_json) if options_json else [],
                "recommendedKey": rec_key,
                "recommendation": rec_text or "",
                "area": area or "",
                "origin": origin or "local_user",
                "originRef": origin_ref,
                "askedBy": json.loads(asked_by_json) if asked_by_json else {},
                "asker": json.loads(asker_json) if asker_json else None,
                "currentAnswerId": current_answer_id,
                "decidedAt": decided_at,
            }
            conn.execute(
                """
                INSERT OR IGNORE INTO board_items
                (id, type, subtype, title, description, status, priority, owner, required_role,
                 project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                 decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                 created_at, updated_at)
                VALUES (?, 'decision', '', ?, ?, ?, 'high', '', '', ?, ?, '[]', '[]', '{}', ?, '{}', ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(dec_id),
                    str(title or ""),
                    str(context or ""),
                    str(state or "open"),
                    str(project_id) if project_id else None,
                    str(track_id) if track_id else None,
                    json.dumps(decision_blob, ensure_ascii=False),
                    coerce_epoch_seconds_required(updated_at, coerce_epoch_seconds_required(created_at, now)),
                    coerce_epoch_seconds(decided_at, default=None),
                    int(revision or 1),
                    int(last_seq) if last_seq is not None else None,
                    coerce_epoch_seconds_required(created_at, now),
                    coerce_epoch_seconds_required(updated_at, coerce_epoch_seconds_required(created_at, now)),
                ),
            )
            scope_key = f"lens.project:{project_id}" if project_id else ""
            conn.execute(
                """
                INSERT OR IGNORE INTO board_aliases
                (scope_key, alias, item_id, is_primary, alias_kind, created_at)
                VALUES (?, ?, ?, 1, 'legacy_decision', ?)
                """,
                (scope_key, f"D-{int(ref_num)}", str(dec_id), coerce_epoch_seconds_required(created_at, now)),
            )
            if linked_ticket_id and str(linked_ticket_id).strip() != str(dec_id):
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_links
                    (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                     revision, created_at, updated_at)
                    VALUES (?, ?, 'item', ?, NULL, 'decides', 'active', '{"autoSource":"migration"}', 1, ?, ?)
                    """,
                    (
                        f"lnk_mig_decides_{dec_id}_{linked_ticket_id}",
                        str(dec_id),
                        str(linked_ticket_id),
                        coerce_epoch_seconds_required(created_at, now),
                        coerce_epoch_seconds_required(updated_at, now),
                    ),
                )

    # 3. Migrate action_decision_events -> board_events
    if _table_exists(conn, "action_decision_events"):
        for ev_id, dec_id, action, opt_key, opt_label, text, note, by_json, source, dec_rev, created_at in conn.execute(
            """SELECT id, decision_id, action, option_key, option_label, text, note,
                      by_json, source, decision_revision, created_at
               FROM action_decision_events"""
        ).fetchall():
            mapped = {
                "approve": "decision.answered",
                "change": "decision.answered",
                "reopen": "decision.reopened",
                "withdraw": "decision.withdrawn",
            }.get(str(action), f"decision.{action}")
            conn.execute(
                """
                INSERT OR IGNORE INTO board_events
                (id, lane, event_type, seq, origin_json, hlc, at, item_key, payload_json, created_at)
                VALUES (?, 'lens.action-board/items', ?, 0, ?, '', '', ?, ?, ?)
                """,
                (
                    str(ev_id),
                    mapped,
                    str(by_json or "{}"),
                    str(dec_id),
                    json.dumps(
                        {
                            "action": str(action),
                            "optionKey": opt_key,
                            "optionLabel": opt_label,
                            "text": text,
                            "note": str(note or ""),
                            "source": str(source or ""),
                            "decisionRevision": int(dec_rev or 1),
                        },
                        ensure_ascii=False,
                    ),
                    coerce_epoch_seconds_required(created_at, now),
                ),
            )

    # 4. Migrate action_item_documents -> board_links (documented_by, preserving id!)
    if _table_exists(conn, "action_item_documents"):
        for doc_id, item_id, kind, target, label, created_at in conn.execute(
            "SELECT id, item_id, kind, target, label, created_at FROM action_item_documents"
        ).fetchall():
            to_type = "url" if str(kind) == "url" else "document"
            meta = {"label": str(label or ""), "docKind": str(kind or "file")}
            doc_ts = coerce_epoch_seconds_required(created_at, now)
            conn.execute(
                """
                INSERT OR IGNORE INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                 revision, created_at, updated_at)
                VALUES (?, ?, ?, ?, NULL, 'documented_by', 'active', ?, 1, ?, ?)
                """,
                (
                    str(doc_id),
                    str(item_id),
                    to_type,
                    str(target),
                    json.dumps(meta, ensure_ascii=False),
                    doc_ts,
                    doc_ts,
                ),
            )

    # 5. Migrate action_item_links -> board_links (preserving id and kind!)
    if _table_exists(conn, "action_item_links"):
        for lnk_id, src_id, dst_id, kind, created_at in conn.execute(
            "SELECT id, source_item_id, target_item_id, kind, created_at FROM action_item_links"
        ).fetchall():
            if str(src_id) == str(dst_id):
                continue
            lnk_ts = coerce_epoch_seconds_required(created_at, now)
            conn.execute(
                """
                INSERT OR IGNORE INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                 revision, created_at, updated_at)
                VALUES (?, ?, 'item', ?, NULL, ?, 'active', '{}', 1, ?, ?)
                """,
                (
                    str(lnk_id),
                    str(src_id),
                    str(dst_id),
                    str(kind),
                    lnk_ts,
                    lnk_ts,
                ),
            )

    # 6. Migrate action_item_updates -> board_events (preserving id & bus_message_id!)
    if _table_exists(conn, "action_item_updates"):
        ucols = {row[1] for row in conn.execute("PRAGMA table_info(action_item_updates)").fetchall()}
        has_bus_msg = "bus_message_id" in ucols
        for upd_id, item_id, author, kind, body, created_at, bus_msg_id in conn.execute(
            f"""
            SELECT id, item_id, author, kind, body, created_at,
                   {"bus_message_id" if has_bus_msg else "NULL"}
            FROM action_item_updates
            """
        ).fetchall():
            conn.execute(
                """
                INSERT OR IGNORE INTO board_events
                (id, lane, event_type, seq, origin_json, hlc, at, item_key, payload_json, bus_message_id, created_at)
                VALUES (?, 'lens.action-board/items', ?, 0, ?, '', '', ?, ?, ?, ?)
                """,
                (
                    str(upd_id),
                    f"item.{kind}" if kind else "item.updated",
                    json.dumps({"actor": str(author or "")}, ensure_ascii=False),
                    str(item_id),
                    json.dumps({"author": str(author or ""), "kind": str(kind or ""), "body": str(body or "")}, ensure_ascii=False),
                    str(bus_msg_id) if bus_msg_id else None,
                    coerce_epoch_seconds_required(created_at, now),
                ),
            )

    conn.execute(
        "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_migrated', '1', ?)",
        (now,),
    )


def repair_board_timestamps(conn: Any) -> int:
    """Repair any text/ISO-8601 timestamps in board_items, board_links, board_aliases,
    board_events, and legacy action_items in place. Returns count of repaired cells."""
    now = time.time()
    repaired = 0
    targets: list[tuple[str, str, tuple[str, ...]]] = [
        ("board_items", "id", ("created_at", "updated_at", "status_changed_at", "completed_at")),
        ("board_links", "id", ("created_at", "updated_at")),
        ("board_events", "id", ("created_at",)),
        ("action_items", "id", ("created_at", "updated_at", "status_changed_at", "completed_at")),
        ("action_item_updates", "id", ("created_at",)),
        ("action_item_documents", "id", ("created_at",)),
        ("action_item_links", "id", ("created_at",)),
        ("action_decisions", "id", ("created_at", "updated_at", "decided_at")),
        ("action_decision_events", "id", ("created_at",)),
    ]
    for table, pk, cols in targets:
        if not _table_exists(conn, table):
            continue
        existing = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        for col in cols:
            if col not in existing:
                continue
            bad_rows = conn.execute(
                f"SELECT {pk}, {col} FROM {table} WHERE typeof({col}) = 'text'"
            ).fetchall()
            for row_id, raw_val in bad_rows:
                nullable = col in ("completed_at", "status_changed_at", "decided_at")
                coerced = coerce_epoch_seconds(raw_val, default=None if nullable else now)
                conn.execute(
                    f"UPDATE {table} SET {col} = ? WHERE {pk} = ?",
                    (coerced, row_id),
                )
                repaired += 1
    if _table_exists(conn, "board_aliases"):
        bad_aliases = conn.execute(
            "SELECT scope_key, alias, created_at FROM board_aliases WHERE typeof(created_at) = 'text'"
        ).fetchall()
        for scope_key, alias, raw_val in bad_aliases:
            coerced = coerce_epoch_seconds_required(raw_val, now)
            conn.execute(
                "UPDATE board_aliases SET created_at = ? WHERE scope_key = ? AND alias = ?",
                (coerced, scope_key, alias),
            )
            repaired += 1
    conn.execute(
        "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_ts_repaired', '1', ?)",
        (now,),
    )
    return repaired


def backfill_action_item_document_links(conn: Any) -> int:
    """Idempotently mirror any unmirrored ``action_item_documents`` rows into ``board_links``."""
    if not (_table_exists(conn, "action_item_documents") and _table_exists(conn, "board_links")):
        return 0
    now = time.time()
    dcols = {row[1] for row in conn.execute("PRAGMA table_info(action_item_documents)").fetchall()}
    has_created_by = "created_by" in dcols
    query = (
        "SELECT id, item_id, kind, target, label, created_at, created_by FROM action_item_documents"
        if has_created_by
        else "SELECT id, item_id, kind, target, label, created_at, '' FROM action_item_documents"
    )
    inserted = 0
    for doc_id, item_id, kind, target, label, created_at, created_by in conn.execute(query).fetchall():
        to_type = "url" if str(kind) == "url" else "document"
        meta: dict[str, Any] = {
            "label": str(label or ""),
            "docKind": str(kind or "file"),
            "origin": "manual",
        }
        if created_by:
            meta["createdBy"] = str(created_by)
        doc_ts = coerce_epoch_seconds_required(created_at, now)
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO board_links
            (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
             revision, created_at, updated_at)
            VALUES (?, ?, ?, ?, NULL, 'documented_by', 'active', ?, 1, ?, ?)
            """,
            (
                str(doc_id),
                str(item_id),
                to_type,
                str(target),
                json.dumps(meta, ensure_ascii=False),
                doc_ts,
                doc_ts,
            ),
        )
        if cur.rowcount:
            inserted += 1
    conn.execute(
        "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_doc_links_synced', '1', ?)",
        (now,),
    )
    return inserted


_BOARD_REQUIRED_META_KEYS = (
    "board_v2_migrated",
    "board_v2_ts_repaired",
    "board_v2_git_provenance",
    "board_v2_pact_ext_cursor",
    "board_v2_doc_links_synced",
    "board_v2_brief_links_backfilled",
    "board_v2_jira_v2_cols",
    "board_v2_jira_v3_multi",
    "board_v2_jira_v4_check_ts",
    "board_v2_perf_indexes_v1",
    "board_v2_perf_indexes_v2",
    "board_jira_inbound_sync",
    "board_jira_person_assignee",
    "board_hook_intents_uncertain_state",
)
_BOARD_REQUIRED_META_SQL = (
    "SELECT COUNT(*) FROM board_meta WHERE value = '1' AND key IN ("
    + ", ".join(f"'{k}'" for k in _BOARD_REQUIRED_META_KEYS)
    + ")"
)


def ensure_board_schema(conn: Any) -> None:
    """Create Action Board revision 2 tables/indexes/triggers and run zero-loss local migration
    inside a single BEGIN IMMEDIATE transaction when not yet applied."""
    file_key = _conn_file_key(conn)
    if file_key is not None:
        try:
            sv_row = conn.execute("PRAGMA schema_version").fetchone()
            cur_sv = int(sv_row[0]) if sv_row is not None else -1
        except Exception:
            cur_sv = -1
        if cur_sv >= 0:
            with _BOARD_SCHEMA_CACHE_LOCK:
                cached_sv = _BOARD_SCHEMA_READY.get(file_key)
            if cached_sv == cur_sv:
                try:
                    cnt_row = conn.execute(_BOARD_REQUIRED_META_SQL).fetchone()
                    if cnt_row is not None and int(cnt_row[0]) == len(_BOARD_REQUIRED_META_KEYS):
                        return
                except Exception:
                    pass

    # Fast read-only check when already migrated and timestamp-repaired (including inbox & §10 tables).
    if (
        _table_exists(conn, "board_meta")
        and _table_exists(conn, "board_items")
        and _table_exists(conn, "board_deleted_tickets")
        and _table_exists(conn, "board_links")
        and _table_exists(conn, "board_inbox_messages")
        and _table_exists(conn, "board_msg_infractions")
        and _table_exists(conn, "board_msg_shadow_bans")
        and _table_exists(conn, "board_msg_attention_queue")
        and _table_exists(conn, "board_active_windows")
        and _table_exists(conn, "board_link_tombstones")
        and _table_exists(conn, "board_activity_events")
        and _table_exists(conn, "board_activity_effects_pending")
        and _table_exists(conn, "board_worktree_lifecycle")
        and _table_exists(conn, "board_unattributed_queue")
        and _table_exists(conn, "board_reminder_rate_limit")
        and _table_exists(conn, "board_audit_state")
        and _table_exists(conn, "board_pact_git_cursors")
        and _table_exists(conn, "jira_connections")
        and _table_exists(conn, "jira_configs")
        and _table_exists(conn, "jira_project_links")
        and _table_exists(conn, "jira_issue_links")
        and _table_exists(conn, "jira_seen_issues")
        and _table_exists(conn, "project_people")
        and _table_exists(conn, "jira_person_links")
    ):
        cnt_row = conn.execute(_BOARD_REQUIRED_META_SQL).fetchone()
        if cnt_row is not None and int(cnt_row[0]) == len(_BOARD_REQUIRED_META_KEYS):
            if file_key is not None:
                try:
                    sv_row = conn.execute("PRAGMA schema_version").fetchone()
                    if sv_row is not None:
                        with _BOARD_SCHEMA_CACHE_LOCK:
                            if len(_BOARD_SCHEMA_READY) >= _BOARD_SCHEMA_CACHE_MAX:
                                _BOARD_SCHEMA_READY.clear()
                            _BOARD_SCHEMA_READY[file_key] = int(sv_row[0])
                except Exception:
                    pass
            return

    in_tx = bool(getattr(conn, "in_transaction", False))
    if not in_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        for ddl in _DDL_STATEMENTS:
            conn.execute(ddl)
        hook_ddl_row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'board_hook_intents'"
        ).fetchone()
        if hook_ddl_row and isinstance(hook_ddl_row[0], str) and "'uncertain'" not in hook_ddl_row[0]:
            conn.execute("DROP TABLE IF EXISTS board_hook_intents_migrated")
            conn.execute(
                """
                CREATE TABLE board_hook_intents_migrated (
                    delivery_key TEXT PRIMARY KEY,
                    event_id TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    recipient_id TEXT NOT NULL,
                    rule TEXT NOT NULL,
                    priority TEXT NOT NULL CHECK (priority IN ('normal', 'urgent')),
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    state TEXT NOT NULL CHECK (state IN ('pending', 'coalescing', 'sent', 'failed', 'missing_link', 'uncertain')),
                    send_after_ms INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    message_id TEXT,
                    last_error TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                """
                INSERT INTO board_hook_intents_migrated (
                    delivery_key, event_id, item_id, recipient_id, rule, priority,
                    payload_json, state, send_after_ms, attempts, message_id,
                    last_error, created_at_ms, updated_at_ms
                )
                SELECT
                    delivery_key, event_id, item_id, recipient_id, rule, priority,
                    payload_json, state, send_after_ms, attempts, message_id,
                    last_error, created_at_ms, updated_at_ms
                FROM board_hook_intents
                """
            )
            conn.execute("DROP TABLE board_hook_intents")
            conn.execute("ALTER TABLE board_hook_intents_migrated RENAME TO board_hook_intents")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_board_hook_intents_due ON board_hook_intents (state, send_after_ms)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_board_hook_intents_item ON board_hook_intents (item_id, recipient_id)"
            )
        act_cols = {row[1] for row in conn.execute("PRAGMA table_info(board_activity_events)").fetchall()}
        if "metadata_json" not in act_cols:
            conn.execute(
                "ALTER TABLE board_activity_events ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'"
            )
        cur_cols = {row[1] for row in conn.execute("PRAGMA table_info(board_pact_git_cursors)").fetchall()}
        if "ext_cursor_json" not in cur_cols:
            conn.execute("ALTER TABLE board_pact_git_cursors ADD COLUMN ext_cursor_json TEXT")
        if "pending_inputs_json" not in cur_cols:
            conn.execute(
                "ALTER TABLE board_pact_git_cursors ADD COLUMN pending_inputs_json TEXT NOT NULL DEFAULT '{}'"
            )
        jira_conn_cols = {row[1] for row in conn.execute("PRAGMA table_info(jira_connections)").fetchall()}
        for col_name, col_ddl in (
            ("status_mapping_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("cached_statuses_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("auth_state", "TEXT NOT NULL DEFAULT 'ok'"),
            ("auth_error", "TEXT"),
            ("last_pushed_count", "INTEGER NOT NULL DEFAULT 0"),
            ("last_pulled_count", "INTEGER NOT NULL DEFAULT 0"),
            ("total_pushed_count", "INTEGER NOT NULL DEFAULT 0"),
            ("total_pulled_count", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if col_name not in jira_conn_cols:
                conn.execute(f"ALTER TABLE jira_connections ADD COLUMN {col_name} {col_ddl}")
        jira_cfg_cols = {row[1] for row in conn.execute("PRAGMA table_info(jira_configs)").fetchall()}
        if "last_check_at_ms" not in jira_cfg_cols:
            conn.execute("ALTER TABLE jira_configs ADD COLUMN last_check_at_ms INTEGER")
        if "last_successful_check_at_ms" not in jira_cfg_cols:
            conn.execute("ALTER TABLE jira_configs ADD COLUMN last_successful_check_at_ms INTEGER")
        conn.execute(
            """
            UPDATE jira_configs
            SET last_successful_check_at_ms = COALESCE(last_successful_check_at_ms, last_sync_at_ms),
                last_check_at_ms = COALESCE(last_check_at_ms, last_sync_at_ms)
            WHERE last_sync_at_ms IS NOT NULL
              AND (last_check_at_ms IS NULL OR last_successful_check_at_ms IS NULL)
            """
        )
        jira_proj_cols = {row[1] for row in conn.execute("PRAGMA table_info(jira_project_links)").fetchall()}
        for col_name, col_ddl in (
            ("inbound_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (inbound_enabled IN (0, 1))"),
            ("inbound_since_ms", "INTEGER"),
            ("inbound_receiver", "INTEGER NOT NULL DEFAULT 0 CHECK (inbound_receiver IN (0, 1))"),
        ):
            if col_name not in jira_proj_cols:
                conn.execute(f"ALTER TABLE jira_project_links ADD COLUMN {col_name} {col_ddl}")
        jira_link_cols = {row[1] for row in conn.execute("PRAGMA table_info(jira_issue_links)").fetchall()}
        for col_name, col_ddl in (
            ("remote_status_id", "TEXT NOT NULL DEFAULT ''"),
            ("connection_id", "TEXT NOT NULL DEFAULT ''"),
            ("remote_title", "TEXT NOT NULL DEFAULT ''"),
            ("remote_description_md", "TEXT NOT NULL DEFAULT ''"),
            ("remote_description_adf_hash", "TEXT NOT NULL DEFAULT ''"),
            ("remote_description_lossy", "INTEGER NOT NULL DEFAULT 0 CHECK (remote_description_lossy IN (0, 1))"),
            ("remote_priority", "TEXT NOT NULL DEFAULT ''"),
            ("base_title", "TEXT NOT NULL DEFAULT ''"),
            ("base_description", "TEXT NOT NULL DEFAULT ''"),
            ("base_priority", "TEXT NOT NULL DEFAULT ''"),
            ("conflict_json", "TEXT NOT NULL DEFAULT ''"),
            ("external_reporter_json", "TEXT NOT NULL DEFAULT ''"),
            ("remote_assignee_account_id", "TEXT NOT NULL DEFAULT ''"),
            ("remote_assignee_name", "TEXT NOT NULL DEFAULT ''"),
            ("remote_assignee_avatar_url", "TEXT NOT NULL DEFAULT ''"),
            ("base_assignee_account_id", "TEXT NOT NULL DEFAULT ''"),
            ("base_owner", "TEXT NOT NULL DEFAULT ''"),
        ):
            if col_name not in jira_link_cols:
                conn.execute(f"ALTER TABLE jira_issue_links ADD COLUMN {col_name} {col_ddl}")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_jira_issue_links_conn ON jira_issue_links (connection_id, project_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_jira_issue_links_issue_id ON jira_issue_links (issue_id)"
        )
        # Seed jira_seen_issues from any pre-existing linked issues so disconnects/key rotations
        # never re-import issues created before inbound sync existed.
        conn.execute(
            """
            INSERT OR IGNORE INTO jira_seen_issues
            (site_url, issue_id, issue_key, item_id, project_id, origin, created_at_ms)
            SELECT RTRIM(c.site_url, '/'), l.issue_id, l.issue_key, l.item_id, l.project_id,
                   'lens', COALESCE(l.updated_at_ms, 0)
            FROM jira_issue_links l
            JOIN jira_configs c ON c.connection_id = l.connection_id
            WHERE l.issue_id <> '' AND c.site_url <> ''
            """
        )
        _ensure_perf_indexes(conn)
        migrate_legacy_board_schema(conn)
        repair_board_timestamps(conn)
        backfill_action_item_document_links(conn)
        already_brief_backfilled = conn.execute(
            "SELECT value FROM board_meta WHERE key = 'board_v2_brief_links_backfilled'"
        ).fetchone()
        if not (already_brief_backfilled and str(already_brief_backfilled[0]) == "1"):
            from lens.domains.board.brief_links import backfill_open_ticket_brief_links

            backfill_open_ticket_brief_links(conn)
        now_ts = time.time()
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_git_provenance', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_pact_ext_cursor', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_jira_v2_cols', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_jira_v3_multi', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_jira_v4_check_ts', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_perf_indexes_v1', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_perf_indexes_v2', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_jira_inbound_sync', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_jira_person_assignee', '1', ?)",
            (now_ts,),
        )
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_hook_intents_uncertain_state', '1', ?)",
            (now_ts,),
        )
        if not in_tx:
            conn.commit()
        if file_key is not None:
            try:
                sv_row = conn.execute("PRAGMA schema_version").fetchone()
                if sv_row is not None:
                    with _BOARD_SCHEMA_CACHE_LOCK:
                        if len(_BOARD_SCHEMA_READY) >= _BOARD_SCHEMA_CACHE_MAX:
                            _BOARD_SCHEMA_READY.clear()
                        _BOARD_SCHEMA_READY[file_key] = int(sv_row[0])
            except Exception:
                pass
    except Exception:
        if not in_tx:
            conn.rollback()
        raise
