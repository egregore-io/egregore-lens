"""Crash-safe inspection journal. It never dispatches retained submissions."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3

from lens_nexus.config import NexusAuth, normalize_gateway_url


#: Nexus's code for a redirect it refused because no turn was running. Nothing was written.
NO_TURN_RUNNING = -32006

#: Ends the ID under which a refused redirect goes out as a prompt (refusedSteer.ts makes it).
_PROMPT_SUFFIX = ":prompt"


class SubmissionConflict(ValueError):
    """An existing original ID cannot be treated as a fresh failed attempt."""


def submission_scope(gateway: str, auth: NexusAuth) -> str:
    # Private exclusion key, NOT authenticated caller identity. Daemon-owned
    # correlation must still be checked on every lookup. Never expose this key.
    mode = "bearer" if auth.bearer else "human" if auth.human_cookie else "anonymous"
    encoded = json.dumps([
        "nexus-submission-inspection", normalize_gateway_url(gateway),
        ["mode", mode], ["bearer", auth.bearer],
        ["cookie", auth.human_cookie], ["csrf", auth.csrf_token],
    ], ensure_ascii=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


#: Dismissals kept per viewer (Gateway and operator); the oldest go first.
DISMISSAL_CAPACITY = 512

#: Verified native queue deliveries kept per viewer; oldest evicted first.
NATIVE_DELIVERY_CAPACITY = 1024

#: What a dismissal acknowledged: an unconfirmed row, or what any other row showed.
DISMISSAL_EVIDENCE = ("unconfirmed", "other")


def native_delivery_text_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def submission_viewer(gateway: str, principal: list[str]) -> str:
    """Who owns a submission inspection: the Gateway and the operator it was seen under.

    The proved local operator's access token is minted again on every start and
    rotated periodically, so a credential-hashed scope permanently orphans
    in-flight inspections across restarts/rotations. ``principal`` is
    ``["local-operator", name, project]`` for the proved local operator;
    explicit credentials and unproved operators continue using
    ``submission_scope(gateway, auth)``. Domain-separated from
    ``submission_scope`` and ``dismissal_viewer``. Never exposed.
    """
    encoded = json.dumps(
        ["nexus-submission-inspection-viewer", normalize_gateway_url(gateway), principal],
        ensure_ascii=True,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


def dismissal_viewer(gateway: str, principal: list[str]) -> str:
    """Who dismissed: the Gateway and the operator it was seen under.

    A dismissal is the user's acknowledgement, so it is kept for that
    person, not for a credential: the local operator's access token is
    minted again on every start, and a key derived from it never matched
    after a restart. ``principal`` is ``["local-operator", name, project]``
    for the proved local operator, else ``["credentials", <scope digest>]``
    (explicit credentials, or an operator whose identity is not proved),
    which is narrower and never matches the first form. Never exposed.
    """
    encoded = json.dumps(["nexus-queue-dismissal-viewer", normalize_gateway_url(gateway), principal],
                         ensure_ascii=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


class SubmissionJournal:
    def __init__(self, directory: Path, *, host_data: Any = None, capacity: int = 128):
        from lens.plugin.data import open_relational_handle

        self.path = directory / "submission-inspection.sqlite3"
        self.capacity = capacity
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="submission-inspection",
            tables=(
                "inspections",
                "inspection_cursors",
                "queue_dismissals",
                "queue_dismissal_acks",
                "native_delivery_proofs",
            ),
            durability="product",
            storage_class="durable",
            retention="14d",
            host_data=host_data,
            path_override=self.path,
        )

    @contextmanager
    def _db(self):
        connection = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level="",
            synchronous="FULL",
            journal_mode=None,
        )
        try:
            connection.row_factory = sqlite3.Row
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
            # The user's acknowledgements, per viewer (Gateway and operator).
            # The credential-keyed table above is no longer read or written.
            connection.execute("""CREATE TABLE IF NOT EXISTS queue_dismissal_acks (
                viewer TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
                command TEXT NOT NULL, client TEXT,
                evidence TEXT NOT NULL CHECK (evidence IN ('unconfirmed', 'other')),
                created INTEGER NOT NULL,
                PRIMARY KEY(viewer, agent, session, command))""")
            connection.execute("""CREATE INDEX IF NOT EXISTS queue_dismissal_acks_client
                ON queue_dismissal_acks(viewer, agent, session, client)""")
            connection.execute("""CREATE INDEX IF NOT EXISTS queue_dismissal_acks_age
                ON queue_dismissal_acks(viewer, created)""")
            # Gateway-verified native queue deliveries keyed by exact
            # (viewer, agent, session, command, client, text_sha256).
            connection.execute("""CREATE TABLE IF NOT EXISTS native_delivery_proofs (
                viewer TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
                command TEXT NOT NULL, client TEXT NOT NULL, text_sha256 TEXT NOT NULL,
                created INTEGER NOT NULL,
                PRIMARY KEY(viewer, agent, session, command, client, text_sha256))""")
            connection.execute("""CREATE INDEX IF NOT EXISTS native_delivery_proofs_age
                ON native_delivery_proofs(viewer, created)""")
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
        finally:
            connection.close()

    def capture(self, scope, gateway, agent, session, name, client, operation, text, *, now, allow_retry=False, viewer=None):
        if operation not in ("prompt", "steer") or len(text.encode()) > 1_048_576:
            raise ValueError("submission inspection exceeds supported limits")
        values = (scope, client, gateway, agent, session, name, operation, text)
        with self._db() as db:
            prior = db.execute("SELECT * FROM inspections WHERE scope=? AND client=?", (scope, client)).fetchone()
            if prior is not None:
                if tuple(prior)[:8] != values:
                    raise SubmissionConflict("original submission identity or payload changed")
                if allow_retry and operation == "prompt":
                    return True
                return False
            if db.execute("SELECT count(*) FROM inspections WHERE scope=? AND command IS NULL", (scope,)).fetchone()[0] >= self.capacity:
                raise ValueError("submission inspection capacity reached; resolve retained submissions first")
            if operation == "prompt" and client.endswith(_PROMPT_SUFFIX):
                self._replace_refused(db, scope, agent, session, client.removesuffix(_PROMPT_SUFFIX), viewer, now)
            total = db.execute("SELECT count(*) FROM inspections").fetchone()[0]
            overflow = total - self.capacity + 1
            if overflow > 0:
                # Evict what has arrived, then the oldest rows from other (stale/rotated)
                # scopes. A message of this scope without a known arrival always stays.
                db.execute(
                    """DELETE FROM inspections WHERE rowid IN (
                        SELECT rowid FROM inspections WHERE scope != ? OR command IS NOT NULL
                        ORDER BY (command IS NULL), created ASC, rowid ASC LIMIT ?
                    )""",
                    (scope, overflow),
                )
                db.execute(
                    """DELETE FROM inspection_cursors
                    WHERE NOT EXISTS (
                        SELECT 1 FROM inspections
                        WHERE inspections.scope = inspection_cursors.scope
                          AND inspections.agent = inspection_cursors.agent
                          AND inspections.session = inspection_cursors.session
                    )"""
                )
            db.execute("INSERT INTO inspections VALUES (?,?,?,?,?,?,?,?,?,NULL)", (*values, now))
            return True

    def _replace_refused(self, db, scope, agent, session, client, viewer, now):
        """The prompt takes the refused redirect's place: one message, also after a restart."""
        refused = db.execute("SELECT command FROM inspections WHERE scope=? AND client=? AND agent=? AND session=?"
                             " AND operation='steer'", (scope, client, agent, session)).fetchone()
        if refused is None:
            return
        if viewer is not None and refused[0] is not None:
            self._keep_dismissal(db, viewer, agent, session, refused[0], client, "other", now)
        db.execute("DELETE FROM inspections WHERE scope=? AND client=? AND operation='steer'", (scope, client))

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

    def inspection_order(self, scope, agent, session, named=()):
        """The messages without a known arrival, the longest unasked first, and every one that the chat names."""
        records = [record for record in self.pending(scope, agent, session)
                   if record["commandId"] is None or record["clientMessageId"] in named]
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

    def settle(self, scope, known):
        """These messages have arrived: {client id: Nexus's command id}. They stay here, so that the same request is
        never a second send, but nobody looks for them again."""
        with self._db() as db:
            db.executemany("UPDATE inspections SET command=? WHERE scope=? AND client=? AND command IS NULL",
                           [(command, scope, client) for client, command in known.items()])

    def left_open(self, scope, viewer, agent, session, known):
        """How many messages of this session have no known arrival, and every row that was dismissed in it."""
        with self._db() as db:
            waiting = [row[0] for row in db.execute(
                "SELECT client FROM inspections WHERE scope=? AND agent=? AND session=? AND command IS NULL", (scope, agent, session))]
            dismissed = db.execute("""SELECT command, client, evidence FROM queue_dismissal_acks
                WHERE viewer=? AND agent=? AND session=? ORDER BY created DESC, rowid DESC LIMIT 128""", (viewer, agent, session)).fetchall()
        heard = {client: known[client] for client in waiting if client in known}
        if heard:
            self.settle(scope, heard)
        return len(waiting) - len(heard), [
            {"commandId": row[0], "evidence": row[2], **({"clientMessageId": row[1]} if row[1] else {})} for row in reversed(dismissed)]

    def dismiss(self, viewer, agent, session, command, client, evidence, *, now):
        # The user's acknowledgement, a display preference: not cancellation
        # or resolution, and it never touches the inspection/idempotency
        # guard (a never-enqueued unknown included). Bounded per viewer.
        if evidence not in DISMISSAL_EVIDENCE:
            raise ValueError("dismissal evidence must be unconfirmed or other")
        with self._db() as db:
            self._keep_dismissal(db, viewer, agent, session, command, client, evidence, now)

    @staticmethod
    def _keep_dismissal(db, viewer, agent, session, command, client, evidence, now):
        # Another submission reusing this command id with another client
        # id takes the row over: the earlier one then shows again (a
        # dismissal never hides a submission it was not made on).
        db.execute("""INSERT INTO queue_dismissal_acks VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(viewer, agent, session, command) DO UPDATE
            SET client=COALESCE(excluded.client, queue_dismissal_acks.client),
                evidence=excluded.evidence, created=excluded.created""",
            (viewer, agent, session, command, client, evidence, now))
        db.execute("""DELETE FROM queue_dismissal_acks WHERE viewer=? AND rowid NOT IN (
            SELECT rowid FROM queue_dismissal_acks WHERE viewer=?
            ORDER BY created DESC, rowid DESC LIMIT ?)""", (viewer, viewer, DISMISSAL_CAPACITY))

    def dismissed(self, viewer, agent, session, selectors):
        # Query only this bounded viewport and retained inspections, rather
        # than returning the lifetime dismissal ledger to the renderer. A
        # selector matches only the SAME submission: its command id with no
        # conflicting client id, or its client id where one side is still the
        # local alias (command id equal to the client id, before the daemon
        # mapped it). Another command reusing a client id, or a command id
        # with another client id, is a different submission.
        result = []
        with self._db() as db:
            for selector in selectors:
                command = selector["commandId"]
                client = selector.get("clientMessageId")
                row = db.execute("""SELECT evidence FROM queue_dismissal_acks
                    WHERE viewer=? AND agent=? AND session=? AND (
                        (command=? AND (client IS NULL OR ? IS NULL OR client=?))
                        OR (? IS NOT NULL AND client=? AND (command=client OR ?=?)))
                    ORDER BY (command=?) DESC LIMIT 1""",
                    (viewer, agent, session, command, client, client,
                     client, client, command, client, command)).fetchone()
                if row is None:
                    continue
                match = {**selector, "evidence": row[0]}
                if match not in result:
                    result.append(match)
        return result

    def native_delivered(self, viewer, agent, session, commands):
        """Return the subset of ``commands`` already proved delivered in Gateway history."""
        if not commands:
            return []
        result = []
        with self._db() as db:
            for item in commands:
                digest = native_delivery_text_digest(item["text"])
                row = db.execute(
                    """SELECT 1 FROM native_delivery_proofs
                    WHERE viewer=? AND agent=? AND session=?
                      AND command=? AND client=? AND text_sha256=?
                    LIMIT 1""",
                    (
                        viewer,
                        agent,
                        session,
                        item["commandId"],
                        item["clientMessageId"],
                        digest,
                    ),
                ).fetchone()
                if row is not None:
                    result.append(item)
        return result

    def record_native_delivered(self, viewer, agent, session, commands, *, now):
        """Persist immutable Gateway-verified native queue deliveries for this viewer."""
        if not commands:
            return
        with self._db() as db:
            for item in commands:
                digest = native_delivery_text_digest(item["text"])
                db.execute(
                    """INSERT INTO native_delivery_proofs VALUES (?,?,?,?,?,?,?)
                    ON CONFLICT(viewer, agent, session, command, client, text_sha256)
                    DO UPDATE SET created=excluded.created""",
                    (
                        viewer,
                        agent,
                        session,
                        item["commandId"],
                        item["clientMessageId"],
                        digest,
                        now,
                    ),
                )
            db.execute(
                """DELETE FROM native_delivery_proofs WHERE viewer=? AND rowid NOT IN (
                    SELECT rowid FROM native_delivery_proofs WHERE viewer=?
                    ORDER BY created DESC, rowid DESC LIMIT ?)""",
                (viewer, viewer, NATIVE_DELIVERY_CAPACITY),
            )
