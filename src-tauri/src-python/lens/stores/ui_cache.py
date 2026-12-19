"""Compact per-session UI cache.

This cache is the fast paint path. It stores small materialized UI state and
virtualized row windows; raw/heavy facts belong in event_store.py.
"""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any


SCHEMA_VERSION = 1


def _row_cache_key(session_id: str, surface: str, row_id: str) -> str:
    return f"{session_id}\0{surface}\0{row_id}"


def _json_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def _json_loads(value: str | None, fallback: Any) -> Any:
    if not value:
        return fallback
    return json.loads(value)


@dataclass(frozen=True)
class UiRow:
    row_id: str
    session_id: str
    surface: str
    seq: int
    kind: str
    payload: dict[str, Any]
    event_start_id: int | None = None
    event_end_id: int | None = None
    created_at_ms: int = 0
    updated_at_ms: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "row_id": self.row_id,
            "session_id": self.session_id,
            "surface": self.surface,
            "seq": self.seq,
            "kind": self.kind,
            "payload": self.payload,
            "event_start_id": self.event_start_id,
            "event_end_id": self.event_end_id,
            "created_at_ms": self.created_at_ms,
            "updated_at_ms": self.updated_at_ms,
        }


class SessionUiCache:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path

    def connect(self) -> sqlite3.Connection:
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="core",
            slug="session-ui-cache",
            tables=("schema_meta",),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            path_override=Path(self.db_path),
        )
        conn = handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level="",
            synchronous="NORMAL",
            journal_mode="WAL",
        )
        try:
            conn.row_factory = sqlite3.Row
            self._migrate(conn)
        except BaseException:
            conn.close()
            raise
        return conn

    def _migrate(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_ui_state (
                session_id TEXT PRIMARY KEY,
                version INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                active_surface TEXT,
                maximized_surface TEXT,
                layout_json TEXT NOT NULL,
                counters_json TEXT NOT NULL,
                selection_json TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_ui_surface_state (
                session_id TEXT NOT NULL,
                surface TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                state_json TEXT NOT NULL,
                viewport_json TEXT NOT NULL,
                PRIMARY KEY (session_id, surface)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS session_ui_rows (
                cache_key TEXT PRIMARY KEY,
                row_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                surface TEXT NOT NULL,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                event_start_id INTEGER,
                event_end_id INTEGER,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                UNIQUE (session_id, surface, seq)
            )
            """
        )
        self._migrate_session_ui_rows_identity(conn)
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_session_ui_rows_surface_seq
            ON session_ui_rows (session_id, surface, seq)
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_session_ui_rows_surface_row_id
            ON session_ui_rows (session_id, surface, row_id)
            """
        )
        conn.execute(
            """
            INSERT INTO schema_meta (key, value)
            VALUES ('ui_cache_schema_version', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (str(SCHEMA_VERSION),),
        )

    def _migrate_session_ui_rows_identity(self, conn: sqlite3.Connection) -> None:
        """Scope row storage identity by session.

        Chat rows use user-facing row ids like ``chat:message:<message_id>``.
        Forked/branched sessions intentionally share historical message ids,
        so row_id cannot be the durable primary key. Older dev databases used
        row_id as the primary key, which let one session overwrite another's
        cached transcript rows and forced Lens back through PACT hydration.
        """
        columns = conn.execute("PRAGMA table_info(session_ui_rows)").fetchall()
        if any(str(column["name"]) == "cache_key" for column in columns):
            return

        conn.execute("ALTER TABLE session_ui_rows RENAME TO session_ui_rows_old")
        conn.execute(
            """
            CREATE TABLE session_ui_rows (
                cache_key TEXT PRIMARY KEY,
                row_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                surface TEXT NOT NULL,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                event_start_id INTEGER,
                event_end_id INTEGER,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                UNIQUE (session_id, surface, seq)
            )
            """
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO session_ui_rows (
                cache_key,
                row_id,
                session_id,
                surface,
                seq,
                kind,
                payload_json,
                event_start_id,
                event_end_id,
                created_at_ms,
                updated_at_ms
            )
            SELECT
                session_id || char(0) || surface || char(0) || row_id,
                row_id,
                session_id,
                surface,
                seq,
                kind,
                payload_json,
                event_start_id,
                event_end_id,
                created_at_ms,
                updated_at_ms
            FROM session_ui_rows_old
            """
        )
        conn.execute("DROP TABLE session_ui_rows_old")

    def upsert_state(
        self,
        session_id: str,
        *,
        active_surface: str | None = None,
        maximized_surface: str | None = None,
        layout: dict[str, Any] | None = None,
        counters: dict[str, Any] | None = None,
        selection: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = int(time.time() * 1000)
        row_payload = payload or {}
        with closing(self.connect()) as conn, conn:
            existing = conn.execute(
                "SELECT * FROM session_ui_state WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            previous_layout = (
                _json_loads(existing["layout_json"], {}) if existing else {}
            )
            previous_counters = (
                _json_loads(existing["counters_json"], {}) if existing else {}
            )
            previous_selection = (
                _json_loads(existing["selection_json"], {}) if existing else {}
            )
            previous_payload = (
                _json_loads(existing["payload_json"], {}) if existing else {}
            )
            merged_layout = {**previous_layout, **(layout or {})}
            merged_counters = {**previous_counters, **(counters or {})}
            merged_selection = {**previous_selection, **(selection or {})}
            merged_payload = {**previous_payload, **row_payload}
            conn.execute(
                """
                INSERT INTO session_ui_state (
                    session_id,
                    version,
                    updated_at_ms,
                    active_surface,
                    maximized_surface,
                    layout_json,
                    counters_json,
                    selection_json,
                    payload_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    version = excluded.version,
                    updated_at_ms = excluded.updated_at_ms,
                    active_surface = excluded.active_surface,
                    maximized_surface = excluded.maximized_surface,
                    layout_json = excluded.layout_json,
                    counters_json = excluded.counters_json,
                    selection_json = excluded.selection_json,
                    payload_json = excluded.payload_json
                """,
                (
                    session_id,
                    SCHEMA_VERSION,
                    now,
                    active_surface if active_surface is not None else (existing["active_surface"] if existing else None),
                    maximized_surface if maximized_surface is not None else (existing["maximized_surface"] if existing else None),
                    _json_dumps(merged_layout),
                    _json_dumps(merged_counters),
                    _json_dumps(merged_selection),
                    _json_dumps(merged_payload),
                ),
            )
        return self.get_state(session_id) or {}

    def get_state(self, session_id: str) -> dict[str, Any] | None:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                "SELECT * FROM session_ui_state WHERE session_id = ?",
                (session_id,),
            ).fetchone()
        if row is None:
            return None
        return {
            "session_id": row["session_id"],
            "version": row["version"],
            "updated_at_ms": row["updated_at_ms"],
            "active_surface": row["active_surface"],
            "maximized_surface": row["maximized_surface"],
            "layout": _json_loads(row["layout_json"], {}),
            "counters": _json_loads(row["counters_json"], {}),
            "selection": _json_loads(row["selection_json"], {}),
            "payload": _json_loads(row["payload_json"], {}),
        }

    def upsert_surface_state(
        self,
        session_id: str,
        surface: str,
        *,
        state: dict[str, Any] | None = None,
        viewport: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = int(time.time() * 1000)
        with closing(self.connect()) as conn, conn:
            conn.execute(
                """
                INSERT INTO session_ui_surface_state (
                    session_id,
                    surface,
                    updated_at_ms,
                    state_json,
                    viewport_json
                )
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(session_id, surface) DO UPDATE SET
                    updated_at_ms = excluded.updated_at_ms,
                    state_json = excluded.state_json,
                    viewport_json = excluded.viewport_json
                """,
                (
                    session_id,
                    surface,
                    now,
                    _json_dumps(state or {}),
                    _json_dumps(viewport or {}),
                ),
            )
        return self.get_surface_state(session_id, surface) or {}

    def get_surface_state(self, session_id: str, surface: str) -> dict[str, Any] | None:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                """
                SELECT *
                FROM session_ui_surface_state
                WHERE session_id = ? AND surface = ?
                """,
                (session_id, surface),
            ).fetchone()
        if row is None:
            return None
        return {
            "session_id": row["session_id"],
            "surface": row["surface"],
            "updated_at_ms": row["updated_at_ms"],
            "state": _json_loads(row["state_json"], {}),
            "viewport": _json_loads(row["viewport_json"], {}),
        }

    def upsert_row(
        self,
        *,
        session_id: str,
        surface: str,
        row_id: str,
        seq: int,
        kind: str,
        payload: dict[str, Any],
        event_start_id: int | None = None,
        event_end_id: int | None = None,
    ) -> UiRow:
        now = int(time.time() * 1000)
        cache_key = _row_cache_key(session_id, surface, row_id)
        with closing(self.connect()) as conn, conn:
            conn.execute(
                """
                DELETE FROM session_ui_rows
                WHERE session_id = ?
                  AND surface = ?
                  AND seq = ?
                  AND cache_key <> ?
                """,
                (session_id, surface, seq, cache_key),
            )
            existing = conn.execute(
                "SELECT created_at_ms FROM session_ui_rows WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
            created_at_ms = int(existing["created_at_ms"]) if existing else now
            conn.execute(
                """
                INSERT INTO session_ui_rows (
                    cache_key,
                    row_id,
                    session_id,
                    surface,
                    seq,
                    kind,
                    payload_json,
                    event_start_id,
                    event_end_id,
                    created_at_ms,
                    updated_at_ms
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    row_id = excluded.row_id,
                    session_id = excluded.session_id,
                    surface = excluded.surface,
                    seq = excluded.seq,
                    kind = excluded.kind,
                    payload_json = excluded.payload_json,
                    event_start_id = excluded.event_start_id,
                    event_end_id = excluded.event_end_id,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    cache_key,
                    row_id,
                    session_id,
                    surface,
                    seq,
                    kind,
                    _json_dumps(payload),
                    event_start_id,
                    event_end_id,
                    created_at_ms,
                    now,
                ),
            )
            row = conn.execute(
                "SELECT * FROM session_ui_rows WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
        return self._row_to_ui_row(row)

    def replace_rows(
        self,
        *,
        session_id: str,
        surface: str,
        rows: list[dict[str, Any]],
    ) -> list[UiRow]:
        """Replace one materialized surface with exactly these rows."""
        now = int(time.time() * 1000)
        with closing(self.connect()) as conn, conn:
            conn.execute(
                """
                DELETE FROM session_ui_rows
                WHERE session_id = ? AND surface = ?
                """,
                (session_id, surface),
            )
            seen_cache_keys: dict[str, int] = {}
            for row in rows:
                row_id = str(row.get("row_id") or "")
                if not row_id:
                    continue
                seq = int(row.get("seq") or 0)
                kind = str(row.get("kind") or "row")
                payload = row.get("payload")
                if not isinstance(payload, dict):
                    payload = {}
                cache_key = _row_cache_key(session_id, surface, row_id)
                seen = seen_cache_keys.get(cache_key, 0)
                seen_cache_keys[cache_key] = seen + 1
                if seen:
                    cache_key = f"{cache_key}\0dup{seen}"
                conn.execute(
                    """
                    INSERT INTO session_ui_rows (
                        cache_key,
                        row_id,
                        session_id,
                        surface,
                        seq,
                        kind,
                        payload_json,
                        event_start_id,
                        event_end_id,
                        created_at_ms,
                        updated_at_ms
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        cache_key,
                        row_id,
                        session_id,
                        surface,
                        seq,
                        kind,
                        _json_dumps(payload),
                        row.get("event_start_id"),
                        row.get("event_end_id"),
                        now,
                        now,
                    ),
                )
            stored = conn.execute(
                """
                SELECT *
                FROM session_ui_rows
                WHERE session_id = ? AND surface = ?
                ORDER BY seq ASC
                """,
                (session_id, surface),
            ).fetchall()
        return [self._row_to_ui_row(row) for row in stored]

    def row_window(
        self,
        session_id: str,
        surface: str,
        *,
        anchor_row_id: str | None = None,
        anchor_seq: int | None = None,
        stick_to_end: bool = False,
        before: int = 80,
        after: int = 80,
    ) -> list[UiRow]:
        with closing(self.connect()) as conn, conn:
            resolved_anchor = anchor_seq
            if anchor_row_id is not None:
                row = conn.execute(
                    """
                    SELECT seq
                    FROM session_ui_rows
                    WHERE session_id = ? AND surface = ? AND row_id = ?
                    """,
                    (session_id, surface, anchor_row_id),
                ).fetchone()
                if row is not None:
                    resolved_anchor = int(row["seq"])

            if stick_to_end or resolved_anchor is None:
                rows = conn.execute(
                    """
                    SELECT *
                    FROM session_ui_rows
                    WHERE session_id = ? AND surface = ?
                    ORDER BY seq DESC
                    LIMIT ?
                    """,
                    (session_id, surface, before + after),
                ).fetchall()
                return [self._row_to_ui_row(row) for row in reversed(rows)]

            start = max(1, resolved_anchor - before)
            end = resolved_anchor + after
            rows = conn.execute(
                """
                SELECT *
                FROM session_ui_rows
                WHERE session_id = ? AND surface = ? AND seq BETWEEN ? AND ?
                ORDER BY seq ASC
                """,
                (session_id, surface, start, end),
            ).fetchall()
        return [self._row_to_ui_row(row) for row in rows]

    @staticmethod
    def _row_to_ui_row(row: sqlite3.Row) -> UiRow:
        return UiRow(
            row_id=str(row["row_id"]),
            session_id=str(row["session_id"]),
            surface=str(row["surface"]),
            seq=int(row["seq"]),
            kind=str(row["kind"]),
            payload=_json_loads(row["payload_json"], {}),
            event_start_id=row["event_start_id"],
            event_end_id=row["event_end_id"],
            created_at_ms=int(row["created_at_ms"]),
            updated_at_ms=int(row["updated_at_ms"]),
        )
