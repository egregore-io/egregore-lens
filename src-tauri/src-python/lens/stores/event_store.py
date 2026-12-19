"""SQLite-backed append-only session event log.

The event log is the durable truth for UI-facing activity. It should stay
boring: append facts, query facts, never infer presentation state here.
"""

from __future__ import annotations

import json
import sqlite3
import time
import uuid
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any


from lens.protocol import TRANSIENT_EVENT_KINDS

SCHEMA_VERSION = 1
MAX_EVENT_PAYLOAD_BYTES = 256 * 1024
BLOCKED_EVENT_KINDS = TRANSIENT_EVENT_KINDS


def is_persistable_event_kind(kind: str) -> bool:
    """Return whether a UI event kind belongs in the durable event log."""

    return kind not in TRANSIENT_EVENT_KINDS


def _json_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def _json_loads(value: str) -> Any:
    return json.loads(value)


@dataclass(frozen=True)
class StoredSessionEvent:
    id: int
    event_id: str
    session_id: str
    seq: int
    kind: str
    timestamp_ms: int
    payload: dict[str, Any]
    turn_id: str | None = None
    cycle_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "event_id": self.event_id,
            "session_id": self.session_id,
            "seq": self.seq,
            "kind": self.kind,
            "timestamp_ms": self.timestamp_ms,
            "turn_id": self.turn_id,
            "cycle_id": self.cycle_id,
            "payload": self.payload,
        }


class SessionEventStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path

    def connect(self) -> sqlite3.Connection:
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="core",
            slug="session-event-store",
            tables=("schema_meta", "session_events"),
            durability="product",
            storage_class="durable",
            retention="keep",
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
            CREATE TABLE IF NOT EXISTS session_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT NOT NULL UNIQUE,
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                turn_id TEXT,
                cycle_id TEXT,
                timestamp_ms INTEGER NOT NULL,
                payload_json TEXT NOT NULL,
                UNIQUE (session_id, seq)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_session_events_session_seq
            ON session_events (session_id, seq)
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_session_events_turn
            ON session_events (session_id, turn_id)
            """
        )
        conn.execute(
            """
            INSERT INTO schema_meta (key, value)
            VALUES ('event_store_schema_version', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (str(SCHEMA_VERSION),),
        )

    def append(
        self,
        *,
        session_id: str,
        kind: str,
        payload: dict[str, Any],
        event_id: str | None = None,
        turn_id: str | None = None,
        cycle_id: str | None = None,
        timestamp_ms: int | None = None,
    ) -> StoredSessionEvent:
        if not session_id:
            raise ValueError("session_id is required")
        if not kind:
            raise ValueError("kind is required")
        if kind in BLOCKED_EVENT_KINDS:
            raise ValueError(f"{kind!r} events are live projections and must not be persisted")
        payload_json = _json_dumps(payload)
        payload_bytes = len(payload_json.encode("utf-8"))
        if payload_bytes > MAX_EVENT_PAYLOAD_BYTES:
            raise ValueError(
                f"event payload too large for {kind!r}: "
                f"{payload_bytes} bytes > {MAX_EVENT_PAYLOAD_BYTES}"
            )
        eid = event_id or uuid.uuid4().hex
        ts = timestamp_ms or int(time.time() * 1000)

        with closing(self.connect()) as conn, conn:
            existing = conn.execute(
                "SELECT * FROM session_events WHERE event_id = ?",
                (eid,),
            ).fetchone()
            if existing is not None:
                return self._row_to_event(existing)

            next_seq = int(
                conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM session_events WHERE session_id = ?",
                    (session_id,),
                ).fetchone()[0]
            )
            conn.execute(
                """
                INSERT INTO session_events (
                    event_id,
                    session_id,
                    seq,
                    kind,
                    turn_id,
                    cycle_id,
                    timestamp_ms,
                    payload_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    eid,
                    session_id,
                    next_seq,
                    kind,
                    turn_id,
                    cycle_id,
                    ts,
                    payload_json,
                ),
            )
            row = conn.execute(
                "SELECT * FROM session_events WHERE event_id = ?",
                (eid,),
            ).fetchone()
        return self._row_to_event(row)

    def list_after(
        self,
        session_id: str,
        *,
        after_seq: int = 0,
        limit: int = 500,
    ) -> list[StoredSessionEvent]:
        with closing(self.connect()) as conn, conn:
            rows = conn.execute(
                """
                SELECT *
                FROM session_events
                WHERE session_id = ? AND seq > ?
                ORDER BY seq ASC
                LIMIT ?
                """,
                (session_id, after_seq, limit),
            ).fetchall()
        return [self._row_to_event(row) for row in rows]

    def list_kinds_after(
        self,
        session_id: str,
        kinds: list[str],
        *,
        after_seq: int = 0,
        limit: int = 500,
    ) -> list[StoredSessionEvent]:
        if not kinds:
            return []
        placeholders = ",".join("?" for _ in kinds)
        with closing(self.connect()) as conn, conn:
            rows = conn.execute(
                f"""
                SELECT *
                FROM session_events
                WHERE session_id = ?
                  AND seq > ?
                  AND kind IN ({placeholders})
                ORDER BY seq ASC
                LIMIT ?
                """,
                (session_id, after_seq, *kinds, limit),
            ).fetchall()
        return [self._row_to_event(row) for row in rows]

    def window(
        self,
        session_id: str,
        *,
        anchor_seq: int | None = None,
        before: int = 80,
        after: int = 80,
    ) -> list[StoredSessionEvent]:
        with closing(self.connect()) as conn, conn:
            if anchor_seq is None:
                rows = conn.execute(
                    """
                    SELECT *
                    FROM session_events
                    WHERE session_id = ?
                    ORDER BY seq DESC
                    LIMIT ?
                    """,
                    (session_id, before + after),
                ).fetchall()
                return [self._row_to_event(row) for row in reversed(rows)]

            start = max(1, anchor_seq - before)
            end = anchor_seq + after
            rows = conn.execute(
                """
                SELECT *
                FROM session_events
                WHERE session_id = ? AND seq BETWEEN ? AND ?
                ORDER BY seq ASC
                """,
                (session_id, start, end),
            ).fetchall()
        return [self._row_to_event(row) for row in rows]

    def latest_seq(self, session_id: str) -> int:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                """
                SELECT COALESCE(MAX(seq), 0) AS latest_seq
                FROM session_events
                WHERE session_id = ?
                """,
                (session_id,),
            ).fetchone()
        return int(row["latest_seq"] or 0) if row is not None else 0

    def count_kinds(self, session_id: str, kinds: list[str]) -> int:
        if not kinds:
            return 0
        placeholders = ",".join("?" for _ in kinds)
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                f"""
                SELECT COUNT(*) AS count
                FROM session_events
                WHERE session_id = ?
                  AND kind IN ({placeholders})
                """,
                (session_id, *kinds),
            ).fetchone()
        return int(row["count"] or 0) if row is not None else 0

    def delete_turn(self, session_id: str, turn_id: str) -> int:
        """Remove events for an abandoned turn before it produced output."""

        if not session_id or not turn_id:
            return 0
        with closing(self.connect()) as conn, conn:
            cursor = conn.execute(
                """
                DELETE FROM session_events
                WHERE session_id = ? AND turn_id = ?
                """,
                (session_id, turn_id),
            )
            return int(cursor.rowcount or 0)

    @staticmethod
    def _row_to_event(row: sqlite3.Row) -> StoredSessionEvent:
        return StoredSessionEvent(
            id=int(row["id"]),
            event_id=str(row["event_id"]),
            session_id=str(row["session_id"]),
            seq=int(row["seq"]),
            kind=str(row["kind"]),
            turn_id=row["turn_id"],
            cycle_id=row["cycle_id"],
            timestamp_ms=int(row["timestamp_ms"]),
            payload=_json_loads(str(row["payload_json"])),
        )
