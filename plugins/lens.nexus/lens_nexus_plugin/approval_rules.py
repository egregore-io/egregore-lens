"""Lens operator approval rules. Callers supply the proved Gateway viewer and live request facts."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import time
from uuid import uuid4


_DIGEST = re.compile(r"[0-9a-f]{64}")
_RESULTS = {"applied", "already_settled", "delivery_unknown", "failed"}
_COLUMNS = "viewer, agent_id, harness, project_id, tool_id, action_digest"
_MATCH = "viewer=? AND agent_id=? AND harness=? AND project_id=? AND tool_id=? AND action_digest=?"


def _text(value: str, limit: int = 1024):
    if not isinstance(value, str) or not value.strip() or len(value.encode()) > limit:
        raise ValueError("Expected a bounded nonempty selector")


def _scope(viewer: str):
    if not isinstance(viewer, str) or not _DIGEST.fullmatch(viewer):
        raise ValueError("Expected a proved viewer key")


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class RuleSelector:
    agent_id: str
    harness: str
    project_id: str
    tool_id: str
    action_digest: str

    def __post_init__(self):
        for item in (self.agent_id, self.harness, self.project_id, self.tool_id):
            _text(item)
        if not isinstance(self.action_digest, str) or not _DIGEST.fullmatch(self.action_digest):
            raise ValueError("Expected SHA-256 of the exact action")

    def key(self, viewer: str) -> tuple[str, ...]:
        _scope(viewer)
        return viewer, self.agent_id, self.harness, self.project_id, self.tool_id, self.action_digest


@dataclass(frozen=True)
class RuleUse:
    session_id: str
    runtime_id: str
    request_id: str
    deadline_at_ms: int

    def __post_init__(self):
        for item in (self.session_id, self.runtime_id, self.request_id):
            _text(item)
        if type(self.deadline_at_ms) is not int or not 0 <= self.deadline_at_ms < 2**63:
            raise ValueError("Invalid Gateway request deadline")

    def key(self, agent_id: str) -> str:
        fields = [agent_id, self.session_id, self.runtime_id, self.request_id]
        return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()


def _rule(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "agentId": row["agent_id"], "harness": row["harness"],
        "projectId": row["project_id"], "toolId": row["tool_id"],
        "actionDigest": row["action_digest"], "label": row["label"],
        "enabled": bool(row["enabled"]), "createdAtMs": row["created"],
    }


class ApprovalRuleStore:
    def __init__(self, directory: Path, *, host_data: Any = None, receipt_capacity: int = 2048):
        from lens.plugin.data import open_relational_handle

        self.path = Path(directory) / "approval-rules.sqlite3"
        if type(receipt_capacity) is not int or receipt_capacity <= 0:
            raise ValueError("Expected a positive receipt capacity")
        self.receipt_capacity = receipt_capacity
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="approval-rules",
            tables=("rules", "uses", "receipt_pruning"),
            durability="product",
            storage_class="durable",
            retention="keep",
            host_data=host_data,
            path_override=self.path,
        )

    @contextmanager
    def _db(self):
        with self._handle.connect(
            mode="rw",
            timeout=2.0,
            isolation_level=None,
            synchronous="FULL",
            journal_mode=None,
        ) as db:
            try:
                db.row_factory = sqlite3.Row
                db.execute("BEGIN IMMEDIATE")
                db.execute(f"""CREATE TABLE IF NOT EXISTS rules (
                    id TEXT PRIMARY KEY, viewer TEXT NOT NULL, agent_id TEXT NOT NULL, harness TEXT NOT NULL,
                    project_id TEXT NOT NULL, tool_id TEXT NOT NULL, action_digest TEXT NOT NULL,
                    enabled INTEGER NOT NULL, created INTEGER NOT NULL, label TEXT, creation_use TEXT NOT NULL,
                    UNIQUE({_COLUMNS}))""")
                db.execute("""CREATE TABLE IF NOT EXISTS uses (
                    id TEXT PRIMARY KEY, viewer TEXT NOT NULL, request_key TEXT NOT NULL,
                    rule_id TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL, deadline INTEGER NOT NULL,
                    UNIQUE(viewer, request_key))""")
                db.execute("""CREATE TABLE IF NOT EXISTS receipt_pruning (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), deadline INTEGER NOT NULL)""")
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    def create_confirmed(self, viewer: str, selector: RuleSelector, use: RuleUse, selected_option_id: str,
                         receipt: dict, *, first_winner: bool, label: str | None = None) -> dict | None:
        """Only the manual reply path can supply first_winner, from its own successful HTTP 200."""
        scope = selector.key(viewer)
        _text(selected_option_id)
        if (first_winner is not True or not isinstance(receipt, dict)
                or receipt.get("requestId") != use.request_id or receipt.get("state") != "settled"
                or receipt.get("resolvedBy") != "lens"
                or receipt.get("selectedOptionId", selected_option_id) != selected_option_id):
            return None
        if label is not None:
            _text(label, 1024)
        with self._db() as db:
            db.execute(f"""INSERT INTO rules({_COLUMNS}, id, enabled, created, label, creation_use)
                VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
                ON CONFLICT({_COLUMNS}) DO NOTHING""",
                (*scope, uuid4().hex, _now_ms(), label, use.key(selector.agent_id)))
            return _rule(db.execute(f"SELECT * FROM rules WHERE {_MATCH}", scope).fetchone())

    def list_rules(self, viewer: str) -> list[dict]:
        _scope(viewer)
        with self._db() as db:
            return [_rule(row) for row in db.execute(
                "SELECT * FROM rules WHERE viewer=? ORDER BY created DESC, id", (viewer,))]

    def set_enabled(self, viewer: str, rule_id: str, enabled: bool) -> bool:
        _scope(viewer)
        if type(enabled) is not bool:
            raise ValueError("Expected a boolean rule setting")
        with self._db() as db:
            updated = db.execute("UPDATE rules SET enabled=? WHERE viewer=? AND id=?", (enabled, viewer, rule_id))
            if not enabled:
                self._revoke(db, viewer, rule_id)
            return updated.rowcount == 1

    @staticmethod
    def _revoke(db: sqlite3.Connection, viewer: str, rule_id: str):
        db.execute("""UPDATE uses SET result='revoked', at=?
                      WHERE viewer=? AND rule_id=? AND result='reserved'""", (_now_ms(), viewer, rule_id))

    def delete(self, viewer: str, rule_id: str) -> bool:
        _scope(viewer)
        with self._db() as db:
            self._revoke(db, viewer, rule_id)
            return db.execute("DELETE FROM rules WHERE viewer=? AND id=?", (viewer, rule_id)).rowcount == 1

    def reserve(self, viewer: str, selector: RuleSelector, use: RuleUse) -> str | None:
        """Claim exactly one attempt before dispatch. Never evict an unexpired claim."""
        scope = selector.key(viewer)
        key = use.key(selector.agent_id)
        with self._db() as db:
            now = _now_ms()
            floor = db.execute("SELECT deadline FROM receipt_pruning WHERE singleton=1").fetchone()
            if use.deadline_at_ms <= now or (floor and use.deadline_at_ms <= floor["deadline"]):
                return None
            rule = db.execute(f"SELECT id FROM rules WHERE {_MATCH} AND enabled AND creation_use<>?", (*scope, key)).fetchone()
            if not rule or db.execute("SELECT 1 FROM uses WHERE viewer=? AND request_key=?", (viewer, key)).fetchone():
                return None
            count = db.execute("SELECT COUNT(*) FROM uses").fetchone()[0]
            if count >= self.receipt_capacity:
                # Expired requests cannot be dispatched again. Keep recent receipts unless space is needed.
                cutoff = db.execute("""SELECT deadline FROM uses WHERE deadline<=?
                    ORDER BY deadline LIMIT 1 OFFSET ?""", (now, count - self.receipt_capacity)).fetchone()
                if not cutoff:
                    return None
                db.execute("DELETE FROM uses WHERE deadline<=?", (cutoff["deadline"],))
                # A clock rollback after restart must not let an evicted request run again.
                db.execute("""INSERT INTO receipt_pruning VALUES(1, ?) ON CONFLICT(singleton)
                    DO UPDATE SET deadline=MAX(deadline, excluded.deadline)""", (cutoff["deadline"],))
            token = uuid4().hex
            db.execute("""INSERT INTO uses(id,viewer,request_key,rule_id,result,at,deadline)
                          VALUES(?,?,?,?,'reserved',?,?)""", (token, viewer, key, rule["id"], now, use.deadline_at_ms))
            return token

    def dispatchable(self, viewer: str, token: str) -> str | None:
        """Consume the claim once at the last synchronous step before its HTTP request."""
        _scope(viewer)
        with self._db() as db:
            now = _now_ms()
            row = db.execute("""SELECT u.rule_id FROM uses u JOIN rules r ON r.id=u.rule_id
                WHERE u.viewer=? AND u.id=? AND u.result='reserved' AND u.deadline>? AND r.enabled""",
                (viewer, token, now)).fetchone()
            if row is None:
                return None
            db.execute("UPDATE uses SET result='dispatching', at=? WHERE id=?", (now, token))
            return row["rule_id"]

    def finish(self, viewer: str, token: str, result: str) -> bool:
        _scope(viewer)
        if result not in _RESULTS:
            raise ValueError("Unknown rule use result")
        with self._db() as db:
            return db.execute("""UPDATE uses SET result=?, at=?
                WHERE viewer=? AND id=? AND (result='dispatching' OR (result='reserved' AND ?!='applied'))""",
                (result, _now_ms(), viewer, token, result)).rowcount == 1

    def list_receipts(self, viewer: str, rule_id: str | None = None) -> list[dict]:
        _scope(viewer)
        sql = "SELECT id, rule_id, result, at FROM uses WHERE viewer=?"
        args = [viewer]
        if rule_id is not None:
            sql += " AND rule_id=?"
            args.append(rule_id)
        with self._db() as db:
            return [{"id": row["id"], "ruleId": row["rule_id"], "result": row["result"], "atMs": row["at"]}
                    for row in db.execute(sql + " ORDER BY at DESC, id", args)]
