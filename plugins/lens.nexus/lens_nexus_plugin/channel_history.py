"""Persisted channel history cache for the Lens Nexus plugin (T-200).

Lens keeps a bounded local copy of each channel's newest messages in its own
plugin storage (`channel-history.sqlite3`), keyed by (Gateway URL, proved local
operator), so:
- opening a channel paints immediately from Lens's copy (including after a
  restart) and reconciles with the Gateway in the background;
- switching channels never blanks the transcript;
- edits and deletions upstream are reconciled cleanly;
- another Gateway or operator account never sees this viewer's copy.
"""

from __future__ import annotations

import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time
from typing import Any, Callable, Iterable

from lens_nexus.config import normalize_gateway_url

#: Maximum messages retained per (viewer, channel); oldest dropped first.
CHANNEL_HISTORY_LIMIT = 200

#: Maximum channels retained per viewer; least recently updated dropped first.
CHANNEL_CAPACITY = 128

#: Maximum viewers (Gateway + operator pairs) retained; oldest dropped first.
VIEWER_CAPACITY = 32

_KNOWN_ENTRY_FIELDS = frozenset({"messageId", "from", "when", "summary", "body"})


def channel_viewer(gateway: str, name: str, project: str) -> str:
    """Opaque viewer key for this Gateway and proved local operator.
    Never exposed to the renderer."""
    encoded = json.dumps(
        [
            "nexus-channel-history-viewer-v1",
            normalize_gateway_url(gateway),
            ["local-operator", name, project],
        ],
        ensure_ascii=True,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


def encode_cursor(when: int, message_id: str) -> str:
    """The Gateway's opaque message cursor for one message (its forward
    ``after`` / backward ``before`` history parameter)."""
    raw = json.dumps({"v": 1, "at": int(when), "id": message_id}, separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def is_after(entry: dict[str, Any], when: int, message_id: str) -> bool:
    """True when ``entry`` sorts strictly after the anchor message, in the
    Gateway's own order (time, then message id)."""
    entry_when = int(entry.get("when", 0))
    if entry_when != when:
        return entry_when > when
    mid = entry.get("messageId")
    return isinstance(mid, str) and mid > message_id


def _entry_key(entry: dict[str, Any]) -> str:
    mid = entry.get("messageId")
    if isinstance(mid, str) and mid.strip():
        return f"id:{mid.strip()}"
    sender = str(entry.get("from", ""))
    when = int(entry.get("when", 0))
    body = str(entry.get("body", ""))
    digest = hashlib.sha256(body.encode("utf-8", errors="replace")).hexdigest()[:16]
    return f"ts:{when}:{sender}:{digest}"


def _entry_row(viewer: str, channel: str, entry: dict[str, Any]) -> tuple[Any, ...]:
    key = _entry_key(entry)
    mid = entry.get("messageId")
    mid_str = mid.strip() if isinstance(mid, str) and mid.strip() else None
    sender = str(entry.get("from", ""))
    when = int(entry.get("when", 0))
    summary = entry.get("summary")
    summary_str = summary if isinstance(summary, str) else None
    body = str(entry.get("body", ""))
    extra = {k: v for k, v in entry.items() if k not in _KNOWN_ENTRY_FIELDS}
    extra_json = json.dumps(extra, ensure_ascii=True, separators=(",", ":")) if extra else None
    return (viewer, channel, key, mid_str, sender, when, summary_str, body, extra_json)


def _row_to_entry(row: tuple[Any, ...]) -> dict[str, Any]:
    mid, sender, when_ms, summary, body, extra_json = row
    entry: dict[str, Any] = {
        "messageId": mid,
        "from": sender,
        "when": int(when_ms),
        "summary": summary,
        "body": body,
    }
    if extra_json:
        try:
            extra = json.loads(extra_json)
            if isinstance(extra, dict):
                for k, v in extra.items():
                    if k not in _KNOWN_ENTRY_FIELDS:
                        entry[k] = v
        except json.JSONDecodeError:
            pass
    return entry


_INITIALIZED_DBS: set[tuple[str, int, int]] = set()


class ChannelHistoryStore:
    def __init__(
        self,
        directory: Path,
        *,
        host_data: Any = None,
        max_messages_per_channel: int = CHANNEL_HISTORY_LIMIT,
        max_channels_per_viewer: int = CHANNEL_CAPACITY,
        max_viewers: int = VIEWER_CAPACITY,
    ):
        from lens.plugin.data import open_relational_handle

        self.path = directory / "channel-history.sqlite3"
        self.max_messages_per_channel = max(1, int(max_messages_per_channel))
        self.max_channels_per_viewer = max(1, int(max_channels_per_viewer))
        self.max_viewers = max(1, int(max_viewers))
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="channel-history",
            tables=("channel_history_meta", "channel_history_messages"),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            host_data=host_data,
            path_override=self.path,
        )

    @contextmanager
    def _db(self):
        connection = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level=None,
            synchronous="NORMAL",
            journal_mode=None,
        )
        db_key = self._handle.stat_key()
        try:
            # Rebuildable local display cache: NORMAL is WAL-safe and avoids a
            # full disk fsync on every channel sync.
            if db_key is None or db_key not in _INITIALIZED_DBS:
                connection.execute("PRAGMA journal_mode=WAL")
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS channel_history_meta (
                        viewer TEXT NOT NULL,
                        channel TEXT NOT NULL,
                        updated_at INTEGER NOT NULL,
                        PRIMARY KEY(viewer, channel)
                    )"""
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS channel_history_messages (
                        viewer TEXT NOT NULL,
                        channel TEXT NOT NULL,
                        entry_key TEXT NOT NULL,
                        message_id TEXT,
                        sender TEXT NOT NULL,
                        when_ms INTEGER NOT NULL,
                        summary TEXT,
                        body TEXT NOT NULL,
                        extra_json TEXT,
                        PRIMARY KEY(viewer, channel, entry_key)
                    )"""
                )
                connection.execute(
                    """CREATE INDEX IF NOT EXISTS channel_history_order
                        ON channel_history_messages(viewer, channel, when_ms, entry_key)"""
                )
                _INITIALIZED_DBS.add(db_key)
            yield connection
        finally:
            connection.close()

    def read(self, viewer: str, channel: str, *, limit: int = CHANNEL_HISTORY_LIMIT) -> list[dict[str, Any]]:
        if not self.path.exists():
            return []
        capped = max(1, min(int(limit), self.max_messages_per_channel))
        with self._db() as conn:
            rows = conn.execute(
                """SELECT message_id, sender, when_ms, summary, body, extra_json
                   FROM (
                     SELECT message_id, sender, when_ms, summary, body, extra_json, entry_key
                     FROM channel_history_messages
                     WHERE viewer = ? AND channel = ?
                     ORDER BY when_ms DESC, entry_key DESC
                     LIMIT ?
                   )
                   ORDER BY when_ms ASC, entry_key ASC""",
                (viewer, channel, capped),
            ).fetchall()
        return [_row_to_entry(row) for row in rows]

    def newest_when(self, viewer: str, channel: str) -> int | None:
        if not self.path.exists():
            return None
        with self._db() as conn:
            row = conn.execute(
                "SELECT MAX(when_ms) FROM channel_history_messages WHERE viewer = ? AND channel = ?",
                (viewer, channel),
            ).fetchone()
        return int(row[0]) if row and row[0] is not None else None

    def _prune(self, conn: sqlite3.Connection, viewer: str, channel: str) -> None:
        # 1. Trim per-channel messages to newest max_messages_per_channel.
        conn.execute(
            """DELETE FROM channel_history_messages
               WHERE viewer = ? AND channel = ? AND entry_key NOT IN (
                 SELECT entry_key FROM channel_history_messages
                 WHERE viewer = ? AND channel = ?
                 ORDER BY when_ms DESC, entry_key DESC
                 LIMIT ?
               )""",
            (viewer, channel, viewer, channel, self.max_messages_per_channel),
        )
        # 2. Trim per-viewer channels to max_channels_per_viewer.
        stale_channels = [
            row[0]
            for row in conn.execute(
                """SELECT channel FROM channel_history_meta
                   WHERE viewer = ?
                   ORDER BY updated_at DESC, channel DESC
                   LIMIT -1 OFFSET ?""",
                (viewer, self.max_channels_per_viewer),
            ).fetchall()
        ]
        for old_channel in stale_channels:
            conn.execute(
                "DELETE FROM channel_history_messages WHERE viewer = ? AND channel = ?",
                (viewer, old_channel),
            )
            conn.execute(
                "DELETE FROM channel_history_meta WHERE viewer = ? AND channel = ?",
                (viewer, old_channel),
            )
        # 3. Trim viewers to max_viewers.
        stale_viewers = [
            row[0]
            for row in conn.execute(
                """SELECT viewer FROM channel_history_meta
                   GROUP BY viewer
                   ORDER BY MAX(updated_at) DESC, viewer DESC
                   LIMIT -1 OFFSET ?""",
                (self.max_viewers,),
            ).fetchall()
        ]
        for old_viewer in stale_viewers:
            conn.execute(
                "DELETE FROM channel_history_messages WHERE viewer = ?",
                (old_viewer,),
            )
            conn.execute(
                "DELETE FROM channel_history_meta WHERE viewer = ?",
                (old_viewer,),
            )

    def merge_after(
        self,
        viewer: str,
        channel: str,
        entries: Iterable[dict[str, Any]],
        *,
        current: Callable[[], bool] | None = None,
    ) -> bool:
        """Upsert newer/updated messages into the stored copy without removing
        older cached messages."""
        rows = [_entry_row(viewer, channel, entry) for entry in entries]
        now_ms = int(time.time() * 1000)
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                if current is not None and not current():
                    conn.execute("ROLLBACK")
                    return False
                if rows:
                    conn.executemany(
                        """INSERT INTO channel_history_messages
                             (viewer, channel, entry_key, message_id, sender, when_ms, summary, body, extra_json)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(viewer, channel, entry_key) DO UPDATE SET
                             message_id = excluded.message_id,
                             sender = excluded.sender,
                             when_ms = excluded.when_ms,
                             summary = excluded.summary,
                             body = excluded.body,
                             extra_json = excluded.extra_json""",
                        rows,
                    )
                conn.execute(
                    """INSERT INTO channel_history_meta (viewer, channel, updated_at)
                       VALUES (?, ?, ?)
                       ON CONFLICT(viewer, channel) DO UPDATE SET updated_at = excluded.updated_at""",
                    (viewer, channel, now_ms),
                )
                self._prune(conn, viewer, channel)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        return True

    def reconcile_window(
        self,
        viewer: str,
        channel: str,
        entries: Iterable[dict[str, Any]],
        *,
        limit: int = CHANNEL_HISTORY_LIMIT,
        current: Callable[[], bool] | None = None,
    ) -> bool:
        """Reconcile a newest-window Gateway page against the stored copy:
        upserts new/edited messages and removes messages deleted upstream."""
        entry_list = list(entries)
        rows = [_entry_row(viewer, channel, entry) for entry in entry_list]
        now_ms = int(time.time() * 1000)
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                if current is not None and not current():
                    conn.execute("ROLLBACK")
                    return False
                if not rows:
                    conn.execute(
                        "DELETE FROM channel_history_messages WHERE viewer = ? AND channel = ?",
                        (viewer, channel),
                    )
                else:
                    incoming_keys = [row[2] for row in rows]
                    window_min = min(row[5] for row in rows)
                    placeholders = ",".join("?" for _ in incoming_keys)
                    if len(rows) < limit:
                        # Authoritative full history for the channel: drop anything absent.
                        conn.execute(
                            f"""DELETE FROM channel_history_messages
                                WHERE viewer = ? AND channel = ?
                                  AND entry_key NOT IN ({placeholders})""",
                            (viewer, channel, *incoming_keys),
                        )
                    else:
                        # Authoritative newest window [window_min..∞): drop absent rows in window.
                        conn.execute(
                            f"""DELETE FROM channel_history_messages
                                WHERE viewer = ? AND channel = ?
                                  AND when_ms >= ?
                                  AND entry_key NOT IN ({placeholders})""",
                            (viewer, channel, window_min, *incoming_keys),
                        )
                    conn.executemany(
                        """INSERT INTO channel_history_messages
                             (viewer, channel, entry_key, message_id, sender, when_ms, summary, body, extra_json)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(viewer, channel, entry_key) DO UPDATE SET
                             message_id = excluded.message_id,
                             sender = excluded.sender,
                             when_ms = excluded.when_ms,
                             summary = excluded.summary,
                             body = excluded.body,
                             extra_json = excluded.extra_json""",
                        rows,
                    )
                conn.execute(
                    """INSERT INTO channel_history_meta (viewer, channel, updated_at)
                       VALUES (?, ?, ?)
                       ON CONFLICT(viewer, channel) DO UPDATE SET updated_at = excluded.updated_at""",
                    (viewer, channel, now_ms),
                )
                self._prune(conn, viewer, channel)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        return True
