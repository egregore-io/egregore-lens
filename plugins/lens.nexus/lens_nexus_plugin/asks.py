"""T-1170 B2: ``lens.nexus/asks``. The asks table is the state; the lane is its
declared change feed (plan sections 4.3, 7 and 12).

One row per ask (a permission request, a form or URL question), keyed by
gateway, agent, session and request id. Every change writes the row and queues
its lane event in one SQLite transaction, so a reader that resumes from the
table by ``last_seq`` and a reader that follows the lane always agree.

A record carries ids and state only: never the command line, the tool input,
the question text or its schema. The full request still comes from Nexus when a
card opens. Settled asks are kept for 30 days and then deleted with a tombstone;
open asks are never pruned (the Gateway decides when they end).
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable

from lens_nexus.models.hook_requests import OPEN, PERMISSION, SETTLED, SNAPSHOT

logger = logging.getLogger(__name__)

LANE_ASKS = "lens.nexus/asks"
KEEP_SETTLED_MS = 30 * 24 * 3600 * 1000

_SCHEMA = """
CREATE TABLE IF NOT EXISTS asks (
    ask_key TEXT PRIMARY KEY,
    gateway_url TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL,
    settled_ms INTEGER
);
CREATE INDEX IF NOT EXISTS asks_by_seq ON asks(last_seq);
CREATE INDEX IF NOT EXISTS asks_by_session ON asks(gateway_url, agent_id, session_id, state);
"""


def ask_key(gateway: str, agent_id: str, session_id: str, request_id: str) -> str:
    return f"{gateway}|{agent_id}|{session_id}|{request_id}"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _kind(item: dict[str, Any]) -> str:
    if item.get("method") == PERMISSION:
        return "permission"
    mode = (item.get("params") or {}).get("mode")
    return mode if mode in ("form", "url") else "question"


def _opened(binding: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    """Ids and state only. Never the title, raw input, message or schema."""
    params = item.get("params") or {}
    tool_call = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
    gateway = binding["gatewayUrl"]
    record: dict[str, Any] = {
        "askKey": ask_key(gateway, item["agentId"], item["sessionId"], item["requestId"]),
        "requestId": item["requestId"],
        "gatewayUrl": gateway,
        "agentId": item["agentId"],
        "sessionId": item["sessionId"],
        "runtimeId": item.get("runtimeId"),
        "harness": item.get("harness"),
        "method": item.get("method"),
        "kind": _kind(item),
        "state": "open",
        "createdAtMs": item.get("createdAtMs"),
    }
    if binding.get("node"):
        record["node"] = binding["node"]
    tool_call_id = tool_call.get("toolCallId") or params.get("toolCallId")
    if isinstance(tool_call_id, str):
        record["toolCallId"] = tool_call_id
    if isinstance(tool_call.get("kind"), str):
        record["toolKind"] = tool_call["kind"]
    if item.get("deadlineAtMs") is not None:
        record["deadlineAtMs"] = item["deadlineAtMs"]
    if isinstance(item.get("promptedBy"), dict) and isinstance(item["promptedBy"].get("callerName"), str):
        record["promptedBy"] = item["promptedBy"]["callerName"]
    return record


class AsksLedger:
    """The asks table plus its lane. ``lanes`` is the plugin's ``host.lanes``;
    without one (an older host) the table is still written."""

    def __init__(
        self,
        path: Path,
        lanes: Any,
        *,
        host_data: Any = None,
        clock: Callable[[], int] = _now_ms,
    ) -> None:
        from lens.plugin.data import open_relational_handle

        self.path = Path(path)
        self._lanes = lanes
        self._clock = clock
        self._lock = threading.RLock()
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="asks",
            tables=("asks",),
            durability="product",
            storage_class="durable",
            retention="keep",
            host_data=host_data,
            path_override=self.path,
        )
        if lanes is not None:
            if host_data is not None and hasattr(lanes, "bind_data_store"):
                lanes.bind_data_store(LANE_ASKS, "asks")
            else:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                lanes.bind_store(LANE_ASKS, self.path)     # the bus queue lives in this same file
        self._conn = self._handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
            journal_mode="WAL",
        )
        self._conn.executescript(_SCHEMA)

    # ------------------------------------------------------------------ writes
    def _write(self, changes: list[tuple[str, dict[str, Any] | None, str]]) -> None:
        """Apply ``(event_type, record | None, key)`` changes and their events in
        one transaction. ``None`` deletes the row (with a tombstone)."""
        if not changes:
            return
        now = self._clock()
        with self._lock:
            conn = self._conn
            conn.execute("BEGIN IMMEDIATE")
            try:
                for event_type, record, key in changes:
                    if record is None:
                        conn.execute("DELETE FROM asks WHERE ask_key = ?", (key,))
                        if self._lanes is not None:
                            self._lanes.publish(LANE_ASKS, event_type, {"askKey": key}, key=key, conn=conn, tombstone=True)
                        continue
                    seq = self._next_local_seq(conn)
                    if self._lanes is not None:
                        seq = self._lanes.publish(LANE_ASKS, event_type, record, key=key, conn=conn).seq
                    # settled_ms is the local time this table saw the ask end: prune
                    # compares it with the local clock (the Gateway's settledAtMs
                    # stays in the record body).
                    conn.execute(
                        "INSERT INTO asks (ask_key, gateway_url, agent_id, session_id, request_id, state, body, last_seq, updated_ms, settled_ms)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        " ON CONFLICT(ask_key) DO UPDATE SET state = excluded.state, body = excluded.body,"
                        " last_seq = excluded.last_seq, updated_ms = excluded.updated_ms, settled_ms = excluded.settled_ms",
                        (key, record["gatewayUrl"], record["agentId"], record["sessionId"], record["requestId"],
                         record["state"], json.dumps(record, separators=(",", ":")), seq, now,
                         None if record["state"] == "open" else now),
                    )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        if self._lanes is not None:
            self._lanes.committed(LANE_ASKS)

    @staticmethod
    def _next_local_seq(conn: sqlite3.Connection) -> int:
        return int(conn.execute("SELECT COALESCE(MAX(last_seq), 0) + 1 FROM asks").fetchone()[0])

    def _get(self, key: str) -> dict[str, Any] | None:
        row = self._conn.execute("SELECT body FROM asks WHERE ask_key = ?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def record_frame(self, binding: dict[str, Any], frame: dict[str, Any], offers: dict[str, Any]) -> None:
        """Called by a hook watch for every accepted frame, before it updates its
        own routing state (``offers`` is its view of the open offers)."""
        kind = frame.get("t")
        if kind == OPEN:
            with self._lock:
                self._write(self._open_changes([frame], binding))
        elif kind == SNAPSHOT:
            self._snapshot(binding, frame)
        elif kind == SETTLED:
            offer = offers.get(frame["requestId"])
            option = frame.get("selectedOptionId")
            outcome = offer.options.get(option) if offer is not None and option else None
            self.record_receipt(binding, frame["requestId"], frame, outcome=outcome)

    def _open_changes(self, items: list[dict[str, Any]], binding: dict[str, Any]) -> list[tuple[str, dict[str, Any], str]]:
        changes = []
        for item in items:
            record = _opened(binding, item)
            current = self._get(record["askKey"])
            if current is not None and current == record:
                continue    # the same open ask offered again: no change, no event
            changes.append(("ask.opened", record, record["askKey"]))
        return changes

    def _snapshot(self, binding: dict[str, Any], frame: dict[str, Any]) -> None:
        items = list(frame.get("items") or ())
        with self._lock:
            changes = self._open_changes(items, binding)
            present = {item["requestId"] for item in items}
            rows = self._conn.execute(
                "SELECT body FROM asks WHERE gateway_url = ? AND agent_id = ? AND session_id = ? AND state = 'open'",
                (binding["gatewayUrl"], frame["agentId"], frame["sessionId"]),
            ).fetchall()
            for (body,) in rows:
                record = json.loads(body)
                if record["requestId"] in present:
                    continue
                gone = {**record, "state": "gone", "settledAtMs": self._clock()}
                changes.append(("ask.gone", gone, gone["askKey"]))
            self._write(changes)

    def record_receipt(self, binding: dict[str, Any], request_id: str, receipt: dict[str, Any], *,
                       outcome: str | None = None, approval_rule_id: str | None = None) -> None:
        """A terminal receipt from the stream, an HTTP reply or a Lens rule."""
        key = ask_key(binding["gatewayUrl"], binding["agentId"], binding["sessionId"], request_id)
        with self._lock:
            current = self._get(key)
            if current is None:
                return    # an ask Lens never saw open: nothing to settle
            settled = {**current, "state": receipt.get("state") or "settled"}
            for field in ("resolvedBy", "settledAtMs", "selectedOptionId", "error"):
                if receipt.get(field) is not None:
                    settled[field] = receipt[field]
            if outcome:
                settled["outcome"] = outcome
            if approval_rule_id:
                settled["approvalRuleId"] = approval_rule_id
            settled.pop("lastSeq", None)
            if {k: v for k, v in current.items() if k != "lastSeq"} == settled:
                return    # the same receipt twice (stream and HTTP): one event
            self._write([("ask.settled", settled, key)])

    def prune(self) -> int:
        """Delete asks settled more than 30 days ago, each with a tombstone."""
        floor = self._clock() - KEEP_SETTLED_MS
        with self._lock:
            keys = [k for (k,) in self._conn.execute(
                "SELECT ask_key FROM asks WHERE state != 'open' AND COALESCE(settled_ms, updated_ms) < ?", (floor,))]
            self._write([("ask.pruned", None, key) for key in keys])
        return len(keys)

    # ------------------------------------------------------------------- reads
    def list(self, after_seq: int = 0) -> dict[str, Any]:
        """First load (``after_seq`` 0) or resume: records changed since the
        cursor, the deletions since it, and the head to subscribe from."""
        with self._lock:
            conn = self._conn
            conn.execute("BEGIN")
            try:
                rows = conn.execute("SELECT body, last_seq FROM asks WHERE last_seq > ? ORDER BY last_seq",
                                    (after_seq,)).fetchall()
                head = int(conn.execute("SELECT COALESCE(MAX(last_seq), 0) FROM asks").fetchone()[0])
                if self._lanes is not None:
                    lane_head = conn.execute("SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?", (LANE_ASKS,)).fetchone()
                    head = max(head, int(lane_head[0]) if lane_head else 0)
            finally:
                conn.execute("COMMIT")
        records = [{**json.loads(body), "lastSeq": seq} for body, seq in rows]
        tombstones: list[dict[str, Any]] = []
        full_reload = False
        if self._lanes is not None and after_seq > 0:
            deleted = self._lanes.tombstones_since(LANE_ASKS, after_seq)
            tombstones, full_reload = deleted["items"], bool(deleted["fullReload"])
        return {"headSeq": head, "records": records, "tombstones": tombstones, "fullReload": full_reload}

    def close(self) -> None:
        with self._lock:
            self._conn.close()
