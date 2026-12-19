"""Per-agent MCP tool focus switches, remote refusal stub, and audit log (T-781).

Storage lives in Lens-owned SQLite (never plugin storage), serialized with an
RLock and ``BEGIN IMMEDIATE`` transactions.

Policy model:
- Local callers (``origin="local"``) are trusted and run declared plugin tools
  (read, write, destructive) directly with no approval prompts or grant lookups.
- Per-agent on/off toggles control focus/discovery exposure ONLY (hide-only in
  ``tools/list``; direct local calls still execute and audit, and focus toggles
  never act as permission grants).
- Remote callers (``origin="remote"``) are unconditionally refused for now,
  checked before any SQLite lookup so legacy rules or focus toggles can never
  allow a remote call.
- Every call (allowed or refused) is recorded in ``tool_audit_log`` attributed
  to the verified calling agent.
"""

from __future__ import annotations

import sqlite3
import time
import uuid
from dataclasses import dataclass
from functools import wraps
from pathlib import Path
from threading import RLock
from typing import Any, Callable, Literal

ToolEffect = Literal["read", "write", "destructive"]
PermissionDecision = Literal["allow", "deny"]
CallerOrigin = Literal["local", "remote"]

_VALID_ORIGINS = frozenset(("local", "remote"))
_MAX_AUDIT_READ = 200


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
class FocusEvaluation:
    """Discovery-only exposure state for a tool or plugin (never a dispatch grant/denial)."""

    visible: bool
    source: str
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "visible": self.visible,
            "source": self.source,
            "reason": self.reason,
        }


def _locked(fn: Callable[..., Any]) -> Callable[..., Any]:
    @wraps(fn)
    def call(self: Any, *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            return fn(self, *args, **kwargs)

    return call


class PluginToolPermissionStore:
    """Lens-owned SQLite store for per-agent tool focus switches and audit trail."""

    def __init__(self, path: Path):
        from lens.plugin.data import open_relational_handle

        self._lock = RLock()
        self.path = Path(path)
        self._handle = open_relational_handle(
            owner_plugin="core",
            slug="tool-permissions",
            tables=("agent_plugin_focus", "agent_tool_focus"),
            durability="product",
            storage_class="durable",
            retention="keep",
            path_override=self.path,
        )
        self.db = self._handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
            journal_mode=None,
        )
        self._init_schema()

    def _init_schema(self) -> None:
        statements = (
            """
            CREATE TABLE IF NOT EXISTS agent_plugin_focus (
                agent_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
                updated_at INTEGER NOT NULL,
                updated_by TEXT NOT NULL,
                PRIMARY KEY (agent_id, plugin_id)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS agent_tool_focus (
                agent_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
                updated_at INTEGER NOT NULL,
                updated_by TEXT NOT NULL,
                PRIMARY KEY (agent_id, tool_name)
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
    def set_plugin_focus(
        self,
        *,
        agent_id: str,
        plugin_id: str,
        enabled: bool,
        updated_by: str = "operator",
    ) -> dict[str, Any]:
        """Toggle whether a plugin's tools are exposed to a local agent for focus."""
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        plugin = _clean_token(plugin_id, field="plugin_id", max_len=128, required=True)
        actor = _clean_token(updated_by, field="updated_by", max_len=120, required=True)
        if type(enabled) is not bool:
            raise ValueError("enabled must be a boolean")
        now_ms = int(time.time() * 1000)
        assert agent is not None and plugin is not None and actor is not None
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO agent_plugin_focus (agent_id, plugin_id, enabled, updated_at, updated_by)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(agent_id, plugin_id)
                DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by
                """,
                (agent, plugin, 1 if enabled else 0, now_ms, actor),
            )
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return {
            "agentId": agent,
            "pluginId": plugin,
            "enabled": enabled,
            "updatedAt": now_ms,
            "updatedBy": actor,
        }

    @_locked
    def reset_plugin_focus(self, *, agent_id: str, plugin_id: str) -> bool:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        plugin = _clean_token(plugin_id, field="plugin_id", max_len=128, required=True)
        assert agent is not None and plugin is not None
        self._begin()
        try:
            deleted = self.db.execute(
                "DELETE FROM agent_plugin_focus WHERE agent_id = ? AND plugin_id = ?",
                (agent, plugin),
            ).rowcount
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return deleted > 0

    @_locked
    def set_tool_focus(
        self,
        *,
        agent_id: str,
        tool_name: str,
        enabled: bool,
        updated_by: str = "operator",
    ) -> dict[str, Any]:
        """Toggle whether a specific tool is exposed to a local agent for focus."""
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        tool = _clean_token(tool_name, field="tool_name", max_len=160, required=True)
        actor = _clean_token(updated_by, field="updated_by", max_len=120, required=True)
        if type(enabled) is not bool:
            raise ValueError("enabled must be a boolean")
        now_ms = int(time.time() * 1000)
        assert agent is not None and tool is not None and actor is not None
        self._begin()
        try:
            self.db.execute(
                """
                INSERT INTO agent_tool_focus (agent_id, tool_name, enabled, updated_at, updated_by)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(agent_id, tool_name)
                DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by
                """,
                (agent, tool, 1 if enabled else 0, now_ms, actor),
            )
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return {
            "agentId": agent,
            "toolName": tool,
            "enabled": enabled,
            "updatedAt": now_ms,
            "updatedBy": actor,
        }

    @_locked
    def reset_tool_focus(self, *, agent_id: str, tool_name: str) -> bool:
        agent = _clean_token(agent_id, field="agent_id", max_len=128, required=True)
        tool = _clean_token(tool_name, field="tool_name", max_len=160, required=True)
        assert agent is not None and tool is not None
        self._begin()
        try:
            deleted = self.db.execute(
                "DELETE FROM agent_tool_focus WHERE agent_id = ? AND tool_name = ?",
                (agent, tool),
            ).rowcount
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return deleted > 0

    @_locked
    def list_focus(self, *, agent_id: str | None = None, plugin_id: str | None = None) -> dict[str, Any]:
        plugin_sql = "SELECT agent_id, plugin_id, enabled, updated_at, updated_by FROM agent_plugin_focus"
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
        plugin_sql += " ORDER BY agent_id, plugin_id"

        tool_sql = "SELECT agent_id, tool_name, enabled, updated_at, updated_by FROM agent_tool_focus"
        tool_params: list[Any] = []
        if agent_id:
            tool_sql += " WHERE agent_id = ?"
            tool_params.append(agent_id)
        tool_sql += " ORDER BY agent_id, tool_name"

        plugin_rows = self.db.execute(plugin_sql, plugin_params).fetchall()
        tool_rows = self.db.execute(tool_sql, tool_params).fetchall()
        return {
            "pluginFocus": [
                {
                    "agentId": str(r[0]),
                    "pluginId": str(r[1]),
                    "enabled": bool(r[2]),
                    "updatedAt": int(r[3]),
                    "updatedBy": str(r[4]),
                }
                for r in plugin_rows
            ],
            "toolFocus": [
                {
                    "agentId": str(r[0]),
                    "toolName": str(r[1]),
                    "enabled": bool(r[2]),
                    "updatedAt": int(r[3]),
                    "updatedBy": str(r[4]),
                }
                for r in tool_rows
            ],
        }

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
        """Evaluate dispatch authority for ``caller`` invoking ``tool_name``.

        1. Non-local callers (``origin != "local"``) are refused immediately
           without consulting any persisted rules or focus switches.
        2. Local callers are trusted for read, write, and destructive tools and
           always execute directly (per-agent focus switches are hide-only for
           discovery and never block a known local call).
        """
        _ = (plugin_id, tool_name, effect)
        if caller.origin != "local":
            return PermissionEvaluation(
                "deny",
                "remote_refused",
                "remote callers are not permitted for local plugin tools",
                resource_scope,
            )

        return PermissionEvaluation(
            "allow",
            "trusted_local",
            "trusted local agent",
            resource_scope,
        )

    @_locked
    def evaluate_focus(
        self,
        caller: PluginToolCaller,
        *,
        plugin_id: str,
        tool_name: str,
    ) -> FocusEvaluation:
        """Evaluate discovery visibility (hide-only focus) for ``caller``.

        Separated from :meth:`evaluate` (dispatch authority): turning focus off
        omits a plugin or tool from ``tools/list`` for that local agent while
        still allowing a direct local call to validate, execute, and audit.
        Non-local callers are never shown local plugin tools.
        """
        if caller.origin != "local":
            return FocusEvaluation(
                False,
                "remote_refused",
                "remote callers are not permitted for local plugin tools",
            )

        plugin_row = self.db.execute(
            "SELECT enabled FROM agent_plugin_focus WHERE agent_id = ? AND plugin_id = ?",
            (caller.agent_id, plugin_id),
        ).fetchone()
        if plugin_row is not None and int(plugin_row[0]) == 0:
            return FocusEvaluation(
                False,
                "agent_plugin_focus_off",
                f"plugin {plugin_id!r} is hidden for agent focus",
            )

        tool_row = self.db.execute(
            "SELECT enabled FROM agent_tool_focus WHERE agent_id = ? AND tool_name = ?",
            (caller.agent_id, tool_name),
        ).fetchone()
        if tool_row is not None and int(tool_row[0]) == 0:
            return FocusEvaluation(
                False,
                "agent_tool_focus_off",
                f"tool {tool_name!r} is hidden for agent focus",
            )

        return FocusEvaluation(
            True,
            "focused",
            "visible in agent focus",
        )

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
            if self.db.in_transaction:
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
