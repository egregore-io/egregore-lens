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
        self._session_grants: dict[tuple[str, str, str, str], Literal["allow", "deny"]] = {}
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
            self.db.execute("COMMIT")
        except Exception:
            self.db.execute("ROLLBACK")
            raise
        for key in [k for k in self._session_grants if k[0] == agent and k[2] == tool and (scope == "*" or k[3] == scope)]:
            self._session_grants.pop(key, None)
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
        self._session_grants[(agent_id, session_id, tool_name, resource_scope)] = decision

    @_locked
    def clear_session_grants(self, agent_id: str, session_id: str | None = None) -> None:
        for key in [
            k
            for k in self._session_grants
            if k[0] == agent_id and (session_id is None or k[1] == session_id)
        ]:
            self._session_grants.pop(key, None)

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
            session_decision = self._session_grants.get(
                (caller.agent_id, caller.session_id, tool_name, resource_scope)
            )
            if session_decision is not None:
                return PermissionEvaluation(
                    session_decision,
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
        session_rows = [
            {
                "agentId": a,
                "sessionId": s,
                "toolName": t,
                "resourceScope": sc,
                "decision": dec,
            }
            for (a, s, t, sc), dec in sorted(self._session_grants.items())
            if not agent_id or a == agent_id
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
    def close(self) -> None:
        self.db.close()


ApprovalPromptHook = Callable[
    [PendingToolPermissionRequest],
    Awaitable[ApprovalResolution | None] | ApprovalResolution | None,
]


class PluginToolApprovalBroker:
    """In-process Lens permission flow coordinator for pausing tool calls on ``ask``."""

    def __init__(
        self,
        store: PluginToolPermissionStore,
        *,
        on_request: ApprovalPromptHook | None = None,
    ):
        self.store = store
        self._on_request = on_request
        self._pending: dict[str, tuple[PendingToolPermissionRequest, asyncio.Future[ApprovalResolution]]] = {}

    def set_prompt_hook(self, hook: ApprovalPromptHook | None) -> None:
        self._on_request = hook

    def list_pending(self) -> list[dict[str, Any]]:
        return [req.to_dict() for req, _ in self._pending.values()]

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
        if len(self._pending) >= _MAX_PENDING_REQUESTS:
            return ApprovalResolution("deny", "once", "too many pending permission requests", "host")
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
        loop = asyncio.get_running_loop()
        future: asyncio.Future[ApprovalResolution] = loop.create_future()
        self._pending[request.request_id] = (request, future)
        if app_handle is not None:
            emit_change(app_handle, "plugin_tool_permission_requested", request.to_dict())

        try:
            if self._on_request is not None:
                hook_result = self._on_request(request)
                if asyncio.iscoroutine(hook_result):
                    hook_result = await asyncio.wait_for(hook_result, timeout=bounded_timeout)
                if hook_result is not None and not future.done():
                    self.resolve(
                        request.request_id,
                        hook_result.decision,
                        remember=hook_result.remember,
                        resolved_by=hook_result.resolved_by,
                        reason=hook_result.reason,
                        app_handle=app_handle,
                    )
            resolution = await asyncio.wait_for(future, timeout=bounded_timeout)
            return resolution
        except asyncio.TimeoutError:
            self._pending.pop(request.request_id, None)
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
        entry = self._pending.get(request_id)
        if entry is None:
            raise RuntimeError(f"permission request not found or already settled: {request_id}")
        request, future = entry
        if remember == "always":
            self.store.set_tool_rule(
                agent_id=request.agent_id,
                tool_name=request.tool_name,
                scope_pattern=request.resource_scope,
                decision=decision,
                updated_by=resolved_by,
            )
        elif remember == "session" and decision == "allow":
            if request.session_id:
                self.store.grant_session(
                    agent_id=request.agent_id,
                    session_id=request.session_id,
                    tool_name=request.tool_name,
                    resource_scope=request.resource_scope,
                    decision="allow",
                )
        resolution = ApprovalResolution(
            decision=decision,
            remember=remember,
            reason=reason or ("approved by operator" if decision == "allow" else "denied by operator"),
            resolved_by=resolved_by,
        )
        if not future.done():
            future.set_result(resolution)
        self._pending.pop(request_id, None)
        payload = {
            "requestId": request_id,
            "toolName": request.tool_name,
            "agentId": request.agent_id,
            "resourceScope": request.resource_scope,
            "decision": decision,
            "remember": remember,
            "resolvedBy": resolved_by,
            "reason": resolution.reason,
        }
        if app_handle is not None:
            emit_change(app_handle, "plugin_tool_permission_resolved", payload)
        return payload
