"""MCP server exposing LensAgent internals for debugging.

Stateful: holds one in-memory LensAgent across tool calls so a
debugging session can iterate (init → inspect → switch → inspect)
without rebuilding state each turn.

Sync tool handlers wrap async LensAgent operations via asyncio.run().
For a debug surface, latency doesn't matter; simplicity does.

Tool surface (Phase 1 + 2):
  lens_init_agent(provider, scaffolds, instructions=None) → agent_id
  lens_inspect()                                          → state dict
  lens_send(message)                                      → response + events
  lens_switch_provider(new_provider)                      → new_state
  lens_inject(text)                                       → ack
  lens_shutdown()                                         → ack

Wire up via ~/.claude.json:
    "mcpServers": {
      "lens-devtools": { "command": "lens-devtools-mcp", "args": [] }
    }
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import TextContent, Tool

from egregore import Agent

logger = logging.getLogger("lens_devtools_mcp")

# Why egregore.Agent and not lens.agent_wrapper.LensAgent:
# `lens.agent_wrapper` transitively imports pytauri, which auto-loads
# the Tauri-built Rust extension `lens.ext_mod` — only present when
# the app is actually running inside Tauri. Stubbing pytauri's loader
# is a rabbit hole (it expects a real Rust module shape).
#
# The provider-switch bug we're chasing lives at the egregore substrate
# level (teardown/rebuild semantics, not Lens session management), so
# `egregore.Agent` is the right introspection target. If we later need
# Lens-specific debugging (session save/load, profile state, etc.) we
# can address the pytauri import chain properly.

# ---------- Server state -----------------------------------------------------

# Single in-memory agent. None until lens_init_agent is called.
_agent: Agent | None = None
_agent_provider: str | None = None  # Agent doesn't expose this readily; track here.
_agent_scaffold_types: list[str] = []


def _instantiate_scaffolds(scaffold_types: list[str]) -> list:
    """Build scaffold instances from type names. Mirrors the Lens
    factory but kept simple here — no per-session config layering."""
    from egregore.core.context_scaffolds.builtins.internal_notes import (
        InternalNotesScaffold,
    )
    from egregore.core.context_scaffolds.builtins.shell_scaffold.shell_scaffold import (
        Shell,
    )
    from egregore.core.context_scaffolds.builtins.file_manager.scaffold import (
        FileManagerScaffold,
    )

    registry = {
        "internal_notes": InternalNotesScaffold,
        "shell": Shell,
        "file_manager": FileManagerScaffold,
    }

    out = []
    for t in scaffold_types:
        cls = registry.get(t)
        if cls is None:
            raise ValueError(f"unknown scaffold type: {t!r}")
        out.append(cls())
    return out


# ---------- Tool handlers ----------------------------------------------------

def _ensure_agent() -> Agent:
    if _agent is None:
        raise RuntimeError(
            "no agent — call lens_init_agent first to boot one"
        )
    return _agent


def lens_init_agent(provider: str, scaffolds: list[str], instructions: str | None = None) -> dict:
    """Boot a fresh Agent. Tears down any prior agent first."""
    global _agent, _agent_provider, _agent_scaffold_types
    if _agent is not None:
        try:
            asyncio.run(_agent.shutdown())
        except Exception as e:
            logger.warning("prior agent shutdown raised: %s", e)
        _agent = None

    scaffold_instances = _instantiate_scaffolds(scaffolds)
    _agent = Agent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions or "You are a helpful assistant.",
    )
    _agent_provider = provider
    _agent_scaffold_types = list(scaffolds)
    return {
        "agent_id": _agent.agent_id,
        "provider": provider,
        "scaffold_types": list(scaffolds),
    }


def lens_inspect() -> dict:
    """Snapshot of the current agent's state. Surface includes the
    fields most useful for hunting the provider-switch + persistence
    bugs (active threads, scaffold load_failed flags, tool registry size,
    snapshot count)."""
    a = _ensure_agent()
    out: dict[str, Any] = {
        "agent_id": a.agent_id,
        "provider": _agent_provider,
        "scaffold_types": list(_agent_scaffold_types),
    }

    # Active threads (catches background snapshot processor leaks across
    # provider-switch teardowns).
    out["active_threads"] = sorted(t.name for t in threading.enumerate())

    # Tool registry size and tool names — first place to look when
    # the model "can't tool-call after switching provider."
    try:
        tools = a.get_scaffold_tools()
        out["scaffold_tools_count"] = len(tools)
        out["scaffold_tools_names"] = [
            getattr(t, "name", str(t))[:80] for t in tools
        ]
    except Exception as e:
        out["scaffold_tools_error"] = repr(e)

    # Per-scaffold state summary + persistence flags. Catches the
    # scaffold-load-failure-lock state that causes "notes panel empty"
    # symptoms.
    scaffold_summary = []
    try:
        for s in a._scaffold_list:
            sname = getattr(s, "type", type(s).__name__)
            entry = {
                "type": sname,
                "id": getattr(s, "id", None),
                "load_failed": getattr(s, "_persistence_load_failed", False),
                "persistence_initialized": getattr(s, "_persistence_initialized", False),
            }
            try:
                state = getattr(s, "state", None)
                if state is not None and hasattr(state, "notes"):
                    entry["notes_count"] = len(state.notes)
            except Exception:
                pass
            scaffold_summary.append(entry)
    except Exception as e:
        scaffold_summary = [{"error": repr(e)}]
    out["scaffolds"] = scaffold_summary

    # Snapshot count in history (catches "snapshot processor not started"
    # after rebuild).
    try:
        history = a.history
        out["snapshot_count"] = len(history.snapshots) if history else 0
    except Exception as e:
        out["snapshot_count_error"] = repr(e)

    return out


def lens_send(message: str) -> dict:
    """Run a turn (full multi-turn loop). Returns response."""
    a = _ensure_agent()
    try:
        response = asyncio.run(a.acall(message))
        return {"ok": True, "response": str(response)[:5000]}
    except Exception as e:
        logger.exception("lens_send failed")
        return {"ok": False, "error": repr(e)}


def lens_switch_provider(new_provider: str) -> dict:
    """Tear down + rebuild the agent with a new provider. Mirrors the
    exact path Lens uses on provider change. THIS IS THE BUG REPRO PATH."""
    global _agent, _agent_provider, _agent_scaffold_types
    a = _ensure_agent()

    pre = {
        "provider": _agent_provider,
        "scaffold_types": list(_agent_scaffold_types),
        "active_threads_before": sorted(t.name for t in threading.enumerate()),
    }

    try:
        asyncio.run(a.shutdown())
    except Exception as e:
        logger.warning("shutdown during switch raised: %s", e)
    scaffold_types = list(_agent_scaffold_types)
    _agent = None

    import time
    time.sleep(0.2)
    pre["active_threads_after_shutdown"] = sorted(
        t.name for t in threading.enumerate()
    )

    new_scaffolds = _instantiate_scaffolds(scaffold_types)
    _agent = Agent(
        provider=new_provider,
        scaffolds=new_scaffolds,
        instructions="You are a helpful assistant.",
    )
    _agent_provider = new_provider
    post = lens_inspect()
    return {"pre": pre, "post": post}


def lens_inject(text: str) -> dict:
    """Mid-turn injection via the substrate inject_message primitive."""
    a = _ensure_agent()
    try:
        # Agent exposes inject_message via the context controller
        ctx = a.context
        inner = getattr(ctx, "_context", ctx)
        queue_fn = getattr(inner, "queue_injection", None)
        if queue_fn is None:
            return {"ok": False, "error": "context has no queue_injection method"}
        queue_fn(text)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": repr(e)}


def lens_shutdown() -> dict:
    """Clean teardown of the current agent."""
    global _agent
    if _agent is None:
        return {"ok": True, "note": "no agent to shut down"}
    try:
        asyncio.run(_agent.shutdown())
    except Exception as e:
        logger.warning("shutdown raised: %s", e)
    _agent = None
    return {"ok": True}


# ---------- MCP wiring -------------------------------------------------------

server = Server("lens-devtools")


TOOLS: dict[str, dict] = {
    "lens_init_agent": {
        "description": "Boot a fresh LensAgent (tears down prior). Provider example: 'openai:gpt-4o-mini'. Scaffolds is a list of names like ['internal_notes', 'shell'].",
        "schema": {
            "type": "object",
            "properties": {
                "provider": {"type": "string"},
                "scaffolds": {"type": "array", "items": {"type": "string"}},
                "instructions": {"type": ["string", "null"]},
            },
            "required": ["provider", "scaffolds"],
        },
        "fn": lens_init_agent,
    },
    "lens_inspect": {
        "description": "Snapshot of the current agent's state: provider, scaffolds + persistence flags, tool registry, thread length, snapshot count, active threads.",
        "schema": {"type": "object", "properties": {}, "required": []},
        "fn": lambda: lens_inspect(),
    },
    "lens_send": {
        "description": "Run a turn (full multi-turn tool loop). Returns response + tool event log.",
        "schema": {
            "type": "object",
            "properties": {"message": {"type": "string"}},
            "required": ["message"],
        },
        "fn": lens_send,
    },
    "lens_switch_provider": {
        "description": "Tear down + rebuild the agent with a new provider. Same path Lens uses on provider change. Returns before/after state for diffing.",
        "schema": {
            "type": "object",
            "properties": {"new_provider": {"type": "string"}},
            "required": ["new_provider"],
        },
        "fn": lens_switch_provider,
    },
    "lens_inject": {
        "description": "Inject a mid-turn message via the inject_message substrate primitive.",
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
        # Run the sync tool handler in a thread so we don't block the
        # asyncio event loop the MCP server uses.
        result = await asyncio.to_thread(fn, **arguments)
    except Exception as e:
        result = {"error": repr(e)}
    return [TextContent(type="text", text=json.dumps(result, default=str, indent=2))]


def main() -> None:
    """Entry point for the lens-devtools-mcp console script."""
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
