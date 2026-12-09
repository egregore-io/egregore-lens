"""The transient per-store queue (T-1170 plan §6, §8).

Tables live in the SAME SQLite file as the data the events describe, so the data
write, the lane sequence bump and the queue insert commit in one transaction.
Rows are deleted as soon as every required subscriber has them; nothing here is
a log.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from lens.bus.envelope import Envelope, uuid7_hex

SCHEMA = """
CREATE TABLE IF NOT EXISTS lens_bus_queue (
    lane TEXT NOT NULL,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    envelope_json TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (lane, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lens_bus_lane_heads (
    lane TEXT PRIMARY KEY,
    epoch TEXT NOT NULL,
    head_seq INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lens_bus_tombstones (
    lane TEXT NOT NULL,
    key TEXT NOT NULL,
    last_seq INTEGER NOT NULL,
    deleted_at_ms INTEGER NOT NULL,
    PRIMARY KEY (lane, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lens_bus_tombstone_floor (
    lane TEXT PRIMARY KEY,
    floor_seq INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lens_bus_sub_acks (
    lane TEXT NOT NULL,
    subscriber TEXT NOT NULL,
    acked_seq INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    expired_at_ms INTEGER,
    PRIMARY KEY (lane, subscriber)
) WITHOUT ROWID;
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def _require_transaction(conn: sqlite3.Connection) -> None:
    if not conn.in_transaction:
        raise RuntimeError("lens bus: append must run inside the caller's write transaction")


def next_seq(conn: sqlite3.Connection, lane: str) -> tuple[str, int]:
    """Bump and return ``(epoch, seq)`` for ``lane`` inside the open transaction.

    SQLite's write lock makes this the sequencer: two processes can never
    receive the same number, and a rolled-back write takes its number with it."""
    _require_transaction(conn)
    row = conn.execute(
        "UPDATE lens_bus_lane_heads SET head_seq = head_seq + 1 WHERE lane = ? RETURNING epoch, head_seq",
        (lane,),
    ).fetchone()
    if row is not None:
        return str(row[0]), int(row[1])
    epoch = "ep_" + uuid7_hex()
    conn.execute("INSERT INTO lens_bus_lane_heads (lane, epoch, head_seq) VALUES (?, ?, 1)", (lane, epoch))
    return epoch, 1


def insert(conn: sqlite3.Connection, envelope: Envelope, created_ms: int) -> int:
    _require_transaction(conn)
    body = json.dumps(envelope.to_wire(), separators=(",", ":"), ensure_ascii=False)
    size = len(body.encode("utf-8"))
    conn.execute(
        "INSERT INTO lens_bus_queue (lane, seq, id, envelope_json, bytes, created_ms) VALUES (?, ?, ?, ?, ?, ?)",
        (envelope.lane, envelope.seq, envelope.id, body, size, created_ms),
    )
    return size


def record_tombstone(conn: sqlite3.Connection, lane: str, key: str, seq: int, now_ms: int) -> None:
    """A deleted record leaves ``(key, last_seq)`` so a resuming view learns of
    the deletion from the tables, not from a kept log (plan §7)."""
    _require_transaction(conn)
    conn.execute(
        "INSERT INTO lens_bus_tombstones (lane, key, last_seq, deleted_at_ms) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(lane, key) DO UPDATE SET last_seq = excluded.last_seq, deleted_at_ms = excluded.deleted_at_ms",
        (lane, key, seq, now_ms),
    )


def tombstones_after(conn: sqlite3.Connection, lane: str, after_seq: int) -> list[tuple[str, int, int]]:
    return [
        (str(r[0]), int(r[1]), int(r[2]))
        for r in conn.execute(
            "SELECT key, last_seq, deleted_at_ms FROM lens_bus_tombstones WHERE lane = ? AND last_seq > ? ORDER BY last_seq",
            (lane, after_seq),
        )
    ]


def tombstone_floor(conn: sqlite3.Connection, lane: str) -> int:
    row = conn.execute("SELECT floor_seq FROM lens_bus_tombstone_floor WHERE lane = ?", (lane,)).fetchone()
    return 0 if row is None else int(row[0])


def prune_tombstones(conn: sqlite3.Connection, older_than_ms: int) -> int:
    """Drop tombstones past the 30-day horizon; a cursor at or below the
    pruned seq must reload fully."""
    rows = conn.execute(
        "SELECT lane, MAX(last_seq) FROM lens_bus_tombstones WHERE deleted_at_ms < ? GROUP BY lane", (older_than_ms,)
    ).fetchall()
    if not rows:
        return 0
    for lane, max_seq in rows:
        conn.execute(
            "INSERT INTO lens_bus_tombstone_floor (lane, floor_seq) VALUES (?, ?) "
            "ON CONFLICT(lane) DO UPDATE SET floor_seq = MAX(floor_seq, excluded.floor_seq)",
            (lane, int(max_seq)),
        )
    cur = conn.execute("DELETE FROM lens_bus_tombstones WHERE deleted_at_ms < ?", (older_than_ms,))
    return int(cur.rowcount or 0)


def head(conn: sqlite3.Connection, lane: str) -> tuple[str | None, int]:
    row = conn.execute("SELECT epoch, head_seq FROM lens_bus_lane_heads WHERE lane = ?", (lane,)).fetchone()
    return (None, 0) if row is None else (str(row[0]), int(row[1]))


class Store:
    """One SQLite file holding data plus its lanes' transient queue."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.path), timeout=10, isolation_level=None, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=10000")
        ensure_schema(self._conn)

    @property
    def conn(self) -> sqlite3.Connection:
        return self._conn

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            yield self._conn
        except BaseException:
            self._conn.execute("ROLLBACK")
            raise
        else:
            self._conn.execute("COMMIT")

    def data_version(self) -> int:
        return int(self._conn.execute("PRAGMA data_version").fetchone()[0])

    def queued_lanes(self) -> list[str]:
        return [str(r[0]) for r in self._conn.execute("SELECT DISTINCT lane FROM lens_bus_queue")]

    def rows_after(self, lane: str, after_seq: int, limit: int = 500) -> list[tuple[int, str, int, int]]:
        return [
            (int(r[0]), str(r[1]), int(r[2]), int(r[3]))
            for r in self._conn.execute(
                "SELECT seq, envelope_json, bytes, created_ms FROM lens_bus_queue WHERE lane = ? AND seq > ? ORDER BY seq LIMIT ?",
                (lane, after_seq, limit),
            )
        ]

    def min_seq(self, lane: str) -> int | None:
        row = self._conn.execute("SELECT MIN(seq) FROM lens_bus_queue WHERE lane = ?", (lane,)).fetchone()
        return None if row is None or row[0] is None else int(row[0])

    def head(self, lane: str) -> tuple[str | None, int]:
        return head(self._conn, lane)

    def total_bytes(self) -> int:
        row = self._conn.execute("SELECT COALESCE(SUM(bytes), 0) FROM lens_bus_queue").fetchone()
        return int(row[0])

    def lane_stats(self) -> list[tuple[str, int, int, int | None]]:
        """``(lane, depth, bytes, oldest_created_ms)`` per lane with queued rows."""
        return [
            (str(r[0]), int(r[1]), int(r[2]), None if r[3] is None else int(r[3]))
            for r in self._conn.execute(
                "SELECT lane, COUNT(*), SUM(bytes), MIN(created_ms) FROM lens_bus_queue GROUP BY lane"
            )
        ]

    def delete_through(self, lane: str, seq: int) -> int:
        cur = self._conn.execute("DELETE FROM lens_bus_queue WHERE lane = ? AND seq <= ?", (lane, seq))
        return int(cur.rowcount or 0)

    # -- required subscribers' acks ------------------------------------------
    def ack_row(self, lane: str, subscriber: str) -> tuple[int, str] | None:
        row = self._conn.execute(
            "SELECT acked_seq, state FROM lens_bus_sub_acks WHERE lane = ? AND subscriber = ?", (lane, subscriber)
        ).fetchone()
        return None if row is None else (int(row[0]), str(row[1]))

    def set_ack(self, lane: str, subscriber: str, seq: int, state: str = "active", expired_at_ms: int | None = None) -> None:
        self._conn.execute(
            "INSERT INTO lens_bus_sub_acks (lane, subscriber, acked_seq, state, expired_at_ms) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(lane, subscriber) DO UPDATE SET acked_seq = excluded.acked_seq, state = excluded.state, "
            "expired_at_ms = excluded.expired_at_ms",
            (lane, subscriber, seq, state, expired_at_ms),
        )

    def drop_ack(self, lane: str, subscriber: str) -> None:
        self._conn.execute("DELETE FROM lens_bus_sub_acks WHERE lane = ? AND subscriber = ?", (lane, subscriber))

    def close(self) -> None:
        try:
            self._conn.close()
        except sqlite3.Error:
            pass
