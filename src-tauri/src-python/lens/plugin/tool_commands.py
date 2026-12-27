"""Host IPC command surface for Lens plugin MCP tools.

Exposes catalog discovery, authenticated tool execution, per-agent focus
toggles (exposure only — never permission grants), and caller-attributed audit
log reads under ``plugins.tools_*``.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from lens.plugin.tool_permissions import CallerOrigin, PluginToolCaller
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


class ToolsFocusListArgs(_Wire):
    agentId: str | None = Field(default=None, max_length=128)
    pluginId: str | None = Field(default=None, max_length=128)


class ToolsFocusSetArgs(_Wire):
    agentId: str = Field(min_length=1, max_length=128)
    enabled: bool
    toolName: str | None = Field(default=None, max_length=160)
    pluginId: str | None = Field(default=None, max_length=128)
    updatedBy: str = Field(default="operator", min_length=1, max_length=120)


class ToolsFocusResetArgs(_Wire):
    agentId: str = Field(min_length=1, max_length=128)
    toolName: str | None = Field(default=None, max_length=160)
    pluginId: str | None = Field(default=None, max_length=128)


class ToolsAuditListArgs(_Wire):
    agentId: str | None = Field(default=None, max_length=128)
    toolName: str | None = Field(default=None, max_length=160)
    limit: int = Field(default=50, ge=1, le=200)


class PluginsOffArgs(_Wire):
    pluginIds: list[str] = Field(max_length=256)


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
        try:
            return await self.registry.call_tool(
                body.tool,
                body.arguments,
                caller,
                app_handle=app_handle,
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
    async def off_set(self, body: PluginsOffArgs, app_handle: Any) -> dict[str, Any]:
        """The window says which plugins the person switched off. Their tools answer as if they were not there."""
        self.registry.set_plugins_off(body.pluginIds)
        return {"ok": True}

    @register_command
    async def tools_focus_list(self, body: ToolsFocusListArgs, app_handle: Any) -> dict[str, Any]:
        return self.registry.permissions.list_focus(agent_id=body.agentId, plugin_id=body.pluginId)

    @register_command
    async def tools_focus_set(self, body: ToolsFocusSetArgs, app_handle: Any) -> dict[str, Any]:
        if body.toolName and body.pluginId:
            raise ValueError("specify either toolName or pluginId, not both")
        if body.toolName:
            entry = self.registry.permissions.set_tool_focus(
                agent_id=body.agentId,
                tool_name=body.toolName,
                enabled=body.enabled,
                updated_by=body.updatedBy,
            )
            return {"ok": True, "kind": "tool", "focus": entry}
        if body.pluginId:
            entry = self.registry.permissions.set_plugin_focus(
                agent_id=body.agentId,
                plugin_id=body.pluginId,
                enabled=body.enabled,
                updated_by=body.updatedBy,
            )
            return {"ok": True, "kind": "plugin", "focus": entry}
        raise ValueError("toolName or pluginId is required")

    @register_command
    async def tools_focus_reset(self, body: ToolsFocusResetArgs, app_handle: Any) -> dict[str, Any]:
        if body.toolName and body.pluginId:
            raise ValueError("specify either toolName or pluginId, not both")
        if body.toolName:
            reset = self.registry.permissions.reset_tool_focus(
                agent_id=body.agentId,
                tool_name=body.toolName,
            )
            return {"ok": True, "reset": reset}
        if body.pluginId:
            reset = self.registry.permissions.reset_plugin_focus(
                agent_id=body.agentId,
                plugin_id=body.pluginId,
            )
            return {"ok": True, "reset": reset}
        raise ValueError("toolName or pluginId is required")

    @register_command
    async def tools_audit_list(self, body: ToolsAuditListArgs, app_handle: Any) -> dict[str, Any]:
        entries = self.registry.permissions.list_audit(
            agent_id=body.agentId,
            tool_name=body.toolName,
            limit=body.limit,
        )
        return {"entries": entries}
