"""Two registry-backed MCP tools for Lens. Diagnostic helpers stay internal."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from dataclasses import dataclass
from typing import Any, Callable

try:
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    from mcp.types import TextContent, Tool
except ModuleNotFoundError:  # pragma: no cover - dependency is present in Lens dev env
    class TextContent:
        def __init__(self, *, type: str, text: str) -> None:
            self.type = type
            self.text = text

    class Tool:
        def __init__(self, *, name: str, description: str, inputSchema: dict[str, Any]) -> None:
            self.name = name
            self.description = description
            self.inputSchema = inputSchema

    class Server:
        def __init__(self, name: str) -> None:
            self.name = name

        def list_tools(self):
            return lambda fn: fn

        def call_tool(self):
            return lambda fn: fn

        def create_initialization_options(self) -> dict[str, Any]:
            return {}

        async def run(self, *_args: Any, **_kwargs: Any) -> None:
            raise RuntimeError("mcp package is not installed")

    class _StdioServer:
        async def __aenter__(self) -> tuple[Any, Any]:
            return None, None

        async def __aexit__(self, *_args: Any) -> None:
            return None

    def stdio_server() -> _StdioServer:
        return _StdioServer()

from lens.json_safety import to_jsonable

logger = logging.getLogger("lens.mcp")


class MCPAppHandle:
    """Tiny AppHandle stand-in for command services that emit frontend events."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def emit(self, event: str, payload: Any) -> None:
        self.events.append({"event": event, "payload": to_jsonable(payload)})

    def drain(self) -> list[dict[str, Any]]:
        events = list(self.events)
        self.events.clear()
        return events


APP_HANDLE = MCPAppHandle()
_SERVICES_READY = False
_PLUGINS_READY = False
_CONSTRUCTED_DOMAINS: set[str] = set()
_READONLY_SESSION_COMMANDS: frozenset[str] = frozenset({
    "sessions.list_session_events",
    "sessions.list_session_tool_timeline_events",
    "sessions.get_tool_ui_debug_dump",
    "sessions.get_lens_ui_projection",
    "sessions.get_lens_ui_projection_window",
    "sessions.get_pact_stream",
})


def _ensure_services() -> None:
    global _SERVICES_READY
    if _SERVICES_READY:
        return
    from lens.runtime.app import construct_services

    construct_services()
    _CONSTRUCTED_DOMAINS.update(("logs", "sessions"))
    _SERVICES_READY = True


def _ensure_command_service(command: str, args: dict[str, Any]) -> None:
    """Lazily construct only the domain service needed for *command*.

    Avoids importing Egregore, bundled plugins, and unrelated services for
    idle MCP sidecars and lightweight read-only log/session queries.
    """
    if _SERVICES_READY:
        return
    if command.startswith("logs."):
        if "logs" not in _CONSTRUCTED_DOMAINS:
            from lens.appspace import declare_environment
            from lens.domains.logs import LogsService

            declare_environment()
            LogsService()
            _CONSTRUCTED_DOMAINS.add("logs")
        return
    session_id = args.get("session_id")
    if (
        command in _READONLY_SESSION_COMMANDS
        and isinstance(session_id, str)
        and bool(session_id.strip())
    ):
        if "sessions" not in _CONSTRUCTED_DOMAINS:
            from lens.appspace import declare_environment
            from lens.domains.sessions import SessionsService

            declare_environment()
            SessionsService()
            _CONSTRUCTED_DOMAINS.add("sessions")
        return
    _ensure_services()


async def _dispatch_command(command: str, args: dict[str, Any]) -> Any:
    _ensure_command_service(command, args)
    from lens.runtime.command import dispatch

    return await dispatch(command, args, APP_HANDLE)


def _object_schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": required or [],
    }


def _pass_args(args: dict[str, Any]) -> dict[str, Any]:
    return dict(args)


def _send_args(args: dict[str, Any]) -> dict[str, Any]:
    out = {
        "content": args["message"],
        "session_id": args.get("session_id"),
        "mode": args.get("mode"),
        "queue_priority": args.get("queue_priority"),
        "queue_source": args.get("queue_source"),
        "queue_kind": args.get("queue_kind"),
    }
    return {key: value for key, value in out.items() if value is not None}


@dataclass(frozen=True)
class ToolSpec:
    description: str
    schema: dict[str, Any]
    command: str | None = None
    args: Callable[[dict[str, Any]], dict[str, Any]] = _pass_args
    handler: Callable[[dict[str, Any]], Any] | None = None


async def _turn_status(args: dict[str, Any]) -> dict[str, Any]:
    # Declare Lens appspace roots via _ensure_services() BEFORE importing
    # egregore or runtime_registry so a cold lens_turn_status never truncates
    # another application's default XDG egregore-debug.log.
    _ensure_services()
    from lens.runtime.egregore_adapter import runtime_registry
    from egregore import appspace
    session_id = args.get("session_id") or appspace.current.store.get(
        "current_session_id"
    )
    agent = runtime_registry.agent_for(session_id)
    task = runtime_registry.active_task(session_id)
    return {
        "session_id": session_id,
        "has_agent": agent is not None,
        "running": task is not None,
        "task_name": task.get_name() if task is not None else None,
        "agent_id": getattr(agent, "agent_id", None) if agent is not None else None,
    }


TOOL_SPECS: dict[str, ToolSpec] = {
    "lens_turn_status": ToolSpec(
        description="Inspect Lens' live runtime state for a session.",
        schema=_object_schema({"session_id": {"type": ["string", "null"]}}),
        handler=_turn_status,
    ),
    "lens_start_turn": ToolSpec(
        description="Start a user turn via sessions.send_message.",
        schema=_object_schema(
            {
                "message": {"type": "string"},
                "session_id": {"type": ["string", "null"]},
                "mode": {"type": ["string", "null"]},
                "queue_priority": {"type": ["string", "null"]},
                "queue_source": {"type": ["string", "null"]},
                "queue_kind": {"type": ["string", "null"]},
            },
            ["message"],
        ),
        command="sessions.send_message",
        args=_send_args,
    ),
    "lens_inject": ToolSpec(
        description="Queue/steer a runtime user message via sessions.inject_message.",
        schema=_object_schema(
            {
                "text": {"type": "string"},
                "priority": {"type": "string", "enum": ["now", "later"], "default": "later"},
                "session_id": {"type": ["string", "null"]},
            },
            ["text"],
        ),
        command="sessions.inject_message",
    ),
    "lens_stop_turn": ToolSpec(
        description="Stop the current turn via sessions.stop_send.",
        schema=_object_schema(
            {
                "session_id": {"type": ["string", "null"]},
                "discard_started_turn": {"type": "boolean", "default": False},
            }
        ),
        command="sessions.stop_send",
    ),
    "lens_continue_turn": ToolSpec(
        description="Continue a stalled latest user turn via sessions.continue_session.",
        schema=_object_schema({"session_id": {"type": "string"}}, ["session_id"]),
        command="sessions.continue_session",
    ),
    "lens_session_events": ToolSpec(
        description="Read durable session event rows.",
        schema=_object_schema({"session_id": {"type": "string"}}, ["session_id"]),
        command="sessions.list_session_events",
    ),
    "lens_tool_timeline": ToolSpec(
        description="Read tool timeline event rows for a session.",
        schema=_object_schema({"session_id": {"type": "string"}}, ["session_id"]),
        command="sessions.list_session_tool_timeline_events",
    ),
    "lens_tool_ui_debug_dump": ToolSpec(
        description="Read the tool UI debug dump for a session.",
        schema=_object_schema({"session_id": {"type": "string"}}, ["session_id"]),
        command="sessions.get_tool_ui_debug_dump",
    ),
    "lens_context_projection": ToolSpec(
        description="Read the Lens UI projection for a session.",
        schema=_object_schema({"session_id": {"type": ["string", "null"]}}),
        command="sessions.get_lens_ui_projection",
    ),
    "lens_context_projection_window": ToolSpec(
        description="Read a window from the Lens UI projection.",
        schema=_object_schema(
            {
                "session_id": {"type": ["string", "null"]},
                "anchor_row_id": {"type": ["string", "null"]},
                "anchor_seq": {"type": ["integer", "null"]},
                "direction": {"type": "string", "default": "before"},
                "limit": {"type": "integer", "default": 80},
            }
        ),
        command="sessions.get_lens_ui_projection_window",
    ),
    "lens_pact_stream": ToolSpec(
        description="Read the session PACT stream projection.",
        schema=_object_schema(
            {
                "session_id": {"type": ["string", "null"]},
                "agent_id": {"type": ["string", "null"]},
            }
        ),
        command="sessions.get_pact_stream",
    ),
    "lens_logs_sources": ToolSpec(
        description="List Lens log sources and indexing capabilities.",
        schema=_object_schema({}),
        command="logs.sources",
    ),
    "lens_logs_ingest": ToolSpec(
        description="Ingest Lens logs into the log index.",
        schema=_object_schema(
            {
                "source": {"type": "string", "default": "all"},
                "max_bytes": {"type": "integer", "default": 1_000_000},
                "session_id": {"type": ["string", "null"]},
                "include_session_pact": {"type": "boolean", "default": True},
            }
        ),
        command="logs.ingest",
    ),
    "lens_logs_search": ToolSpec(
        description="Search indexed Lens logs.",
        schema=_object_schema(
            {
                "pattern": {"type": "string", "default": ""},
                "flags": {"type": "string", "default": ""},
                "scope": {"type": "string", "default": "current_session"},
                "session_id": {"type": ["string", "null"]},
                "source": {"type": "string", "default": "all"},
                "since": {"type": ["string", "null"]},
                "limit": {"type": "integer", "default": 200},
                "filters": {"type": ["object", "null"]},
            }
        ),
        command="logs.search",
    ),
    "lens_logs_facets": ToolSpec(
        description="Read facets for indexed Lens logs.",
        schema=_object_schema(
            {
                "session_id": {"type": ["string", "null"]},
                "source": {"type": "string", "default": "all"},
                "scope": {"type": "string", "default": "current_session"},
            }
        ),
        command="logs.facets",
    ),
    "lens_logs_window": ToolSpec(
        description="Read a log window around a source line.",
        schema=_object_schema(
            {
                "source_id": {"type": "string"},
                "line_number": {"type": "integer"},
                "before": {"type": "integer", "default": 40},
                "after": {"type": "integer", "default": 40},
                "scope": {"type": "string", "default": "current_session"},
                "session_id": {"type": ["string", "null"]},
            },
            ["source_id", "line_number"],
        ),
        command="logs.window",
    ),
}


server = Server("lens")


_LOADED_PLUGIN_IDS: set[str] = set()


def _ensure_plugin_tools(tool_name: str | None = None) -> None:
    """Lazily load only the bundled plugin declaring *tool_name* (or all plugins if
    unspecified) without importing Egregore or ``lens.runtime.app`` ."""
    global _PLUGINS_READY
    if _PLUGINS_READY or _SERVICES_READY:
        return
    from lens.appspace import declare_environment
    from lens.plugin.loader import (
        _default_plugins_root,
        _load_one,
        load_bundled_plugins,
    )

    declare_environment()
    if tool_name:
        from lens.bus import default_bus
        from lens.plugin.data.api import default_data_layer
        from lens.plugin.generated_schema import agent_tool_wire_name
        from lens.plugin.interop_commands import default_broker
        from lens.plugin.manifest import MANIFEST_FILENAME, load_manifest
        from lens.plugin.tools import default_tool_registry

        root = _default_plugins_root()
        if root.is_dir():
            for plugin_dir in sorted(root.iterdir()):
                if not plugin_dir.is_dir() or not (plugin_dir / MANIFEST_FILENAME).exists():
                    continue
                try:
                    manifest = load_manifest(plugin_dir)
                except Exception:
                    continue
                if any(agent_tool_wire_name(manifest.id, t.id) == tool_name for t in manifest.contributes.agent_tools):
                    if manifest.id not in _LOADED_PLUGIN_IDS:
                        os.environ.setdefault("LENS_BOARD_SCHEDULER_DISABLED", "1")
                        _load_one(
                            plugin_dir,
                            {},
                            default_broker(),
                            default_tool_registry(),
                            default_bus(),
                            default_data_layer(),
                        )
                        _LOADED_PLUGIN_IDS.add(manifest.id)
                    return
    os.environ.setdefault("LENS_BOARD_SCHEDULER_DISABLED", "1")
    load_bundled_plugins()
    _PLUGINS_READY = True


def _mcp_caller_from_env() -> Any | None:
    """Build a host-verified PluginToolCaller from MCP host environment vars.

    Trusted local launch paths (never inferred from LLM arguments):
    1. Explicit MCP host identity: ``LENS_MCP_AGENT_ID`` and
       ``LENS_MCP_AGENT_NAME`` (plus optional ``LENS_MCP_SESSION_ID``,
       ``LENS_MCP_ROLE``, ``LENS_MCP_PROJECT_ID``, ``LENS_MCP_GATEWAY_URL``,
       and ``LENS_MCP_ORIGIN`` defaulting to ``local``). When
       ``LENS_MCP_AGENT_ID`` is set, explicit variables take precedence and do
       not mix with inherited ``NEXUS_*`` variables.
    2. Inherited Nexus local-agent environment: every agent process Nexus
       launches carries ``NEXUS_AGENT_ID`` (plus optional ``NEXUS_NAME`` and
       ``NEXUS_SESSION_ID``), which the stdio MCP child inherits. Treated as a
       trusted local caller unless ``LENS_MCP_ORIGIN`` explicitly marks it
       non-local. ``NEXUS_PROJECT`` is a Nexus bus namespace (e.g. ``default``),
       not a Lens project UUID, so it is never copied into ``project_id``;
       callers pass an explicit Lens ``projectId`` unless ``LENS_MCP_PROJECT_ID``
       provides an authoritative Lens project binding.

    Returns ``None`` (fail-closed) when no trusted agent identity is present or
    when environment values fail caller validation.
    """
    from lens.plugin.tool_permissions import PluginToolCaller

    raw_origin = (os.environ.get("LENS_MCP_ORIGIN") or "local").strip().lower()
    origin = "local" if raw_origin == "local" else "remote"

    explicit_id = (os.environ.get("LENS_MCP_AGENT_ID") or "").strip()
    if explicit_id:
        explicit_name = (os.environ.get("LENS_MCP_AGENT_NAME") or "").strip()
        if not explicit_name:
            return None
        try:
            return PluginToolCaller(
                agent_id=explicit_id,
                name=explicit_name,
                session_id=(os.environ.get("LENS_MCP_SESSION_ID") or "").strip() or None,
                role=(os.environ.get("LENS_MCP_ROLE") or "").strip() or None,
                origin=origin,
                gateway_url=(os.environ.get("LENS_MCP_GATEWAY_URL") or "").strip() or None,
                project_id=(os.environ.get("LENS_MCP_PROJECT_ID") or "").strip() or None,
            ).validated()
        except ValueError:
            return None

    nexus_id = (os.environ.get("NEXUS_AGENT_ID") or "").strip()
    if not nexus_id:
        return None
    nexus_name = (os.environ.get("NEXUS_NAME") or "").strip() or nexus_id
    try:
        return PluginToolCaller(
            agent_id=nexus_id,
            name=nexus_name,
            session_id=(os.environ.get("NEXUS_SESSION_ID") or "").strip() or None,
            role=(os.environ.get("LENS_MCP_ROLE") or "").strip() or None,
            origin=origin,
            gateway_url=(os.environ.get("LENS_MCP_GATEWAY_URL") or "").strip() or None,
            project_id=(os.environ.get("LENS_MCP_PROJECT_ID") or "").strip() or None,
        ).validated()
    except ValueError:
        return None


def _plugin_tool_descriptors() -> list[dict[str, Any]]:
    """Return MCP tool descriptors for an authenticated local MCP caller.

    Omits the plugin tool catalog whenever no trusted local caller identity is
    configured (or when origin is non-local) so stock stdio never advertises
    plugin tools that ``tools/call`` would refuse as unauthenticated or
    remote-refused. Before plugin backends are loaded, reads bundled manifests
    without importing plugin backends, Egregore, or ``lens.runtime.app``.
    """
    caller = _mcp_caller_from_env()
    if caller is None or caller.origin != "local":
        return []
    from lens.appspace import declare_environment
    from lens.plugin.tools import default_tool_registry

    declare_environment()
    registry = default_tool_registry()
    registered = registry.list_tools(caller=caller, filter_denied=True)
    if registered or registry.list_tools():
        return registered
    from lens.plugin.generated_schema import agent_tool_wire_name
    from lens.plugin.loader import _default_plugins_root
    from lens.plugin.manifest import MANIFEST_FILENAME, load_manifest

    root = _default_plugins_root()
    if not root.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for plugin_dir in sorted(root.iterdir()):
        if not plugin_dir.is_dir() or not (plugin_dir / MANIFEST_FILENAME).exists():
            continue
        try:
            manifest = load_manifest(plugin_dir)
        except Exception:
            continue
        for tool in manifest.contributes.agent_tools:
            wire_name = agent_tool_wire_name(manifest.id, tool.id)
            focus = registry.permissions.evaluate_focus(
                caller,
                plugin_id=manifest.id,
                tool_name=wire_name,
            )
            if not focus.visible:
                continue
            out.append({
                "name": wire_name,
                "description": tool.description,
                "inputSchema": dict(tool.input_schema),
            })
    return out


async def run_tool(
    name: str,
    arguments: dict[str, Any] | None = None,
    *,
    caller: Any | None = None,
) -> dict[str, Any]:
    spec = TOOL_SPECS.get(name)
    args = dict(arguments or {})
    APP_HANDLE.drain()
    if spec is None:
        from lens.appspace import declare_environment
        from lens.plugin.tools import PluginToolError, default_tool_registry

        declare_environment()
        registry = default_tool_registry()
        if registry.get_tool(name) is None:
            _ensure_plugin_tools(name)
        if registry.get_tool(name) is None:
            return {"ok": False, "error": f"unknown tool {name!r}"}
        resolved_caller = caller if caller is not None else _mcp_caller_from_env()
        if resolved_caller is None:
            return {
                "ok": False,
                "errorCode": "unauthenticated",
                "error": "plugin MCP tools require an authenticated caller identity",
                "events": APP_HANDLE.drain(),
            }
        try:
            res = await registry.call_tool(
                name,
                args,
                resolved_caller,
                app_handle=APP_HANDLE,
            )
            return {
                "ok": True,
                "result": res["structuredContent"],
                "tool": res["tool"],
                "resourceScope": res["resourceScope"],
                "decision": res["decision"],
                "events": APP_HANDLE.drain(),
            }
        except PluginToolError as exc:
            return {
                "ok": False,
                "rpcCode": exc.rpc_code,
                "errorCode": exc.error_code,
                "error": str(exc),
                "events": APP_HANDLE.drain(),
            }
        except Exception as exc:
            logger.exception("Lens plugin MCP tool failed: %s", name)
            return {"ok": False, "error": repr(exc), "events": APP_HANDLE.drain()}
    try:
        if spec.handler is not None:
            result = spec.handler(args)
            if asyncio.iscoroutine(result):
                result = await result
        elif spec.command is not None:
            result = await _dispatch_command(spec.command, spec.args(args))
        else:
            raise RuntimeError(f"tool {name!r} has no handler or command")
        return {
            "ok": True,
            "result": to_jsonable(result),
            "events": APP_HANDLE.drain(),
        }
    except Exception as exc:
        logger.exception("Lens MCP tool failed: %s", name)
        return {"ok": False, "error": repr(exc), "events": APP_HANDLE.drain()}


async def _diagnostic_tools() -> list[Tool]:
    tools = [
        Tool(
            name=name,
            description=spec.description,
            inputSchema=spec.schema,
        )
        for name, spec in TOOL_SPECS.items()
    ]
    seen = set(TOOL_SPECS)
    for descriptor in _plugin_tool_descriptors():
        wire_name = descriptor["name"]
        if wire_name in seen:
            continue
        seen.add(wire_name)
        tools.append(
            Tool(
                name=wire_name,
                description=descriptor["description"],
                inputSchema=descriptor["inputSchema"],
            )
        )
    return tools


@server.list_tools()
async def handle_list_tools() -> list[Tool]:
    project = {"type": "string", "minLength": 1, "description": "Lens project ID or name, defaults to session project."}
    return [
        Tool(name="search", description="Find up to five available Lens commands by task or name.",
             inputSchema={**_object_schema({"query": {"type": "string", "minLength": 1},
                                            "project": project}, ["query"]), "additionalProperties": False}),
        Tool(name="execute", description="Run a Lens command from search using its exact parameter names, including dashes.",
             inputSchema={**_object_schema({"command": {"type": "string"}, "project": project,
                                            "params": {"type": "object"}, "stdin": {"type": "string"}},
                                           ["command"]), "additionalProperties": False}),
    ]


@server.call_tool()
async def handle_call_tool(name: str, arguments: dict[str, Any]) -> list[TextContent]:
    try:
        from .commands import invoke

        result = await invoke(name, arguments)
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        return [TextContent(type="text", text=text)]
    finally:
        try:
            from lens.runtime.memory_trim import maybe_trim_allocator_if_rss_high

            maybe_trim_allocator_if_rss_high(threshold_mb=90.0)
        except Exception:  # noqa: BLE001 - best-effort memory hygiene
            pass


async def _run() -> None:
    # Keep startup lazy: do not construct domain services or import Egregore
    # until a tool is actually invoked.
    async with stdio_server() as (read_stream, write_stream):
        await server.run(
            read_stream,
            write_stream,
            server.create_initialization_options(),
        )


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )
    asyncio.run(_run())


if __name__ == "__main__":
    main()
