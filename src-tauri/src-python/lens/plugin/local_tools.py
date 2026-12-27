"""The local socket's door to the tools plugins declare.

A program of this computer calls a plugin's ``agentTools`` through the same
registry, permission checks and handlers as MCP. Who calls is what the kernel
says of the socket's peer, never what the message says.
"""
from __future__ import annotations

import asyncio
from typing import Any

#: A process of this user that belongs to no known agent (its agent may have ended).
UNKNOWN = "local-cli"


async def invoke(request: dict[str, Any], app_handle: Any, pid: int) -> dict[str, Any]:
    from lens.domains.projects._agent_identity import fetch_live_nexus_agents, resolve_agent_display_name
    from lens.domains.projects.action_items import _read_connection
    from lens.domains.projects.ticket_caller import identify
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens.plugin.tools import PluginToolError, default_tool_registry
    from lens.runtime.command import ensure_domain_loaded

    tool, arguments = request.get("tool"), request.get("arguments")
    if set(request) != {"tool", "arguments"} or not isinstance(tool, str) or not isinstance(arguments, dict) or pid <= 0:
        raise ValueError("Name one tool and its arguments")
    registry = default_tool_registry()
    await asyncio.to_thread(ensure_domain_loaded, tool.partition("__")[0])
    if registry.get_tool(tool) is None:
        return {"ok": False, "errorCode": "tool_not_found", "error": f"There is no tool {tool}"}
    try:
        agent_id, _ = await asyncio.to_thread(identify, pid, False)
    except ValueError:
        agent_id = name = UNKNOWN
    else:
        agents = await fetch_live_nexus_agents(app_handle)
        with _read_connection() as conn:
            name = resolve_agent_display_name(conn, agent_id, snapshot=agents)
    try:
        result = await registry.call_tool(tool, arguments, PluginToolCaller(agent_id=agent_id, name=name), app_handle=app_handle)
    except PluginToolError as error:
        return {"ok": False, "errorCode": error.error_code, "error": str(error)}
    return {"ok": True, "result": result["structuredContent"]}
