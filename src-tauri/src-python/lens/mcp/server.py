"""Official MCP server for Lens.

Exposes a LensAgent's lifecycle + introspection so external clients
(other agents, dev tools, integrations) can interact with Lens
programmatically. Same code path the Tauri app uses — just no UI.

Stateful: holds one in-memory LensAgent across tool calls so a session
can iterate (init → inspect → switch → inspect) without rebuilding
state each turn.

Sync tool handlers wrap async LensAgent operations via asyncio.run().

Tool surface:
  lens_init_agent(provider, scaffolds, instructions=None, agent_id=None)
      → boot a LensAgent (tears down prior). Pass agent_id to simulate
        session restore (same id → same per-agent storage).
  lens_inspect()                        → state snapshot
  lens_send(message)                    → run a turn, return response
  lens_switch_provider(new_provider)    → tear down + rebuild
  lens_inject(text)                     → mid-turn injection
  lens_shutdown()                       → clean teardown
  lens_context_explorer_snapshot(...)   → Context Explorer payload/summary
  lens_context_projection(...)          → committed Pact chat/tool projection
  lens_context_projection_window(...)   → cursor window over projected rows
  lens_profiles_list()                  → saved profile inventory + active id
  lens_profile_get(profile_id)          → full saved profile bundle
  lens_profile_save(...)                → create/update saved profile preset
  lens_profile_apply(profile_id)        → make profile new-chat default
  lens_profile_delete(profile_id)       → delete saved non-builtin profile

Wire up via ~/.claude.json:
    "mcpServers": {
      "lens": { "command": "lens-mcp", "args": [] }
    }
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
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

from lens.direct_agent import LensAgent

logger = logging.getLogger("lens.mcp")




# --- Compatibility shards -------------------------------------------------
def _load_server_shard(name: str) -> None:
    shard_path = Path(__file__).with_name("server_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), globals())

_load_server_shard("part_01")
_load_server_shard("part_02")
