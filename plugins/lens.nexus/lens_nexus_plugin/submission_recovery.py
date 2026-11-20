"""Crash-safe inspection journal. It never dispatches retained submissions."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3

from lens_nexus.config import NexusAuth, normalize_gateway_url


class SubmissionConflict(ValueError):
    """An existing original ID cannot be treated as a fresh failed attempt."""


def submission_scope(gateway: str, auth: NexusAuth) -> str:
    # Private exclusion key, NOT authenticated caller identity. Daemon-owned
    # correlation must still be checked on every lookup. Never expose this key.
    mode = "bearer" if auth.bearer else "human" if auth.human_cookie else "anonymous"
    encoded = json.dumps([
        "nexus-submission-inspection-v1", normalize_gateway_url(gateway),
        ["mode", mode], ["bearer", auth.bearer],
        ["cookie", auth.human_cookie], ["csrf", auth.csrf_token],
    ], ensure_ascii=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


class SubmissionJournal:
    def __init__(self, directory: Path, *, capacity: int = 128):
        self.path = directory / "submission-inspection.sqlite3"
        self.capacity = capacity

    @contextmanager
    def _db(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # Exclusive creation restricts the file before SQLite opens it. This
        # database contains user text, never credentials or executable jobs.
        try:
            descriptor = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(descriptor)
        connection = sqlite3.connect(self.path, timeout=2)
        try:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA synchronous=FULL")
            connection.execute("""CREATE TABLE IF NOT EXISTS inspections (
                scope TEXT NOT NULL, client TEXT NOT NULL, gateway TEXT NOT NULL,
                agent TEXT NOT NULL, session TEXT NOT NULL, name TEXT,
                operation TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL,
                command TEXT, PRIMARY KEY(scope, client))""")
            connection.execute("""CREATE TABLE IF NOT EXISTS inspection_cursors (
                scope TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
                created INTEGER NOT NULL, client TEXT NOT NULL,
                PRIMARY KEY(scope, agent, session))""")
            connection.execute("""CREATE TABLE IF NOT EXISTS queue_dismissals (
                scope TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
                command TEXT NOT NULL, client TEXT,
                PRIMARY KEY(scope, agent, session, command))""")
            connection.execute("""CREATE INDEX IF NOT EXISTS queue_dismissals_client
                ON queue_dismissals(scope, agent, session, client)""")
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
        finally:
            connection.close()

    def capture(self, scope, gateway, agent, session, name, client, operation, text, *, now):
        if operation not in ("prompt", "steer") or len(text.encode()) > 1_048_576:
            raise ValueError("submission inspection exceeds supported limits")
        values = (scope, client, gateway, agent, session, name, operation, text)
        with self._db() as db:
            prior = db.execute("SELECT * FROM inspections WHERE scope=? AND client=?", (scope, client)).fetchone()
            if prior is not None:
                if tuple(prior)[:8] != values:
                    raise SubmissionConflict("original submission identity or payload changed")
                return False
            if db.execute("SELECT count(*) FROM inspections").fetchone()[0] >= self.capacity:
                raise ValueError("submission inspection capacity reached; resolve retained submissions first")
            db.execute("INSERT INTO inspections VALUES (?,?,?,?,?,?,?,?,?,NULL)", (*values, now))
            return True

    def pending(self, scope, agent, session):
        with self._db() as db:
            rows = db.execute("SELECT * FROM inspections WHERE scope=? AND agent=? AND session=? ORDER BY created, client", (scope, agent, session)).fetchall()
            return [{"clientMessageId": row["client"], "commandId": row["command"],
                     "gateway": row["gateway"], "agentId": row["agent"],
                     "sessionId": row["session"], "name": row["name"],
                     "operation": row["operation"], "text": row["text"],
                     "createdAt": row["created"]} for row in rows]

    def accept(self, scope, client, command):
        with self._db() as db:
            row = db.execute("SELECT command FROM inspections WHERE scope=? AND client=?", (scope, client)).fetchone()
            if row is None or (row[0] is not None and row[0] != command):
                raise ValueError("original command mapping changed")
            db.execute("UPDATE inspections SET command=? WHERE scope=? AND client=?", (command, scope, client))

    def inspection_order(self, scope, agent, session):
        records = self.pending(scope, agent, session)
        with self._db() as db:
            cursor = db.execute("SELECT created, client FROM inspection_cursors WHERE scope=? AND agent=? AND session=?", (scope, agent, session)).fetchone()
        if cursor is None:
            return records
        position = next((index for index, record in enumerate(records)
                         if (record["createdAt"], record["clientMessageId"]) > tuple(cursor)), 0)
        return records[position:] + records[:position]

    def inspecting(self, scope, agent, session, record):
        # Advance before the read await. Cancellation/restart cannot pin all
        # future rounds behind the same unresponsive first records.
        with self._db() as db:
            db.execute("INSERT OR REPLACE INTO inspection_cursors VALUES (?,?,?,?,?)",
                       (scope, agent, session, record["createdAt"], record["clientMessageId"]))

    def reconciled(self, scope, agent, session, client, command):
        # Only a consumer acknowledgement of the exact proved mapping retires
        # an inspection. Missing upstream state never enters this path.
        with self._db() as db:
            db.execute("DELETE FROM inspections WHERE scope=? AND agent=? AND session=? AND client=? AND command=?", (scope, agent, session, client, command))
            db.execute("DELETE FROM inspection_cursors WHERE scope=? AND agent=? AND session=? AND NOT EXISTS (SELECT 1 FROM inspections WHERE scope=? AND agent=? AND session=?)", (scope, agent, session, scope, agent, session))

    def dismiss(self, scope, agent, session, command, client=None):
        # A display preference, not cancellation or resolution. Keep the
        # inspection/idempotency guard, including a never-enqueued unknown.
        with self._db() as db:
            db.execute("""INSERT INTO queue_dismissals VALUES (?,?,?,?,?)
                ON CONFLICT(scope, agent, session, command) DO UPDATE
                SET client=COALESCE(queue_dismissals.client, excluded.client)""",
                (scope, agent, session, command, client))

    def dismissed(self, scope, agent, session, selectors):
        # Query only this bounded viewport and retained inspections, rather
        # than returning the lifetime dismissal ledger to the renderer.
        result = []
        with self._db() as db:
            for selector in selectors:
                command = selector["commandId"]
                client = selector.get("clientMessageId")
                row = db.execute("""SELECT 1 FROM queue_dismissals
                    WHERE scope=? AND agent=? AND session=?
                    AND (command=? OR (? IS NOT NULL AND client=?)) LIMIT 1""",
                    (scope, agent, session, command, client, client)).fetchone()
                if row is not None and selector not in result:
                    result.append(selector)
        return result
