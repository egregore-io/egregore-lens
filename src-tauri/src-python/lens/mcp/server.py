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

Wire up via ~/.claude.json:
    "mcpServers": {
      "lens": { "command": "lens-mcp", "args": [] }
    }
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import uuid
from pathlib import Path
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import TextContent, Tool

from lens.agent_wrapper import LensAgent

logger = logging.getLogger("lens.mcp")


# Where MCP-created sessions land. Same dir Lens reads — so any agent we
# boot here shows up in the Lens session list (after Lens refreshes).
# Imported lazily so tests / tooling can mock the path if needed.
def _sessions_root() -> Path:
    from lens import SESSIONS_ROOT
    return SESSIONS_ROOT


# Distinct title prefix so the user can tell at a glance which sessions
# came from the MCP vs the Tauri UI.
_MCP_SESSION_PREFIX = "[mcp]"


# ---------- Server state -----------------------------------------------------

_agent: LensAgent | None = None
_agent_provider: str | None = None
_agent_scaffold_types: list[str] = []
_session_dir: Path | None = None  # None = sandboxed (no on-disk session)
_session_id: str | None = None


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

def _ensure_agent() -> LensAgent:
    if _agent is None:
        raise RuntimeError("no agent — call lens_init_agent first")
    return _agent


def lens_init_agent(
    provider: str,
    scaffolds: list[str],
    instructions: str | None = None,
    agent_id: str | None = None,
    sandboxed: bool = False,
    title: str | None = None,
) -> dict:
    """Boot a fresh LensAgent. Tears down any prior one.

    By default, the session is REAL — visible in the Lens UI session
    list, with full conversation history persisted under
    `~/.local/share/egregore-lens/sessions/<session_id>/`. Anything
    you do (sends, switches, injections) gets saved so the user can
    audit later.

    agent_id: pass to restore an existing session (same id → same
    storage). Omit to start a new session.

    sandboxed: when True, the agent is in-memory only — nothing
    written to Lens's sessions dir, nothing visible in the UI. Use
    sparingly (e.g., quick repros that shouldn't pollute the user's
    session list). Default False = visible.

    title: Lens UI label for the session. Auto-generated if omitted.
    """
    global _agent, _agent_provider, _agent_scaffold_types
    global _session_dir, _session_id

    if _agent is not None:
        try:
            asyncio.run(_agent.shutdown())
        except Exception as e:
            logger.warning("prior agent shutdown raised: %s", e)
        _agent = None
        _session_dir = None
        _session_id = None

    scaffold_instances = _instantiate_scaffolds(scaffolds)

    # Resolve session id + dir up front so it can be passed as agent_id.
    # Session id IS the agent id — egregore derives per-agent storage
    # from agent_id, and Lens uses agent_id as the session key on
    # restore (see Lens's restore_session path).
    if sandboxed:
        sid = agent_id or f"sandbox_{uuid.uuid4().hex[:8]}"
        sdir = None
    else:
        sid = agent_id or uuid.uuid4().hex
        sdir = _sessions_root() / sid
        sdir.mkdir(parents=True, exist_ok=True)

    kwargs: dict[str, Any] = {
        "provider": provider,
        "scaffolds": scaffold_instances,
        "agent_id": sid,
    }
    if instructions is not None:
        kwargs["instructions"] = instructions

    _agent = LensAgent(**kwargs)
    _agent_provider = provider
    _agent_scaffold_types = list(scaffolds)
    _session_id = sid
    _session_dir = sdir

    # Save the session immediately so it shows up in Lens's UI even
    # before the first send. Title prefix marks MCP origin.
    saved_meta: dict[str, Any] = {}
    if sdir is not None:
        try:
            session_title = title or f"{_MCP_SESSION_PREFIX} {provider} ({sid[:8]})"
            saved_meta = _agent.save_session(sdir, title=session_title)
        except Exception as e:
            logger.exception("initial save_session failed")
            saved_meta = {"save_error": repr(e)}

    return {
        "agent_id": _agent.agent_id,
        "session_id": sid,
        "session_dir": str(sdir) if sdir else None,
        "sandboxed": sandboxed,
        "title": saved_meta.get("title"),
        "provider": provider,
        "scaffold_types": list(scaffolds),
    }


def _autosave_session() -> None:
    """Persist current session to disk. No-op for sandboxed agents."""
    if _agent is None or _session_dir is None:
        return
    try:
        _agent.save_session(_session_dir)
    except Exception:
        logger.exception("auto save_session failed")


def lens_inspect() -> dict:
    """Snapshot the current agent's state. Surface includes the fields
    most useful for hunting provider-switch + persistence bugs."""
    a = _ensure_agent()
    out: dict[str, Any] = {
        "agent_id": a.agent_id,
        "provider": _agent_provider,
        "scaffold_types": list(_agent_scaffold_types),
    }

    out["active_threads"] = sorted(t.name for t in threading.enumerate())

    try:
        tools = a._agent.get_scaffold_tools()
        out["scaffold_tools_count"] = len(tools)
        out["scaffold_tools_names"] = [
            getattr(t, "name", str(t))[:80] for t in tools
        ]
    except Exception as e:
        out["scaffold_tools_error"] = repr(e)

    scaffold_summary = []
    try:
        for s in a._agent._scaffold_list:
            entry = {
                "type": getattr(s, "type", type(s).__name__),
                "id": getattr(s, "id", None),
                "load_failed": getattr(s, "_persistence_load_failed", False),
                "persistence_initialized": getattr(s, "_persistence_initialized", False),
                "storage_dir": str(getattr(getattr(s, "_persistence_backend", None), "base_dir", None)),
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

    try:
        history = a._agent.history
        out["snapshot_count"] = len(history.snapshots) if history else 0
    except Exception as e:
        out["snapshot_count_error"] = repr(e)

    try:
        current = a._agent.thread.current
        msgs = getattr(current, "messages", []) or []
        out["thread_message_count"] = len(msgs)
    except Exception as e:
        out["thread_error"] = repr(e)

    return out


def lens_send(message: str) -> dict:
    """Run a turn (full multi-turn loop). Returns response.

    Auto-saves the session afterward (no-op when sandboxed) so the
    Lens UI sees the latest history on its next refresh."""
    a = _ensure_agent()
    try:
        response = asyncio.run(a.send(message, mode="acall"))
        _autosave_session()
        return {"ok": True, "response": str(response)[:5000]}
    except Exception as e:
        logger.exception("lens_send failed")
        return {"ok": False, "error": repr(e)}


def lens_switch_provider(new_provider: str) -> dict:
    """Switch provider mid-session WITH conversation continuity.

    Steps:
      1. Save the current session (history.json + meta.json) — captures
         the snapshot stack to disk.
      2. Tear down the old agent.
      3. Build a new agent with the new provider + same agent_id +
         same scaffold instances.
      4. Replay the saved history into the new agent via
         `agent.history.load_history(...)` — restores the conversation
         from snapshots, model-agnostic format goes through any-llm
         translation on the next call.
      5. Save again so meta.json reflects the new provider.

    Returns pre/post + history_replayed + the path to the history file
    so callers can audit. THIS IS THE PHASE-1 fix for cross-provider
    session continuation.
    """
    global _agent, _agent_provider
    a = _ensure_agent()

    pre = {
        "provider": _agent_provider,
        "scaffold_types": list(_agent_scaffold_types),
        "active_threads_before": sorted(t.name for t in threading.enumerate()),
    }
    preserved_session_id = _session_id
    preserved_session_dir = _session_dir

    # Step 1: save the session before tearing down so the snapshot stack
    # lands on disk. Sandboxed agents have no session_dir; we can't replay
    # for them (no canonical store). For sandboxed switch, history is lost
    # — same as before this fix.
    history_path: str | None = None
    if preserved_session_dir is not None:
        try:
            saved_meta = a.save_session(preserved_session_dir)
            history_path = saved_meta.get("history_path")
        except Exception:
            logger.exception("save_session before switch failed")

    # Step 2: tear down old agent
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

    # Step 3: build new agent with new provider, same agent_id
    new_scaffolds = _instantiate_scaffolds(scaffold_types)
    kwargs: dict[str, Any] = {
        "provider": new_provider,
        "scaffolds": new_scaffolds,
    }
    if preserved_session_id is not None:
        kwargs["agent_id"] = preserved_session_id

    _agent = LensAgent(**kwargs)
    _agent_provider = new_provider

    # Step 4: replay history into the new agent
    history_replayed = False
    history_replay_error: str | None = None
    if history_path:
        try:
            history_replayed = bool(_agent._agent.history.load_history(history_path))
        except Exception as e:
            logger.exception("history replay failed during switch")
            history_replay_error = repr(e)

    # Step 5: re-save so meta reflects the new provider
    _autosave_session()
    post = lens_inspect()
    return {
        "pre": pre,
        "post": post,
        "session_id": preserved_session_id,
        "history_path": history_path,
        "history_replayed": history_replayed,
        "history_replay_error": history_replay_error,
    }


def lens_inject(text: str) -> dict:
    """Mid-turn injection via the substrate inject_message primitive."""
    a = _ensure_agent()
    try:
        ctx = a._agent.context
        inner = getattr(ctx, "_context", ctx)
        queue_fn = getattr(inner, "queue_injection", None)
        if queue_fn is None:
            return {"ok": False, "error": "context has no queue_injection method"}
        queue_fn(text)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": repr(e)}


def lens_shutdown() -> dict:
    """Clean teardown of the current agent. Final session save first
    (no-op for sandboxed agents) so the Lens UI can audit the full
    transcript even after the MCP agent is gone."""
    global _agent, _session_dir, _session_id
    if _agent is None:
        return {"ok": True, "note": "no agent to shut down"}
    _autosave_session()
    try:
        asyncio.run(_agent.shutdown())
    except Exception as e:
        logger.warning("shutdown raised: %s", e)
    _agent = None
    _session_dir = None
    _session_id = None
    return {"ok": True}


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
