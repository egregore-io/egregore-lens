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


def _profile_trace(event: str, **fields: Any) -> None:
    logger.info(
        "[profiles:trace] %s %s",
        event,
        json.dumps(fields, sort_keys=True, default=str),
    )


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
_active_task_id: str | None = None


def _instantiate_scaffolds(scaffold_types: list[str], *, session_id: str | None = None) -> list:
    """Build scaffold instances from type names with active profile config."""
    del session_id

    import inspect

    from egregore.core.context_scaffolds.builtins.internal_notes import (
        InternalNotesScaffold,
    )
    from egregore.core.context_scaffolds.builtins.shell_scaffold.shell_scaffold import (
        Shell,
    )
    from egregore.core.context_scaffolds.builtins.file_manager.scaffold import (
        FileManagerScaffold,
    )
    from egregore.core.context_scaffolds.builtins import EgregoreControlScaffold
    from egregore.core.context_scaffolds.builtins.task_list import TaskList
    from lens.scaffold_runtime import expand_runtime_scaffold_ids
    from lens.profile_manager import DEFAULT_PROFILE_MANAGER
    from lens.profiles.store import DEFAULT_PROFILE_ID

    registry = {
        "internal_notes": InternalNotesScaffold,
        "shell": Shell,
        "file_manager": FileManagerScaffold,
        "task_list": TaskList,
        "egregore_control": EgregoreControlScaffold,
    }

    configs: dict[str, dict[str, Any]] = {}
    try:
        profile = DEFAULT_PROFILE_MANAGER.read_current_profile()
        if not isinstance(profile, dict):
            state = DEFAULT_PROFILE_MANAGER.read_state()
            active_profile_id = state.get("active_profile_id")
            if not isinstance(active_profile_id, str) or active_profile_id.startswith("current:"):
                active_profile_id = DEFAULT_PROFILE_ID
            profile = DEFAULT_PROFILE_MANAGER.read_profile(active_profile_id) or {}
        raw_configs = profile.get("scaffold_configs")
        if isinstance(raw_configs, dict):
            configs = {
                str(key): value
                for key, value in raw_configs.items()
                if isinstance(value, dict)
            }
    except Exception:
        logger.debug("MCP scaffold profile config read failed", exc_info=True)

    out = []
    for scaffold_type in expand_runtime_scaffold_ids(scaffold_types):
        cls = registry.get(scaffold_type)
        if cls is None:
            raise ValueError(f"unknown scaffold type: {scaffold_type!r}")
        cfg = configs.get(scaffold_type, {}) or {}
        try:
            params = set(inspect.signature(cls.__init__).parameters) - {"self"}
        except Exception:
            params = set(cfg)
        kwargs = {key: value for key, value in cfg.items() if key in params}
        out.append(cls(**kwargs))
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

    scaffold_instances = _instantiate_scaffolds(scaffolds, session_id=sid)

    kwargs: dict[str, Any] = {
        "provider": provider,
        "scaffolds": scaffold_instances,
        "agent_id": sid,
        "session_id": sid,
        "session_storage_root": _sessions_root(),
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
            _stamp_mcp_runtime("idle", None)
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


def _stamp_mcp_runtime(status: str, active_task_id: str | None = None) -> None:
    """Write cross-process runtime state for Lens UI projections.

    The MCP server runs outside the Tauri Python bridge, so it cannot update
    the in-process SessionRuntime registry. The session meta is the shared
    boundary Lens already reads; stamp only compact runtime identity there.
    """

    if _session_dir is None or _session_id is None:
        return
    meta_path = _session_dir / "meta.json"
    try:
        meta = json.loads(meta_path.read_text("utf-8")) if meta_path.exists() else {}
    except Exception:
        logger.exception("failed to read session meta before mcp runtime stamp")
        meta = {}
    import os
    import time

    now = int(time.time() * 1000)
    meta["mcp_runtime"] = {
        "status": status,
        "active_task_id": active_task_id,
        "pid": os.getpid(),
        "updated_at": now,
    }
    meta["updated_at"] = now
    meta_path.write_text(json.dumps(meta, indent=2))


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
        out["trace_checkpoint_count"] = len(history.trace_checkpoints) if history else 0
    except Exception as e:
        out["trace_checkpoint_count_error"] = repr(e)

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
    global _active_task_id
    a = _ensure_agent()
    _active_task_id = f"mcp_{uuid.uuid4().hex}"
    _stamp_mcp_runtime("running", _active_task_id)
    try:
        response = asyncio.run(a.send(message, mode="acall"))
        _autosave_session()
        _stamp_mcp_runtime("idle", None)
        return {"ok": True, "response": str(response)[:5000]}
    except Exception as e:
        logger.exception("lens_send failed")
        _stamp_mcp_runtime("error", _active_task_id)
        return {"ok": False, "error": repr(e)}
    finally:
        _active_task_id = None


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
        kwargs["session_id"] = preserved_session_id
        kwargs["session_storage_root"] = _sessions_root()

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
    _stamp_mcp_runtime("shutdown", None)
    try:
        asyncio.run(_agent.shutdown())
    except Exception as e:
        logger.warning("shutdown raised: %s", e)
    _agent = None
    _session_dir = None
    _session_id = None
    return {"ok": True}


# ---------- UI-state inspection (read-only, no Tauri IPC) -------------------
# Tools below let an MCP client (Claude, an agent) check what the running
# Lens app *thinks* its state is — by reading the same on-disk artifacts
# the app reads from. They don't touch a running Tauri process; they just
# inspect localStorage, log files, session JSON.

import os
import re
import sqlite3
import urllib.error
import urllib.request
from datetime import datetime


def _data_home() -> Path:
    """Mirror the Python backend's Lens data home."""
    try:
        from lens import LENS_DATA_HOME
        return LENS_DATA_HOME
    except Exception:
        return Path(os.path.expanduser("~/.local/share/egregore-lens"))


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _tauri_identifier() -> str:
    env = os.environ.get("LENS_TAURI_IDENTIFIER")
    if env:
        return env
    config_path = _repo_root() / "src-tauri" / "tauri.conf.json"
    try:
        config = json.loads(config_path.read_text("utf-8"))
        identifier = config.get("identifier")
        if isinstance(identifier, str) and identifier:
            return identifier
    except (OSError, json.JSONDecodeError):
        pass
    return "com.egregore.lens"


def _vite_dev_port() -> int:
    env = os.environ.get("LENS_DEV_PORT")
    if env:
        try:
            return int(env)
        except ValueError:
            pass
    vite_config_path = _repo_root() / "vite.config.ts"
    try:
        text = vite_config_path.read_text("utf-8")
        match = re.search(r"\bport:\s*(\d+)", text)
        if match:
            return int(match.group(1))
    except OSError:
        pass
    return 1420


def _dev_inspector_url() -> str:
    return f"http://127.0.0.1:{_vite_dev_port()}/__inspect/state"


def _localstorage_db() -> Path:
    """The webview's localStorage SQLite for the dev-server origin."""
    base = Path(os.path.expanduser("~/.local/share"))
    identifier = _tauri_identifier()
    port = _vite_dev_port()
    primary = base / identifier / "localstorage" / f"http_localhost_{port}.localstorage"
    if primary.exists():
        return primary

    storage_dir = base / identifier / "localstorage"
    if storage_dir.exists():
        candidates = sorted(
            storage_dir.glob("http_localhost_*.localstorage"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if candidates:
            return candidates[0]

    return primary


def lens_localstorage(key: str | None = None) -> dict:
    """Read the running Lens webview's localStorage. Pass `key` to get
    one entry's value (already JSON-decoded if possible); omit to list
    every key with its size in bytes.

    Useful keys:
      - lens.layout            → sidebar collapsed, section expanded,
                                 panel placement
      - lens.api_mode          → current Agent.send mode
      - lens.provider          → active provider id
      - lens.scaffolds         → mounted scaffold types
    """
    db_path = _localstorage_db()
    if not db_path.exists():
        return {"available": False, "error": f"no localstorage at {db_path}"}
    try:
        # Read-only connection — never write into the live app's DB.
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            cur = conn.cursor()
            if key is None:
                rows = cur.execute(
                    "SELECT key, length(value) FROM ItemTable"
                ).fetchall()
                return {
                    "available": True,
                    "path": str(db_path),
                    "keys": [{"key": k, "size_bytes": n} for k, n in rows],
                }
            row = cur.execute(
                "SELECT value FROM ItemTable WHERE key = ?", (key,)
            ).fetchone()
            if row is None:
                return {
                    "available": True,
                    "path": str(db_path),
                    "key": key,
                    "found": False,
                }
            raw_bytes = row[0]
            # WebKit stores localStorage values as UTF-16LE.
            try:
                text = raw_bytes.decode("utf-16-le")
            except UnicodeDecodeError:
                text = raw_bytes.decode("utf-8", errors="replace")
            try:
                parsed: Any = json.loads(text)
            except (json.JSONDecodeError, TypeError):
                parsed = text
            return {
                "available": True,
                "path": str(db_path),
                "key": key,
                "found": True,
                "value": parsed,
            }
        finally:
            conn.close()
    except sqlite3.OperationalError as e:
        # Most likely cause: the live app holds a write lock during a
        # commit. Read-only mode usually sidesteps this, but surface it.
        return {"available": False, "error": f"sqlite: {e!r}"}


def lens_log_tail(lines: int = 200, level: str | None = None) -> dict:
    """Tail the running Lens process's log file. `lens.log` lives at
    ~/.local/share/egregore-lens/logs/. Pass `level` to filter to lines
    containing the level substring (e.g. 'WARNING', 'ERROR')."""
    log_path = _data_home() / "logs" / "lens.log"
    if not log_path.exists():
        return {"available": False, "error": f"no log at {log_path}"}
    try:
        # Read the last ~64KB for cheap tail; only scan that for filtering.
        size = log_path.stat().st_size
        with log_path.open("rb") as f:
            f.seek(max(0, size - 64 * 1024))
            chunk = f.read().decode("utf-8", errors="replace")
        all_lines = chunk.splitlines()
        # Drop the first (likely partial) line if we seeked into the middle.
        if size > 64 * 1024 and all_lines:
            all_lines = all_lines[1:]
        if level:
            needle = level.upper()
            all_lines = [ln for ln in all_lines if needle in ln.upper()]
        tail = all_lines[-int(lines):]
        return {
            "available": True,
            "path": str(log_path),
            "size_bytes": size,
            "line_count": len(tail),
            "lines": tail,
        }
    except OSError as e:
        return {"available": False, "error": f"{e!r}"}


def lens_dev_state() -> dict:
    """Read the Vite dev inspector endpoint if the dev app is mounted.

    The React <DevInspector> posts DOM/layout snapshots to
    /__inspect/state every 250ms in development. This tool gives MCP
    clients the latest snapshot without needing WebKit Inspector.
    """
    url = _dev_inspector_url()
    try:
        with urllib.request.urlopen(url, timeout=2) as res:
            raw = res.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = raw
        return {"available": True, "url": url, "state": parsed}
    except (OSError, urllib.error.URLError) as e:
        return {"available": False, "url": url, "error": repr(e)}


def lens_session_meta(session_id: str | None = None) -> dict:
    """Read a session's meta.json + recent message preview. If
    session_id is omitted, returns the most-recently-modified session
    so callers don't need to know an id to inspect the active one."""
    sessions_root = _sessions_root()
    if not sessions_root.exists():
        return {"available": False, "error": f"no sessions dir at {sessions_root}"}
    if session_id is None:
        candidates = [p for p in sessions_root.iterdir() if p.is_dir()]
        if not candidates:
            return {"available": True, "found": False, "note": "no sessions yet"}
        target = max(candidates, key=lambda p: p.stat().st_mtime)
    else:
        target = sessions_root / session_id
        if not target.exists() or not target.is_dir():
            return {"available": True, "found": False, "session_id": session_id}
    meta_path = target / "meta.json"
    history_path = target / "history.jsonl"
    out: dict[str, Any] = {
        "available": True,
        "found": True,
        "session_id": target.name,
        "path": str(target),
        "modified_at": datetime.fromtimestamp(target.stat().st_mtime).isoformat(),
    }
    try:
        out["meta"] = json.loads(meta_path.read_text("utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        out["meta_error"] = repr(e)
    if history_path.exists():
        try:
            with history_path.open("r", encoding="utf-8") as f:
                last_lines = f.readlines()[-20:]
            preview = []
            for ln in last_lines:
                try:
                    preview.append(json.loads(ln))
                except json.JSONDecodeError:
                    continue
            out["history_preview"] = preview
            out["history_path"] = str(history_path)
        except OSError as e:
            out["history_error"] = repr(e)
    return out


def _latest_session_dir() -> Path | None:
    sessions_root = _sessions_root()
    if not sessions_root.exists():
        return None
    candidates = [p for p in sessions_root.iterdir() if p.is_dir()]
    if not candidates:
        return None
    return max(candidates, key=lambda p: p.stat().st_mtime)


def _resolve_projection_session_id(session_id: str | None = None) -> tuple[str | None, str]:
    """Resolve the session MCP projection tools should inspect.

    The Lens MCP server is process-local and cannot read React state directly.
    When no session id is supplied, use the same practical default as
    lens_session_meta: the newest session artifact on disk. This usually tracks
    the visible Lens session because session writes touch meta/traces on every
    commit.
    """

    if session_id:
        return session_id, "explicit"
    latest = _latest_session_dir()
    if latest is not None:
        return latest.name, "latest_modified_session"
    if _session_id:
        return _session_id, "mcp_agent_session"
    return None, "missing"


def _projection_counts(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema": payload.get("schema"),
        "session_id": payload.get("session_id"),
        "branch_id": payload.get("branch_id"),
        "cycle": payload.get("cycle"),
        "revision": payload.get("revision"),
        "chat_rows": len(payload.get("chat_rows") or []),
        "tool_rows": len(payload.get("tool_rows") or []),
        "surfaces": len(payload.get("surfaces") or []),
        "related_branches": len(payload.get("related_branches") or []),
        "warnings": (payload.get("context") or {}).get("warnings")
        if isinstance(payload.get("context"), dict)
        else None,
    }


def _context_explorer_summary(snapshot: dict[str, Any]) -> dict[str, Any]:
    context_debug = snapshot.get("context_debug")
    context_debug = context_debug if isinstance(context_debug, dict) else {}
    request_log = context_debug.get("provider_request_log") or []
    selected_request = context_debug.get("provider_request") or {}
    lens_projection = context_debug.get("lens_projection")
    return {
        "episode": snapshot.get("episode"),
        "provider": snapshot.get("provider"),
        "messages": len(snapshot.get("messages") or []),
        "tool_calls": len(snapshot.get("tool_calls") or []),
        "scaffolds": len(snapshot.get("scaffolds") or []),
        "usage": snapshot.get("usage"),
        "source": context_debug.get("source"),
        "warnings": context_debug.get("warnings") or [],
        "elapsed_ms": context_debug.get("elapsed_ms"),
        "lens_projection": lens_projection,
        "provider_request_source": context_debug.get("provider_request_source"),
        "provider_request_log_count": len(request_log),
        "selected_provider_request": {
            "provider": selected_request.get("provider"),
            "model": selected_request.get("model"),
            "messages": len(selected_request.get("messages") or []),
            "tools": len(selected_request.get("tools") or []),
        }
        if isinstance(selected_request, dict)
        else None,
        "trace_head": {
            "trace_id": (context_debug.get("trace_head") or {}).get("trace_id")
            if isinstance(context_debug.get("trace_head"), dict)
            else None,
            "phase": (context_debug.get("trace_head") or {}).get("phase")
            if isinstance(context_debug.get("trace_head"), dict)
            else None,
            "turn_index": (context_debug.get("trace_head") or {}).get("turn_index")
            if isinstance(context_debug.get("trace_head"), dict)
            else None,
        },
    }


def lens_context_explorer_snapshot(
    session_id: str | None = None,
    selector: int | str = "current",
    include_snapshot: bool = False,
) -> dict:
    """Return the same artifact-backed snapshot used by Context Explorer.

    Defaults to a compact summary so MCP calls do not accidentally dump a huge
    provider request. Pass include_snapshot=true when the caller needs the full
    Context Explorer payload.
    """

    resolved_session_id, resolved_by = _resolve_projection_session_id(session_id)
    if not resolved_session_id:
        return {
            "available": False,
            "resolved_by": resolved_by,
            "error": "no Lens sessions found",
        }
    from lens.context_artifact_reader import context_explorer_snapshot_from_artifacts

    snapshot = context_explorer_snapshot_from_artifacts(
        resolved_session_id,
        selector,
        sessions_root=_sessions_root(),
    )
    out = {
        "available": True,
        "session_id": resolved_session_id,
        "resolved_by": resolved_by,
        "selector": selector,
        "summary": _context_explorer_summary(snapshot),
    }
    if include_snapshot:
        out["snapshot"] = snapshot
    return out


def lens_context_projection(
    session_id: str | None = None,
    part: str = "summary",
) -> dict:
    """Return the committed Pact Lens UI projection used for chat/tool rows.

    part values:
      summary, full, chat_rows, tool_rows, surfaces, context, related_branches
    """

    resolved_session_id, resolved_by = _resolve_projection_session_id(session_id)
    if not resolved_session_id:
        return {
            "available": False,
            "resolved_by": resolved_by,
            "error": "no Lens sessions found",
        }
    from lens.context_artifact_reader import lens_ui_projection_from_artifacts

    try:
        projection = lens_ui_projection_from_artifacts(
            resolved_session_id,
            sessions_root=_sessions_root(),
        )
    except Exception as e:
        return {
            "available": False,
            "session_id": resolved_session_id,
            "resolved_by": resolved_by,
            "error": repr(e),
        }
    normalized_part = str(part or "summary")
    out = {
        "available": True,
        "session_id": resolved_session_id,
        "resolved_by": resolved_by,
        "summary": _projection_counts(projection),
    }
    if normalized_part == "summary":
        return out
    if normalized_part == "full":
        out["projection"] = projection
        return out
    if normalized_part in {
        "chat_rows",
        "tool_rows",
        "surfaces",
        "context",
        "related_branches",
    }:
        out[normalized_part] = projection.get(normalized_part)
        return out
    out["error"] = (
        "unknown part; expected summary, full, chat_rows, tool_rows, "
        "surfaces, context, or related_branches"
    )
    return out


def lens_context_projection_window(
    session_id: str | None = None,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
) -> dict:
    """Return a cursor-addressed row window from the committed Pact projection."""

    resolved_session_id, resolved_by = _resolve_projection_session_id(session_id)
    if not resolved_session_id:
        return {
            "available": False,
            "resolved_by": resolved_by,
            "error": "no Lens sessions found",
        }
    from lens.context_artifact_reader import lens_ui_projection_window_from_artifacts

    try:
        window = lens_ui_projection_window_from_artifacts(
            resolved_session_id,
            sessions_root=_sessions_root(),
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=limit,
        )
    except Exception as e:
        return {
            "available": False,
            "session_id": resolved_session_id,
            "resolved_by": resolved_by,
            "error": repr(e),
        }
    return {
        "available": True,
        "session_id": resolved_session_id,
        "resolved_by": resolved_by,
        "window": window,
    }


def lens_window_running() -> dict:
    """Check whether the Tauri Lens binary is currently running. Useful
    before assuming the on-disk state is fresh."""
    import subprocess
    try:
        # Prefer pgrep — the binary lives in target/debug/egregore-lens.
        proc = subprocess.run(
            ["pgrep", "-af", "egregore-lens"],
            capture_output=True, text=True, timeout=2,
        )
        lines = [ln for ln in proc.stdout.strip().split("\n") if ln]
        # Filter out the pgrep itself + any python wrappers.
        running = [
            ln for ln in lines
            if "/target/" in ln and "egregore-lens" in ln and "pgrep" not in ln
        ]
        return {
            "running": bool(running),
            "processes": running,
        }
    except (subprocess.TimeoutExpired, FileNotFoundError) as e:
        return {"running": False, "error": repr(e)}


# ---------- Profile tools ----------------------------------------------------

def _profile_manager():
    from lens.profile_manager import DEFAULT_PROFILE_MANAGER

    DEFAULT_PROFILE_MANAGER.ensure_roots()
    _profile_trace(
        "mcp.profile_manager",
        profiles_root=DEFAULT_PROFILE_MANAGER.profiles_root,
        scaffold_profiles_root=DEFAULT_PROFILE_MANAGER.scaffold_profiles_root,
    )
    return DEFAULT_PROFILE_MANAGER


def _default_profile_id() -> str:
    from lens.profiles.store import DEFAULT_PROFILE_ID

    return DEFAULT_PROFILE_ID


def _default_scaffold_profile_id() -> str:
    from lens.profiles.store import DEFAULT_SCAFFOLD_PROFILE_ID

    return DEFAULT_SCAFFOLD_PROFILE_ID


def _profile_now_ms() -> int:
    return int(time.time() * 1000)


def _profile_slug(value: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.strip().lower()).strip("-")
    return slug or uuid.uuid4().hex


def _provider_surface(provider: str, model: str | None = None) -> str:
    provider = str(provider or "").strip()
    model = str(model or "").strip() if model is not None else ""
    if not provider:
        raise ValueError("provider is required")
    if model and ":" not in provider:
        return f"{provider}:{model}"
    return provider


def _profile_state_active_id() -> str:
    manager = _profile_manager()
    state = manager.read_state()
    active = state.get("active_profile_id")
    if isinstance(active, str) and active and not active.startswith("current:"):
        if manager.read_profile(active) is not None:
            return active
    return _default_profile_id()


def _profile_as_result(profile_id: str, data: dict[str, Any], *, full: bool) -> dict[str, Any]:
    result = {
        "id": profile_id,
        "name": data.get("name") or "(unnamed)",
        "provider": data.get("provider") or "",
        "scaffold_profile_id": data.get("scaffold_profile_id"),
        "scaffolds": list(data.get("scaffolds") or []),
        "call_mode": data.get("call_mode") or "call",
        "builtin": bool(data.get("builtin", False)),
        "created_at": data.get("created_at") or 0,
        "updated_at": data.get("updated_at") or 0,
    }
    if full:
        result["bundle"] = dict(data)
    return result


def _profile_load_or_raise(profile_id: str) -> dict[str, Any]:
    profile_id = str(profile_id or "").strip()
    if not profile_id:
        raise ValueError("profile_id is required")
    profile = _profile_manager().read_profile(profile_id)
    if profile is None:
        raise FileNotFoundError(f"profile not found: {profile_id}")
    profile["id"] = profile_id
    return profile


def lens_profiles_list(include_bundles: bool = False) -> dict:
    """List saved Lens agent profiles and surface duplicate name/provider groups."""

    _profile_trace("mcp.lens_profiles_list.begin", include_bundles=include_bundles)
    manager = _profile_manager()
    active_profile_id = _profile_state_active_id()
    profiles: list[dict[str, Any]] = []
    duplicate_groups: dict[str, list[str]] = {}
    for profile_id in manager.profile_ids():
        data = (
            manager.read_profile(profile_id)
            if include_bundles
            else manager.read_profile_metadata(profile_id)
        )
        if data is None:
            continue
        data["id"] = profile_id
        profiles.append(_profile_as_result(profile_id, data, full=include_bundles))
        key = json.dumps(
            {
                "name": str(data.get("name") or "").strip().lower(),
                "provider": str(data.get("provider") or "").strip().lower(),
            },
            sort_keys=True,
        )
        duplicate_groups.setdefault(key, []).append(profile_id)
    profiles.sort(key=lambda item: int(item.get("updated_at") or 0), reverse=True)
    duplicates = [ids for ids in duplicate_groups.values() if len(ids) > 1]
    result = {
        "profiles_root": str(manager.profiles_root),
        "active_profile_id": active_profile_id,
        "count": len(profiles),
        "profiles": profiles,
        "duplicate_groups": duplicates,
    }
    _profile_trace(
        "mcp.lens_profiles_list.done",
        include_bundles=include_bundles,
        active_profile_id=active_profile_id,
        count=len(profiles),
        duplicate_groups=duplicates,
    )
    return result


def lens_profile_get(profile_id: str) -> dict:
    """Return a saved Lens profile bundle."""

    _profile_trace("mcp.lens_profile_get.begin", profile_id=profile_id)
    data = _profile_load_or_raise(profile_id)
    result = _profile_as_result(str(profile_id), data, full=True)
    _profile_trace(
        "mcp.lens_profile_get.done",
        profile_id=profile_id,
        name=result.get("name"),
        provider=result.get("provider"),
        scaffold_profile_id=result.get("scaffold_profile_id"),
    )
    return result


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
