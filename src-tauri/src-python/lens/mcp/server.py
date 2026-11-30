"""MCP devtools server for the current Lens runtime.

The pre-rebuild MCP server owned agent/profile lifecycle directly. This version
is deliberately thinner: every mutating/debug command goes through the same
``lens.runtime.command.dispatch`` surface used by Electron and tests.
"""

from __future__ import annotations

import asyncio
import json
import logging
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
    idle MCP sidecars and lightweight read-only log/session queries (T-610).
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
    # another application's default XDG egregore-debug.log (T-610).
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


async def run_tool(name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
    spec = TOOL_SPECS.get(name)
    if spec is None:
        return {"ok": False, "error": f"unknown tool {name!r}"}
    args = dict(arguments or {})
    APP_HANDLE.drain()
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


@server.list_tools()
async def handle_list_tools() -> list[Tool]:
    return [
        Tool(
            name=name,
            description=spec.description,
            inputSchema=spec.schema,
        )
        for name, spec in TOOL_SPECS.items()
    ]


@server.call_tool()
async def handle_call_tool(name: str, arguments: dict[str, Any]) -> list[TextContent]:
    result = await run_tool(name, arguments)
    return [TextContent(type="text", text=json.dumps(result, default=str, indent=2))]


async def _run() -> None:
    # Keep startup lazy: do not construct domain services or import Egregore
    # until a tool is actually invoked (T-610).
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
