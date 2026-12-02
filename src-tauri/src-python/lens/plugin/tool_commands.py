"""Host IPC command surface for Lens plugin MCP tools (T-781).

Exposes catalog discovery, authenticated tool execution (designed for Nexus
Gateway's central ``/mcp`` Tools Hub bridge as well as Lens UI), per-agent
permission management, live approval resolution, and audit log reads under
``plugins.tools_*``.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from lens.plugin.tool_permissions import (
    CallerOrigin,
    PermissionDecision,
    PluginToolCaller,
    RememberScope,
)
from lens.plugin.tools import PluginToolError, PluginToolRegistry, default_tool_registry
from lens.runtime.command import CommandService, register_command


class _Wire(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CallerWire(_Wire):
    agentId: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=120)
    sessionId: str | None = Field(default=None, max_length=128)
    role: str | None = Field(default=None, max_length=64)
    origin: CallerOrigin = "local"
    gatewayUrl: str | None = Field(default=None, max_length=512)
    projectId: str | None = Field(default=None, max_length=128)

    def to_caller(self) -> PluginToolCaller:
        return PluginToolCaller(
            agent_id=self.agentId,
            name=self.name,
            session_id=self.sessionId,
            role=self.role,
            origin=self.origin,
            gateway_url=self.gatewayUrl,
            project_id=self.projectId,
        ).validated()


class ToolsListArgs(_Wire):
    caller: CallerWire | None = None
    filterDenied: bool = False
    pluginId: str | None = Field(default=None, max_length=128)


class ToolsCallArgs(_Wire):
    tool: str = Field(min_length=1, max_length=160)
    arguments: dict[str, Any] = Field(default_factory=dict)
    caller: CallerWire
    permissionMode: Literal["enforce", "evaluate"] = "enforce"
    approvalTimeoutMs: int | None = Field(default=None, ge=50, le=600000)


class ToolsPermissionsListArgs(_Wire):
    agentId: str | None = Field(default=None, max_length=128)
    pluginId: str | None = Field(default=None, max_length=128)


class ToolsPermissionSetArgs(_Wire):
    agentId: str = Field(min_length=1, max_length=128)
    decision: PermissionDecision
    toolName: str | None = Field(default=None, max_length=160)
    scopePattern: str = Field(default="*", min_length=1, max_length=256)
    pluginId: str | None = Field(default=None, max_length=128)
    effect: Literal["*", "read", "write", "destructive"] = "*"
    updatedBy: str = Field(default="operator", min_length=1, max_length=120)


class ToolsPermissionRevokeArgs(_Wire):
    agentId: str = Field(min_length=1, max_length=128)
    toolName: str | None = Field(default=None, max_length=160)
    scopePattern: str = Field(default="*", min_length=1, max_length=256)
    pluginId: str | None = Field(default=None, max_length=128)
    effect: Literal["*", "read", "write", "destructive"] = "*"


class ToolsPermissionResolveArgs(_Wire):
    requestId: str = Field(min_length=1, max_length=128)
    decision: Literal["allow", "deny"]
    remember: RememberScope = "once"
    resolvedBy: str = Field(default="operator", min_length=1, max_length=120)
    reason: str = Field(default="", max_length=256)


class ToolsAuditListArgs(_Wire):
    agentId: str | None = Field(default=None, max_length=128)
    toolName: str | None = Field(default=None, max_length=160)
    limit: int = Field(default=50, ge=1, le=200)


class PluginToolsService(CommandService):
    name = "plugins"

    def __init__(self, registry: PluginToolRegistry | None = None):
        self.registry = registry or default_tool_registry()

    @register_command
    async def tools_list(self, body: ToolsListArgs, app_handle: Any) -> dict[str, Any]:
        caller = body.caller.to_caller() if body.caller is not None else None
        tools = self.registry.list_tools(
            caller=caller,
            filter_denied=body.filterDenied,
            plugin_id=body.pluginId,
        )
        return {"revision": self.registry.revision, "tools": tools}

    @register_command
    async def tools_call(self, body: ToolsCallArgs, app_handle: Any) -> dict[str, Any]:
        caller = body.caller.to_caller()
        # Align desktop IPC approval wait strictly inside the Electron bridge
        # invoke deadline so the broker expires cleanly (retiring the card)
        # rather than racing Electron's worker cancellation.
        from lens.electron_bridge import INVOKE_TIMEOUT_SECONDS

        bridge_headroom_s = max(1.0, float(INVOKE_TIMEOUT_SECONDS) - 2.0)
        default_timeout_s = min(25.0, bridge_headroom_s)
        requested_s = default_timeout_s if body.approvalTimeoutMs is None else body.approvalTimeoutMs / 1000.0
        timeout_s = max(0.05, min(requested_s, bridge_headroom_s))
        try:
            return await self.registry.call_tool(
                body.tool,
                body.arguments,
                caller,
                app_handle=app_handle,
                permission_mode=body.permissionMode,
                approval_timeout_s=timeout_s,
            )
        except PluginToolError as err:
            return {
                "ok": False,
                "rpcCode": err.rpc_code,
                "errorCode": err.error_code,
                "error": str(err),
                "tool": body.tool,
            }

    @register_command
    async def tools_permissions_list(self, body: ToolsPermissionsListArgs, app_handle: Any) -> dict[str, Any]:
        return self.registry.permissions.list_rules(agent_id=body.agentId, plugin_id=body.pluginId)

    @register_command
    async def tools_permission_set(self, body: ToolsPermissionSetArgs, app_handle: Any) -> dict[str, Any]:
        if body.toolName and body.pluginId:
            raise ValueError("specify either toolName or pluginId, not both")
        if body.toolName:
            rule = self.registry.permissions.set_tool_rule(
                agent_id=body.agentId,
                tool_name=body.toolName,
                scope_pattern=body.scopePattern,
                decision=body.decision,
                updated_by=body.updatedBy,
            )
            return {"ok": True, "kind": "tool", "rule": rule}
        if body.pluginId:
            rule = self.registry.permissions.set_plugin_rule(
                agent_id=body.agentId,
                plugin_id=body.pluginId,
                effect=body.effect,
                decision=body.decision,
                updated_by=body.updatedBy,
            )
            return {"ok": True, "kind": "plugin", "rule": rule}
        raise ValueError("toolName or pluginId is required")

    @register_command
    async def tools_permission_revoke(self, body: ToolsPermissionRevokeArgs, app_handle: Any) -> dict[str, Any]:
        if body.toolName and body.pluginId:
            raise ValueError("specify either toolName or pluginId, not both")
        if body.toolName:
            revoked = self.registry.permissions.revoke_tool_rule(
                agent_id=body.agentId,
                tool_name=body.toolName,
                scope_pattern=body.scopePattern,
            )
            return {"ok": True, "revoked": revoked}
        if body.pluginId:
            revoked = self.registry.permissions.revoke_plugin_rule(
                agent_id=body.agentId,
                plugin_id=body.pluginId,
                effect=body.effect,
            )
            return {"ok": True, "revoked": revoked}
        raise ValueError("toolName or pluginId is required")

    @register_command
    async def tools_pending_permissions(self, app_handle: Any) -> dict[str, Any]:
        return {"requests": self.registry.approvals.list_pending()}

    @register_command
    async def tools_permission_resolve(self, body: ToolsPermissionResolveArgs, app_handle: Any) -> dict[str, Any]:
        resolved = self.registry.approvals.resolve(
            body.requestId,
            body.decision,
            remember=body.remember,
            resolved_by=body.resolvedBy,
            reason=body.reason,
            app_handle=app_handle,
        )
        return {"ok": True, "resolution": resolved}

    @register_command
    async def tools_audit_list(self, body: ToolsAuditListArgs, app_handle: Any) -> dict[str, Any]:
        entries = self.registry.permissions.list_audit(
            agent_id=body.agentId,
            tool_name=body.toolName,
            limit=body.limit,
        )
        return {"entries": entries}
