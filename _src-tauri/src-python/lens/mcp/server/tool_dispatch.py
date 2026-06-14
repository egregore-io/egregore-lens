from __future__ import annotations

import asyncio
import json
import logging
from contextlib import asynccontextmanager
from typing import Any

try:
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    from mcp.types import TextContent, Tool
except ModuleNotFoundError:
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

    @asynccontextmanager
    async def stdio_server():
        yield None, None

from .agent_commands import (
    _default_profile_id,
    _default_scaffold_profile_id,
    _profile_as_result,
    _profile_load_or_raise,
    _profile_manager,
    _profile_now_ms,
    _profile_slug,
    _profile_state_active_id,
    _profile_trace,
    _provider_surface,
    lens_context_explorer_snapshot,
    lens_context_projection,
    lens_context_projection_window,
    lens_dev_state,
    lens_init_agent,
    lens_inject,
    lens_inspect,
    lens_localstorage,
    lens_log_tail,
    lens_profiles_list,
    lens_profile_get,
    lens_send,
    lens_session_meta,
    lens_shutdown,
    lens_switch_provider,
    lens_window_running,
)

logger = logging.getLogger("lens.mcp")


def lens_profile_save(
    name: str,
    provider: str,
    model: str | None = None,
    profile_id: str | None = None,
    instructions: str = "",
    scaffolds: list[str] | None = None,
    scaffold_profile_id: str | None = None,
    scaffold_configs: dict[str, dict[str, Any]] | None = None,
    call_mode: str = "call",
    agent_settings: dict[str, Any] | None = None,
    overwrite: bool = False,
    set_active: bool = False,
) -> dict:
    """Create or update a saved Lens agent profile without using the UI."""

    _profile_trace(
        "mcp.lens_profile_save.begin",
        requested_profile_id=profile_id,
        name=name,
        provider=provider,
        model=model,
        scaffold_profile_id=scaffold_profile_id,
        scaffold_count=len(scaffolds or []),
        call_mode=call_mode,
        overwrite=overwrite,
        set_active=set_active,
    )
    manager = _profile_manager()
    name = str(name or "").strip()
    if not name:
        raise ValueError("name is required")
    resolved_profile_id = str(profile_id or _profile_slug(name)).strip()
    if resolved_profile_id.startswith("current:"):
        raise ValueError("profile_id cannot start with current:")

    existing = manager.read_profile(resolved_profile_id)
    if existing is not None and not overwrite:
        _profile_trace("mcp.lens_profile_save.exists_without_overwrite", profile_id=resolved_profile_id)
        raise FileExistsError(
            f"profile already exists: {resolved_profile_id}; pass overwrite=true to update it"
        )

    now = _profile_now_ms()
    scaffold_profile_id = (
        scaffold_profile_id
        or (existing or {}).get("scaffold_profile_id")
        or _default_scaffold_profile_id()
    )
    scaffold_profile = manager.read_scaffold_profile(scaffold_profile_id) or {}
    resolved_scaffolds = (
        list(scaffolds)
        if scaffolds is not None
        else list(scaffold_profile.get("scaffolds") or (existing or {}).get("scaffolds") or [])
    )
    resolved_configs = (
        dict(scaffold_configs)
        if scaffold_configs is not None
        else dict(scaffold_profile.get("scaffold_configs") or (existing or {}).get("scaffold_configs") or {})
    )
    bundle = {
        "id": resolved_profile_id,
        "name": name,
        "provider": _provider_surface(provider, model),
        "scaffold_profile_id": scaffold_profile_id,
        "instructions": instructions if instructions is not None else (existing or {}).get("instructions", ""),
        "scaffolds": resolved_scaffolds,
        "scaffold_configs": resolved_configs,
        "call_mode": "stream" if str(call_mode).lower() in {"stream", "astream"} else "call",
        "agent_settings": dict(agent_settings or (existing or {}).get("agent_settings") or {}),
        "builtin": bool((existing or {}).get("builtin", False)),
        "created_at": (existing or {}).get("created_at", now),
        "updated_at": now,
    }
    manager.write_profile(resolved_profile_id, bundle)
    if set_active:
        lens_profile_apply(resolved_profile_id)
    saved = manager.read_profile(resolved_profile_id) or bundle
    saved["id"] = resolved_profile_id
    result = {
        "profile": _profile_as_result(resolved_profile_id, saved, full=True),
        "created": existing is None,
        "active_profile_id": _profile_state_active_id(),
    }
    _profile_trace(
        "mcp.lens_profile_save.done",
        profile_id=resolved_profile_id,
        created=existing is None,
        active_profile_id=result["active_profile_id"],
        provider=saved.get("provider"),
        scaffold_profile_id=saved.get("scaffold_profile_id"),
    )
    return result


def lens_profile_apply(profile_id: str) -> dict:
    """Set a saved profile as the new-chat default and refresh virtual current."""

    _profile_trace("mcp.lens_profile_apply.begin", profile_id=profile_id)
    manager = _profile_manager()
    profile_id = str(profile_id or "").strip()
    profile = _profile_load_or_raise(profile_id)
    state = manager.read_state()
    state["active_profile_id"] = profile_id
    manager.write_state(state)
    current = dict(profile)
    current["id"] = profile_id
    current["source_profile_id"] = profile_id
    current["loaded_at"] = _profile_now_ms()
    manager.write_current_profile(current)
    result = {
        "active_profile_id": profile_id,
        "profile": _profile_as_result(profile_id, current, full=True),
    }
    _profile_trace(
        "mcp.lens_profile_apply.done",
        profile_id=profile_id,
        active_profile_id=profile_id,
        provider=current.get("provider"),
        scaffold_profile_id=current.get("scaffold_profile_id"),
    )
    return result


def lens_profile_delete(profile_id: str) -> dict:
    """Delete a non-builtin saved profile."""

    _profile_trace("mcp.lens_profile_delete.begin", profile_id=profile_id)
    manager = _profile_manager()
    profile_id = str(profile_id or "").strip()
    profile = _profile_load_or_raise(profile_id)
    if profile.get("builtin"):
        raise RuntimeError(f"cannot delete builtin profile: {profile_id}")
    state_before_delete = manager.read_state()
    was_active = state_before_delete.get("active_profile_id") == profile_id
    deleted = manager.delete_profile_dir(profile_id)
    if deleted and was_active:
        state = dict(state_before_delete)
        state["active_profile_id"] = _default_profile_id()
        manager.write_state(state)
        default = manager.read_profile(_default_profile_id())
        if default is not None:
            default["id"] = _default_profile_id()
            default["source_profile_id"] = _default_profile_id()
            default["loaded_at"] = _profile_now_ms()
            manager.write_current_profile(default)
    result = {
        "deleted": deleted,
        "profile_id": profile_id,
        "active_profile_id": _profile_state_active_id(),
    }
    _profile_trace(
        "mcp.lens_profile_delete.done",
        profile_id=profile_id,
        deleted=deleted,
        active_profile_id=result["active_profile_id"],
    )
    return result


# ---------- MCP wiring -------------------------------------------------------

server = Server("lens")


TOOLS: dict[str, dict] = {
    "lens_init_agent": {
        "description": (
            "Boot a LensAgent. By default creates a real Lens session (visible "
            "in the Lens UI session list, conversation persisted). "
            "Provider example: 'openai:gpt-4o-mini'. Scaffolds list e.g. "
            "['internal_notes', 'shell']. Pass agent_id to restore an existing "
            "session (same id → same storage). Pass sandboxed=true for an "
            "in-memory throwaway agent that doesn't pollute the user's "
            "session list."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "provider": {"type": "string"},
                "scaffolds": {"type": "array", "items": {"type": "string"}},
                "instructions": {"type": ["string", "null"]},
                "agent_id": {"type": ["string", "null"]},
                "sandboxed": {"type": "boolean", "default": False},
                "title": {"type": ["string", "null"]},
            },
            "required": ["provider", "scaffolds"],
        },
        "fn": lens_init_agent,
    },
    "lens_inspect": {
        "description": (
            "Snapshot of the current agent's state: provider, scaffolds + "
            "persistence flags + storage dirs, tool registry, thread length, "
            "snapshot count, active threads."
        ),
        "schema": {"type": "object", "properties": {}, "required": []},
        "fn": lambda: lens_inspect(),
    },
    "lens_send": {
        "description": "Run a turn (full multi-turn tool loop). Returns response.",
        "schema": {
            "type": "object",
            "properties": {"message": {"type": "string"}},
            "required": ["message"],
        },
        "fn": lens_send,
    },
    "lens_switch_provider": {
        "description": (
            "Tear down + rebuild the agent with a new provider. Same path "
            "Lens uses on provider change. Returns before/after for diffing."
        ),
        "schema": {
            "type": "object",
            "properties": {"new_provider": {"type": "string"}},
            "required": ["new_provider"],
        },
        "fn": lens_switch_provider,
    },
    "lens_inject": {
        "description": "Inject a mid-turn message via the substrate's inject_message primitive.",
        "schema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
        "fn": lens_inject,
    },
    "lens_shutdown": {
        "description": "Clean teardown of the current agent. Idempotent.",
        "schema": {"type": "object", "properties": {}, "required": []},
        "fn": lambda: lens_shutdown(),
    },
    # ---- UI-state inspection ------------------------------------------
    "lens_localstorage": {
        "description": (
            "Read the running Lens webview's localStorage from the current "
            "Tauri identifier + Vite dev port. Pass `key` for one entry's "
            "JSON-decoded value; omit to list every key with its byte size. "
            "The result includes the resolved SQLite path so stale dev "
            "storage is obvious."
        ),
        "schema": {
            "type": "object",
            "properties": {"key": {"type": ["string", "null"]}},
            "required": [],
        },
        "fn": lens_localstorage,
    },
    "lens_log_tail": {
        "description": (
            "Tail the running Lens process's log file "
            "(~/.local/share/egregore-lens/logs/lens.log). Pass `level` "
            "to filter to lines containing the level substring "
            "(WARNING, ERROR, etc.)."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "lines": {"type": "integer", "default": 200},
                "level": {"type": ["string", "null"]},
            },
            "required": [],
        },
        "fn": lens_log_tail,
    },
    "lens_session_meta": {
        "description": (
            "Read a session's meta.json + recent history preview. Omit "
            "session_id to inspect the most-recently-modified session "
            "(useful when you want to see what the user is currently "
            "working in)."
        ),
        "schema": {
            "type": "object",
            "properties": {"session_id": {"type": ["string", "null"]}},
            "required": [],
        },
        "fn": lens_session_meta,
    },
    "lens_dev_state": {
        "description": (
            "Read the latest Vite DevInspector snapshot from "
            "/__inspect/state. Returns ts/data when the React dev inspector "
            "is mounted, or ts=0/data=null when the frontend has not posted "
            "a snapshot yet."
        ),
        "schema": {"type": "object", "properties": {}, "required": []},
        "fn": lens_dev_state,
    },
    "lens_context_explorer_snapshot": {
        "description": (
            "Read the exact artifact-backed Context Explorer snapshot for a "
            "Lens session. Omit session_id to inspect the newest modified "
            "session. Defaults to a compact summary; pass include_snapshot=true "
            "to return the full Context Explorer payload, including "
            "context_debug, provider request records, normalized PACT indexes, "
            "and projection metadata."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "session_id": {"type": ["string", "null"]},
                "selector": {
                    "anyOf": [
                        {"type": "string"},
                        {"type": "integer"},
                    ],
                    "default": "current",
                },
                "include_snapshot": {"type": "boolean", "default": False},
            },
            "required": [],
        },
        "fn": lens_context_explorer_snapshot,
    },
    "lens_context_projection": {
        "description": (
            "Read the committed Pact Lens UI projection used for chat rows, "
            "tool rows, surfaces, and related auxiliary branches. Omit "
            "session_id to inspect the newest modified session. part can be "
            "summary, full, chat_rows, tool_rows, surfaces, context, or "
            "related_branches."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "session_id": {"type": ["string", "null"]},
                "part": {
                    "type": "string",
                    "default": "summary",
                    "enum": [
                        "summary",
                        "full",
                        "chat_rows",
                        "tool_rows",
                        "surfaces",
                        "context",
                        "related_branches",
                    ],
                },
            },
            "required": [],
        },
        "fn": lens_context_projection,
    },
    "lens_context_projection_window": {
        "description": (
            "Read a cursor-addressed row window from the committed Pact Lens "
            "projection. This mirrors the UI hydration/windowing path and is "
            "useful when the full projection is too large."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "session_id": {"type": ["string", "null"]},
                "anchor_row_id": {"type": ["string", "null"]},
                "anchor_seq": {"type": ["integer", "null"]},
                "direction": {
                    "type": "string",
                    "default": "before",
                    "enum": ["before", "after", "around"],
                },
                "limit": {"type": "integer", "default": 80},
            },
            "required": [],
        },
        "fn": lens_context_projection_window,
    },
    "lens_window_running": {
        "description": (
            "Check whether the Tauri Lens binary is currently running. "
            "Use this before assuming on-disk state is fresh — when the "
            "app is closed, localStorage may be a turn behind the "
            "user's last interaction."
        ),
        "schema": {"type": "object", "properties": {}, "required": []},
        "fn": lens_window_running,
    },
    "lens_profiles_list": {
        "description": (
            "List saved Lens agent profiles from the canonical profile store. "
            "Includes active_profile_id and duplicate_groups for profiles "
            "with the same name/provider."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "include_bundles": {"type": "boolean", "default": False},
            },
            "required": [],
        },
        "fn": lens_profiles_list,
    },
    "lens_profile_get": {
        "description": "Read one saved Lens agent profile bundle by id.",
        "schema": {
            "type": "object",
            "properties": {"profile_id": {"type": "string"}},
            "required": ["profile_id"],
        },
        "fn": lens_profile_get,
    },
    "lens_profile_save": {
        "description": (
            "Create or update a saved Lens profile without using the UI. "
            "Use explicit profile_id such as 'ds-go' to avoid duplicate "
            "random profiles. Provider can be full surface "
            "('opencodego:deepseek-v4-pro') or provider + model."
        ),
        "schema": {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "provider": {"type": "string"},
                "model": {"type": ["string", "null"]},
                "profile_id": {"type": ["string", "null"]},
                "instructions": {"type": "string", "default": ""},
                "scaffolds": {
                    "type": ["array", "null"],
                    "items": {"type": "string"},
                },
                "scaffold_profile_id": {"type": ["string", "null"]},
                "scaffold_configs": {"type": ["object", "null"]},
                "call_mode": {
                    "type": "string",
                    "default": "call",
                    "enum": ["call", "stream", "acall", "astream"],
                },
                "agent_settings": {"type": ["object", "null"]},
                "overwrite": {"type": "boolean", "default": False},
                "set_active": {"type": "boolean", "default": False},
            },
            "required": ["name", "provider"],
        },
        "fn": lens_profile_save,
    },
    "lens_profile_apply": {
        "description": (
            "Make a saved profile the new-chat default and refresh the "
            "virtual current profile copy."
        ),
        "schema": {
            "type": "object",
            "properties": {"profile_id": {"type": "string"}},
            "required": ["profile_id"],
        },
        "fn": lens_profile_apply,
    },
    "lens_profile_delete": {
        "description": "Delete a non-builtin saved Lens profile by id.",
        "schema": {
            "type": "object",
            "properties": {"profile_id": {"type": "string"}},
            "required": ["profile_id"],
        },
        "fn": lens_profile_delete,
    },
}


@server.list_tools()
async def handle_list_tools() -> list[Tool]:
    return [
        Tool(
            name=name,
            description=spec["description"],
            inputSchema=spec["schema"],
        )
        for name, spec in TOOLS.items()
    ]


@server.call_tool()
async def handle_call_tool(name: str, arguments: dict) -> list[TextContent]:
    spec = TOOLS.get(name)
    if spec is None:
        return [TextContent(type="text", text=json.dumps({"error": f"unknown tool {name!r}"}))]
    fn = spec["fn"]
    try:
        result = await asyncio.to_thread(fn, **arguments)
    except Exception as e:
        result = {"error": repr(e)}
    return [TextContent(type="text", text=json.dumps(result, default=str, indent=2))]


def main() -> None:
    """Entry point for the lens-mcp console script."""
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )
    asyncio.run(_run())


async def _run() -> None:
    async with stdio_server() as (read_stream, write_stream):
        await server.run(
            read_stream,
            write_stream,
            server.create_initialization_options(),
        )


if __name__ == "__main__":
    main()
