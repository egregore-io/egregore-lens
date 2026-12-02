"""Per-agent MCP tool permissions, Lens live approval flow, and audit log (T-781).

Storage lives in Lens-owned SQLite (never plugin storage), serialized with an
RLock and ``BEGIN IMMEDIATE`` transactions. Defaults fail closed:
- Remote callers are denied by default unless explicitly granted in Lens.
- Local callers may read by default, while write and destructive tools require
  explicit operator approval through the Lens permission flow (Allow once /
  This session / Allow always / Deny).
"""

from __future__ import annotations

import asyncio
import json
import secrets
import sqlite3
import time
import uuid
from dataclasses import dataclass
from functools import wraps
from pathlib import Path
from threading import RLock
from typing import Any, Awaitable, Callable, Literal

from lens.bridge_events import emit_change

ToolEffect = Literal["read", "write", "destructive"]
PermissionDecision = Literal["allow", "ask", "deny"]
RememberScope = Literal["once", "session", "always"]
CallerOrigin = Literal["local", "remote"]

_VALID_DECISIONS = frozenset(("allow", "ask", "deny"))
_VALID_REMEMBER = frozenset(("once", "session", "always"))
_VALID_ORIGINS = frozenset(("local", "remote"))
_VALID_EFFECT_FILTERS = frozenset(("*", "read", "write", "destructive"))
_MAX_AUDIT_READ = 200
_MAX_PENDING_REQUESTS = 64
_PREVIEW_MAX_BYTES = 4096


def _has_control(text: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)


def _clean_token(value: Any, *, field: str, max_len: int = 128, required: bool = True) -> str | None:
    if value is None:
        if required:
            raise ValueError(f"{field} is required")
        return None
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    cleaned = value.strip()
    if not cleaned:
        if required:
            raise ValueError(f"{field} cannot be empty")
        return None
    if len(cleaned) > max_len or _has_control(cleaned):
        raise ValueError(f"{field} is invalid")
    return cleaned


@dataclass(frozen=True)
class PluginToolCaller:
    """Trusted caller identity injected by the Gateway/Host — NEVER from LLM args."""

    agent_id: str
    name: str
    session_id: str | None = None
    role: str | None = None
    origin: CallerOrigin = "local"
    gateway_url: str | None = None
    project_id: str | None = None

    def validated(self) -> "PluginToolCaller":
        agent_id = _clean_token(self.agent_id, field="caller.agent_id", max_len=128, required=True)
        name = _clean_token(self.name, field="caller.name", max_len=120, required=True)
        session_id = _clean_token(self.session_id, field="caller.session_id", max_len=128, required=False)
        role = _clean_token(self.role, field="caller.role", max_len=64, required=False)
        gateway_url = _clean_token(self.gateway_url, field="caller.gateway_url", max_len=512, required=False)
        project_id = _clean_token(self.project_id, field="caller.project_id", max_len=128, required=False)
        if self.origin not in _VALID_ORIGINS:
            raise ValueError(f"caller.origin must be 'local' or 'remote', got {self.origin!r}")
        assert agent_id is not None and name is not None
        return PluginToolCaller(
            agent_id=agent_id,
            name=name,
            session_id=session_id,
            role=role,
            origin=self.origin,
            gateway_url=gateway_url,
            project_id=project_id,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "agentId": self.agent_id,
            "name": self.name,
            "sessionId": self.session_id,
            "role": self.role,
            "origin": self.origin,
            "gatewayUrl": self.gateway_url,
            "projectId": self.project_id,
        }


@dataclass(frozen=True)
class PermissionEvaluation:
    decision: PermissionDecision
    source: str
    reason: str
    resource_scope: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "source": self.source,
            "reason": self.reason,
            "resourceScope": self.resource_scope,
        }


@dataclass(frozen=True)
class PendingToolPermissionRequest:
    request_id: str
    agent_id: str
    agent_name: str
    session_id: str | None
    origin: CallerOrigin
    plugin_id: str
    tool_name: str
    title: str
    description: str
    effect: ToolEffect
    resource_scope: str
    arguments_preview: str
    created_at_ms: int
    expires_at_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "requestId": self.request_id,
            "agentId": self.agent_id,
            "agentName": self.agent_name,
            "sessionId": self.session_id,
            "origin": self.origin,
            "pluginId": self.plugin_id,
            "toolName": self.tool_name,
            "title": self.title,
            "description": self.description,
            "effect": self.effect,
            "resourceScope": self.resource_scope,
            "argumentsPreview": self.arguments_preview,
            "createdAtMs": self.created_at_ms,
            "expiresAtMs": self.expires_at_ms,
        }


@dataclass(frozen=True)
class ApprovalResolution:
    decision: Literal["allow", "deny"]
    remember: RememberScope
    reason: str
    resolved_by: str


def _locked(fn: Callable[..., Any]) -> Callable[..., Any]:
    @wraps(fn)
    def call(self: Any, *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            return fn(self, *args, **kwargs)

    return call


def _preview_arguments(arguments: dict[str, Any]) -> str:
    try:
        raw = json.dumps(arguments, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    except Exception:
        return "{}"
    encoded = raw.encode("utf-8")
    if len(encoded) <= _PREVIEW_MAX_BYTES:
        return raw
    truncated = encoded[: _PREVIEW_MAX_BYTES - 3].decode("utf-8", errors="ignore")
    return f"{truncated}..."


class PluginToolPermissionStore:
    """Lens-owned SQLite store for per-agent MCP tool grants and audit trail."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = RLock()
        self.path = path
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._init_schema()

    def _init_schema(self) -> None:
        statements = (
            """
            CREATE TABLE IF NOT EXISTS agent_tool_rules (
                agent_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                scope_pattern TEXT NOT NULL,
                decision TEXT NOT NULL CHECK(decision IN ('allow', 'ask', 'deny')),
                updated_at INTEGER NOT NULL,
                updated_by TEXT NOT NULL,
                PRIMARY KEY (agent_id, tool_name, scope_pattern)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS agent_plugin_rules (
                agent_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                effect TEXT NOT NULL CHECK(effect IN ('*', 'read', 'write', 'destructive')),
                decision TEXT NOT NULL CHECK(decision IN ('allow', 'ask', 'deny')),
                updated_at INTEGER NOT NULL,
                updated_by TEXT NOT NULL,
                PRIMARY KEY (agent_id, plugin_id, effect)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS tool_session_grants (
                agent_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                resource_scope TEXT NOT NULL,
                decision TEXT NOT NULL CHECK(decision IN ('allow', 'deny')),
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (agent_id, session_id, tool_name, resource_scope)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS tool_permission_requests (
                request_id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL,
                agent_name TEXT NOT NULL,
                session_id TEXT,
                origin TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                effect TEXT NOT NULL,
                resource_scope TEXT NOT NULL,
                arguments_preview TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('pending', 'resolved', 'expired')),
                decision TEXT CHECK(decision IN ('allow', 'deny') OR decision IS NULL),
                remember TEXT CHECK(remember IN ('once', 'session', 'always') OR remember IS NULL),
                resolved_by TEXT,
                reason TEXT,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                resolved_at_ms INTEGER
            )
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_tool_permission_requests_status
                ON tool_permission_requests (status, expires_at_ms)
            """,
            """
            CREATE TABLE IF NOT EXISTS tool_audit_log (
                id TEXT PRIMARY KEY,
                timestamp_ms INTEGER NOT NULL,
                agent_id TEXT NOT NULL,
                session_id TEXT,
                agent_name TEXT NOT NULL,
                origin TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                effect TEXT NOT NULL,
                resource_scope TEXT NOT NULL,
                decision TEXT NOT NULL,
                ok INTEGER NOT NULL,
                duration_ms INTEGER NOT NULL,
                error_code TEXT
            )
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_tool_audit_ts
                ON tool_audit_log (timestamp_ms DESC)
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_tool_audit_agent
                ON tool_audit_log (agent_id, timestamp_ms DESC)
            """,
        )
        with self._lock:
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.execute("PRAGMA busy_timeout=5000")
            self.db.execute("BEGIN IMMEDIATE")
            try:
                for stmt in statements:
                    self.db.execute(stmt)
                self.db.execute("COMMIT")
            except Exception:
                if self.db.in_transaction:
                    self.db.execute("ROLLBACK")
                raise

    def _begin(self) -> None:
        self.db.execute("BEGIN IMMEDIATE")

    @_locked
    def set_tool_rule(
        self,
        *,
        agent_id: str,
        tool_name: str,
        decision: PermissionDecision,
        scope_pattern: str = "*",
        updated_by: str = "operator",
    ) -> dict[str, Any]:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        tool = _clean_token(tool_name, field="tool_name", max_len=160, required=True)
        scope = _clean_token(scope_pattern, field="scope_pattern", max_len=256, required=True)
        actor = _clean_token(updated_by, field="updated_by", max_len=120, required=True)
        if decision not in _VALID_DECISIONS:
            raise ValueError(f"invalid decision: {decision!r}")
        now_ms = int(time.time() * 1000)
        assert agent is not None and tool is not None and scope is not None and actor is not None
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO agent_tool_rules (agent_id, tool_name, scope_pattern, decision, updated_at, updated_by)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(agent_id, tool_name, scope_pattern)
                DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at, updated_by = excluded.updated_by
                """,
                (agent, tool, scope, decision, now_ms, actor),
            )
            self.db.execute("COMMIT")
        except Exception:
            self.db.execute("ROLLBACK")
            raise
        return {
            "agentId": agent,
            "toolName": tool,
            "scopePattern": scope,
            "decision": decision,
            "updatedAt": now_ms,
            "updatedBy": actor,
        }

    @_locked
    def revoke_tool_rule(self, *, agent_id: str, tool_name: str, scope_pattern: str = "*") -> bool:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        tool = _clean_token(tool_name, field="tool_name", max_len=160, required=True)
        scope = _clean_token(scope_pattern, field="scope_pattern", max_len=256, required=True)
        assert agent is not None and tool is not None and scope is not None
        self._begin()
        try:
            deleted = self.db.execute(
                "DELETE FROM agent_tool_rules WHERE agent_id = ? AND tool_name = ? AND scope_pattern = ?",
                (agent, tool, scope),
            ).rowcount
            if scope == "*":
                self.db.execute(
                    "DELETE FROM tool_session_grants WHERE agent_id = ? AND tool_name = ?",
                    (agent, tool),
                )
            else:
                self.db.execute(
                    "DELETE FROM tool_session_grants WHERE agent_id = ? AND tool_name = ? AND resource_scope = ?",
                    (agent, tool, scope),
                )
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return deleted > 0

    @_locked
    def set_plugin_rule(
        self,
        *,
        agent_id: str,
        plugin_id: str,
        decision: PermissionDecision,
        effect: str = "*",
        updated_by: str = "operator",
    ) -> dict[str, Any]:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        plugin = _clean_token(plugin_id, field="plugin_id", max_len=128, required=True)
        actor = _clean_token(updated_by, field="updated_by", max_len=120, required=True)
        if effect not in _VALID_EFFECT_FILTERS:
            raise ValueError(f"invalid effect filter: {effect!r}")
        if decision not in _VALID_DECISIONS:
            raise ValueError(f"invalid decision: {decision!r}")
        now_ms = int(time.time() * 1000)
        assert agent is not None and plugin is not None and actor is not None
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO agent_plugin_rules (agent_id, plugin_id, effect, decision, updated_at, updated_by)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(agent_id, plugin_id, effect)
                DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at, updated_by = excluded.updated_by
                """,
                (agent, plugin, effect, decision, now_ms, actor),
            )
            self.db.execute("COMMIT")
        except Exception:
            self.db.execute("ROLLBACK")
            raise
        return {
            "agentId": agent,
            "pluginId": plugin,
            "effect": effect,
            "decision": decision,
            "updatedAt": now_ms,
            "updatedBy": actor,
        }

    @_locked
    def revoke_plugin_rule(self, *, agent_id: str, plugin_id: str, effect: str = "*") -> bool:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        plugin = _clean_token(plugin_id, field="plugin_id", max_len=128, required=True)
        if effect not in _VALID_EFFECT_FILTERS:
            raise ValueError(f"invalid effect filter: {effect!r}")
        assert agent is not None and plugin is not None
        self._begin()
        try:
            deleted = self.db.execute(
                "DELETE FROM agent_plugin_rules WHERE agent_id = ? AND plugin_id = ? AND effect = ?",
                (agent, plugin, effect),
            ).rowcount
            self.db.execute("COMMIT")
        except Exception:
            self.db.execute("ROLLBACK")
            raise
        return deleted > 0

    @_locked
    def grant_session(
        self,
        *,
        agent_id: str,
        session_id: str,
        tool_name: str,
        resource_scope: str,
        decision: Literal["allow", "deny"] = "allow",
    ) -> None:
        now_ms = int(time.time() * 1000)
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO tool_session_grants (agent_id, session_id, tool_name, resource_scope, decision, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(agent_id, session_id, tool_name, resource_scope)
                DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at
                """,
                (agent_id, session_id, tool_name, resource_scope, decision, now_ms),
            )
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def clear_session_grants(self, agent_id: str, session_id: str | None = None) -> None:
        self._begin()
        try:
            if session_id is None:
                self.db.execute("DELETE FROM tool_session_grants WHERE agent_id = ?", (agent_id,))
            else:
                self.db.execute(
                    "DELETE FROM tool_session_grants WHERE agent_id = ? AND session_id = ?",
                    (agent_id, session_id),
                )
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def evaluate(
        self,
        caller: PluginToolCaller,
        *,
        plugin_id: str,
        tool_name: str,
        effect: ToolEffect,
        resource_scope: str,
    ) -> PermissionEvaluation:
        # 1. Exact per-agent per-tool per-scope rule
        row = self.db.execute(
            "SELECT decision FROM agent_tool_rules WHERE agent_id = ? AND tool_name = ? AND scope_pattern = ?",
            (caller.agent_id, tool_name, resource_scope),
        ).fetchone()
        if row is not None:
            return PermissionEvaluation(str(row[0]), "agent_tool_scope", "explicit tool scope rule", resource_scope)

        # 2. Session-scoped grant from earlier "Allow this session" approval
        if caller.session_id:
            session_row = self.db.execute(
                """
                SELECT decision FROM tool_session_grants
                WHERE agent_id = ? AND session_id = ? AND tool_name = ? AND resource_scope = ?
                """,
                (caller.agent_id, caller.session_id, tool_name, resource_scope),
            ).fetchone()
            if session_row is not None:
                return PermissionEvaluation(
                    str(session_row[0]),
                    "session_grant",
                    "approved for this session",
                    resource_scope,
                )

        # 3. Tool-wide rule for this agent
        row = self.db.execute(
            "SELECT decision FROM agent_tool_rules WHERE agent_id = ? AND tool_name = ? AND scope_pattern = '*'",
            (caller.agent_id, tool_name),
        ).fetchone()
        if row is not None:
            return PermissionEvaluation(str(row[0]), "agent_tool", "explicit tool rule", resource_scope)

        # 4. Per-agent plugin+effect rule
        row = self.db.execute(
            "SELECT decision FROM agent_plugin_rules WHERE agent_id = ? AND plugin_id = ? AND effect = ?",
            (caller.agent_id, plugin_id, effect),
        ).fetchone()
        if row is not None:
            return PermissionEvaluation(str(row[0]), "agent_plugin_effect", "explicit plugin effect rule", resource_scope)

        # 5. Per-agent plugin wildcard rule (never auto-allows destructive tools)
        row = self.db.execute(
            "SELECT decision FROM agent_plugin_rules WHERE agent_id = ? AND plugin_id = ? AND effect = '*'",
            (caller.agent_id, plugin_id),
        ).fetchone()
        if row is not None:
            wildcard_decision = str(row[0])
            if not (effect == "destructive" and wildcard_decision == "allow"):
                return PermissionEvaluation(wildcard_decision, "agent_plugin", "explicit plugin rule", resource_scope)

        # 6. Fail-closed defaults
        if caller.origin == "remote":
            return PermissionEvaluation(
                "deny",
                "default_remote",
                "remote agents require an explicit grant in Lens",
                resource_scope,
            )
        if effect == "read":
            return PermissionEvaluation(
                "allow",
                "default_local_read",
                "local agent read allowed by default",
                resource_scope,
            )
        if effect == "destructive":
            return PermissionEvaluation(
                "ask",
                "default_destructive",
                "destructive tool requires operator approval",
                resource_scope,
            )
        return PermissionEvaluation(
            "ask",
            "default_local_write",
            "write tool requires operator approval through the Lens permission flow",
            resource_scope,
        )

    @_locked
    def list_rules(self, *, agent_id: str | None = None, plugin_id: str | None = None) -> dict[str, Any]:
        tool_sql = "SELECT agent_id, tool_name, scope_pattern, decision, updated_at, updated_by FROM agent_tool_rules"
        tool_params: list[Any] = []
        if agent_id:
            tool_sql += " WHERE agent_id = ?"
            tool_params.append(agent_id)
        tool_sql += " ORDER BY agent_id, tool_name, scope_pattern"

        plugin_sql = "SELECT agent_id, plugin_id, effect, decision, updated_at, updated_by FROM agent_plugin_rules"
        plugin_clauses: list[str] = []
        plugin_params: list[Any] = []
        if agent_id:
            plugin_clauses.append("agent_id = ?")
            plugin_params.append(agent_id)
        if plugin_id:
            plugin_clauses.append("plugin_id = ?")
            plugin_params.append(plugin_id)
        if plugin_clauses:
            plugin_sql += " WHERE " + " AND ".join(plugin_clauses)
        plugin_sql += " ORDER BY agent_id, plugin_id, effect"

        tool_rows = self.db.execute(tool_sql, tool_params).fetchall()
        plugin_rows = self.db.execute(plugin_sql, plugin_params).fetchall()
        session_sql = (
            "SELECT agent_id, session_id, tool_name, resource_scope, decision "
            "FROM tool_session_grants"
        )
        session_params: list[Any] = []
        if agent_id:
            session_sql += " WHERE agent_id = ?"
            session_params.append(agent_id)
        session_sql += " ORDER BY agent_id, session_id, tool_name, resource_scope"
        session_rows = [
            {
                "agentId": str(r[0]),
                "sessionId": str(r[1]),
                "toolName": str(r[2]),
                "resourceScope": str(r[3]),
                "decision": str(r[4]),
            }
            for r in self.db.execute(session_sql, session_params).fetchall()
        ]
        return {
            "toolRules": [
                {
                    "agentId": str(r[0]),
                    "toolName": str(r[1]),
                    "scopePattern": str(r[2]),
                    "decision": str(r[3]),
                    "updatedAt": int(r[4]),
                    "updatedBy": str(r[5]),
                }
                for r in tool_rows
            ],
            "pluginRules": [
                {
                    "agentId": str(r[0]),
                    "pluginId": str(r[1]),
                    "effect": str(r[2]),
                    "decision": str(r[3]),
                    "updatedAt": int(r[4]),
                    "updatedBy": str(r[5]),
                }
                for r in plugin_rows
            ],
            "sessionGrants": session_rows,
        }

    @_locked
    def record_audit(
        self,
        *,
        caller: PluginToolCaller,
        plugin_id: str,
        tool_name: str,
        effect: ToolEffect,
        resource_scope: str,
        decision: str,
        ok: bool,
        duration_ms: int,
        error_code: str | None = None,
    ) -> str:
        entry_id = f"ta_{uuid.uuid4().hex}"
        now_ms = int(time.time() * 1000)
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO tool_audit_log (
                    id, timestamp_ms, agent_id, session_id, agent_name, origin,
                    plugin_id, tool_name, effect, resource_scope, decision,
                    ok, duration_ms, error_code
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry_id,
                    now_ms,
                    caller.agent_id,
                    caller.session_id,
                    caller.name,
                    caller.origin,
                    plugin_id,
                    tool_name,
                    effect,
                    resource_scope,
                    decision,
                    1 if ok else 0,
                    max(0, int(duration_ms)),
                    error_code,
                ),
            )
            self.db.execute("COMMIT")
        except Exception:
            self.db.execute("ROLLBACK")
            raise
        return entry_id

    @_locked
    def list_audit(
        self,
        *,
        agent_id: str | None = None,
        tool_name: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        capped = max(1, min(int(limit), _MAX_AUDIT_READ))
        clauses: list[str] = []
        params: list[Any] = []
        if agent_id:
            clauses.append("agent_id = ?")
            params.append(agent_id)
        if tool_name:
            clauses.append("tool_name = ?")
            params.append(tool_name)
        sql = (
            "SELECT id, timestamp_ms, agent_id, session_id, agent_name, origin, "
            "plugin_id, tool_name, effect, resource_scope, decision, ok, duration_ms, error_code "
            "FROM tool_audit_log"
        )
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY timestamp_ms DESC LIMIT ?"
        params.append(capped)
        rows = self.db.execute(sql, params).fetchall()
        return [
            {
                "id": str(r[0]),
                "timestampMs": int(r[1]),
                "agentId": str(r[2]),
                "sessionId": None if r[3] is None else str(r[3]),
                "agentName": str(r[4]),
                "origin": str(r[5]),
                "pluginId": str(r[6]),
                "toolName": str(r[7]),
                "effect": str(r[8]),
                "resourceScope": str(r[9]),
                "decision": str(r[10]),
                "ok": bool(r[11]),
                "durationMs": int(r[12]),
                "errorCode": None if r[13] is None else str(r[13]),
            }
            for r in rows
        ]

    @_locked
    def enqueue_permission_request(
        self,
        request: PendingToolPermissionRequest,
        *,
        max_pending: int = _MAX_PENDING_REQUESTS,
    ) -> bool:
        """Persist a pending approval request atomically across processes.

        Expires stale pending rows first and enforces ``max_pending`` headroom
        inside the same ``BEGIN IMMEDIATE`` transaction.
        """
        now_ms = int(time.time() * 1000)
        self._begin()
        try:
            self.db.execute(
                """
                UPDATE tool_permission_requests
                SET status = 'expired',
                    decision = 'deny',
                    remember = 'once',
                    resolved_by = 'timeout',
                    reason = 'approval timed out',
                    resolved_at_ms = ?
                WHERE status = 'pending' AND expires_at_ms <= ?
                """,
                (now_ms, now_ms),
            )
            (pending_count,) = self.db.execute(
                "SELECT COUNT(*) FROM tool_permission_requests WHERE status = 'pending'"
            ).fetchone()
            if int(pending_count) >= max_pending:
                self.db.execute("COMMIT")
                return False
            self.db.execute(
                """
                INSERT INTO tool_permission_requests (
                    request_id, agent_id, agent_name, session_id, origin,
                    plugin_id, tool_name, title, description, effect,
                    resource_scope, arguments_preview, status,
                    created_at_ms, expires_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (
                    request.request_id,
                    request.agent_id,
                    request.agent_name,
                    request.session_id,
                    request.origin,
                    request.plugin_id,
                    request.tool_name,
                    request.title,
                    request.description,
                    request.effect,
                    request.resource_scope,
                    request.arguments_preview,
                    request.created_at_ms,
                    request.expires_at_ms,
                ),
            )
            self.db.execute("COMMIT")
            return True
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def list_pending_requests(self, *, now_ms: int | None = None) -> list[dict[str, Any]]:
        ts = int(time.time() * 1000) if now_ms is None else now_ms
        self._begin()
        try:
            self.db.execute(
                """
                UPDATE tool_permission_requests
                SET status = 'expired',
                    decision = 'deny',
                    remember = 'once',
                    resolved_by = 'timeout',
                    reason = 'approval timed out',
                    resolved_at_ms = ?
                WHERE status = 'pending' AND expires_at_ms <= ?
                """,
                (ts, ts),
            )
            rows = self.db.execute(
                """
                SELECT request_id, agent_id, agent_name, session_id, origin,
                       plugin_id, tool_name, title, description, effect,
                       resource_scope, arguments_preview, created_at_ms, expires_at_ms
                FROM tool_permission_requests
                WHERE status = 'pending' AND expires_at_ms > ?
                ORDER BY created_at_ms ASC, request_id ASC
                """,
                (ts,),
            ).fetchall()
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return [
            {
                "requestId": str(r[0]),
                "agentId": str(r[1]),
                "agentName": str(r[2]),
                "sessionId": None if r[3] is None else str(r[3]),
                "origin": str(r[4]),
                "pluginId": str(r[5]),
                "toolName": str(r[6]),
                "title": str(r[7]),
                "description": str(r[8]),
                "effect": str(r[9]),
                "resourceScope": str(r[10]),
                "argumentsPreview": str(r[11]),
                "createdAtMs": int(r[12]),
                "expiresAtMs": int(r[13]),
            }
            for r in rows
        ]

    @_locked
    def get_permission_request_state(self, request_id: str) -> dict[str, Any] | None:
        row = self.db.execute(
            """
            SELECT status, decision, remember, resolved_by, reason
            FROM tool_permission_requests
            WHERE request_id = ?
            """,
            (request_id,),
        ).fetchone()
        if row is None:
            return None
        return {
            "status": str(row[0]),
            "decision": None if row[1] is None else str(row[1]),
            "remember": None if row[2] is None else str(row[2]),
            "resolvedBy": None if row[3] is None else str(row[3]),
            "reason": None if row[4] is None else str(row[4]),
        }

    @_locked
    def resolve_permission_request(
        self,
        request_id: str,
        decision: Literal["allow", "deny"],
        *,
        remember: RememberScope = "once",
        resolved_by: str = "operator",
        reason: str = "",
    ) -> dict[str, Any] | None:
        """Atomically settle one pending request and persist any remembered rule."""
        now_ms = int(time.time() * 1000)
        resolved_reason = reason or ("approved by operator" if decision == "allow" else "denied by operator")
        self._begin()
        try:
            row = self.db.execute(
                """
                SELECT agent_id, session_id, tool_name, resource_scope, status, expires_at_ms
                FROM tool_permission_requests
                WHERE request_id = ?
                """,
                (request_id,),
            ).fetchone()
            if row is None or str(row[4]) != "pending" or int(row[5]) <= now_ms:
                if row is not None and str(row[4]) == "pending" and int(row[5]) <= now_ms:
                    self.db.execute(
                        """
                        UPDATE tool_permission_requests
                        SET status = 'expired',
                            decision = 'deny',
                            remember = 'once',
                            resolved_by = 'timeout',
                            reason = 'approval timed out',
                            resolved_at_ms = ?
                        WHERE request_id = ? AND status = 'pending'
                        """,
                        (now_ms, request_id),
                    )
                self.db.execute("COMMIT")
                return None

            agent_id = str(row[0])
            session_id = None if row[1] is None else str(row[1])
            tool_name = str(row[2])
            resource_scope = str(row[3])

            updated = self.db.execute(
                """
                UPDATE tool_permission_requests
                SET status = 'resolved',
                    decision = ?,
                    remember = ?,
                    resolved_by = ?,
                    reason = ?,
                    resolved_at_ms = ?
                WHERE request_id = ? AND status = 'pending'
                """,
                (decision, remember, resolved_by, resolved_reason, now_ms, request_id),
            ).rowcount
            if updated == 0:
                self.db.execute("COMMIT")
                return None

            if remember == "always":
                self.db.execute(
                    """
                    INSERT INTO agent_tool_rules (agent_id, tool_name, scope_pattern, decision, updated_at, updated_by)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(agent_id, tool_name, scope_pattern)
                    DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at, updated_by = excluded.updated_by
                    """,
                    (agent_id, tool_name, resource_scope, decision, now_ms, resolved_by),
                )
            elif remember == "session" and decision == "allow" and session_id:
                self.db.execute(
                    """
                    INSERT INTO tool_session_grants (agent_id, session_id, tool_name, resource_scope, decision, updated_at)
                    VALUES (?, ?, ?, ?, 'allow', ?)
                    ON CONFLICT(agent_id, session_id, tool_name, resource_scope)
                    DO UPDATE SET decision = excluded.decision, updated_at = excluded.updated_at
                    """,
                    (agent_id, session_id, tool_name, resource_scope, now_ms),
                )
            self.db.execute("COMMIT")
            return {
                "requestId": request_id,
                "toolName": tool_name,
                "agentId": agent_id,
                "resourceScope": resource_scope,
                "decision": decision,
                "remember": remember,
                "resolvedBy": resolved_by,
                "reason": resolved_reason,
            }
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def cancel_permission_request_if_pending(
        self,
        request_id: str,
        *,
        reason: str = "approval cancelled",
    ) -> bool:
        """Atomically retire a pending request when its caller cancels/aborts.

        Prevents any subsequent stale ``resolve(..., remember='always')`` from
        persisting a new grant for a call that is already gone.
        """
        now_ms = int(time.time() * 1000)
        self._begin()
        try:
            updated = self.db.execute(
                """
                UPDATE tool_permission_requests
                SET status = 'expired',
                    decision = 'deny',
                    remember = 'once',
                    resolved_by = 'cancelled',
                    reason = ?,
                    resolved_at_ms = ?
                WHERE request_id = ? AND status = 'pending'
                """,
                (reason, now_ms, request_id),
            ).rowcount
            self.db.execute("COMMIT")
            return updated > 0
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def expire_permission_request_if_pending(self, request_id: str) -> dict[str, Any] | None:
        """Mark ``request_id`` expired if still pending; otherwise return its settled state."""
        now_ms = int(time.time() * 1000)
        self._begin()
        try:
            updated = self.db.execute(
                """
                UPDATE tool_permission_requests
                SET status = 'expired',
                    decision = 'deny',
                    remember = 'once',
                    resolved_by = 'timeout',
                    reason = 'approval timed out',
                    resolved_at_ms = ?
                WHERE request_id = ? AND status = 'pending'
                """,
                (now_ms, request_id),
            ).rowcount
            if updated > 0:
                self.db.execute("COMMIT")
                return None
            row = self.db.execute(
                """
                SELECT status, decision, remember, resolved_by, reason
                FROM tool_permission_requests
                WHERE request_id = ?
                """,
                (request_id,),
            ).fetchone()
            self.db.execute("COMMIT")
            if row is None:
                return None
            return {
                "status": str(row[0]),
                "decision": None if row[1] is None else str(row[1]),
                "remember": None if row[2] is None else str(row[2]),
                "resolvedBy": None if row[3] is None else str(row[3]),
                "reason": None if row[4] is None else str(row[4]),
            }
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @_locked
    def close(self) -> None:
        self.db.close()


ApprovalPromptHook = Callable[
    [PendingToolPermissionRequest],
    Awaitable[ApprovalResolution | None] | ApprovalResolution | None,
]


class PluginToolApprovalBroker:
    """SQLite-backed Lens permission flow coordinator for pausing tool calls on ``ask``.

    Works seamlessly both in-process (instant ``asyncio.Future`` wakeup + AG-UI
    event push) and cross-process (stdio ``lens.mcp.server`` enqueues in the
    shared ``tool_permissions.db`` while the desktop Lens HITL queue lists and
    resolves via ``plugins.tools_pending_permissions`` /
    ``plugins.tools_permission_resolve``).
    """

    def __init__(
        self,
        store: PluginToolPermissionStore,
        *,
        on_request: ApprovalPromptHook | None = None,
        poll_interval_s: float = 0.05,
        max_pending: int = _MAX_PENDING_REQUESTS,
    ):
        self.store = store
        self._on_request = on_request
        self._poll_interval_s = max(0.01, float(poll_interval_s))
        self._max_pending = max(1, int(max_pending))
        self._pending: dict[str, tuple[PendingToolPermissionRequest, asyncio.Future[ApprovalResolution]]] = {}

    def set_prompt_hook(self, hook: ApprovalPromptHook | None) -> None:
        self._on_request = hook

    def list_pending(self) -> list[dict[str, Any]]:
        return self.store.list_pending_requests()

    @staticmethod
    def _resolution_from_state(state: dict[str, Any]) -> ApprovalResolution:
        decision = "allow" if state.get("decision") == "allow" else "deny"
        raw_remember = state.get("remember")
        remember: RememberScope = (
            raw_remember if raw_remember in _VALID_REMEMBER else "once"  # type: ignore[assignment]
        )
        return ApprovalResolution(
            decision=decision,
            remember=remember,
            reason=str(state.get("reason") or ("approved by operator" if decision == "allow" else "denied by operator")),
            resolved_by=str(state.get("resolvedBy") or "operator"),
        )

    async def request_approval(
        self,
        *,
        caller: PluginToolCaller,
        plugin_id: str,
        tool_name: str,
        title: str,
        description: str,
        effect: ToolEffect,
        resource_scope: str,
        arguments: dict[str, Any],
        app_handle: Any = None,
        timeout_s: float = 120.0,
    ) -> ApprovalResolution:
        now_ms = int(time.time() * 1000)
        bounded_timeout = max(0.05, min(float(timeout_s), 600.0))
        request = PendingToolPermissionRequest(
            request_id=f"tp_{secrets.token_hex(12)}",
            agent_id=caller.agent_id,
            agent_name=caller.name,
            session_id=caller.session_id,
            origin=caller.origin,
            plugin_id=plugin_id,
            tool_name=tool_name,
            title=title,
            description=description,
            effect=effect,
            resource_scope=resource_scope,
            arguments_preview=_preview_arguments(arguments),
            created_at_ms=now_ms,
            expires_at_ms=now_ms + int(bounded_timeout * 1000),
        )
        if not self.store.enqueue_permission_request(request, max_pending=self._max_pending):
            return ApprovalResolution("deny", "once", "too many pending permission requests", "host")

        loop = asyncio.get_running_loop()
        future: asyncio.Future[ApprovalResolution] = loop.create_future()
        self._pending[request.request_id] = (request, future)
        if app_handle is not None:
            emit_change(app_handle, "plugin_tool_permission_requested", request.to_dict())

        deadline = time.monotonic() + bounded_timeout
        try:
            if self._on_request is not None:
                hook_result = self._on_request(request)
                if asyncio.iscoroutine(hook_result):
                    remaining = max(0.001, deadline - time.monotonic())
                    hook_result = await asyncio.wait_for(hook_result, timeout=remaining)
                if hook_result is not None and not future.done():
                    self.resolve(
                        request.request_id,
                        hook_result.decision,
                        remember=hook_result.remember,
                        resolved_by=hook_result.resolved_by,
                        reason=hook_result.reason,
                        app_handle=app_handle,
                    )

            while True:
                if future.done():
                    return future.result()
                state = self.store.get_permission_request_state(request.request_id)
                if state is not None and state["status"] != "pending":
                    return self._resolution_from_state(state)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise asyncio.TimeoutError
                wait_slice = min(self._poll_interval_s, remaining)
                try:
                    return await asyncio.wait_for(asyncio.shield(future), timeout=wait_slice)
                except asyncio.TimeoutError:
                    continue
        except asyncio.TimeoutError:
            settled = self.store.expire_permission_request_if_pending(request.request_id)
            if settled is not None and settled["status"] == "resolved":
                return self._resolution_from_state(settled)
            if app_handle is not None:
                emit_change(
                    app_handle,
                    "plugin_tool_permission_resolved",
                    {
                        "requestId": request.request_id,
                        "decision": "deny",
                        "remember": "once",
                        "reason": "approval timed out",
                    },
                )
            return ApprovalResolution("deny", "once", "approval timed out", "timeout")
        except BaseException:
            # Retire the shared SQLite pending row immediately on cancellation
            # (e.g. Electron bridge deadline or MCP client cancel) so a stale
            # "Always allow" click can never persist a new grant for a dead call.
            retired = self.store.cancel_permission_request_if_pending(request.request_id)
            if retired and app_handle is not None:
                emit_change(
                    app_handle,
                    "plugin_tool_permission_resolved",
                    {
                        "requestId": request.request_id,
                        "decision": "deny",
                        "remember": "once",
                        "reason": "approval cancelled",
                    },
                )
            raise
        finally:
            self._pending.pop(request.request_id, None)

    def resolve(
        self,
        request_id: str,
        decision: Literal["allow", "deny"],
        *,
        remember: RememberScope = "once",
        resolved_by: str = "operator",
        reason: str = "",
        app_handle: Any = None,
    ) -> dict[str, Any]:
        if decision not in ("allow", "deny"):
            raise ValueError(f"decision must be 'allow' or 'deny', got {decision!r}")
        if remember not in _VALID_REMEMBER:
            raise ValueError(f"remember must be 'once', 'session', or 'always', got {remember!r}")
        payload = self.store.resolve_permission_request(
            request_id,
            decision,
            remember=remember,
            resolved_by=resolved_by,
            reason=reason,
        )
        if payload is None:
            self._pending.pop(request_id, None)
            raise RuntimeError(f"permission request not found or already settled: {request_id}")
        entry = self._pending.pop(request_id, None)
        if entry is not None:
            _request, future = entry
            if not future.done():
                future.set_result(
                    ApprovalResolution(
                        decision=decision,
                        remember=remember,
                        reason=payload["reason"],
                        resolved_by=resolved_by,
                    )
                )
        if app_handle is not None:
            emit_change(app_handle, "plugin_tool_permission_resolved", payload)
        return payload
