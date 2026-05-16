"""Egregore Lens — pytauri Python entry point.

Registers Tauri commands the React frontend invokes via tauri-plugin-pytauri-api.
Streams tokens via app_handle.emit('token', ...).
"""

from __future__ import annotations

# Install the log bridge BEFORE anything else so we capture egregore's
# import-time logger output. log_bridge buffers until first command call
# attaches an AppHandle, then flushes.
from . import log_bridge  # noqa: F401 — side-effect import
from .log_bridge import install_frontend_log_handler

import asyncio
import base64
import gzip
import hashlib
import difflib
import logging
import os
import shlex
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid
import zlib
from pathlib import Path
from typing import Any, Callable

import json

from anyio.from_thread import start_blocking_portal
from dotenv import load_dotenv
from pydantic import BaseModel

# pytauri's Rust extension (`lens.ext_mod`) only loads inside the Tauri
# host. Headless callers (`lens.mcp`, scripts, tests) need to import
# `lens.*` without booting the Rust ext, so we degrade gracefully:
# substitute no-op stubs when pytauri isn't loadable. The Commands /
# AppHandle / Emitter symbols become inert so module-level decorators
# don't explode at import; anything that actually tries to dispatch a
# Tauri command in headless mode hits a clear runtime error instead.
try:
    from pytauri import AppHandle, Commands, Emitter, builder_factory, context_factory
    _PYTAURI_AVAILABLE = True
except (ImportError, RuntimeError) as _pytauri_err:
    _PYTAURI_AVAILABLE = False
    _PYTAURI_LOAD_ERROR = repr(_pytauri_err)

    class _PytauriStub:
        """Inert placeholder for headless Lens use. Mirrors the bits of
        pytauri.* that lens/__init__.py touches at module load time."""
        def __init__(self, *a, **kw):
            pass
        def command(self, *a, **kw):
            def decorator(fn):
                return fn
            return decorator
        def __call__(self, *a, **kw):
            return self
        def __getattr__(self, name):
            raise RuntimeError(
                f"pytauri unavailable in headless mode (load error: "
                f"{_PYTAURI_LOAD_ERROR!s}); tried to use {name!r}"
            )

    AppHandle = _PytauriStub  # type: ignore[assignment,misc]
    Commands = _PytauriStub  # type: ignore[assignment,misc]
    Emitter = _PytauriStub  # type: ignore[assignment,misc]
    builder_factory = lambda *a, **kw: _PytauriStub()  # type: ignore[assignment]
    context_factory = lambda *a, **kw: _PytauriStub()  # type: ignore[assignment]

from .agent_wrapper import LensAgent
from .context_artifact_reader import (
    context_explorer_snapshot_from_artifacts,
    list_rewind_snapshots_from_artifacts,
    resolve_rewind_target_for_message_from_artifacts,
    _messages_from_pact as _artifact_messages_from_pact,
)
from .context_serializer import _file_manager_tree, _scaffold_state
from .event_store import SessionEventStore
from .session_manifest import ensure_manifest, load_manifest, save_manifest
from .ui_cache import SessionUiCache
from .ui_events import (
    assistant_message_event,
    make_ui_event,
    token_event,
    tool_event,
    user_message_event,
)

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
# basicConfig may have just bumped root to INFO; keep DEBUG so the bridge
# sees egregore's debug-level chatter (the user toggles their own filter
# in the Logs UI).
logging.getLogger().setLevel(logging.DEBUG)
for _name in ("egregore", "lens", "any_llm"):
    logging.getLogger(_name).setLevel(logging.DEBUG)
for _name in ("anthropic", "httpcore"):
    logging.getLogger(_name).setLevel(logging.WARNING)
logging.getLogger("httpx").setLevel(logging.INFO)

# Load .env from a list of candidate paths. Lens-local wins (loaded first),
# sibling egregore-v2 fills in gaps so users can keep one canonical key file.
#
#   egregore-lens/
#     src-tauri/src-python/lens/__init__.py    ← __file__
#     .env                                      ← parents[3]    (preferred)
#   egregore-v2/
#     .env                                      ← sibling repo  (fallback)
_REPO_ROOT = Path(__file__).resolve().parents[3]
_ENV_CANDIDATES = [
    _REPO_ROOT / ".env",
    _REPO_ROOT.parent / "egregore-v2" / ".env",
]
for _env_path in _ENV_CANDIDATES:
    if _env_path.exists():
        load_dotenv(_env_path, override=False)
        logger.info("Loaded env from %s", _env_path)

logger.info("Lens module imported — log bridge active, awaiting AppHandle")


_COMPRESSED_CACHE_ENCODING = "zlib+base64+json"
_FILE_CACHE_ENCODING = "gzip-file+json"
_COMPRESSED_CACHE_KEY = "__lens_cache_encoding"
_COMPRESSED_CACHE_PAYLOAD_KEY = "payload"
_COMPRESSED_CACHE_PATH_KEY = "path"
_SCAFFOLD_PATCH_FILE_MIN_BYTES = 16 * 1024


# --- Pub/sub helper --------------------------------------------------------
#
# Generalized state-change broadcast. Mutating commands call
# `_emit_change(app_handle, "channel")` after writing; the frontend
# subscribes via `subscribe(channel, handler)` (or the `useSubscribe`
# hook) and re-fetches on signal. Replaces the manual refreshKey poll
# pattern across panels.
#
# Channels are free-form strings — well-known ones (profiles_changed,
# sessions_changed, scaffold_configs_changed, instructions_changed)
# live in lens/lib/ipc.ts as a TS union for autocomplete.

def _emit_change(app_handle: AppHandle, channel: str, payload: dict | None = None) -> None:
    try:
        Emitter.emit_str(app_handle, channel, json.dumps(payload or {}))
    except Exception:
        logger.exception("[pubsub] emit %s failed", channel)


# --- Provider catalog -------------------------------------------------------
#
# Sourced from egregore.providers.data.data_manager.list_models() — the
# single source of truth. We map provider → API-key env var to flag which
# entries are actually usable on the current machine.

from egregore.providers.data import data_manager

# any-llm reads provider keys from these env vars. Add new providers here
# as Egregore adds them; unknown providers fall back to "available=True"
# and let the agent fail at first call if the key is missing.
# Multiple aliases per provider — different sources use different conventions
# (e.g. Google: GEMINI_API_KEY vs GOOGLE_API_KEY). If ANY is set, available.
_PROVIDER_ENV_VARS: dict[str, list[str]] = {
    "openai":      ["OPENAI_API_KEY"],
    "anthropic":   ["ANTHROPIC_API_KEY"],
    "google":      ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "openrouter":  ["OPENROUTER_API_KEY"],
    "groq":        ["GROQ_API_KEY"],
    "xai":         ["XAI_API_KEY"],
    "mistral":     ["MISTRAL_API_KEY"],
    "cohere":      ["COHERE_API_KEY"],
    "deepseek":    ["DEEPSEEK_API_KEY"],
    "perplexity":  ["PERPLEXITYAI_API_KEY", "PERPLEXITY_API_KEY"],
    "fireworks":   ["FIREWORKS_AI_API_KEY", "FIREWORKS_API_KEY"],
    "together":    ["TOGETHERAI_API_KEY", "TOGETHER_API_KEY"],
    "cerebras":    ["CEREBRAS_API_KEY"],
    "moonshot":    ["MOONSHOT_API_KEY"],
    "sambanova":   ["SAMBANOVA_API_KEY"],
    "opencode":    ["OPENCODE_API_KEY"],
    "opencodego":  ["OPENCODE_API_KEY"],
}


def _provider_available(provider: str) -> bool:
    candidates = _PROVIDER_ENV_VARS.get(provider)
    if candidates is None:
        return True  # unknown provider — let agent boot fail with clearer error
    return any(os.environ.get(v) for v in candidates)


# OAuth bridges for Anthropic (Claude Code) and OpenAI (Codex CLI)
# come from standalone extension packages (egregore-claude-code,
# egregore-codex). When an extension is installed, importing it
# auto-installs its runtime patches; when it isn't, the corresponding
# OAuth provider group simply doesn't appear in the catalog.
#
# The legacy in-tree paths in lens/auth.py are no longer attached —
# the file stays on disk for reference but its patches are not called
# from here. To re-enable the legacy path during a debugging session,
# import lens.auth and call patch_anthropic_oauth_interceptor() /
# patch_codex_oauth() explicitly.
try:
    import egregore_claude_code as _cc  # patches install on import
    logger.info("[lens] egregore-claude-code extension loaded")
except ImportError:
    _cc = None
    logger.info(
        "[lens] egregore-claude-code not installed; anthropic-oauth disabled"
    )

try:
    import egregore_codex as _codex  # patches install on import
    logger.info("[lens] egregore-codex extension loaded")
except ImportError:
    _codex = None
    logger.info(
        "[lens] egregore-codex not installed; codex-oauth disabled"
    )

try:
    import egregore_gemini_cli as _gemini  # patches install on import
    logger.info("[lens] egregore-gemini-cli extension loaded")
except ImportError:
    _gemini = None
    logger.info(
        "[lens] egregore-gemini-cli not installed; gemini-oauth disabled"
    )


def _build_catalog() -> list[dict[str, Any]]:
    """Group egregore's models by provider, with availability per provider."""
    by_provider = data_manager.list_models()

    groups: list[dict[str, Any]] = []
    for provider, models in by_provider.items():
        available = _provider_available(provider)
        entries: list[dict[str, Any]] = []
        for m in models:
            name = m.get("name") or ""
            if not name:
                continue
            display = m.get("display_name") or name
            entries.append({
                "id": f"{provider}:{name}",
                "label": display,
                "model": name,
            })
        if not entries:
            continue
        entries.sort(key=lambda e: e["id"])
        groups.append({
            "provider": provider,
            "available": available,
            "models": entries,
        })

    # Append a synthetic "anthropic-oauth" group when the
    # egregore-claude-code extension is installed AND Claude Code
    # credentials exist on disk. No fallback — extension absent → no
    # group appears.
    if _cc is not None and _cc.claude_code_oauth_available():
        # Prefer the native extension's live `available_models()` when
        # we can hand it a token — keeps the dropdown in sync with what
        # the user's subscription actually unlocks. Falls back to the
        # static catalog when not on the native path or no token yet.
        if hasattr(_cc, "available_models"):
            try:
                creds = _cc.read_claude_code_credentials() or {}
                token = creds.get("accessToken") or creds.get("access_token")
                cc_models = _cc.available_models(auth_token=token)
            except Exception:
                cc_models = list(_cc.OAUTH_ELIGIBLE_MODELS)
        else:
            cc_models = list(_cc.OAUTH_ELIGIBLE_MODELS)

        oauth_models = [
            {
                "id": f"anthropic-oauth:{m['name']}",
                "label": m["label"] + " (Claude Code login)",
                "model": m["name"],
            }
            for m in cc_models
        ]
        groups.append({
            "provider": "anthropic-oauth",
            "available": True,
            "models": oauth_models,
        })

    # Synthetic group for Codex CLI's ChatGPT login. Routes through
    # chatgpt.com/backend-api/codex/responses with the access_token
    # from ~/.codex/auth.json. Requires the egregore-codex extension
    # to be installed.
    if _codex is not None and _codex.codex_oauth_available():
        codex_models = [
            {
                "id": f"codex-oauth:{m['name']}",
                "label": m["label"] + " (Codex login)",
                "model": m["name"],
            }
            for m in _codex.CODEX_OAUTH_ELIGIBLE_MODELS
        ]
        groups.append({
            "provider": "codex-oauth",
            "available": True,
            "models": codex_models,
        })

    # Synthetic group for Gemini CLI's Google login. Routes through
    # cloudcode-pa.googleapis.com/v1internal:streamGenerateContent
    # with the access_token from ~/.gemini/oauth_creds.json. Requires
    # the egregore-gemini-cli extension to be installed.
    if _gemini is not None and _gemini.gemini_oauth_available():
        gemini_models = [
            {
                "id": f"gemini-oauth:{m['name']}",
                "label": m["label"] + " (Gemini CLI login)",
                "model": m["name"],
            }
            for m in _gemini.GEMINI_OAUTH_ELIGIBLE_MODELS
        ]
        groups.append({
            "provider": "gemini-oauth",
            "available": True,
            "models": gemini_models,
        })

    # Available providers first, then alphabetical
    groups.sort(key=lambda g: (not g["available"], g["provider"]))
    return groups


# --- Lens app data --------------------------------------------------------
#
# Lens follows the XDG Base Directory Spec for app data:
#   $XDG_DATA_HOME/egregore-lens/   (default: ~/.local/share/egregore-lens/)
# Override with the env var if you want a different location. Migrates
# silently from the legacy ~/.egregore-lens/ path on first boot so users
# from earlier builds don't lose sessions.

def _lens_data_home() -> Path:
    """XDG_DATA_HOME/egregore-lens/, with ~/.local/share fallback.

    LENS_DATA_HOME overrides the entire path — used by parallel dev builds
    (e.g. the shadcn UI worktree) to keep their sessions/profiles in a
    separate sandbox from the main install.
    """
    override = os.environ.get("LENS_DATA_HOME")
    if override:
        return Path(override)
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "egregore-lens"
    return Path.home() / ".local" / "share" / "egregore-lens"


LENS_DATA_HOME = _lens_data_home()
SESSIONS_ROOT = LENS_DATA_HOME / "sessions"
EGREGORE_SESSIONS_ROOT = Path.home() / ".local" / "share" / "egregore" / "sessions"
CACHE_ROOT = LENS_DATA_HOME / "cache"
UI_CACHE_DB_PATH = CACHE_ROOT / "ui-cache.sqlite3"
SESSION_EVENT_DB_PATH = CACHE_ROOT / "session-events.sqlite3"
SESSION_EVENT_STORE = SessionEventStore(SESSION_EVENT_DB_PATH)
SESSION_UI_CACHE = SessionUiCache(UI_CACHE_DB_PATH)

# Pipe all log output to a rotating file under LENS_DATA_HOME/logs/lens.log.
# Doesn't depend on app_handle so it's safe to install at module import.
try:
    from .log_bridge import install_file_log_handler
    install_file_log_handler(LENS_DATA_HOME / "logs")
except Exception:
    logger.exception("Failed to install file log sink")
LEGACY_SESSIONS_ROOT = Path.home() / ".egregore-lens" / "sessions"

# One-time migration: if the legacy path has sessions and the new path
# doesn't, move the directory across. Skip silently otherwise.
if LEGACY_SESSIONS_ROOT.exists() and not SESSIONS_ROOT.exists():
    try:
        SESSIONS_ROOT.parent.mkdir(parents=True, exist_ok=True)
        LEGACY_SESSIONS_ROOT.rename(SESSIONS_ROOT)
        logger.info("[session] migrated %s -> %s", LEGACY_SESSIONS_ROOT, SESSIONS_ROOT)
    except Exception:
        logger.exception("[session] legacy sessions migration failed")

SESSIONS_ROOT.mkdir(parents=True, exist_ok=True)


# Default starting cwd for fresh sessions. Most useful for the user's
# typical "agent operates in my home dir" workflow. Override per-deploy
# with LENS_DEFAULT_CWD; once a session has been used and saved, the IPS
# state.store carries the cwd forward across reloads.
DEFAULT_STARTING_CWD = os.environ.get(
    "LENS_DEFAULT_CWD",
    str(Path.home()),
)

# Session id of the agent currently held in `_agent`. None when no session
# is bound (fresh boot before init_agent or new_session). Save commands
# write to SESSIONS_ROOT / _current_session_id; load_session swaps the
# binding atomically.
_current_session_id: str | None = None
_frontend_navigation_epoch: int = -1
_frontend_navigation_client_id: str | None = None
_step_simulator_enabled_by_session: dict[str, bool] = {}
_step_simulator_pending_choices: dict[
    str,
    tuple[str, asyncio.AbstractEventLoop, asyncio.Future[str]],
] = {}
STEP_SIMULATOR_CHOICE_TIMEOUT_SECONDS = 300


def _resolve_step_simulator_pending_choice(
    trigger_id: str,
    choice: str,
) -> bool:
    pending = _step_simulator_pending_choices.get(trigger_id)
    if pending is None:
        return False
    _, loop, future = pending
    if future.done():
        return False
    loop.call_soon_threadsafe(future.set_result, choice)
    return True


def _resolve_step_simulator_pending_for_session(
    session_id: str,
    choice: str,
) -> int:
    resolved = 0
    for trigger_id, pending in list(_step_simulator_pending_choices.items()):
        pending_session_id, _, future = pending
        if pending_session_id != session_id or future.done():
            continue
        if _resolve_step_simulator_pending_choice(trigger_id, choice):
            resolved += 1
    return resolved


def _accept_frontend_navigation(
    epoch: int | None,
    client_id: str | None = None,
) -> bool:
    """Record frontend navigation epochs without rejecting commands.

    The browser-side epoch resets on page reload while the Python process may
    survive HMR/reloads. Rejecting here makes perfectly fresh clicks look
    stale after a UI refresh. The React workspace still ignores late async
    completions by comparing its local epoch before mutating UI state.
    """
    if epoch is None:
        return True
    global _frontend_navigation_epoch, _frontend_navigation_client_id
    if client_id and client_id != _frontend_navigation_client_id:
        _frontend_navigation_client_id = client_id
        _frontend_navigation_epoch = epoch
        return True
    _frontend_navigation_epoch = max(_frontend_navigation_epoch, epoch)
    return True


def _is_stale_frontend_navigation(
    epoch: int | None,
    client_id: str | None = None,
) -> bool:
    if epoch is None:
        return False
    if (
        client_id
        and _frontend_navigation_client_id
        and client_id != _frontend_navigation_client_id
    ):
        return True
    return epoch < _frontend_navigation_epoch


# In-memory LRU of hydrated LensAgent instances keyed by session_id.
# Skips the full restore_session path (parse meta.json + build scaffolds
# + boot Agent + replay history) when switching back to a recently
# loaded session. Insertion order = recency; pop oldest when over cap.
# Trade-off: each cached agent holds its full PACT context + scaffold
# instances + any live subprocesses (Shell). For 3-5 sessions this is
# fine; bump if you want more headroom at the cost of RAM.
_HYDRATION_CACHE_MAX = 5
_hydration_cache: "dict[str, LensAgent]" = {}


class SessionRuntime:
    """Process-local runtime state for one Lens session.

    The session folder on disk stores durable history. This object stores the
    live agent, active task, and event sequence so a background turn can keep
    running after the user changes the visible session.
    """

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.profile_id: str | None = None
        self.agent: LensAgent | None = None
        self.active_task: asyncio.Task | None = None
        self.active_task_id: str | None = None
        self.active_turn_id: str | None = None
        self.stopped_task_ids: set[str] = set()
        self.event_sequence = 0
        self.hydration_state = "cold"
        self.lock = asyncio.Lock()

    @property
    def is_running(self) -> bool:
        return self.active_task is not None and not self.active_task.done()

    def next_sequence(self) -> int:
        self.event_sequence += 1
        return self.event_sequence


_runtime_registry: dict[str, SessionRuntime] = {}
_stopped_task_ids: set[str] = set()


def _runtime_for(session_id: str) -> SessionRuntime:
    runtime = _runtime_registry.get(session_id)
    if runtime is None:
        runtime = SessionRuntime(session_id)
        _runtime_registry[session_id] = runtime
    return runtime


def _runtime_for_optional(session_id: str | None) -> SessionRuntime | None:
    if not session_id:
        return None
    return _runtime_for(session_id)


def _runtime_running(runtime: SessionRuntime | None) -> bool:
    return runtime is not None and runtime.is_running


def _make_runtime_event(
    runtime: SessionRuntime | None,
    kind: str,
    payload: dict[str, Any],
    *,
    task_id: str | None = None,
) -> dict[str, Any]:
    """Attach session ownership to legacy event payloads.

    The frontend still listens on the old event names (`token`, `snapshot`,
    `tool_event`, `turn_complete`) for compatibility. These fields make those
    events addressable by session today and by inner peer runtimes later.
    """

    session_id = runtime.session_id if runtime is not None else _current_session_id
    enriched = dict(payload)
    enriched["session_id"] = session_id
    enriched["task_id"] = task_id
    enriched["sequence"] = runtime.next_sequence() if runtime is not None else None
    enriched["kind"] = kind
    enriched["runtime_id"] = None
    enriched["actor_role"] = None
    return enriched


def _bind_current_runtime(session_id: str | None) -> None:
    """Mirror the selected runtime into legacy globals.

    New code should address runtimes directly. The globals remain as a bridge
    for settings/profile commands that have not been moved to session-scoped
    IPC yet.
    """

    global _current_session_id, _agent, _active_send_task, _active_send_task_id
    _current_session_id = session_id
    runtime = _runtime_for_optional(session_id)
    _agent = runtime.agent if runtime is not None else None
    _active_send_task = runtime.active_task if runtime is not None else None
    _active_send_task_id = runtime.active_task_id if runtime is not None else None


def _cache_touch(session_id: str, agent: "LensAgent") -> None:
    """Record/refresh `session_id` as the most recent. Evicts the oldest
    entry (and shuts it down) when the cache exceeds _HYDRATION_CACHE_MAX."""
    if session_id in _hydration_cache:
        # Move to end (most recent). dict preserves insertion order.
        del _hydration_cache[session_id]
    _hydration_cache[session_id] = agent
    _runtime_for(session_id).agent = agent
    while len(_hydration_cache) > _HYDRATION_CACHE_MAX:
        oldest_id, oldest_agent = next(iter(_hydration_cache.items()))
        oldest_runtime = _runtime_registry.get(oldest_id)
        if oldest_runtime is not None and oldest_runtime.is_running:
            # Do not evict a background turn. Move it to the end and try the
            # next least-recent entry.
            del _hydration_cache[oldest_id]
            _hydration_cache[oldest_id] = oldest_agent
            if all(
                _runtime_registry.get(sid) is not None
                and _runtime_registry[sid].is_running
                for sid in _hydration_cache
            ):
                break
            continue
        del _hydration_cache[oldest_id]
        if oldest_runtime is not None and oldest_runtime.agent is oldest_agent:
            oldest_runtime.agent = None
        # Best-effort shutdown — don't await here since we're outside an
        # async context. Shell scaffolds with live subprocesses get a
        # GC-driven cleanup, which is OK for an LRU eviction.
        try:
            import asyncio as _asyncio
            loop = _asyncio.get_event_loop()
            if loop.is_running():
                _asyncio.create_task(oldest_agent.shutdown())
            else:
                loop.run_until_complete(oldest_agent.shutdown())
        except Exception:
            logger.exception("[hydration-cache] failed to shutdown evicted %s", oldest_id)


def _cache_evict(session_id: str) -> None:
    """Drop a session from the cache. Called when the session's underlying
    config changes (scaffold reconfig, instructions edit) so the next
    load_session rebuilds with the fresh state."""
    agent = _hydration_cache.pop(session_id, None)
    runtime = _runtime_registry.get(session_id)
    if runtime is not None and runtime.agent is agent:
        runtime.agent = None
    if agent is not None:
        try:
            import asyncio as _asyncio
            loop = _asyncio.get_event_loop()
            if loop.is_running():
                _asyncio.create_task(agent.shutdown())
            else:
                loop.run_until_complete(agent.shutdown())
        except Exception:
            logger.exception("[hydration-cache] failed to shutdown evicted %s", session_id)


def _cache_evict_by_profile(profile_id: str, *, except_session: str | None = None) -> None:
    """Evict every cached agent whose session is stamped with `profile_id`.
    Reads each session's meta.json to find the stamp. Optionally skips
    `except_session` (used by callers that just rebuilt that session's
    agent themselves and don't want their fresh agent thrown out)."""
    for sid in list(_hydration_cache.keys()):
        if sid == except_session:
            continue
        meta = _read_session_meta(SESSIONS_ROOT / sid)
        if not meta:
            continue
        if meta.get("profile_id") == profile_id:
            _cache_evict(sid)


# --- Wire shapes ------------------------------------------------------------

class InitArgs(BaseModel):
    provider: str
    scaffolds: list[str] = []   # scaffold ids from list_scaffolds()
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None
    session_id: str | None = None


class InvokeScaffoldArgs(BaseModel):
    scaffold_type: str
    operation: str
    params: dict[str, Any] = {}
    session_id: str | None = None


class InvokeScaffoldResult(BaseModel):
    ok: bool
    result: Any = None
    snapshot: dict[str, Any]


class SendArgs(BaseModel):
    content: str
    # When None, falls back to the session's per-profile default
    # (set by apply_profile) and finally to "call". The frontend can
    # set this explicitly to override per-message.
    mode: str | None = None
    session_id: str | None = None
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None
    render_user_message: bool = True
    replay_of_turn_id: str | None = None


class ContinueSessionArgs(BaseModel):
    session_id: str
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class Message(BaseModel):
    id: str
    role: str
    content: str
    timestamp: int


class SendResult(BaseModel):
    message: Message
    snapshot: dict[str, Any]


class SendStartResult(BaseModel):
    """Returned by send_message to acknowledge the turn was kicked off.
    The actual reply is delivered later via a `turn_complete` event
    keyed by `task_id`. Lets the IPC dispatcher return immediately
    instead of blocking the whole UI for the duration of the LLM call."""
    task_id: str


class StopSendResult(BaseModel):
    stopped: bool
    task_id: str | None = None


class StopSendArgs(BaseModel):
    session_id: str | None = None


class SetStepSimulatorModeArgs(BaseModel):
    session_id: str | None = None
    enabled: bool = False


class ResolveStepSimulatorChoiceArgs(BaseModel):
    trigger_id: str
    choice: str


class InjectMessageArgs(BaseModel):
    """Mid-turn user injection. Routes through the YIELD hook + the
    Context injection queue — see
    internal/plans/tool-loop-yield-and-injection.md for the model.

    `priority`:
      - "now"   — drain at the next between-hops yield (mid-loop steer)
      - "later" — drain at end-of-turn (queued for the next turn)
    """
    text: str
    priority: str = "later"
    session_id: str | None = None


class InjectMessageResult(BaseModel):
    queued: bool
    in_flight: bool
    priority: str


class InitResult(BaseModel):
    agent_id: str
    provider: str
    scaffolds: list[str]
    snapshot: dict[str, Any]
    session_id: str | None = None
    active_task_id: str | None = None
    running: bool = False
    profile_id: str | None = None
    profile_bundle: dict[str, Any] | None = None


class UsageBucket(BaseModel):
    """One subscription rate-limit window."""
    label: str
    utilization_pct: float | None = None
    resets_at: str | None = None


class UsageExtra(BaseModel):
    """Extra-usage credit balance on top of subscription buckets."""
    is_enabled: bool = False
    monthly_limit: float | None = None
    used_credits: float | None = None
    utilization_pct: float | None = None
    currency: str | None = None


class UsageResult(BaseModel):
    """Subscription utilization snapshot for the active OAuth provider.
    ``available=False`` when the user isn't on a known OAuth path or
    the upstream call failed — the UI hides the pill in that case."""
    available: bool = False
    provider: str | None = None         # "anthropic-oauth" / "codex-oauth" / "gemini-oauth"
    plan: str | None = None             # "Pro", "Max", "Plus" — provider-specific
    buckets: list[UsageBucket] = []
    extra: UsageExtra | None = None
    fetched_at: str | None = None       # ISO timestamp
    error: str | None = None


class ScaffoldInfo(BaseModel):
    id: str         # "shell" | "internal_notes" | "file_manager"
    label: str      # display name for the dropdown
    description: str


class ScaffoldListResult(BaseModel):
    scaffolds: list[ScaffoldInfo]


class ProviderModel(BaseModel):
    id: str       # "openai:gpt-4o"
    label: str    # "GPT 4O"
    model: str    # "gpt-4o"


class ProviderGroup(BaseModel):
    provider: str         # "openai"
    available: bool       # API key present?
    models: list[ProviderModel]


class ProviderListResult(BaseModel):
    groups: list[ProviderGroup]


class SessionMeta(BaseModel):
    id: str
    title: str
    provider: str
    scaffolds: list[str]
    created_at: int
    updated_at: int
    current_cycle: int | None = None
    parent_id: str | None = None
    branch_id: str | None = None
    parent_branch_id: str | None = None
    branch_kind: str | None = None
    auxiliary_kind: str | None = None
    target_branch_id: str | None = None
    fork_ref: dict[str, Any] | None = None
    auxiliary_events: list[dict[str, Any]] = []
    project_id: str | None = None
    is_current: bool = False
    is_running: bool = False
    active_task_id: str | None = None
    hydration_state: str | None = None
    archived_at: int | None = None
    provider_request_count: int = 0
    provider_request_counts_by_turn: dict[str, int] = {}
    outbound_ai_request_count: int = 0
    outbound_ai_request_counts_by_turn: dict[str, int] = {}
    awaiting_assistant: bool = False
    terminal_chat_kind: str | None = None
    terminal_chat_role: str | None = None
    terminal_tool_status: str | None = None
    profile_id: str | None = None
    profile_name: str | None = None
    chat_head: dict[str, Any] | None = None


class SessionListResult(BaseModel):
    sessions: list[SessionMeta]
    current_session_id: str | None = None


class SessionDetailsResult(BaseModel):
    session_id: str | None = None
    directory: str | None = None
    exists: bool = False
    meta: dict[str, Any] | None = None
    raw_request_count: int | None = None
    raw_requests_path: str | None = None


class SessionDetailsArgs(BaseModel):
    session_id: str | None = None


class ArchiveSessionArgs(BaseModel):
    session_id: str
    archived: bool = True


class ProjectMeta(BaseModel):
    id: str
    name: str
    created_at: int
    updated_at: int
    session_count: int = 0


class ProjectListResult(BaseModel):
    projects: list[ProjectMeta]


class CreateProjectArgs(BaseModel):
    name: str


class SaveSessionArgs(BaseModel):
    title: str | None = None
    session_id: str | None = None


class SaveSessionResult(BaseModel):
    session_id: str
    meta: SessionMeta


class ExportConversationArgs(BaseModel):
    content: str
    filename: str | None = None


class ExportConversationResult(BaseModel):
    path: str


class ReadWorkspaceFileArgs(BaseModel):
    path: str
    cwd: str | None = None
    max_bytes: int | None = None


class WorkspaceFileReadResult(BaseModel):
    path: str
    contents: str
    lines: int
    tokens: int
    size_bytes: int
    truncated: bool = False
    binary: bool = False


class FileManagerTreeArgs(BaseModel):
    session_id: str | None = None


class FileManagerTreeResult(BaseModel):
    tree: dict[str, Any] | None = None
    active_directory: str | None = None
    working_dir: str | None = None


class OpenExternalEditorArgs(BaseModel):
    path: str
    cwd: str | None = None
    command: str | None = None


class OpenExternalEditorResult(BaseModel):
    ok: bool
    target: str
    command: list[str]


class CachedScaffoldsArgs(BaseModel):
    session_id: str


class SetCachedScaffoldsArgs(BaseModel):
    session_id: str
    scaffolds: list[dict[str, Any]]


class CachedScaffoldsResult(BaseModel):
    scaffolds: list[dict[str, Any]] | None = None


class AppendSessionEventArgs(BaseModel):
    session_id: str
    kind: str
    payload: dict[str, Any] = {}
    event_id: str | None = None
    turn_id: str | None = None
    cycle_id: str | None = None
    timestamp_ms: int | None = None


class ListSessionEventsArgs(BaseModel):
    session_id: str
    after_seq: int = 0
    limit: int = 500


class ListSessionToolTimelineEventsArgs(BaseModel):
    session_id: str
    after_seq: int = 0
    limit: int = 500


class SessionEventsResult(BaseModel):
    events: list[dict[str, Any]]


class UpsertSessionUiStateArgs(BaseModel):
    session_id: str
    active_surface: str | None = None
    maximized_surface: str | None = None
    layout: dict[str, Any] = {}
    counters: dict[str, Any] = {}
    selection: dict[str, Any] = {}
    payload: dict[str, Any] = {}


class UpsertSurfaceStateArgs(BaseModel):
    session_id: str
    surface: str
    state: dict[str, Any] = {}
    viewport: dict[str, Any] = {}


class UiRowWindowArgs(BaseModel):
    surface: str
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    stick_to_end: bool = False
    before: int = 80
    after: int = 80


class UpsertUiRowArgs(BaseModel):
    session_id: str
    surface: str
    row_id: str
    seq: int
    kind: str
    payload: dict[str, Any] = {}
    event_start_id: int | None = None
    event_end_id: int | None = None


class ReplaceUiRowsArgs(BaseModel):
    session_id: str
    surface: str
    rows: list[UpsertUiRowArgs] = []


class GetSessionUiHydrationArgs(BaseModel):
    session_id: str
    windows: list[UiRowWindowArgs] = []


class SessionUiHydrationResult(BaseModel):
    state: dict[str, Any] | None = None
    surfaces: dict[str, dict[str, Any]]
    rows: dict[str, list[dict[str, Any]]]


class CachedChatRowsArgs(BaseModel):
    session_id: str
    surface: str = "chat"
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    stick_to_end: bool = True
    before: int = 200
    after: int = 0


class CachedChatRowsResult(BaseModel):
    rows: list[dict[str, Any]]


class LoadSessionArgs(BaseModel):
    session_id: str
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class NavigationArgs(BaseModel):
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class SessionScopedArgs(BaseModel):
    session_id: str | None = None


class ContextExplorerSnapshotArgs(BaseModel):
    session_id: str | None = None
    selector: int | str = "current"


class RewindSnapshotsArgs(BaseModel):
    session_id: str | None = None


class ResolveRewindTargetArgs(BaseModel):
    session_id: str | None = None
    message_id: str
    mode: str = "before"


class RewindSnapshotMeta(BaseModel):
    index: int
    id: str
    message_cycle: int
    trigger: str
    turn_id: str
    timestamp: str | None = None
    provider_name: str | None = None


class RewindSnapshotsResult(BaseModel):
    snapshots: list[RewindSnapshotMeta]


class ResolveRewindTargetResult(BaseModel):
    target: int | str | None = None
    target_index: int | None = None
    mode: str
    message_id: str
    first_snapshot_id: str | None = None
    first_snapshot_index: int | None = None
    first_snapshot_message_cycle: int | None = None
    message_is_latest_in_first_snapshot: bool = False
    message_turn_ids: list[str] = []
    snapshot_count: int = 0
    reason: str | None = None


class RewindSessionArgs(BaseModel):
    session_id: str | None = None
    target: int | str
    fork_session_id: str | None = None
    context_only: bool | str = True
    freeze_components: str | list[str] | None = None
    materialize_components: str | list[str] | None = None
    reason: str | None = None


class RewindSessionResult(BaseModel):
    record: dict[str, Any]
    snapshot: dict[str, Any]
    session_id: str
    parent_session_id: str | None = None
    fork_session_id: str


class ReserveBranchSessionArgs(BaseModel):
    branch_session_id: str
    parent_session_id: str | None = None
    title: str | None = None
    provider: str | None = None
    scaffolds: list[str] = []
    branch_kind: str | None = None
    auxiliary_kind: str | None = None
    target_branch_id: str | None = None
    fork_ref: dict[str, Any] | None = None


class RenameSessionArgs(BaseModel):
    session_id: str
    title: str


class GenerateSessionTitleArgs(BaseModel):
    session_id: str


class SetSessionProjectArgs(BaseModel):
    session_id: str
    project_id: str | None = None
    project_name: str | None = None


class DeleteSessionArgs(BaseModel):
    session_id: str


# --- Profile shapes ---------------------------------------------------------
#
# A profile is a reusable bundle of agent boot config: name, provider,
# system instructions, scaffold ids + per-scaffold configs, and any
# agent params. Apply = parameterized new_session — fresh agent built
# from the bundle, conversation starts clean. Profiles persist in
# $XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

class ProfileMeta(BaseModel):
    id: str
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    scaffolds: list[str]
    created_at: int
    updated_at: int


class ProfileListResult(BaseModel):
    profiles: list[ProfileMeta]


class ProfileBundle(BaseModel):
    """Full profile contents — what gets serialized to disk and applied.

    On disk: each profile is a directory `profiles/<id>/` containing
    `profile.json` (everything except `instructions`) and `instructions.md`
    (the long-form markdown system prompt). The two-file split mirrors how
    the data is shaped — small structured config vs. prose. Wire-shape over
    IPC keeps both halves combined in one ProfileBundle for simplicity.
    """
    id: str
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    # Default send mode for sessions booted from this profile. UI-facing
    # values are "call" | "stream"; legacy "acall" / "astream" are accepted
    # and normalized before dispatch.
    call_mode: str = "call"
    # Agent-level mutable settings — keyed by LensAgent.SETTINGS_FIELDS
    # name (max_tool_hops, tool_retention, etc). Empty dict = use the
    # LensAgent built-in defaults. Persisted into the profile so the
    # full agent config travels with it.
    agent_settings: dict[str, Any] = {}
    # True for the auto-bootstrapped default profile. Frontend treats it
    # as undeletable / unrenameable so the system always has a profile.
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveProfileResult(BaseModel):
    profile_id: str
    bundle: ProfileBundle


class SaveProfileArgs(BaseModel):
    """Persist the running agent's current config as a named profile.
    Reuses an existing profile_id (overwrite) or mints a new one."""
    name: str
    profile_id: str | None = None


class SaveProfileBundleArgs(BaseModel):
    """Persist a profile from a complete bundle — used by the editor
    modal to save without touching the running agent. id may be omitted
    on create (mints one) or supplied to overwrite an existing profile.
    """
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    call_mode: str = "call"
    agent_settings: dict[str, Any] = {}
    profile_id: str | None = None
    session_id: str | None = None


class GetProfileArgs(BaseModel):
    profile_id: str


class ApplyProfileArgs(BaseModel):
    profile_id: str
    session_id: str | None = None


def _body_has_field(body: BaseModel, field_name: str) -> bool:
    fields = getattr(body, "model_fields_set", None)
    if fields is None:
        fields = getattr(body, "__fields_set__", set())
    return field_name in fields


class RenameProfileArgs(BaseModel):
    profile_id: str
    name: str


class DeleteProfileArgs(BaseModel):
    profile_id: str


class OverseerProfileMeta(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class OverseerProfileListResult(BaseModel):
    profiles: list[OverseerProfileMeta]


class OverseerProfileBundle(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class SaveOverseerProfileBundleArgs(BaseModel):
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    first_wake: int | None = None
    cadence: int | None = None
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int | None = None
    overseer_cadence: int | None = None
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    profile_id: str | None = None


class GetOverseerProfileArgs(BaseModel):
    profile_id: str


class ApplyOverseerProfileArgs(BaseModel):
    profile_id: str


# --- Scaffold settings shapes ----------------------------------------------
#
# Settings panel = per-scaffold params introspected from each scaffold's
# __init__. Each field gets a type kind so the UI can render the right
# input (number / checkbox / text / select / json textarea).

class ScaffoldField(BaseModel):
    name: str
    kind: str       # "int" | "float" | "bool" | "str" | "select" | "json"
    default: Any = None
    description: str = ""
    optional: bool = False
    # Populated only when kind == "select" (Literal types).
    choices: list[str] | None = None


class ScaffoldSchema(BaseModel):
    scaffold_id: str            # "shell" | "file_manager" | …
    label: str                  # display name
    description: str
    fields: list[ScaffoldField]
    # @operation method names exposed by this scaffold. Lets the UI
    # render disabled_operations as a checkbox picker instead of a JSON
    # textarea (typing operation names is error-prone).
    operations: list[str] = []
    # Field names hoisted out of `fields` and into the global "Agent"
    # section in the UI. Hidden from per-scaffold rendering, but still
    # applied per-scaffold on save.
    agent_section_fields: list[str] = []


class ScaffoldSchemasResult(BaseModel):
    scaffolds: list[ScaffoldSchema]


class ScaffoldConfigsResult(BaseModel):
    # Map scaffold_id → user-set kwargs dict. Empty dict for scaffolds
    # never explicitly configured (they boot with defaults).
    configs: dict[str, dict[str, Any]]


class UpdateScaffoldConfigsArgs(BaseModel):
    # Replace the entire per-scaffold config map atomically. Apply
    # rebuilds the agent and reloads the current session's history so
    # conversation continuity is preserved.
    configs: dict[str, dict[str, Any]]


class ScaffoldProfileMeta(BaseModel):
    id: str
    name: str
    scaffolds: list[str]
    instruction_profile_name: str | None = None
    created_at: int
    updated_at: int
    builtin: bool = False


class ScaffoldProfileListResult(BaseModel):
    profiles: list[ScaffoldProfileMeta]


class ScaffoldProfileBundle(BaseModel):
    id: str
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveScaffoldProfileResult(BaseModel):
    profile_id: str
    bundle: ScaffoldProfileBundle


class SaveScaffoldProfileBundleArgs(BaseModel):
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    profile_id: str | None = None


class GetScaffoldProfileArgs(BaseModel):
    profile_id: str


class ApplyScaffoldProfileArgs(BaseModel):
    profile_id: str


class InstructionsResult(BaseModel):
    content: str
    path: str           # absolute path to the .md file backing this


class UpdateInstructionsArgs(BaseModel):
    content: str


# --- Scaffold registry ------------------------------------------------------
#
# Maps a UI-facing scaffold id to a zero-arg factory that builds an instance.
# Add new scaffolds by importing them lazily inside the factory (keeps the
# import cost off the hot path when the user doesn't pick that scaffold).

# Per-session scaffold persistence. Each scaffold gets a session-scoped
# FilesystemBackend so its state survives Lens restarts independently of
# the snapshot-stack restoration path (which has historically been
# flaky for some scaffolds — internal_notes losing notes across restart
# was the trigger). Backed by the framework's PersistenceBackend interface
# baked into BaseContextScaffold.

def _scaffold_persistence_root() -> Path:
    """<LENS_DATA_HOME>/scaffolds/<session_id>/<scaffold_type>.json"""
    return LENS_DATA_HOME / "scaffolds"


def _read_persisted_scaffold_state(session_id: str, scaffold_type: str) -> dict[str, Any] | None:
    path = _scaffold_persistence_root() / session_id / f"{scaffold_type}.json"
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text())
    except Exception:
        logger.exception("[scaffold-persistence] failed to read %s", path)
        return None
    if not isinstance(raw, dict):
        return None
    state = raw.get("state")
    if isinstance(state, dict):
        return state
    return raw


def _file_manager_state_from_cold_storage(session_id: str) -> dict[str, Any]:
    """Best-effort file-manager state without requiring a live agent.

    Explorer should be able to show a file tree while a session is still
    lazily hydrating. Prefer the Egregore scaffold persistence file, then
    Lens's panel cache, then the session cwd, and finally the default cwd.
    """
    state = _read_persisted_scaffold_state(session_id, "file_manager")
    if isinstance(state, dict) and state:
        return state

    cached_scaffolds = _read_cached_scaffolds_sql(session_id) or []
    for scaffold in cached_scaffolds:
        if not isinstance(scaffold, dict) or scaffold.get("type") != "file_manager":
            continue
        cached_state = scaffold.get("state")
        if isinstance(cached_state, dict) and cached_state:
            return cached_state

    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    state_store = meta.get("state_store") if isinstance(meta, dict) else None
    cwd = state_store.get("cwd") if isinstance(state_store, dict) else None
    if not cwd:
        cwd = DEFAULT_STARTING_CWD or os.getcwd()
    return {"active_directory": str(cwd)}


def _make_scaffold_backend(session_id: str | None) -> Any:
    """Construct a session-scoped FilesystemBackend, or None when no
    session is bound (no place to anchor storage). Returning None makes
    the scaffold operate without persistence — same as before this work."""
    if not session_id:
        return None
    try:
        from egregore.persistence.backends.local import LocalStorage
        base_dir = _scaffold_persistence_root() / session_id
        base_dir.mkdir(parents=True, exist_ok=True)
        return LocalStorage(base_dir=base_dir)
    except Exception:
        logger.exception("[scaffold-persistence] backend construction failed")
        return None


def _make_shell(persistence_backend=None, persistence_key=None):
    """Build a Shell scaffold mounted with TauriShellBackend.

    Falls back to SubprocessBackend if the Tauri extension can't be
    imported — happens when this Python package is loaded outside the
    running Lens desktop app (e.g. from a standalone repl or a test).

    persistence_backend / persistence_key (optional): when supplied
    the scaffold auto-saves state on each change and auto-loads at
    construction. Lens passes a session-scoped FilesystemBackend.
    """
    from egregore.core.context_scaffolds.builtins.shell_scaffold import Shell
    pkw = {"persistence_backend": persistence_backend, "persistence_key": persistence_key}
    try:
        from .tauri_shell_backend import TauriShellBackend
        backend = TauriShellBackend()
        logger.info("[shell] mounted with TauriShellBackend (Rust-side fork)")
        return Shell(backend=backend, **pkw)
    except Exception:
        logger.exception("[shell] TauriShellBackend init failed; falling back to SubprocessBackend")
        return Shell(**pkw)

def _make_internal_notes(persistence_backend=None, persistence_key=None):
    from egregore.core.context_scaffolds import InternalNotesScaffold
    return InternalNotesScaffold(
        persistence_backend=persistence_backend,
        persistence_key=persistence_key,
    )

def _make_file_manager(persistence_backend=None, persistence_key=None, **kwargs):
    from egregore.core.context_scaffolds.builtins.file_manager import FileManagerScaffold
    return FileManagerScaffold(
        persistence_backend=persistence_backend,
        persistence_key=persistence_key,
        **kwargs,
    )

def _make_task_list(persistence_backend=None, persistence_key=None):
    from egregore.core.context_scaffolds.builtins import TaskList
    return TaskList(
        persistence_backend=persistence_backend,
        persistence_key=persistence_key,
    )


_SCAFFOLD_REGISTRY: dict[str, dict[str, Any]] = {
    "shell": {
        "label": "Shell",
        "description": "Persistent shell session — cwd, command history, output viewport.",
        "factory": _make_shell,
    },
    "internal_notes": {
        "label": "Internal Notes",
        "description": "Working memory the model writes to and reads back each turn.",
        "factory": _make_internal_notes,
    },
    "file_manager": {
        "label": "File Manager",
        "description": "Track files in scope, edit/diff, optional linter plugins.",
        "factory": _make_file_manager,
        # Lens-side defaults — override the substrate's tight defaults
        # for desktop usage. User configs (Settings → Files) win.
        "defaults": {"max_file_tokens": 50000},
    },
    "task_list": {
        "label": "Task List",
        "description": "Claude Code–style task tracker. Statuses pending → in_progress → completed; gives the model positional awareness across multi-step work.",
        "factory": _make_task_list,
    },
}


def _instantiate_scaffolds(
    ids: list[str],
    configs: dict[str, dict[str, Any]] | None = None,
    session_id: str | None = None,
) -> list[Any]:
    """Build scaffold instances. `configs[id]` (if present) is passed as
    kwargs to that scaffold's class. Unknown kwargs are filtered against
    the introspected schema so a stale saved config can't break boot.

    `session_id` (optional): when supplied, every scaffold gets a
    session-scoped FilesystemBackend and persistence_key=<scaffold_type>.
    The framework's BaseContextScaffold then auto-saves on each state
    change and auto-loads at construction. This is what makes scaffold
    state (notes, file_manager open files, shell history, tasks) survive
    Lens restarts independently of the snapshot-stack restoration path.
    """
    configs = configs or {}
    started_at = time.perf_counter()
    backend = _make_scaffold_backend(session_id)
    logger.info(
        "[scaffold-persistence] _instantiate_scaffolds: session_id=%s backend=%s ids=%s",
        session_id, type(backend).__name__ if backend else None, ids,
    )

    out = []
    for sid in ids:
        scaffold_started_at = time.perf_counter()
        entry = _SCAFFOLD_REGISTRY.get(sid)
        if entry is None:
            logger.warning("Unknown scaffold id %r — skipping", sid)
            continue
        # Resolve the class eagerly. _scaffold_class caches it on the
        # registry entry. Without this, profile-supplied configs were
        # silently dropped on first instantiation in any session where
        # get_scaffold_schemas hadn't run (e.g. user clicks profile +
        # types without opening Settings) — the code fell to the
        # factory path which only forwards persistence kwargs.
        cls = entry.get("class") or _scaffold_class(sid)
        cfg = configs.get(sid, {}) or {}
        # Lens-side defaults from the registry. Layered: registry defaults
        # are baseline; the user's profile config overrides individual fields.
        # Filtered through the introspected schema below so stale field
        # names (from a renamed param, etc.) don't break boot.
        registry_defaults = entry.get("defaults") or {}
        pkw: dict[str, Any] = {}
        if backend is not None:
            pkw["persistence_backend"] = backend
            pkw["persistence_key"] = sid
        merged_cfg: dict[str, Any] = {**registry_defaults, **cfg}
        # Run the per-scaffold composer (if any) BEFORE the schema-based
        # filter — composers fold synthetic UI-only fields (e.g.
        # `security_custom_rules`) into real __init__ kwargs (e.g.
        # `security`). After composition, synthetic keys are gone so the
        # filter doesn't drop them as "unknown".
        composer = _FIELD_COMPOSERS.get(sid)
        if composer is not None:
            try:
                composer(merged_cfg)
            except Exception:
                logger.exception("Field composer failed for %r — using raw config", sid)
        try:
            if cls is not None and merged_cfg:
                schema = _scaffold_schema(sid, cls, entry)
                # Build the allowed set from the introspected __init__
                # signature directly, NOT from schema.fields (which
                # includes synthetic UI-only fields the constructor
                # doesn't accept). The composer above already folded
                # synthetic values into real kwargs.
                import inspect as _inspect
                try:
                    real_params = set(_inspect.signature(cls.__init__).parameters.keys()) - {"self"}
                except Exception:
                    real_params = {f.name for f in schema.fields}
                kwargs = {k: v for k, v in merged_cfg.items() if k in real_params}
                kwargs.update(pkw)
                logger.info(
                    "[scaffold-persistence] %s: cls(**kwargs) path, persistence=%s, key=%s, kwargs=%s",
                    sid,
                    type(kwargs.get("persistence_backend")).__name__ if kwargs.get("persistence_backend") else None,
                    kwargs.get("persistence_key"),
                    [k for k in kwargs if k != "persistence_backend"],
                )
                out.append(cls(**kwargs))
            else:
                # No config layer to apply — straight factory call.
                logger.info(
                    "[scaffold-persistence] %s: factory path, persistence=%s, key=%s",
                    sid,
                    type(pkw.get("persistence_backend")).__name__ if pkw.get("persistence_backend") else None,
                    pkw.get("persistence_key"),
                )
                out.append(entry["factory"](**pkw))
        except Exception:
            logger.exception("Failed to instantiate scaffold %r — falling back to defaults", sid)
            try:
                out.append(entry["factory"](**pkw))
            except Exception:
                logger.exception("Default factory also failed for %r — skipping", sid)
        finally:
            logger.info(
                "[boot-timing] scaffold %s instantiated in %dms",
                sid,
                int((time.perf_counter() - scaffold_started_at) * 1000),
            )
    logger.info(
        "[boot-timing] instantiated %d/%d scaffolds in %dms",
        len(out),
        len(ids),
        int((time.perf_counter() - started_at) * 1000),
    )
    return out


def _scaffold_class(sid: str) -> type | None:
    """Resolve a scaffold id to its class. Imports lazily to keep cold-
    start cost off scaffolds the user hasn't picked. Cached on the
    registry entry after first resolution.

    This must not instantiate the scaffold. Boot previously used a
    throwaway instance to discover the class, which doubled scaffold
    construction and made Shell try to mount its backend before we were
    actually building the runtime.
    """
    entry = _SCAFFOLD_REGISTRY.get(sid)
    if entry is None:
        return None
    cls = entry.get("class")
    if cls is not None:
        return cls
    try:
        if sid == "shell":
            from egregore.core.context_scaffolds.builtins.shell_scaffold import Shell
            cls = Shell
        elif sid == "internal_notes":
            from egregore.core.context_scaffolds import InternalNotesScaffold
            cls = InternalNotesScaffold
        elif sid == "file_manager":
            from egregore.core.context_scaffolds.builtins.file_manager import FileManagerScaffold
            cls = FileManagerScaffold
        elif sid == "task_list":
            from egregore.core.context_scaffolds.builtins import TaskList
            cls = TaskList
        else:
            return None
        entry["class"] = cls
        return cls
    except Exception:
        logger.exception("Failed to resolve class for scaffold %r", sid)
        return None


# Params to omit from the user-facing schema even though they're in
# __init__. Either too internal to expose, structurally incompatible
# with form input (callable / instance types), or aliased elsewhere.
_HIDDEN_SCAFFOLD_PARAMS: set[str] = {
    "backend",            # Shell — instance of ShellBackend, not JSON-able
    "scaffold_op_fmt",    # Niche advanced; can re-add later
    "operation_config",   # Per-operation TTL/retention overrides — too granular for form UI
    "position",           # Deprecated alias for mount_point — keep accepting it
                          # at the Python layer, but don't surface a duplicate
                          # dropdown in the UI.
    "linters",            # FileManager — tool-config rather than scaffold-config.
                          # Will move to a dedicated tools surface later; until
                          # then keep it out of the form (Union[str, Dict]
                          # would render as JSON anyway, which isn't useful).
    "plugins",            # Same as linters — non-linter plugin slot, parked.
}

# Per-scaffold per-field schema overrides. Layered ON TOP of the type-
# annotation-driven introspection in `_scaffold_schema`. Use this when a
# scaffold's __init__ signature is too lax for a clean form input — e.g.
# `Shell(security: Union[str, Dict])` introspects as `kind="json"` (free-
# text JSON), but the common path is just picking one of 5 named levels.
# Override turns it into a dropdown; the dict-customization side moves
# to a synthetic field (see _SYNTHETIC_FIELDS).
_FIELD_OVERRIDES: dict[str, dict[str, dict[str, Any]]] = {
    "shell": {
        "security": {
            "kind": "select",
            "choices": ["disabled", "permissive", "secure", "strict", "paranoid"],
            "default": "secure",
            "optional": False,
        },
    },
}

# Synthetic per-scaffold form fields that don't exist in __init__ but get
# composed into a real kwarg by the matching `_FIELD_COMPOSERS` entry at
# instantiation time. Lets us split a Union[str, Dict] kwarg into two
# UI-friendly inputs (a level dropdown + a custom-rules JSON editor) and
# stitch them back together before calling the constructor.
_SYNTHETIC_FIELDS: dict[str, list[dict[str, Any]]] = {
    "shell": [
        {
            "name": "security_custom_rules",
            "kind": "json",
            "default": None,
            "description": (
                "Optional dict of overrides on top of the security level. "
                'Example: {"allow": ["docker"], "block": ["rm"], '
                '"prompt": ["git push"], "rules": ["^curl http://.*"]}. '
                "Lens merges this with the security level into a dict."
            ),
            "optional": True,
            "choices": None,
        },
    ],
}

# Compose-on-instantiate hooks. Called with the merged config dict for
# the scaffold; mutates in place to fold synthetic fields into real ones,
# then drops the synthetic keys so they don't get filtered out as
# "unknown kwargs" downstream.
def _compose_shell_kwargs(cfg: dict[str, Any]) -> None:
    """Fold `security_custom_rules` into the `security` kwarg.

    `security` is the dropdown choice (string). If `security_custom_rules`
    is a non-empty dict, build {level: <choice>, **rules} and pass that
    as the `security` kwarg. Otherwise leave `security` as the bare string.
    """
    rules = cfg.pop("security_custom_rules", None)
    if isinstance(rules, dict) and rules:
        level = cfg.get("security") or "secure"
        if not isinstance(level, str):
            return  # security is already a dict — caller knows what they're doing
        cfg["security"] = {"level": level, **rules}


_FIELD_COMPOSERS: dict[str, Callable[[dict[str, Any]], None]] = {
    "shell": _compose_shell_kwargs,
}

# Params hoisted to a global "Agent" section in the Settings UI. Each is
# still applied per-scaffold (they're scaffold __init__ kwargs), but the
# UI shows one input that fans out to every mounted scaffold accepting it.
# Hiding them from per-scaffold sections avoids duplication.
AGENT_SECTION_PARAMS: set[str] = {
    "operation_ttl",
    "operation_retention",
}


def _classify_annotation(ann: Any) -> tuple[str, bool, list[str] | None]:
    """Map a typing annotation to (kind, optional, choices?) for the UI.

    kind ∈ {int, float, bool, str, select, json}. select is for Literal
    types; json is the catch-all for List/Dict/Union and other complex
    shapes the form can't render with a primitive input.
    """
    import typing as _t

    origin = _t.get_origin(ann)
    args = _t.get_args(ann)

    optional = False
    if origin is _t.Union:
        non_none = [a for a in args if a is not type(None)]
        if len(non_none) < len(args):
            optional = True
        if len(non_none) == 1:
            ann = non_none[0]
            origin = _t.get_origin(ann)
            args = _t.get_args(ann)
        else:
            return ("json", optional, None)

    if origin is _t.Literal:
        return ("select", optional, [str(a) for a in args])

    if ann is bool:
        return ("bool", optional, None)
    if ann is int:
        return ("int", optional, None)
    if ann is float:
        return ("float", optional, None)
    if ann is str:
        return ("str", optional, None)

    return ("json", optional, None)


def _scaffold_schema(sid: str, cls: type, entry: dict[str, Any]) -> ScaffoldSchema:
    """Introspect __init__ → ScaffoldSchema. Also gathers the scaffold's
    @operation names so the UI can render disabled_operations as a picker."""
    import inspect

    try:
        sig = inspect.signature(cls.__init__)
    except (TypeError, ValueError):
        return ScaffoldSchema(
            scaffold_id=sid,
            label=entry.get("label", sid),
            description=entry.get("description", ""),
            fields=[],
        )

    fields: list[ScaffoldField] = []
    agent_section: list[str] = []
    overrides_for_scaffold = _FIELD_OVERRIDES.get(sid, {})
    for name, param in sig.parameters.items():
        if name in ("self",) or param.kind in (
            inspect.Parameter.VAR_POSITIONAL,
            inspect.Parameter.VAR_KEYWORD,
        ):
            continue
        if name in _HIDDEN_SCAFFOLD_PARAMS:
            continue
        ann = param.annotation if param.annotation is not inspect.Parameter.empty else str
        kind, optional, choices = _classify_annotation(ann)
        default = (
            param.default
            if param.default is not inspect.Parameter.empty
            else None
        )
        # Per-field override: lets us turn an introspection-unfriendly
        # annotation (e.g. Union[str, Dict] → "json") into a clean
        # form input (dropdown). Override values win over introspection.
        ov = overrides_for_scaffold.get(name)
        if ov:
            kind = ov.get("kind", kind)
            choices = ov.get("choices", choices)
            optional = ov.get("optional", optional)
            if "default" in ov:
                default = ov["default"]
        fields.append(
            ScaffoldField(
                name=name,
                kind=kind,
                default=default,
                description="",  # docstrings not parsed for v1; could mine later
                optional=optional,
                choices=choices,
            )
        )
        if name in AGENT_SECTION_PARAMS:
            agent_section.append(name)

    # Synthetic fields — UI-only inputs not present in __init__ that get
    # composed into real kwargs at instantiation time. See _SYNTHETIC_FIELDS
    # for the registry, _FIELD_COMPOSERS for the stitching logic.
    for syn in _SYNTHETIC_FIELDS.get(sid, []):
        fields.append(ScaffoldField(**syn))

    # Pull @operation method names. Try the class first; fall back to a
    # throwaway instance if the operations only register at __init__ time.
    operations: list[str] = []
    try:
        from egregore.core.context_scaffolds.decorators import get_scaffold_operations
        ops = get_scaffold_operations(cls)
        if not ops:
            try:
                ops = get_scaffold_operations(entry["factory"]())
            except Exception:
                ops = {}
        operations = sorted(ops.keys())
    except Exception:
        logger.exception("Failed to enumerate operations for %r", sid)

    return ScaffoldSchema(
        scaffold_id=sid,
        label=entry.get("label", sid),
        description=entry.get("description", ""),
        fields=fields,
        operations=operations,
        agent_section_fields=agent_section,
    )


# --- Commands ---------------------------------------------------------------

commands: Commands = Commands()
_agent: LensAgent | None = None


_catalog_refreshed = False


# In-flight turn (if any). The send_message command spawns the actual
# work as an asyncio.Task and returns immediately; the dispatcher stays
# free to handle other commands. The frontend listens for `turn_complete`
# (keyed by task_id) to receive the final assistant message.
_active_send_task: asyncio.Task | None = None
_active_send_task_id: str | None = None


@commands.command()
async def list_scaffolds(app_handle: AppHandle) -> ScaffoldListResult:
    """Available scaffolds the user can mount on the agent."""
    install_frontend_log_handler(app_handle)
    return ScaffoldListResult(
        scaffolds=[
            ScaffoldInfo(id=sid, label=entry["label"], description=entry["description"])
            for sid, entry in _SCAFFOLD_REGISTRY.items()
        ]
    )


@commands.command()
async def list_providers(app_handle: AppHandle) -> ProviderListResult:
    """List models grouped by provider, sourced from egregore.data_manager.

    On first call, force-refreshes the LiteLLM catalog so newer models that
    weren't around when egregore-v2 was committed (gpt-5.x family, etc.)
    show up in the dropdown.
    """
    install_frontend_log_handler(app_handle)
    global _catalog_refreshed
    if not _catalog_refreshed:
        try:
            ok = await data_manager.refresh_catalog()
            logger.info("LiteLLM catalog refresh: %s", "ok" if ok else "failed")
        except Exception:
            logger.exception("LiteLLM catalog refresh raised")
        _catalog_refreshed = True

    groups = [
        ProviderGroup(
            provider=g["provider"],
            available=g["available"],
            models=[ProviderModel(**m) for m in g["models"]],
        )
        for g in _build_catalog()
    ]
    return ProviderListResult(groups=groups)


@commands.command()
async def init_agent(body: InitArgs, app_handle: AppHandle) -> InitResult:
    """Create an agent for the given provider + scaffolds.

    Idempotent when both `provider` and the set of `scaffolds` match the
    running agent. Any change tears down the old agent and builds a new one,
    which resets conversation history — the frontend clears its message list.
    """
    install_frontend_log_handler(app_handle)
    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    global _agent
    target_session_id = (
        body.session_id
        if body.navigation_epoch is not None or body.navigation_client_id is not None
        else body.session_id or _current_session_id
    )
    profile_id, profile_data = _profile_bundle_for_execution(target_session_id)
    requested_scaffolds = list(profile_data.get("scaffolds") or body.scaffolds or [])
    provider = profile_data.get("provider") or body.provider or ""
    if _session_profile_bundle(target_session_id) is not None:
        requested_scaffolds = list(profile_data.get("scaffolds") or requested_scaffolds)
        provider = profile_data.get("provider") or provider
    runtime = _runtime_for_optional(target_session_id)
    current_agent = runtime.agent if runtime is not None else _agent

    if (
        current_agent is not None
        and current_agent.provider == provider
        and set(current_agent.scaffold_types) == set(requested_scaffolds)
    ):
        agent_settings = profile_data.get("agent_settings") or {}
        if agent_settings:
            try:
                current_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings during init_agent reuse")
        if target_session_id is not None:
            if runtime is not None:
                runtime.profile_id = profile_id
            _bind_current_runtime(target_session_id)
        return InitResult(
            agent_id=current_agent.agent_id,
            provider=current_agent.provider,
            scaffolds=current_agent.scaffold_types,
            snapshot=current_agent.snapshot(include_file_tree=False),
            session_id=target_session_id,
            active_task_id=runtime.active_task_id if runtime is not None else None,
            running=_runtime_running(runtime),
            profile_id=profile_id,
            profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
        )

    if current_agent is not None:
        logger.info(
            "Rebuilding agent: provider %s → %s, scaffolds %s → %s",
            current_agent.provider, provider, current_agent.scaffold_types, requested_scaffolds,
        )
        await current_agent.shutdown()
        if runtime is not None:
            runtime.agent = None
        elif _agent is current_agent:
            _agent = None

    # Boot from the selected session's profile snapshot. `_active_profile_id`
    # is only the new-chat default and must not leak into existing sessions.
    cfgs = profile_data.get("scaffold_configs") or {}
    scaffold_instances = _instantiate_scaffolds(
        requested_scaffolds, configs=cfgs, session_id=target_session_id,
    )
    instructions = _compose_agent_instructions(profile_data)
    logger.info(
        "Booting LensAgent (provider=%s, scaffolds=%s, profile=%s, session=%s)",
        provider, requested_scaffolds, profile_id, target_session_id,
    )
    manifest = ensure_manifest(
        SESSIONS_ROOT,
        target_session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(SESSIONS_ROOT / target_session_id / "scaffolds")
        if target_session_id
        else None,
    ) if target_session_id is not None else None
    # Egregore still derives storage from its `agent_id` parameter. During
    # the rebuild, Lens keeps a separate manifest.agent_id for runtime
    # identity but passes history_id into Egregore so existing storage paths
    # remain stable.
    wrapper = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        agent_id=manifest.history_id if manifest is not None else None,
        auxiliaries=_profile_auxiliaries(profile_data),
    )
    _seed_default_cwd(wrapper)
    # Apply this session profile's agent_settings (max_tool_hops etc.).
    agent_settings = profile_data.get("agent_settings") or {}
    if agent_settings:
        try:
            wrapper.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to apply agent_settings during init_agent")
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        try:
            await wrapper.shutdown()
        except Exception:
            logger.exception("shutdown of stale initialized agent failed")
        raise RuntimeError(f"stale init_agent navigation ignored: {target_session_id}")
    if runtime is not None:
        runtime.agent = wrapper
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
        _cache_touch(runtime.session_id, wrapper)
        _write_session_profile_snapshot(runtime.session_id, profile_id, profile_data)
        _bind_current_runtime(runtime.session_id)
    else:
        _agent = wrapper
    return InitResult(
        agent_id=wrapper.agent_id,
        provider=wrapper.provider,
        scaffolds=wrapper.scaffold_types,
        snapshot=wrapper.snapshot(include_file_tree=False),
        session_id=target_session_id,
        active_task_id=runtime.active_task_id if runtime is not None else None,
        running=_runtime_running(runtime),
        profile_id=profile_id,
        profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
    )


def _seed_default_cwd(wrapper: LensAgent) -> None:
    """Plant DEFAULT_STARTING_CWD into the IPS *and* mirror it into
    each Shell scaffold's local state on a fresh agent. Without the
    mirror, Shell's __init__ already snapshotted os.getcwd() (the
    Lens process launch dir, e.g. src-tauri/) into
    state.current_directory before the agent reference was wired —
    seeding only the IPS leaves Shell + the StatusBar showing the
    wrong dir.

    Idempotent — won't overwrite a cwd that's already been set
    (e.g. by a freshly-restored session that's already pushed its
    own value through set_workspace_cwd)."""
    try:
        store = wrapper._agent.state.store
        if not store.get("cwd"):
            wrapper.set_workspace_cwd(DEFAULT_STARTING_CWD)
            logger.debug("[session] seeded default cwd: %s", DEFAULT_STARTING_CWD)
    except Exception:
        logger.exception("[session] failed to seed default cwd")


def _latest_replayable_user_turn(session_id: str) -> tuple[str, str] | None:
    """Return the newest user turn that has not produced an assistant message.

    This is intentionally derived from the durable UI event stream instead of
    chat rows. The Play button should continue the actual session lane, not
    whatever the current projection happens to display.
    """

    events = SESSION_EVENT_STORE.window(session_id, before=20000, after=0)
    if not events:
        return None

    turn_order: list[str] = []
    turns: dict[str, dict[str, Any]] = {}
    for event in events:
        turn_id = event.turn_id or event.event_id
        if turn_id not in turns:
            turns[turn_id] = {
                "user_content": None,
                "has_assistant": False,
            }
            turn_order.append(turn_id)
        record = turns[turn_id]
        if event.kind == "user_message":
            message = event.payload.get("message") if isinstance(event.payload, dict) else None
            if isinstance(message, dict):
                content = message.get("content")
                if isinstance(content, str) and content.strip():
                    record["user_content"] = content
        elif event.kind == "assistant_message":
            record["has_assistant"] = True

    for turn_id in reversed(turn_order):
        record = turns[turn_id]
        content = record.get("user_content")
        if isinstance(content, str) and content.strip() and not record.get("has_assistant"):
            return turn_id, content
    return None


@commands.command()
async def send_message(body: SendArgs, app_handle: AppHandle) -> SendStartResult:
    """User → assistant turn. Spawns the actual work as an asyncio.Task
    and returns immediately with a task_id so the IPC dispatcher isn't
    held captive for the LLM roundtrip. The final assistant message
    arrives later via a `turn_complete` event (status="ok" + message +
    snapshot). Cancellation produces status="stopped"; exceptions
    produce status="error" + error string.

    Streams tokens via 'token' events and tool lifecycle via
    'tool_event' events while the task runs.

    `[lens-io]` log lines surround the egregore call so the full trip
    is visible in one place — user input arriving, then egregore's
    `[WIRE]` / `[RAW]` dumps, then the assistant reply going back to
    the UI. Pair with EGREGORE_WIRE_FULL=1 for verbose wire bodies.
    """
    global _current_session_id, _active_send_task, _active_send_task_id

    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    # Frontend sends a navigation epoch with chat sends. In that path, an
    # explicit null session_id means "draft/new chat", not "whatever backend
    # runtime happened to be current after an old hydration finished".
    # MCP/legacy callers do not send an epoch, so they keep the historical
    # fallback to _current_session_id after init_agent.
    explicit_frontend_navigation = (
        body.navigation_epoch is not None or body.navigation_client_id is not None
    )
    turn_session_id = (
        body.session_id
        if explicit_frontend_navigation
        else body.session_id or _current_session_id
    )
    runtime = _runtime_for_optional(turn_session_id)
    if runtime is not None:
        agent = runtime.agent
    elif explicit_frontend_navigation and body.session_id is None:
        agent = None
    else:
        agent = _agent

    if agent is None:
        # A selected saved session is allowed to be cold in this process.
        # Sending into it should hydrate its durable lane, not force the
        # frontend down the fresh init_agent path that resets history.
        if turn_session_id and (SESSIONS_ROOT / turn_session_id / "meta.json").exists():
            logger.info("[session] send_message auto-hydrating cold session %s", turn_session_id)
            await load_session(
                LoadSessionArgs(
                    session_id=turn_session_id,
                    navigation_epoch=body.navigation_epoch,
                    navigation_client_id=body.navigation_client_id,
                ),
                app_handle,
            )
            runtime = _runtime_for_optional(turn_session_id)
            agent = runtime.agent if runtime is not None else _agent
        if agent is None:
            raise RuntimeError("agent not initialized — call init_agent first")

    turn_profile_id, turn_profile_data = _profile_bundle_for_execution(turn_session_id)
    if runtime is not None:
        runtime.profile_id = turn_profile_id

    # Reject overlapping sends. The frontend should keep the Send
    # button disabled while a turn is in flight; this is a defensive
    # guard so concurrent sends can't corrupt the agent's history.
    active_task = runtime.active_task if runtime is not None else _active_send_task
    if active_task is not None and not active_task.done():
        raise RuntimeError("a turn is already in flight — wait for it to finish or stop it")

    task_id = uuid.uuid4().hex
    turn_id = task_id

    # Capture the values we need inside the task closure now, while
    # we're still on the dispatcher — _agent / mode / etc. could
    # otherwise drift between dispatch and task start.
    content = body.content
    session_mode = _read_session_call_mode(turn_session_id)
    requested_mode = _normalise_call_mode(body.mode)
    if body.mode is not None and requested_mode is None:
        raise ValueError(f"unknown send mode: {body.mode!r}")
    mode = requested_mode or session_mode or "call"
    if session_mode and requested_mode and requested_mode != session_mode:
        logger.info(
            "[session] per-call mode=%s overrides saved session default=%s",
            requested_mode, session_mode,
        )

    dispatch_started_at = time.perf_counter()
    _content_preview = content if len(content) <= 200 else content[:200] + f"… ({len(content)} chars)"
    logger.info(
        "[lens-io] send_message IN: mode=%s session=%s task=%s content=%r",
        mode, turn_session_id, task_id[:8], _content_preview,
    )
    logger.info(
        "[lens-rt] dispatch_in task=%s session=%s mode=%s chars=%d",
        task_id[:8], turn_session_id, mode, len(content),
    )
    turn_runtime = runtime
    if turn_session_id is not None and body.render_user_message:
        _record_and_emit_ui_event(
            app_handle,
            user_message_event(
                turn_session_id,
                {
                    "id": uuid.uuid4().hex,
                    "role": "user",
                    "content": content,
                    "timestamp": int(time.time() * 1000),
                },
                turn_id=turn_id,
            ),
        )
    elif turn_session_id is not None and body.replay_of_turn_id:
        _record_and_emit_ui_event(
            app_handle,
            make_ui_event(
                session_id=turn_session_id,
                kind="turn_replay",
                turn_id=turn_id,
                payload={
                    "replay_of_turn_id": body.replay_of_turn_id,
                    "content_chars": len(content),
                },
            ),
        )

    async def _run_turn() -> None:
        nonlocal turn_runtime, turn_session_id
        global _current_session_id, _active_send_task, _active_send_task_id

        task_started_at = time.perf_counter()
        agent_send_started_at = task_started_at
        _tok_count = [0]
        _tok_bytes = [0]
        _tool_event_count = [0]
        _snapshot_count = [0]
        _first_token_logged = [False]
        _first_tool_logged = [False]
        _first_snapshot_logged = [False]
        runtime_released = False

        logger.info(
            "[lens-rt] task_started task=%s since_dispatch_ms=%d",
            task_id[:8],
            int((task_started_at - dispatch_started_at) * 1000),
        )

        def task_was_stopped() -> bool:
            if task_id in _stopped_task_ids:
                return True
            if turn_runtime is not None and task_id in turn_runtime.stopped_task_ids:
                return True
            return False

        def release_turn_state(reason: str) -> None:
            """Release UI-visible processing before slow persistence work."""

            nonlocal runtime_released
            global _active_send_task, _active_send_task_id

            if runtime_released:
                return
            runtime_released = True
            if turn_runtime is not None and turn_runtime.active_task_id == task_id:
                turn_runtime.active_task = None
                turn_runtime.active_task_id = None
                turn_runtime.active_turn_id = None
            if _active_send_task_id == task_id:
                _active_send_task = None
                _active_send_task_id = None
            if turn_session_id is not None:
                _emit_change(app_handle, "sessions_changed", {
                    "id": turn_session_id,
                    "running": False,
                    "task_id": task_id,
                    "reason": reason,
                })
            logger.info(
                "[lens-rt] runtime_released task=%s reason=%s since_dispatch_ms=%d since_agent_send_ms=%d",
                task_id[:8],
                reason,
                int((time.perf_counter() - dispatch_started_at) * 1000),
                int((time.perf_counter() - agent_send_started_at) * 1000),
            )

        def on_token(delta: str) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late token for stopped task=%s", task_id[:8])
                return
            _tok_count[0] += 1
            _tok_bytes[0] += len(delta)
            if not _first_token_logged[0]:
                _first_token_logged[0] = True
                logger.info(
                    "[lens-rt] first_token task=%s since_dispatch_ms=%d since_agent_send_ms=%d bytes=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - agent_send_started_at) * 1000),
                    len(delta),
                )
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    token_event(turn_session_id, delta, turn_id=turn_id),
                )
            try:
                Emitter.emit_str(
                    app_handle,
                    "token",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime, "token", {"delta": delta}, task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('token') failed")

        def on_tool_event(payload: dict) -> None:
            if task_was_stopped():
                logger.info(
                    "[lens-rt] dropping late tool_event for stopped task=%s tool=%s",
                    task_id[:8],
                    payload.get("tool_name") or payload.get("name") or "",
                )
                return
            _tool_event_count[0] += 1
            kind = payload.get("type") or payload.get("event") or "?"
            tool = payload.get("tool_name") or payload.get("name") or ""
            tcid = payload.get("tool_call_id") or ""
            if not _first_tool_logged[0]:
                _first_tool_logged[0] = True
                logger.info(
                    "[lens-rt] first_tool_event task=%s since_dispatch_ms=%d since_agent_send_ms=%d tool=%s kind=%s",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - agent_send_started_at) * 1000),
                    tool,
                    kind,
                )
            logger.info(
                "[lens-io] tool_event: kind=%s tool=%s tcid=%s",
                kind, tool, (tcid[-6:] if tcid else ""),
            )
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    tool_event(turn_session_id, payload, turn_id=turn_id),
                )
            try:
                Emitter.emit_str(
                    app_handle,
                    "tool_event",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime, "tool_event", payload, task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('tool_event') failed")

        def on_snapshot(snap: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late snapshot for stopped task=%s", task_id[:8])
                return
            _snapshot_count[0] += 1
            if not _first_snapshot_logged[0]:
                _first_snapshot_logged[0] = True
                logger.info(
                    "[lens-rt] first_snapshot task=%s since_dispatch_ms=%d since_agent_send_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - agent_send_started_at) * 1000),
                )
            # Snapshots are a live UI projection, not an append-only event fact.
            # Persisting the whole snapshot on every visible tool/scaffold state
            # change made session-events.sqlite3 grow by gigabytes. Durable
            # history belongs in compact PACT/session artifacts; the event log
            # should keep small facts such as messages and tool transitions.
            try:
                Emitter.emit_str(
                    app_handle,
                    "snapshot",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime, "snapshot", snap, task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('snapshot') failed")

        def on_overseer_event(payload: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late overseer_event for stopped task=%s", task_id[:8])
                return
            session_for_branch = turn_session_id or payload.get("session_id") or _current_session_id
            if session_for_branch:
                trigger_id = str(payload.get("trigger_id") or task_id)
                wake_kind = str(payload.get("kind") or "wake")
                auxiliary_kind = _normalise_auxiliary_kind(
                    payload.get("auxiliary_kind")
                    or payload.get("aux_kind")
                    or payload.get("peer_kind")
                    or "overseer"
                )
                target_branch_id = (
                    str(payload.get("branch_id"))
                    if payload.get("branch_id")
                    else str(session_for_branch)
                )
                try:
                    auxiliary_session_id = _ensure_auxiliary_branch_session(
                        app_handle,
                        parent_session_id=str(session_for_branch),
                        auxiliary_kind=auxiliary_kind,
                        trigger_id=trigger_id,
                        reason=str(payload.get("reason") or ""),
                        target_branch_id=target_branch_id,
                        fork_ref={
                            "trigger_id": trigger_id,
                            "task_id": task_id,
                            "wake_kind": wake_kind,
                            "reason": payload.get("reason"),
                            "hop": payload.get("hop"),
                            "tool_count": payload.get("tool_count"),
                            "peer_branch_id": payload.get("peer_branch_id"),
                            "peer_session_id": payload.get("peer_session_id"),
                        },
                    )
                    payload.setdefault("auxiliary_session_id", auxiliary_session_id)
                    payload.setdefault("auxiliary_branch_id", auxiliary_session_id)
                    payload.setdefault("target_branch_id", target_branch_id)
                    payload.setdefault("branch_kind", "auxiliary")
                except Exception:
                    logger.exception(
                        "[aux-branch] failed to attach overseer event to branch"
                    )
            phase = payload.get("phase") or "?"
            kind = payload.get("kind") or "?"
            logger.info(
                "[lens-io] overseer_event: phase=%s kind=%s reason=%s aux_session=%s",
                phase,
                kind,
                payload.get("reason") or "",
                payload.get("auxiliary_session_id") or "",
            )
            try:
                Emitter.emit_str(
                    app_handle,
                    "overseer_event",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "overseer_event",
                            payload,
                            task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('overseer_event') failed")

        async def on_overseer_step_choice(payload: dict) -> str | None:
            session_id = turn_session_id or payload.get("session_id") or _current_session_id
            if not session_id or not _step_simulator_enabled_by_session.get(session_id, False):
                return "sandbox"
            trigger_id = str(payload.get("trigger_id") or "")
            if not trigger_id:
                return "sandbox"
            loop = asyncio.get_running_loop()
            future: asyncio.Future[str] = loop.create_future()
            _step_simulator_pending_choices[trigger_id] = (session_id, loop, future)
            logger.info(
                "[step-sim] awaiting choice session=%s trigger=%s kind=%s",
                session_id,
                trigger_id,
                payload.get("kind") or "",
            )
            try:
                return await asyncio.wait_for(
                    future,
                    timeout=STEP_SIMULATOR_CHOICE_TIMEOUT_SECONDS,
                )
            finally:
                _step_simulator_pending_choices.pop(trigger_id, None)

        try:
            agent_send_started_at = time.perf_counter()
            logger.info(
                "[lens-rt] agent_send_start task=%s since_dispatch_ms=%d",
                task_id[:8],
                int((agent_send_started_at - dispatch_started_at) * 1000),
            )
            reply = await agent.send(
                content,
                mode=mode,
                turn_id=turn_id,
                on_token=on_token,
                on_tool_event=on_tool_event,
                on_snapshot=on_snapshot,
                on_overseer_event=on_overseer_event,
                on_overseer_step_choice=on_overseer_step_choice,
            )
            if task_was_stopped():
                logger.info(
                    "[lens-rt] dropping completed provider result for stopped task=%s",
                    task_id[:8],
                )
                raise asyncio.CancelledError()
            agent_send_done_at = time.perf_counter()
            provider_requests_this_turn = (
                agent.provider_request_count_for_turn(turn_id)
                if hasattr(agent, "provider_request_count_for_turn")
                else 0
            )
            provider_requests_total = (
                getattr(agent, "provider_request_count", None)
                if hasattr(agent, "provider_request_count")
                else None
            )
            outbound_ai_requests_this_turn = (
                agent.outbound_ai_request_count_for_turn(turn_id)
                if hasattr(agent, "outbound_ai_request_count_for_turn")
                else 0
            )
            outbound_ai_requests_total = (
                getattr(agent, "outbound_ai_request_count", None)
                if hasattr(agent, "outbound_ai_request_count")
                else None
            )

            _reply_str = str(reply) if reply is not None else ""
            _reply_preview = _reply_str if len(_reply_str) <= 200 else _reply_str[:200] + f"… ({len(_reply_str)} chars)"
            logger.info(
                "[lens-rt] agent_send_done task=%s since_dispatch_ms=%d duration_ms=%d tokens=%d token_bytes=%d tool_events=%d snapshots=%d provider_requests_turn=%d provider_requests_total=%s outbound_ai_requests_turn=%d outbound_ai_requests_total=%s reply_chars=%d",
                task_id[:8],
                int((agent_send_done_at - dispatch_started_at) * 1000),
                int((agent_send_done_at - agent_send_started_at) * 1000),
                _tok_count[0],
                _tok_bytes[0],
                _tool_event_count[0],
                _snapshot_count[0],
                provider_requests_this_turn,
                provider_requests_total,
                outbound_ai_requests_this_turn,
                outbound_ai_requests_total,
                len(_reply_str),
            )
            logger.info(
                "[lens-io] send_message OUT: task=%s tokens=%d (%d bytes) tool_events=%d snapshots=%d reply=%r",
                task_id[:8], _tok_count[0], _tok_bytes[0],
                _tool_event_count[0], _snapshot_count[0], _reply_preview,
            )

            msg = Message(
                id=uuid.uuid4().hex,
                role="assistant",
                content=reply,
                timestamp=int(time.time() * 1000),
            )
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    assistant_message_event(
                        turn_session_id,
                        msg.model_dump(),
                        turn_id=turn_id,
                    ),
                )

            # Mint a session id before emitting completion so the event is
            # addressable, but do not let persistence/snapshot walking hold
            # the composer in "processing".
            save_session_id = turn_session_id
            was_minted = save_session_id is None
            if save_session_id is None:
                save_session_id = uuid.uuid4().hex
                turn_session_id = save_session_id
                turn_runtime = _runtime_for(save_session_id)
                turn_runtime.agent = agent
                turn_runtime.profile_id = turn_profile_id
                if _current_session_id is None:
                    _bind_current_runtime(save_session_id)
                logger.info("[session] auto-minted session id %s", save_session_id)

            try:
                turn_complete_emit_started_at = time.perf_counter()
                Emitter.emit_str(
                    app_handle,
                    "turn_complete",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "turn_complete",
                            {
                                "task_id": task_id,
                                "status": "ok",
                                "message": msg.model_dump(),
                                "provider_request_count": provider_requests_this_turn,
                                "provider_request_count_total": provider_requests_total,
                                "outbound_ai_request_count": outbound_ai_requests_this_turn,
                                "outbound_ai_request_count_total": outbound_ai_requests_total,
                            },
                            task_id=task_id,
                        )
                    ),
                )
                logger.info(
                    "[lens-rt] turn_complete_emit task=%s since_dispatch_ms=%d emit_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - turn_complete_emit_started_at) * 1000),
                )
            except Exception:
                logger.exception("emit('turn_complete') failed")
            release_turn_state("turn_complete")

            # Auto-save at end of turn, after the UI has been released.
            try:
                autosave_started_at = time.perf_counter()
                ensure_manifest(
                    SESSIONS_ROOT,
                    save_session_id,
                    profile_id=turn_profile_id,
                    scaffold_storage_root=str(SESSIONS_ROOT / save_session_id / "scaffolds"),
                )
                await asyncio.to_thread(agent.save_session, SESSIONS_ROOT / save_session_id)
                if turn_runtime is not None:
                    turn_runtime.agent = agent
                    turn_runtime.profile_id = turn_profile_id
                    turn_runtime.hydration_state = "ready"
                    _cache_touch(save_session_id, agent)
                _write_session_profile_snapshot(save_session_id, turn_profile_id, turn_profile_data)
                _emit_change(app_handle, "sessions_changed", {
                    "id": save_session_id, "minted": was_minted,
                })
                asyncio.create_task(
                    _maybe_auto_generate_session_title_and_emit(
                        save_session_id,
                        agent,
                        app_handle,
                    )
                )
                logger.info(
                    "[lens-rt] autosave_done task=%s since_dispatch_ms=%d duration_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - autosave_started_at) * 1000),
                )
            except Exception:
                logger.exception("auto-save after send failed")

        except asyncio.CancelledError:
            logger.info("[lens-io] send_message CANCELLED: task=%s", task_id[:8])
            if not task_was_stopped():
                try:
                    Emitter.emit_str(
                        app_handle,
                        "turn_complete",
                        json.dumps(
                            _make_runtime_event(
                                turn_runtime,
                                "turn_complete",
                                {"task_id": task_id, "status": "stopped"},
                                task_id=task_id,
                            )
                        ),
                    )
                except Exception:
                    logger.exception("emit('turn_complete' stopped) failed")
            release_turn_state("stopped")
            _stopped_task_ids.discard(task_id)
            if turn_runtime is not None:
                turn_runtime.stopped_task_ids.discard(task_id)
            # Re-raise so the task is marked cancelled in asyncio bookkeeping.
            raise
        except Exception as e:
            logger.exception("[lens-io] send_message FAILED: task=%s", task_id[:8])
            try:
                Emitter.emit_str(
                    app_handle,
                    "turn_complete",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "turn_complete",
                            {
                                "task_id": task_id,
                                "status": "error",
                                "error": str(e),
                            },
                            task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('turn_complete' error) failed")
            release_turn_state("error")
        finally:
            # Clear the in-flight handle so the next send_message can run.
            release_turn_state("finally")

    task = asyncio.create_task(_run_turn(), name=f"send_message:{task_id[:8]}")
    if runtime is not None:
        runtime.active_task = task
        runtime.active_task_id = task_id
        runtime.active_turn_id = turn_id
    if runtime is None or runtime.session_id == _current_session_id:
        _active_send_task = task
        _active_send_task_id = task_id
    if turn_session_id is not None:
        _emit_change(app_handle, "sessions_changed", {
            "id": turn_session_id,
            "running": True,
            "task_id": task_id,
        })
    return SendStartResult(task_id=task_id)


@commands.command()
async def continue_session(
    body: ContinueSessionArgs,
    app_handle: AppHandle,
) -> SendStartResult:
    """Replay the latest user turn that never reached an assistant message.

    The frontend Play button uses this to continue a stalled/failed session.
    It deliberately reuses send_message so tokens, tool events, snapshots,
    overseer events, counters, and autosave all stay on the normal path.
    """

    session_id = body.session_id
    if not session_id:
        raise RuntimeError("continue_session requires a session_id")
    if not (SESSIONS_ROOT / session_id / "meta.json").exists():
        raise RuntimeError(f"session not found: {session_id}")

    runtime = _runtime_for_optional(session_id)
    active_task = runtime.active_task if runtime is not None else None
    if active_task is not None and not active_task.done():
        raise RuntimeError("session is already running")

    replayable = _latest_replayable_user_turn(session_id)
    if replayable is None:
        raise RuntimeError("no interrupted user turn to continue")
    replay_turn_id, content = replayable
    logger.info(
        "[lens-rt] continue_session session=%s replay_of=%s chars=%d",
        session_id,
        replay_turn_id[:8],
        len(content),
    )
    return await send_message(
        SendArgs(
            content=content,
            mode=None,
            session_id=session_id,
            navigation_epoch=body.navigation_epoch,
            navigation_client_id=body.navigation_client_id,
            render_user_message=False,
            replay_of_turn_id=replay_turn_id,
        ),
        app_handle,
    )


@commands.command()
async def set_step_simulator_mode(
    body: SetStepSimulatorModeArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    session_id = body.session_id or _current_session_id
    if not session_id:
        return {"session_id": None, "enabled": False}
    _step_simulator_enabled_by_session[session_id] = bool(body.enabled)
    resolved = 0
    if not body.enabled:
        resolved = _resolve_step_simulator_pending_for_session(session_id, "sandbox")
        if resolved:
            logger.info(
                "[step-sim] resolved %d pending choices on disable session=%s",
                resolved,
                session_id,
            )
    _emit_change(
        app_handle,
        "step_simulator_mode_changed",
        {
            "session_id": session_id,
            "enabled": bool(body.enabled),
            "resolved_pending": resolved,
        },
    )
    return {
        "session_id": session_id,
        "enabled": bool(body.enabled),
        "resolved_pending": resolved,
    }


@commands.command()
async def resolve_step_simulator_choice(
    body: ResolveStepSimulatorChoiceArgs,
    app_handle: AppHandle,
) -> bool:
    choice = body.choice.strip().lower()
    if choice not in {"simulation", "sandbox"}:
        raise RuntimeError(f"unknown step simulator choice: {body.choice}")
    return _resolve_step_simulator_pending_choice(body.trigger_id, choice)


@commands.command()
async def stop_send(body: StopSendArgs, app_handle: AppHandle) -> StopSendResult:
    """Cancel the in-flight send_message task.

    "Stop" means *abandon the turn entirely* — the user no longer
    wants the agent to keep working. Mid-turn steering ("Send Now",
    "Send when done") goes through `inject_message` instead.

    Two-tier abandonment, in order:

    1. **Substrate path** — call `Context.cancel(reason='user_stop')`.
       Fires CONTEXT_BEFORE/AFTER_CHANGE hooks so scaffolds can react
       (capture state, even veto) and the hop loop sees `is_cancelled`
       between hops, exiting cleanly without starting another hop.

    2. **Mechanical fallback** — `task.cancel()`. Raises
       `asyncio.CancelledError` mid-anywhere; less graceful but
       guarantees the task stops if the substrate cancel didn't catch
       a code path in time.

    Surfaces to the frontend as `turn_complete{status: stopped}`.
    """
    global _agent, _active_send_task, _active_send_task_id
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    task = runtime.active_task if runtime is not None else _active_send_task
    tid = runtime.active_task_id if runtime is not None else _active_send_task_id
    if task is None or task.done():
        return StopSendResult(stopped=False, task_id=tid)

    if tid:
        _stopped_task_ids.add(tid)
        if runtime is not None:
            runtime.stopped_task_ids.add(tid)

    agent = runtime.agent if runtime is not None else _agent
    if agent is not None:
        try:
            inner_ctx = getattr(agent._agent.context, '_context', agent._agent.context)
            cancelled = inner_ctx.cancel(reason='user_stop', source='lens.stop_send')
            logger.info(
                "[lens-io] stop_send: Context.cancel returned %s (task=%s)",
                cancelled, (tid or "?")[:8],
            )
        except Exception:
            logger.exception("[lens-io] stop_send: Context.cancel raised — falling back to task.cancel only")

    task.cancel()
    if runtime is not None:
        runtime.active_task = None
        runtime.active_task_id = None
        runtime.active_turn_id = None
        # A cancelled Context stays cancelled. Do not let the next turn reuse
        # the same in-memory agent while a late provider response may still
        # unwind inside the abandoned task. The next send hydrates a fresh
        # runtime from the last durable session state.
        runtime.agent = None
        runtime.hydration_state = "cold"
    if session_id is not None:
        _hydration_cache.pop(session_id, None)
        if _current_session_id == session_id:
            _agent = None
    if _active_send_task_id == tid:
        _active_send_task = None
        _active_send_task_id = None
    if session_id is not None:
        _emit_change(app_handle, "sessions_changed", {
            "id": session_id,
            "running": False,
            "task_id": tid,
            "reason": "stopped",
        })
    try:
        Emitter.emit_str(
            app_handle,
            "turn_complete",
            json.dumps(
                _make_runtime_event(
                    runtime,
                    "turn_complete",
                    {"task_id": tid, "status": "stopped"},
                    task_id=tid,
                )
            ),
        )
    except Exception:
        logger.exception("emit('turn_complete' stopped immediate) failed")
    logger.info("[lens-io] stop_send: task.cancel() task=%s", (tid or "?")[:8])
    return StopSendResult(stopped=True, task_id=tid)


@commands.command()
async def inject_message(
    body: InjectMessageArgs, app_handle: AppHandle
) -> InjectMessageResult:
    """Queue a user message for mid-turn or next-turn injection.

    The frontend's three steering buttons (Send Now / Send when done /
    Queue for next turn) all funnel here with different `priority`:

      - "now"   — drains at the next yield between hops (loop continues
                  with the message in the agent's next prompt)
      - "later" — drains at end-of-turn (next full turn picks it up)

    No cancellation. The loop keeps running; the model decides whether
    to pivot based on the new context. If no turn is in flight, "now"
    and "later" behave identically — both land on the next turn.
    """
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    task = runtime.active_task if runtime is not None else _active_send_task
    in_flight = task is not None and not task.done()
    text = (body.text or "").strip()
    priority = body.priority if body.priority in ("now", "later") else "later"

    if not text:
        return InjectMessageResult(queued=False, in_flight=in_flight, priority=priority)

    try:
        inner_ctx = getattr(agent._agent.context, '_context', agent._agent.context)
        inner_ctx.queue_injection(text, priority=priority)
    except Exception:
        logger.exception("[lens-io] inject_message: queue_injection failed")
        raise

    logger.info(
        "[lens-io] inject_message queued: priority=%s in_flight=%s len=%d",
        priority, in_flight, len(text),
    )
    return InjectMessageResult(queued=True, in_flight=in_flight, priority=priority)


@commands.command()
async def get_context(body: SessionScopedArgs, app_handle: AppHandle) -> dict[str, Any]:
    runtime = _runtime_for_optional(body.session_id or _current_session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        return {"episode": 0, "scaffolds": [], "history": [], "active": None}
    return agent.snapshot(include_file_tree=False)


@commands.command()
async def get_auxiliary_branch_transcript(
    body: SessionScopedArgs, app_handle: AppHandle
) -> dict[str, Any]:
    """Return the Egregore-owned peer branch transcript for a Lens aux row."""
    session_id = body.session_id or _current_session_id
    if not session_id:
        return {"episode": 0, "scaffolds": [], "history": [], "active": None, "messages": []}
    return _auxiliary_branch_snapshot_from_session(str(session_id))


@commands.command()
async def get_context_explorer_snapshot(
    body: ContextExplorerSnapshotArgs, app_handle: AppHandle
) -> dict[str, Any]:
    """Return a live or historical snapshot shaped for Context Explorer."""
    target_session_id = body.session_id or _current_session_id
    selector = body.selector
    selector_key = str(selector or "current")
    is_live_selector = selector_key in {"current", "live", "now"}
    runtime = _runtime_for_optional(target_session_id)
    agent = (
        runtime.agent
        if runtime is not None
        else (_agent if not target_session_id or target_session_id == _current_session_id else None)
    )
    if agent is None:
        logger.info(
            "[context-explorer] artifact-only snapshot session=%s selector=%r",
            target_session_id,
            selector,
        )
        return context_explorer_snapshot_from_artifacts(
            target_session_id,
            selector,
            sessions_root=SESSIONS_ROOT,
        )
    if target_session_id and not is_live_selector:
        logger.info(
            "[context-explorer] artifact-only historical snapshot session=%s selector=%r",
            target_session_id,
            selector,
        )
        return context_explorer_snapshot_from_artifacts(
            target_session_id,
            selector,
            sessions_root=SESSIONS_ROOT,
        )
    logger.debug(
        "[context-explorer] live runtime snapshot session=%s selector=%r",
        target_session_id,
        selector,
    )
    snapshot = agent.context_explorer_snapshot(selector)
    if target_session_id:
        attach_raw_requests = globals().get("_attach_raw_requests_to_context_debug")
        if callable(attach_raw_requests):
            attach_raw_requests(
                snapshot,
                session_id=target_session_id,
                selector=selector,
            )
        else:
            logger.warning(
                "[context-explorer] raw request attachment unavailable for session=%s",
                target_session_id,
            )
    return snapshot


@commands.command()
async def list_rewind_snapshots(
    body: RewindSnapshotsArgs, app_handle: AppHandle
) -> RewindSnapshotsResult:
    """List history snapshots addressable by rewind_session."""
    target_session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(target_session_id)
    agent = (
        runtime.agent
        if runtime is not None
        else (_agent if not target_session_id or target_session_id == _current_session_id else None)
    )
    if agent is None:
        return RewindSnapshotsResult(
            snapshots=[
                RewindSnapshotMeta.model_validate(item)
                for item in list_rewind_snapshots_from_artifacts(
                    target_session_id,
                    sessions_root=SESSIONS_ROOT,
                )
            ],
        )
    if target_session_id and not (runtime is not None and runtime.is_running):
        return RewindSnapshotsResult(
            snapshots=[
                RewindSnapshotMeta.model_validate(item)
                for item in list_rewind_snapshots_from_artifacts(
                    target_session_id,
                    sessions_root=SESSIONS_ROOT,
                )
            ],
        )
    return RewindSnapshotsResult(snapshots=[
        RewindSnapshotMeta.model_validate(item)
        for item in agent.rewind_snapshots()
    ])


@commands.command()
async def resolve_rewind_target_for_message(
    body: ResolveRewindTargetArgs, app_handle: AppHandle
) -> ResolveRewindTargetResult:
    """Resolve a PACT message_turn id to an addressable rewind target."""
    target_session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(target_session_id)
    agent = (
        runtime.agent
        if runtime is not None
        else (_agent if not target_session_id or target_session_id == _current_session_id else None)
    )
    if agent is None:
        result = resolve_rewind_target_for_message_from_artifacts(
            target_session_id,
            body.message_id,
            mode=body.mode,
            sessions_root=SESSIONS_ROOT,
        )
    elif target_session_id and not (runtime is not None and runtime.is_running):
        result = resolve_rewind_target_for_message_from_artifacts(
            target_session_id,
            body.message_id,
            mode=body.mode,
            sessions_root=SESSIONS_ROOT,
        )
    else:
        result = agent.resolve_rewind_target_for_message(body.message_id, mode=body.mode)
    # Keep the IPC boundary defensive: older sparse resolver returns should
    # still validate instead of breaking branch/edit.
    result.setdefault("mode", "at" if body.mode == "at" else "before")
    result.setdefault("message_id", body.message_id)
    result.setdefault("message_turn_ids", [])
    result.setdefault("snapshot_count", 0)
    result.setdefault("message_is_latest_in_first_snapshot", False)
    return ResolveRewindTargetResult.model_validate(result)


@commands.command()
async def rewind_session(
    body: RewindSessionArgs, app_handle: AppHandle
) -> RewindSessionResult:
    """Fork the current session to a historical snapshot.

    context_only=True keeps external substrates frozen. context_only=False
    asks supported scaffolds (currently file_manager) to materialize their
    state unless explicitly frozen via freeze_components.
    """
    global _agent, _current_session_id
    parent_session_id = body.session_id or _current_session_id
    logger.info(
        "[branch] rewind_session request parent=%s target=%r requested_fork=%s context_only=%r freeze=%r materialize=%r",
        parent_session_id,
        body.target,
        body.fork_session_id,
        body.context_only,
        body.freeze_components,
        body.materialize_components,
    )
    runtime = _runtime_for_optional(parent_session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent or load_session first")
    if runtime is not None and runtime.is_running:
        raise RuntimeError("cannot rewind a session while a turn is running")

    record = agent.rewind_to(
        body.target,
        context_only=body.context_only,
        freeze_components=body.freeze_components,
        materialize_components=body.materialize_components,
        reason=body.reason,
        actor="user",
        fork_session_id=body.fork_session_id,
    )
    fork_session_id = record.get("fork_session_id")
    if not isinstance(fork_session_id, str) or not fork_session_id:
        raise RuntimeError("rewind did not produce a fork session id")
    logger.info(
        "[branch] rewind_session record parent=%s fork=%s target_snapshot=%s from_snapshot=%s",
        parent_session_id,
        fork_session_id,
        record.get("target_snapshot_id"),
        record.get("from_snapshot_id"),
    )

    if runtime is not None and parent_session_id != fork_session_id:
        runtime.agent = None
        runtime.hydration_state = "ready"
        logger.info("[branch] detached parent runtime parent=%s fork=%s", parent_session_id, fork_session_id)

    parent_profile_id = (
        runtime.profile_id if runtime is not None and runtime.profile_id
        else _session_profile_id(parent_session_id)
        or _active_profile_id
    )
    parent_profile_bundle = _profile_bundle_for_execution(parent_session_id)[1]

    fork_runtime = _runtime_for(fork_session_id)
    fork_runtime.agent = agent
    fork_runtime.profile_id = parent_profile_id
    fork_runtime.hydration_state = "ready"
    fork_runtime.active_task = None
    fork_runtime.active_task_id = None
    _bind_current_runtime(fork_session_id)
    _cache_touch(fork_session_id, agent)

    title = None
    parent_project_id = None
    if parent_session_id:
        parent_meta = _read_session_meta(SESSIONS_ROOT / parent_session_id) or {}
        parent_ui = _read_session_ui(parent_session_id)
        parent_title = _session_display_title(parent_session_id, parent_meta, parent_ui)
        title = f"Branch of {parent_title}"
        parent_project_id = parent_ui.get("project_id") if parent_ui else None

    agent.save_session(SESSIONS_ROOT / fork_session_id, title=title)
    fork_meta_path = SESSIONS_ROOT / fork_session_id / "meta.json"
    try:
        fork_meta = _read_session_meta(SESSIONS_ROOT / fork_session_id) or {}
        fork_meta["parent_id"] = parent_session_id
        fork_meta["updated_at"] = int(time.time() * 1000)
        fork_meta_path.write_text(json.dumps(fork_meta, indent=2))
        logger.info(
            "[branch] stamped fork meta fork=%s parent_id=%s path=%s",
            fork_session_id,
            parent_session_id,
            fork_meta_path,
        )
    except Exception:
        logger.exception("[rewind] failed to stamp parent_id for fork %s", fork_session_id)
    _write_session_profile_snapshot(fork_session_id, parent_profile_id, parent_profile_bundle)
    if title:
        _write_session_ui_title(fork_session_id, title, "manual")
    if parent_project_id:
        _set_session_project(fork_session_id, str(parent_project_id), title)
    _emit_change(app_handle, "sessions_changed", {
        "id": fork_session_id,
        "forked": True,
        "parent_session_id": parent_session_id,
    })
    logger.info("[branch] emitted sessions_changed fork=%s parent=%s", fork_session_id, parent_session_id)
    if parent_session_id and parent_session_id != fork_session_id:
        _emit_change(app_handle, "sessions_changed", {
            "id": parent_session_id,
            "fork_parent": True,
        })
        logger.info("[branch] emitted parent sessions_changed parent=%s", parent_session_id)

    snapshot = agent.snapshot(include_file_tree=False)
    logger.info(
        "[branch] rewind_session complete fork=%s messages=%s scaffolds=%s",
        fork_session_id,
        len(snapshot.get("messages") or []),
        len(snapshot.get("scaffolds") or []),
    )
    return RewindSessionResult(
        record=record,
        snapshot=snapshot,
        session_id=fork_session_id,
        parent_session_id=parent_session_id,
        fork_session_id=fork_session_id,
    )


@commands.command()
async def export_conversation(
    body: ExportConversationArgs, app_handle: AppHandle
) -> ExportConversationResult:
    """Write a plain-text conversation dump to ~/Downloads. The frontend
    formats the text (it owns the canonical chat stream); we just persist
    bytes. Tauri's webview blocks blob-URL anchor downloads, hence the
    backend hop. Falls back to LENS_DATA_HOME/exports/ if Downloads is
    missing."""
    install_frontend_log_handler(app_handle)
    downloads = Path.home() / "Downloads"
    target_dir = downloads if downloads.is_dir() else (LENS_DATA_HOME / "exports")
    target_dir.mkdir(parents=True, exist_ok=True)
    safe_name = body.filename or f"egregore-lens-{int(time.time())}.txt"
    # Strip path separators defensively — never honor a frontend-supplied
    # subdirectory traversal.
    safe_name = safe_name.replace("/", "_").replace("\\", "_")
    target = target_dir / safe_name
    target.write_text(body.content, encoding="utf-8")
    logger.info("[export] wrote conversation to %s (%d bytes)", target, len(body.content))
    return ExportConversationResult(path=str(target))


_WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024


@commands.command()
async def read_workspace_file(
    body: ReadWorkspaceFileArgs, app_handle: AppHandle
) -> WorkspaceFileReadResult:
    """Read a file for the UI preview only.

    This intentionally bypasses file_manager.read. Previewing a file should
    behave like Codex's workspace file source tab: it loads content into the
    side panel without adding the file to the agent's prompt context.
    """
    raw = Path(body.path).expanduser()
    if not raw.is_absolute():
        base = Path(body.cwd or DEFAULT_STARTING_CWD or os.getcwd()).expanduser()
        raw = base / raw

    path = raw.resolve(strict=False)
    if not path.exists():
        raise FileNotFoundError(str(path))
    if not path.is_file():
        raise IsADirectoryError(str(path))

    size_bytes = path.stat().st_size
    limit = body.max_bytes or _WORKSPACE_FILE_PREVIEW_MAX_BYTES
    limit = max(1, min(int(limit), 10 * 1024 * 1024))

    with path.open("rb") as f:
        raw_bytes = f.read(limit + 1)

    truncated = len(raw_bytes) > limit
    preview_bytes = raw_bytes[:limit]
    binary = b"\0" in preview_bytes[:4096]
    contents = preview_bytes.decode("utf-8", errors="replace")
    lines = contents.count("\n") + (1 if contents else 0)
    tokens = max(0, len(contents) // 4)

    return WorkspaceFileReadResult(
        path=str(path),
        contents=contents,
        lines=lines,
        tokens=tokens,
        size_bytes=size_bytes,
        truncated=truncated,
        binary=binary,
    )


@commands.command()
async def get_file_manager_tree(
    body: FileManagerTreeArgs, app_handle: AppHandle
) -> FileManagerTreeResult:
    """Build the current file-manager tree outside the main hydrate path.

    Session hydration should come up fast even for huge working directories.
    The Explorer can pull the heavier recursive tree payload separately after
    the chat/runtime surface is already mounted.
    """
    install_frontend_log_handler(app_handle)
    session_id = body.session_id or _current_session_id
    if not session_id:
        raise RuntimeError("no active session for file_manager tree")
    runtime = _runtime_for(session_id)
    agent = runtime.agent
    scaffold = agent.get_scaffold("file_manager") if agent is not None else None

    started_at = time.perf_counter()
    if scaffold is not None:
        state = _scaffold_state(scaffold)
        tree = _file_manager_tree(scaffold, state)
    else:
        state = _file_manager_state_from_cold_storage(session_id)

        class _ColdFileManager:
            type = "file_manager"

        tree = _file_manager_tree(_ColdFileManager(), state)
    total_ms = int((time.perf_counter() - started_at) * 1000)
    if total_ms > 100:
        logger.info(
            "[boot-timing] file_manager_tree session=%s took=%dms cwd=%s",
            session_id,
            total_ms,
            state.get("active_directory") or state.get("working_dir"),
        )
    return FileManagerTreeResult(
        tree=tree,
        active_directory=state.get("active_directory"),
        working_dir=state.get("working_dir"),
    )


def _resolve_workspace_file_target(path: str, cwd: str | None) -> Path:
    base = Path(cwd or DEFAULT_STARTING_CWD or os.getcwd()).expanduser()
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = base / target
    target = target.resolve(strict=False)

    if target.exists() and not target.is_file():
        raise IsADirectoryError(str(target))
    launch_cwd = target.parent
    if not launch_cwd.exists():
        raise FileNotFoundError(str(launch_cwd))
    return target


def _external_editor_command(target: Path, command_override: str | None) -> list[str]:
    command_text = (command_override or os.environ.get("EGREGORE_LENS_EXTERNAL_EDITOR") or "").strip()
    if command_text:
        parts = shlex.split(command_text, posix=os.name != "nt")
        if not parts:
            raise RuntimeError("External editor command is empty.")
        target_arg = str(target)
        if any("{path}" in part for part in parts):
            return [part.replace("{path}", target_arg) for part in parts]
        return [*parts, target_arg]

    if sys.platform == "darwin":
        return ["open", str(target)]
    if os.name == "nt":
        return ["os.startfile", str(target)]
    opener = shutil.which("xdg-open")
    if not opener:
        raise RuntimeError(
            "No external opener found. Install xdg-open or set an external editor command."
        )
    return [opener, str(target)]


def _launch_external_editor(target: Path, command: list[str]) -> None:
    if command[0] == "os.startfile":
        startfile = getattr(os, "startfile", None)
        if startfile is None:
            raise RuntimeError("os.startfile is unavailable on this platform.")
        startfile(str(target))
        return

    subprocess.Popen(
        command,
        cwd=str(target.parent),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.name != "nt",
    )


@commands.command()
async def open_external_editor(
    body: OpenExternalEditorArgs, app_handle: AppHandle
) -> OpenExternalEditorResult:
    """Open a file in the user's configured external editor/opener."""
    install_frontend_log_handler(app_handle)
    target = _resolve_workspace_file_target(body.path, body.cwd)
    command = _external_editor_command(target, body.command)
    _launch_external_editor(target, command)
    logger.info("[external-editor] launched %s", " ".join(command))
    return OpenExternalEditorResult(ok=True, target=str(target), command=command)


def _cache_json_path(kind: str, session_id: str) -> Path:
    safe = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))
    if not safe:
        raise RuntimeError("invalid session id for cache")
    return CACHE_ROOT / kind / f"{safe}.json"


def _read_cache_list(kind: str, session_id: str) -> list[dict[str, Any]] | None:
    path = _cache_json_path(kind, session_id)
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text())
    except Exception:
        logger.exception("[cache] failed to read %s cache for %s", kind, session_id)
        return None
    if not isinstance(raw, list):
        return None
    return [item for item in raw if isinstance(item, dict)]


def _write_cache_list(kind: str, session_id: str, items: list[dict[str, Any]]) -> bool:
    path = _cache_json_path(kind, session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.write_text(json.dumps(items))
        return True
    except Exception:
        logger.exception("[cache] failed to write %s cache for %s", kind, session_id)
        return False


def _delete_cache_list(kind: str, session_id: str) -> bool:
    path = _cache_json_path(kind, session_id)
    try:
        if path.exists():
            path.unlink()
        return True
    except Exception:
        logger.exception("[cache] failed to delete %s cache for %s", kind, session_id)
        return False


def _validate_cache_session_id(session_id: str) -> str:
    safe = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))
    if not safe:
        raise RuntimeError("invalid session id for cache")
    return session_id


def _decode_cached_payload_json(payload_json: str) -> dict[str, Any] | None:
    """Load cache JSON, transparently unpacking cold compressed rows."""
    try:
        payload = json.loads(payload_json)
    except Exception:
        logger.exception("[cache] invalid sqlite cache payload")
        return None
    if not isinstance(payload, dict):
        return None
    encoding = payload.get(_COMPRESSED_CACHE_KEY)
    if encoding is None:
        return payload
    if encoding == _FILE_CACHE_ENCODING:
        rel_path = payload.get(_COMPRESSED_CACHE_PATH_KEY)
        if not isinstance(rel_path, str):
            logger.warning("[cache] compressed payload missing path")
            return None
        try:
            path = _cache_payload_path_from_ref(rel_path)
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                unpacked = json.load(fh)
        except Exception:
            logger.exception("[cache] failed to read compressed cache payload at %s", rel_path)
            return None
        return unpacked if isinstance(unpacked, dict) else None
    if encoding != _COMPRESSED_CACHE_ENCODING:
        logger.warning("[cache] unknown compressed payload encoding: %s", encoding)
        return None
    packed = payload.get(_COMPRESSED_CACHE_PAYLOAD_KEY)
    if not isinstance(packed, str):
        logger.warning("[cache] compressed payload missing data")
        return None
    try:
        raw = zlib.decompress(base64.b64decode(packed.encode("ascii"))).decode("utf-8")
        unpacked = json.loads(raw)
    except Exception:
        logger.exception("[cache] failed to decompress sqlite cache payload")
        return None
    return unpacked if isinstance(unpacked, dict) else None


def _safe_cache_component(value: str) -> str:
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]
    safe = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in value)
    safe = safe.strip("._-") or "item"
    if len(safe) > 96:
        safe = safe[:96].rstrip("._-")
    return f"{safe}-{digest}"


def _scaffold_cache_payload_dir(session_id: str) -> Path:
    return CACHE_ROOT / "scaffold-payloads" / _safe_cache_component(session_id)


def _scaffold_cache_payload_path(session_id: str, scaffold_key: str) -> Path:
    return _scaffold_cache_payload_dir(session_id) / f"{_safe_cache_component(scaffold_key)}.json.gz"


def _scaffold_patch_payload_path(
    session_id: str,
    scaffold_key: str,
    revision: int,
) -> Path:
    return (
        CACHE_ROOT
        / "scaffold-patches"
        / _safe_cache_component(session_id)
        / _safe_cache_component(scaffold_key)
        / f"r{revision:08d}.patch.json.gz"
    )


def _cache_payload_path_from_ref(ref: str) -> Path:
    path = (CACHE_ROOT / ref).resolve()
    cache_root = CACHE_ROOT.resolve()
    if path != cache_root and cache_root not in path.parents:
        raise RuntimeError(f"cache payload path escapes cache root: {ref}")
    return path


def _cache_payload_ref(path: Path) -> str:
    return path.resolve().relative_to(CACHE_ROOT.resolve()).as_posix()


def _write_json_gzip_payload(path: Path, payload: dict[str, Any]) -> dict[str, Any]:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with gzip.open(tmp_path, "wb", compresslevel=6) as fh:
            fh.write(raw)
        os.replace(tmp_path, path)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            logger.debug("[cache] failed to remove temp cache payload %s", tmp_path)
    return {
        _COMPRESSED_CACHE_KEY: _FILE_CACHE_ENCODING,
        _COMPRESSED_CACHE_PATH_KEY: _cache_payload_ref(path),
        "raw_bytes": len(raw),
        "compressed_bytes": path.stat().st_size,
    }


def _encode_scaffold_cache_payload(
    item: dict[str, Any],
    *,
    compress: bool,
    session_id: str | None = None,
    scaffold_key: str | None = None,
) -> str:
    raw = json.dumps(item, separators=(",", ":"))
    raw_bytes = raw.encode("utf-8")
    if not compress:
        return raw
    if not session_id or not scaffold_key:
        raise RuntimeError("compressed scaffold cache payload needs session_id and scaffold_key")
    envelope = _write_json_gzip_payload(
        _scaffold_cache_payload_path(session_id, scaffold_key),
        item,
    )
    envelope["raw_bytes"] = len(raw_bytes)
    return json.dumps(envelope, separators=(",", ":"))


def _scaffold_cache_payload_is_compressed(payload_json: str) -> bool:
    try:
        payload = json.loads(payload_json)
    except Exception:
        return False
    return (
        isinstance(payload, dict)
        and payload.get(_COMPRESSED_CACHE_KEY)
        in {_COMPRESSED_CACHE_ENCODING, _FILE_CACHE_ENCODING}
    )


def _scaffold_cache_payload_is_file_backed(payload_json: str) -> bool:
    try:
        payload = json.loads(payload_json)
    except Exception:
        return False
    return (
        isinstance(payload, dict)
        and payload.get(_COMPRESSED_CACHE_KEY) == _FILE_CACHE_ENCODING
        and isinstance(payload.get(_COMPRESSED_CACHE_PATH_KEY), str)
    )


def _make_text_patch(old: str, new: str) -> dict[str, Any] | None:
    if old == new:
        return None
    matcher = difflib.SequenceMatcher(a=old, b=new, autojunk=False)
    ops: list[list[Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            ops.append(["=", i2 - i1])
        elif tag == "delete":
            ops.append(["-", i2 - i1])
        elif tag == "insert":
            ops.append(["+", new[j1:j2]])
        elif tag == "replace":
            ops.append(["-", i2 - i1])
            ops.append(["+", new[j1:j2]])
    patch = {"$text": {"base_len": len(old), "ops": ops}}
    replace = {"$replace": new}
    if len(json.dumps(patch, separators=(",", ":"))) < len(json.dumps(replace, separators=(",", ":"))):
        return patch
    return replace


def _apply_text_patch(old: str, spec: dict[str, Any]) -> str:
    if len(old) != spec.get("base_len"):
        raise RuntimeError("text patch base length mismatch")
    out: list[str] = []
    cursor = 0
    for op in spec.get("ops") or []:
        if not isinstance(op, list) or len(op) != 2:
            raise RuntimeError("invalid text patch operation")
        kind, value = op
        if kind == "=":
            count = int(value)
            out.append(old[cursor:cursor + count])
            cursor += count
        elif kind == "-":
            cursor += int(value)
        elif kind == "+":
            out.append(str(value))
        else:
            raise RuntimeError(f"invalid text patch operation: {kind}")
    out.append(old[cursor:])
    return "".join(out)


def _make_json_patch(old: Any, new: Any) -> dict[str, Any] | None:
    if old == new:
        return None
    if isinstance(old, str) and isinstance(new, str) and max(len(old), len(new)) > 1024:
        return _make_text_patch(old, new)
    if isinstance(old, dict) and isinstance(new, dict):
        set_ops: dict[str, Any] = {}
        delete_ops = [key for key in old.keys() if key not in new]
        for key, new_value in new.items():
            if key not in old:
                set_ops[key] = {"$replace": new_value}
                continue
            child_patch = _make_json_patch(old[key], new_value)
            if child_patch is not None:
                set_ops[key] = child_patch
        if not set_ops and not delete_ops:
            return None
        return {"$dict": {"set": set_ops, "delete": delete_ops}}
    if isinstance(old, list) and isinstance(new, list):
        if len(new) >= len(old) and new[:len(old)] == old:
            return {"$list_append": new[len(old):]}
        if len(old) == len(new):
            changes: list[list[Any]] = []
            for index, (old_item, new_item) in enumerate(zip(old, new)):
                child_patch = _make_json_patch(old_item, new_item)
                if child_patch is not None:
                    changes.append([index, child_patch])
            if changes:
                return {"$list_patch": {"len": len(old), "changes": changes}}
            return None
    return {"$replace": new}


def _apply_json_patch(old: Any, patch: dict[str, Any]) -> Any:
    if "$replace" in patch:
        return patch["$replace"]
    if "$delete" in patch:
        return None
    if "$text" in patch:
        if not isinstance(old, str):
            raise RuntimeError("text patch applied to non-string value")
        return _apply_text_patch(old, patch["$text"])
    if "$dict" in patch:
        if not isinstance(old, dict):
            raise RuntimeError("dict patch applied to non-dict value")
        out = dict(old)
        spec = patch["$dict"] if isinstance(patch["$dict"], dict) else {}
        for key in spec.get("delete") or []:
            out.pop(str(key), None)
        set_ops = spec.get("set") if isinstance(spec.get("set"), dict) else {}
        for key, child_patch in set_ops.items():
            if not isinstance(child_patch, dict):
                raise RuntimeError("invalid dict child patch")
            out[key] = _apply_json_patch(out.get(key), child_patch)
        return out
    if "$list_append" in patch:
        if not isinstance(old, list):
            raise RuntimeError("list append patch applied to non-list value")
        return [*old, *(patch.get("$list_append") or [])]
    if "$list_patch" in patch:
        if not isinstance(old, list):
            raise RuntimeError("list patch applied to non-list value")
        spec = patch["$list_patch"] if isinstance(patch["$list_patch"], dict) else {}
        if len(old) != spec.get("len"):
            raise RuntimeError("list patch base length mismatch")
        out = list(old)
        for item in spec.get("changes") or []:
            if not isinstance(item, list) or len(item) != 2 or not isinstance(item[1], dict):
                raise RuntimeError("invalid list patch operation")
            index = int(item[0])
            out[index] = _apply_json_patch(out[index], item[1])
        return out
    raise RuntimeError("unknown json patch shape")


def _scaffold_key_for_item(item: dict[str, Any], index: int) -> str:
    return str(item.get("id") or item.get("type") or f"scaffold-{index}")


def _encode_scaffold_patch_payload(
    session_id: str,
    scaffold_key: str,
    revision: int,
    patch: dict[str, Any],
) -> str:
    raw = json.dumps(patch, separators=(",", ":"))
    if len(raw.encode("utf-8")) < _SCAFFOLD_PATCH_FILE_MIN_BYTES:
        return raw
    envelope = _write_json_gzip_payload(
        _scaffold_patch_payload_path(session_id, scaffold_key, revision),
        patch,
    )
    return json.dumps(envelope, separators=(",", ":"))


def _compress_cold_scaffold_cache_rows(
    conn: sqlite3.Connection,
    *,
    hot_session_id: str,
) -> None:
    """Keep the current scaffold cache hot; pack older rows in-place.

    Lens needs one current scaffold snapshot to hydrate immediately. Older
    scaffold snapshots are still useful for switching sessions, but they should
    not sit in SQLite as repeated multi-MB JSON blobs.
    """
    rows = conn.execute(
        """
        SELECT session_id, scaffold_key, payload_json
        FROM scaffold_cache
        WHERE session_id != ?
        """,
        (hot_session_id,),
    ).fetchall()
    compressed_count = 0
    saved_bytes = 0
    for session_id, scaffold_key, payload_json in rows:
        if not isinstance(payload_json, str):
            continue
        if _scaffold_cache_payload_is_file_backed(payload_json):
            continue
        payload = _decode_cached_payload_json(payload_json)
        if payload is None:
            continue
        encoded = _encode_scaffold_cache_payload(
            payload,
            compress=True,
            session_id=str(session_id),
            scaffold_key=str(scaffold_key),
        )
        if encoded == payload_json:
            continue
        conn.execute(
            """
            UPDATE scaffold_cache
            SET payload_json = ?
            WHERE session_id = ? AND scaffold_key = ?
            """,
            (encoded, session_id, scaffold_key),
        )
        compressed_count += 1
        saved_bytes += max(0, len(payload_json.encode("utf-8")) - len(encoded.encode("utf-8")))
    if compressed_count:
        logger.info(
            "[cache] compressed %d cold scaffold rows, saved about %.1f MiB",
            compressed_count,
            saved_bytes / (1024 * 1024),
        )


def _connect_ui_cache_db() -> sqlite3.Connection:
    UI_CACHE_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(UI_CACHE_DB_PATH, timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_cache_sessions (
            session_id TEXT PRIMARY KEY,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_cache (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            updated_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_cache_session_ordinal
        ON scaffold_cache (session_id, ordinal)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_bases (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_patches (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            revision INTEGER NOT NULL,
            patch_json TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key, revision)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_state_patches_order
        ON scaffold_state_patches (session_id, scaffold_key, revision)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_heads (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_state_heads_session_ordinal
        ON scaffold_state_heads (session_id, ordinal)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS session_ui (
            session_id TEXT PRIMARY KEY,
            title TEXT,
            title_source TEXT NOT NULL DEFAULT 'placeholder',
            project_id TEXT,
            archived_at REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    session_ui_columns = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(session_ui)").fetchall()
    }
    if "title" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN title TEXT")
    if "title_source" not in session_ui_columns:
        conn.execute(
            "ALTER TABLE session_ui ADD COLUMN title_source TEXT NOT NULL DEFAULT 'placeholder'"
        )
    if "project_id" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN project_id TEXT")
    if "archived_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN archived_at REAL")
    if "created_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN created_at REAL NOT NULL DEFAULT 0")
    if "updated_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN updated_at REAL NOT NULL DEFAULT 0")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    return conn


def _read_cached_scaffolds_hot_sql(
    conn: sqlite3.Connection,
    session_id: str,
) -> list[dict[str, Any]] | None:
    exists = conn.execute(
        "SELECT 1 FROM scaffold_cache_sessions WHERE session_id = ?",
        (session_id,),
    ).fetchone()
    if exists is None:
        return None
    rows = conn.execute(
        """
        SELECT payload_json
        FROM scaffold_cache
        WHERE session_id = ?
        ORDER BY ordinal ASC
        """,
        (session_id,),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for (payload_json,) in rows:
        payload = _decode_cached_payload_json(payload_json)
        if payload is not None:
            out.append(payload)
    return out


def _materialize_scaffold_state_log_sql(
    conn: sqlite3.Connection,
    session_id: str,
) -> list[dict[str, Any]] | None:
    heads = conn.execute(
        """
        SELECT scaffold_key, ordinal, revision, deleted
        FROM scaffold_state_heads
        WHERE session_id = ?
        ORDER BY ordinal ASC
        """,
        (session_id,),
    ).fetchall()
    if not heads:
        return None
    out: list[dict[str, Any]] = []
    for scaffold_key, _ordinal, revision, deleted in heads:
        if int(deleted):
            continue
        base_row = conn.execute(
            """
            SELECT payload_json
            FROM scaffold_state_bases
            WHERE session_id = ? AND scaffold_key = ?
            """,
            (session_id, scaffold_key),
        ).fetchone()
        if base_row is None:
            logger.warning("[cache] missing scaffold base for %s/%s", session_id, scaffold_key)
            continue
        state = _decode_cached_payload_json(str(base_row[0]))
        if state is None:
            continue
        patch_rows = conn.execute(
            """
            SELECT patch_json
            FROM scaffold_state_patches
            WHERE session_id = ? AND scaffold_key = ? AND revision <= ?
            ORDER BY revision ASC
            """,
            (session_id, scaffold_key, int(revision)),
        ).fetchall()
        try:
            for (patch_json,) in patch_rows:
                patch = _decode_cached_payload_json(str(patch_json))
                if patch is None:
                    continue
                if patch.get("$delete"):
                    state = None
                    break
                state = _apply_json_patch(state, patch)
        except Exception:
            logger.exception("[cache] failed to apply scaffold patch log for %s/%s", session_id, scaffold_key)
            continue
        if isinstance(state, dict):
            out.append(state)
    return out


def _ensure_scaffold_base_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffold_key: str,
    ordinal: int,
    item: dict[str, Any],
    now: float,
) -> None:
    exists = conn.execute(
        """
        SELECT 1
        FROM scaffold_state_bases
        WHERE session_id = ? AND scaffold_key = ?
        """,
        (session_id, scaffold_key),
    ).fetchone()
    if exists is not None:
        return
    raw = json.dumps(item, separators=(",", ":")).encode("utf-8")
    payload_hash = hashlib.sha256(raw).hexdigest()
    payload_json = _encode_scaffold_cache_payload(
        item,
        compress=True,
        session_id=session_id,
        scaffold_key=scaffold_key,
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_bases (
            session_id,
            scaffold_key,
            ordinal,
            payload_json,
            payload_hash,
            raw_bytes,
            created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (session_id, scaffold_key, ordinal, payload_json, payload_hash, len(raw), now),
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_heads (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            deleted,
            updated_at
        )
        VALUES (?, ?, ?, 0, 0, ?)
        ON CONFLICT(session_id, scaffold_key) DO UPDATE SET
            ordinal = excluded.ordinal,
            deleted = 0,
            updated_at = excluded.updated_at
        """,
        (session_id, scaffold_key, ordinal, now),
    )


def _append_scaffold_patch_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffold_key: str,
    ordinal: int,
    patch: dict[str, Any],
    now: float,
) -> None:
    head = conn.execute(
        """
        SELECT revision
        FROM scaffold_state_heads
        WHERE session_id = ? AND scaffold_key = ?
        """,
        (session_id, scaffold_key),
    ).fetchone()
    revision = int(head[0]) + 1 if head is not None else 1
    patch_json = _encode_scaffold_patch_payload(session_id, scaffold_key, revision, patch)
    conn.execute(
        """
        INSERT INTO scaffold_state_patches (
            session_id,
            scaffold_key,
            revision,
            patch_json,
            created_at
        )
        VALUES (?, ?, ?, ?, ?)
        """,
        (session_id, scaffold_key, revision, patch_json, now),
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_heads (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            deleted,
            updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, scaffold_key) DO UPDATE SET
            ordinal = excluded.ordinal,
            revision = excluded.revision,
            deleted = excluded.deleted,
            updated_at = excluded.updated_at
        """,
        (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            1 if patch.get("$delete") else 0,
            now,
        ),
    )


def _update_scaffold_state_log_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    previous: list[dict[str, Any]] | None,
    current: list[dict[str, Any]],
    now: float,
) -> bool:
    previous_by_key = {
        _scaffold_key_for_item(item, index): item
        for index, item in enumerate(previous or [])
        if isinstance(item, dict)
    }
    current_by_key: dict[str, tuple[int, dict[str, Any]]] = {
        _scaffold_key_for_item(item, index): (index, item)
        for index, item in enumerate(current)
        if isinstance(item, dict)
    }
    changed = False
    for key, (index, item) in current_by_key.items():
        previous_item = previous_by_key.get(key)
        _ensure_scaffold_base_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=index,
            item=previous_item if previous_item is not None else item,
            now=now,
        )
        if previous_item is None:
            changed = True
            continue
        patch = _make_json_patch(previous_item, item)
        if patch is None:
            conn.execute(
                """
                UPDATE scaffold_state_heads
                SET ordinal = ?, updated_at = ?
                WHERE session_id = ? AND scaffold_key = ?
                """,
                (index, now, session_id, key),
            )
            continue
        _append_scaffold_patch_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=index,
            patch=patch,
            now=now,
        )
        changed = True
    for key, previous_item in previous_by_key.items():
        if key in current_by_key:
            continue
        ordinal = 0
        _ensure_scaffold_base_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=ordinal,
            item=previous_item,
            now=now,
        )
        _append_scaffold_patch_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=ordinal,
            patch={"$delete": True},
            now=now,
        )
        changed = True
    return changed


def _write_scaffold_hot_rows_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffolds: list[dict[str, Any]],
    now: float,
) -> None:
    conn.execute("DELETE FROM scaffold_cache WHERE session_id = ?", (session_id,))
    conn.execute(
        """
        INSERT INTO scaffold_cache_sessions (session_id, updated_at)
        VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at
        """,
        (session_id, now),
    )
    conn.executemany(
        """
        INSERT INTO scaffold_cache (
            session_id,
            scaffold_key,
            ordinal,
            payload_json,
            updated_at
        )
        VALUES (?, ?, ?, ?, ?)
        """,
        [
            (
                session_id,
                _scaffold_key_for_item(item, index),
                index,
                _encode_scaffold_cache_payload(item, compress=False),
                now,
            )
            for index, item in enumerate(scaffolds)
            if isinstance(item, dict)
        ],
    )


def _read_cached_scaffolds_sql(session_id: str) -> list[dict[str, Any]] | None:
    """Read Lens's UI-only scaffold snapshot cache.

    This is deliberately separate from Egregore scaffold persistence:
    Egregore owns durable scaffold state; Lens caches the last rendered
    panel payload so the UI can hydrate without waiting on agent restore.
    """
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            hot = _read_cached_scaffolds_hot_sql(conn, session_id)
            if hot is not None:
                return hot
            return _materialize_scaffold_state_log_sql(conn, session_id)
    except Exception:
        logger.exception("[cache] failed to read sqlite scaffold cache for %s", session_id)
        return None


def _write_cached_scaffolds_sql(
    session_id: str,
    scaffolds: list[dict[str, Any]],
) -> bool:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    normalized_scaffolds = [item for item in scaffolds if isinstance(item, dict)]
    try:
        with _connect_ui_cache_db() as conn:
            previous = _read_cached_scaffolds_hot_sql(conn, session_id)
            if previous is None:
                previous = _materialize_scaffold_state_log_sql(conn, session_id)
            changed = _update_scaffold_state_log_sql(
                conn,
                session_id=session_id,
                previous=previous,
                current=normalized_scaffolds,
                now=now,
            )
            if changed or previous is None:
                _write_scaffold_hot_rows_sql(
                    conn,
                    session_id=session_id,
                    scaffolds=normalized_scaffolds,
                    now=now,
                )
            _compress_cold_scaffold_cache_rows(conn, hot_session_id=session_id)
        return True
    except Exception:
        logger.exception("[cache] failed to write sqlite scaffold cache for %s", session_id)
        return False


def _delete_cached_scaffolds_sql(session_id: str) -> bool:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute("DELETE FROM scaffold_cache WHERE session_id = ?", (session_id,))
            conn.execute(
                "DELETE FROM scaffold_cache_sessions WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_patches WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_heads WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_bases WHERE session_id = ?",
                (session_id,),
            )
            shutil.rmtree(_scaffold_cache_payload_dir(session_id), ignore_errors=True)
            shutil.rmtree(CACHE_ROOT / "scaffold-patches" / _safe_cache_component(session_id), ignore_errors=True)
        return True
    except Exception:
        logger.exception("[cache] failed to delete sqlite scaffold cache for %s", session_id)
        return False


def _append_ui_event(event: dict[str, Any]) -> dict[str, Any] | None:
    """Persist a normalized UI event.

    This is deliberately best-effort for the legacy path: event storage should
    never make an otherwise-valid turn fail. The new event-log path can tighten
    this once the frontend fully depends on it.
    """
    try:
        stored = SESSION_EVENT_STORE.append(
            session_id=str(event["session_id"]),
            kind=str(event["kind"]),
            payload=event.get("payload") if isinstance(event.get("payload"), dict) else {},
            event_id=event.get("event_id"),
            turn_id=event.get("turn_id"),
            cycle_id=event.get("cycle_id"),
            timestamp_ms=event.get("timestamp_ms"),
        )
        return stored.to_dict()
    except Exception:
        logger.exception("[event-store] append failed: %s", event.get("kind"))
        return None


def _record_and_emit_ui_event(app_handle: AppHandle, event: dict[str, Any]) -> None:
    stored = _append_ui_event(event)
    if stored is None:
        return
    try:
        Emitter.emit_str(app_handle, "session_event", json.dumps(stored))
    except Exception:
        logger.exception("emit('session_event') failed")


@commands.command()
async def append_session_event(
    body: AppendSessionEventArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    stored = SESSION_EVENT_STORE.append(
        session_id=body.session_id,
        kind=body.kind,
        payload=body.payload,
        event_id=body.event_id,
        turn_id=body.turn_id,
        cycle_id=body.cycle_id,
        timestamp_ms=body.timestamp_ms,
    )
    return stored.to_dict()


@commands.command()
async def list_session_events(
    body: ListSessionEventsArgs,
    app_handle: AppHandle,
) -> SessionEventsResult:
    events = SESSION_EVENT_STORE.list_after(
        body.session_id,
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


@commands.command()
async def list_session_tool_timeline_events(
    body: ListSessionToolTimelineEventsArgs,
    app_handle: AppHandle,
) -> SessionEventsResult:
    events = SESSION_EVENT_STORE.list_kinds_after(
        body.session_id,
        [
            "user_message",
            "assistant_message",
            "tool_start",
            "tool_end",
            "tool_error",
        ],
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


@commands.command()
async def upsert_session_ui_state(
    body: UpsertSessionUiStateArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return SESSION_UI_CACHE.upsert_state(
        body.session_id,
        active_surface=body.active_surface,
        maximized_surface=body.maximized_surface,
        layout=body.layout,
        counters=body.counters,
        selection=body.selection,
        payload=body.payload,
    )


@commands.command()
async def upsert_session_surface_state(
    body: UpsertSurfaceStateArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return SESSION_UI_CACHE.upsert_surface_state(
        body.session_id,
        body.surface,
        state=body.state,
        viewport=body.viewport,
    )


@commands.command()
async def upsert_session_ui_row(
    body: UpsertUiRowArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return SESSION_UI_CACHE.upsert_row(
        session_id=body.session_id,
        surface=body.surface,
        row_id=body.row_id,
        seq=body.seq,
        kind=body.kind,
        payload=body.payload,
        event_start_id=body.event_start_id,
        event_end_id=body.event_end_id,
    ).to_dict()


@commands.command()
async def replace_session_ui_rows(
    body: ReplaceUiRowsArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    rows = [
        {
            "row_id": row.row_id,
            "seq": row.seq,
            "kind": row.kind,
            "payload": row.payload,
            "event_start_id": row.event_start_id,
            "event_end_id": row.event_end_id,
        }
        for row in body.rows
    ]
    stored = SESSION_UI_CACHE.replace_rows(
        session_id=body.session_id,
        surface=body.surface,
        rows=rows,
    )
    return {"rows": [row.to_dict() for row in stored]}


@commands.command()
async def get_session_ui_hydration(
    body: GetSessionUiHydrationArgs,
    app_handle: AppHandle,
) -> SessionUiHydrationResult:
    surfaces: dict[str, dict[str, Any]] = {}
    rows: dict[str, list[dict[str, Any]]] = {}
    for window in body.windows:
        surface_state = SESSION_UI_CACHE.get_surface_state(
            body.session_id,
            window.surface,
        )
        viewport = (
            surface_state.get("viewport", {})
            if isinstance(surface_state, dict)
            else {}
        )
        anchor_row_id = (
            window.anchor_row_id
            or viewport.get("anchorRowId")
            or viewport.get("anchor_row_id")
        )
        anchor_seq = (
            window.anchor_seq
            if window.anchor_seq is not None
            else viewport.get("anchorSeq")
            or viewport.get("anchor_seq")
        )
        stick_to_end = bool(
            window.stick_to_end
            or viewport.get("stickToEnd")
            or viewport.get("stick_to_end")
        )
        if surface_state is not None:
            surfaces[window.surface] = surface_state
        rows[window.surface] = [
            row.to_dict()
            for row in SESSION_UI_CACHE.row_window(
                body.session_id,
                window.surface,
                anchor_row_id=anchor_row_id if isinstance(anchor_row_id, str) else None,
                anchor_seq=int(anchor_seq) if anchor_seq is not None else None,
                stick_to_end=stick_to_end,
                before=window.before,
                after=window.after,
            )
        ]
    return SessionUiHydrationResult(
        state=SESSION_UI_CACHE.get_state(body.session_id),
        surfaces=surfaces,
        rows=rows,
    )


@commands.command()
async def get_cached_chat_rows(
    body: CachedChatRowsArgs,
    app_handle: AppHandle,
) -> CachedChatRowsResult:
    """Compatibility shim for older Electron preload bundles.

    The current frontend hydrates through get_session_ui_hydration(), but
    stale windows may still ask for get_cached_chat_rows. Serve the same
    row-window data instead of throwing an AttributeError that can knock the
    UI into a restart loop.
    """
    return CachedChatRowsResult(
        rows=[
            row.to_dict()
            for row in SESSION_UI_CACHE.row_window(
                body.session_id,
                body.surface,
                anchor_row_id=body.anchor_row_id,
                anchor_seq=body.anchor_seq,
                stick_to_end=body.stick_to_end,
                before=body.before,
                after=body.after,
            )
        ]
    )


@commands.command()
async def get_cached_scaffolds(
    body: CachedScaffoldsArgs, app_handle: AppHandle
) -> CachedScaffoldsResult:
    return CachedScaffoldsResult(scaffolds=_read_cached_scaffolds_sql(body.session_id))


@commands.command()
async def set_cached_scaffolds(
    body: SetCachedScaffoldsArgs, app_handle: AppHandle
) -> bool:
    return _write_cached_scaffolds_sql(body.session_id, body.scaffolds)


@commands.command()
async def delete_cached_scaffolds(
    body: CachedScaffoldsArgs, app_handle: AppHandle
) -> bool:
    return _delete_cached_scaffolds_sql(body.session_id)


@commands.command()
async def get_messages(body: SessionScopedArgs, app_handle: AppHandle) -> list[dict[str, Any]]:
    """Return the chat stream rebuilt from the agent's ProviderThread.

    Used by the frontend after load_session to repopulate ChatPane —
    Lens's local `items` React state isn't persisted, so on restore we
    rebuild it from the canonical message thread that was just restored
    into the agent.
    """
    runtime = _runtime_for_optional(body.session_id or _current_session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        return []
    return agent.chat_messages()


@commands.command()
async def invoke_scaffold(
    body: InvokeScaffoldArgs, app_handle: AppHandle
) -> InvokeScaffoldResult:
    """User → scaffold direction. Calls a scaffold's @operation method
    directly, then returns the fresh snapshot. The LLM picks up the change
    on its next turn because the scaffold renders into the prompt."""
    global _current_session_id
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")
    profile_id, profile_data = _profile_bundle_for_execution(session_id)
    if runtime is not None:
        runtime.profile_id = profile_id
    out = await agent.invoke_scaffold(body.scaffold_type, body.operation, body.params)

    # Auto-save mirroring send_message — UI-driven scaffold mutations
    # (adding notes, opening files, ticking tasks) need to persist too.
    # Without this, anything the user does in a side panel between
    # chat turns is lost on close. Mints a session id on first use,
    # same as send_message.
    try:
        save_session_id = session_id
        was_minted = save_session_id is None
        if save_session_id is None:
            save_session_id = uuid.uuid4().hex
            logger.info("[session] auto-minted session id %s (via invoke_scaffold)", save_session_id)
            runtime = _runtime_for(save_session_id)
            runtime.agent = agent
            runtime.profile_id = profile_id
            if _current_session_id is None:
                _bind_current_runtime(save_session_id)
        agent.save_session(SESSIONS_ROOT / save_session_id)
        if runtime is not None:
            runtime.agent = agent
            runtime.profile_id = profile_id
            runtime.hydration_state = "ready"
            _cache_touch(save_session_id, agent)
        _write_session_profile_snapshot(save_session_id, profile_id, profile_data)
        _emit_change(app_handle, "sessions_changed", {
            "id": save_session_id, "minted": was_minted,
        })
        asyncio.create_task(
            _maybe_auto_generate_session_title_and_emit(
                save_session_id,
                agent,
                app_handle,
            )
        )
    except Exception:
        logger.exception("auto-save after invoke_scaffold failed")

    return InvokeScaffoldResult(
        ok=out["ok"], result=out.get("result"), snapshot=agent.snapshot()
    )


# --- Session commands -------------------------------------------------------

def _read_session_meta(session_dir: Path) -> dict[str, Any] | None:
    meta_path = session_dir / "meta.json"
    if not meta_path.exists():
        return None
    try:
        return json.loads(meta_path.read_text())
    except Exception:
        logger.exception("Failed to read session meta at %s", meta_path)
        return None


_OVERSEER_WAKE_KINDS = {
    "initial_tool_hop_evaluation",
    "periodic_tool_hop_evaluation",
    "tool_failure_evaluation",
    "manual_introspection",
    "introspection",
}


def _normalise_auxiliary_kind(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return "auxiliary"
    lowered = raw.lower()
    if lowered in _OVERSEER_WAKE_KINDS or lowered.endswith("_tool_hop_evaluation"):
        return "overseer"
    return lowered


def _auxiliary_title(auxiliary_kind: str) -> str:
    if auxiliary_kind == "overseer":
        return "Overseer activity"
    return f"{auxiliary_kind.replace('_', ' ').title()} activity"


def _auxiliary_branch_session_id(
    parent_session_id: str,
    auxiliary_kind: str,
    target_branch_id: str | None = None,
) -> str:
    target = target_branch_id or parent_session_id
    seed = f"auxiliary:{parent_session_id}:{target}:{auxiliary_kind}"
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:32]


def _ensure_auxiliary_branch_session(
    app_handle: AppHandle,
    *,
    parent_session_id: str,
    auxiliary_kind: str,
    trigger_id: str,
    reason: str | None = None,
    target_branch_id: str | None = None,
    fork_ref: dict[str, Any] | None = None,
) -> str:
    """Create the read-only inspection branch record for an auxiliary wake.

    The PACT projection for the branch is owned by Egregore, but Lens still
    needs a durable session row immediately so the rail and `Inspect` action
    can address the auxiliary branch by id while the wake is in flight.
    """

    wake_kind = str((fork_ref or {}).get("wake_kind") or "").strip() or None
    auxiliary_kind = _normalise_auxiliary_kind(auxiliary_kind)
    trigger_id = (trigger_id or uuid.uuid4().hex).strip()
    branch_session_id = _auxiliary_branch_session_id(
        parent_session_id,
        auxiliary_kind,
        target_branch_id,
    )
    parent_dir = SESSIONS_ROOT / parent_session_id
    parent_meta = _read_session_meta(parent_dir) or {}
    session_dir = SESSIONS_ROOT / branch_session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    existing_meta = _read_session_meta(session_dir) or {}
    now = int(time.time() * 1000)
    title = existing_meta.get("title") or _auxiliary_title(auxiliary_kind)
    parent_profile_id = (
        parent_meta.get("profile_id")
        if isinstance(parent_meta.get("profile_id"), str)
        else None
    )
    default_profile_id, default_profile = _new_chat_profile_bundle()
    profile_id = parent_profile_id or default_profile_id
    profile_data = (
        _session_profile_bundle(parent_session_id)[1]
        if _session_profile_bundle(parent_session_id) is not None
        else default_profile
    )
    parent_branch_id = (
        str(parent_meta.get("branch_id"))
        if parent_meta.get("branch_id")
        else parent_session_id
    )
    event_record = {
        "trigger_id": trigger_id,
        "task_id": (fork_ref or {}).get("task_id") if isinstance(fork_ref, dict) else None,
        "reason": reason,
        "wake_kind": wake_kind,
        "hop": (fork_ref or {}).get("hop") if isinstance(fork_ref, dict) else None,
        "tool_count": (fork_ref or {}).get("tool_count") if isinstance(fork_ref, dict) else None,
        "updated_at": now,
    }
    existing_events = existing_meta.get("auxiliary_events")
    auxiliary_events = [
        item for item in existing_events
        if isinstance(item, dict) and item.get("trigger_id") != trigger_id
    ] if isinstance(existing_events, list) else []
    auxiliary_events.append(event_record)
    auxiliary_events = auxiliary_events[-200:]

    meta = {
        **existing_meta,
        "title": title,
        "provider": existing_meta.get("provider")
        or parent_meta.get("provider")
        or profile_data.get("provider", ""),
        "scaffolds": existing_meta.get("scaffolds")
        or parent_meta.get("scaffolds")
        or profile_data.get("scaffolds")
        or [],
        "instructions": existing_meta.get("instructions", ""),
        "history_path": existing_meta.get("history_path", "history.jsonl"),
        "created_at": existing_meta.get("created_at", now),
        "updated_at": now,
        "parent_id": parent_session_id,
        "branch_id": branch_session_id,
        "parent_branch_id": parent_branch_id,
        "branch_kind": "auxiliary",
        "auxiliary_kind": auxiliary_kind,
        "target_branch_id": target_branch_id or parent_branch_id,
        "fork_ref": fork_ref or existing_meta.get("fork_ref") or {},
        "auxiliary_events": auxiliary_events,
        "auxiliary_trigger_id": trigger_id,
        "auxiliary_reason": reason or existing_meta.get("auxiliary_reason"),
        "provider_request_count": existing_meta.get("provider_request_count", 0),
        "provider_request_counts_by_turn": existing_meta.get(
            "provider_request_counts_by_turn", {}
        ),
        "outbound_ai_request_count": existing_meta.get("outbound_ai_request_count", 0),
        "outbound_ai_request_counts_by_turn": existing_meta.get(
            "outbound_ai_request_counts_by_turn", {}
        ),
        "outbound_ai_request_log": existing_meta.get("outbound_ai_request_log", []),
    }
    if profile_id:
        meta["profile_id"] = profile_id
        meta["profile_snapshot"] = _normalise_profile_bundle(profile_id, profile_data)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        (session_dir / str(meta["history_path"])).touch(exist_ok=True)
        _write_session_ui_title(branch_session_id, str(title), "placeholder")
        parent_ui = _read_session_ui(parent_session_id)
        parent_project_id = parent_ui.get("project_id") if parent_ui else None
        if parent_project_id:
            _set_session_project(branch_session_id, str(parent_project_id), str(title))
        _emit_change(
            app_handle,
            "sessions_changed",
            {
                "id": branch_session_id,
                "parent_id": parent_session_id,
                "branch_kind": "auxiliary",
                "auxiliary_kind": auxiliary_kind,
            },
        )
    except Exception:
        logger.exception(
            "[aux-branch] failed to reserve %s branch for parent=%s",
            auxiliary_kind,
            parent_session_id,
        )
        raise
    logger.info(
        "[aux-branch] reserved branch=%s parent=%s kind=%s trigger=%s events=%d",
        branch_session_id,
        parent_session_id,
        auxiliary_kind,
        trigger_id,
        len(auxiliary_events),
    )
    return branch_session_id


def _path_mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _resolve_auxiliary_peer_session_dir(
    lens_session_id: str,
    meta: dict[str, Any],
) -> Path | None:
    """Find the Egregore-owned peer session behind a Lens aux inspection row."""

    fork_ref = meta.get("fork_ref") if isinstance(meta.get("fork_ref"), dict) else {}
    candidates: list[Path] = []
    for key in ("peer_session_id", "peer_branch_id", "branch_session_id"):
        raw = fork_ref.get(key) or meta.get(key)
        if isinstance(raw, str) and raw.strip():
            candidates.append(EGREGORE_SESSIONS_ROOT / raw.strip())

    parent = (
        str(meta.get("target_branch_id") or "")
        or str(meta.get("parent_id") or "")
        or str(meta.get("parent_branch_id") or "")
    )
    auxiliary_kind = _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
    if parent and EGREGORE_SESSIONS_ROOT.exists():
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}{auxiliary_kind}peer-*"))
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}*peer-*"))

    # A cold row might already have the same id as the Egregore peer session.
    candidates.append(EGREGORE_SESSIONS_ROOT / lens_session_id)

    seen: set[str] = set()
    existing: list[Path] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        if candidate.is_dir() and (candidate / "pact" / "current.pact").exists():
            existing.append(candidate)
    if not existing:
        return None
    existing.sort(key=lambda path: _path_mtime(path / "pact" / "current.pact"), reverse=True)
    return existing[0]


def _summarise_review_notice(text: str, limit: int = 12_000) -> str:
    if len(text) <= limit:
        return text
    return (
        text[:limit].rstrip()
        + "\n\n<!-- Lens truncated this auxiliary wake context for display. "
        + f"{len(text) - limit:,} characters remain in the peer PACT branch. -->"
    )


def _format_auxiliary_decision_text(text: str) -> str:
    stripped = text.strip()
    if not stripped.startswith("{"):
        return text
    try:
        payload = json.loads(stripped)
    except Exception:
        return text
    if not isinstance(payload, dict):
        return text

    parts: list[str] = []
    thoughts = payload.get("thoughts_to_add")
    if isinstance(thoughts, list):
        for item in thoughts:
            if not isinstance(item, dict):
                continue
            thought = item.get("thought")
            if thought:
                parts.append(
                    "<introspective-thoughts>\n"
                    + str(thought).strip()
                    + "\n</introspective-thoughts>"
                )

    interventions = payload.get("interventions")
    if isinstance(interventions, list):
        for item in interventions:
            if not isinstance(item, dict):
                continue
            message = item.get("message")
            if message:
                parts.append(f"**Intervention:** {message}")
            item_payload = item.get("payload")
            if isinstance(item_payload, dict):
                thought = item_payload.get("thought")
                if thought:
                    parts.append(
                        "<introspective-thoughts>\n"
                        + str(thought).strip()
                        + "\n</introspective-thoughts>"
                    )
                notification = item_payload.get("notification")
                if notification:
                    parts.append(
                        "<internal_thoughts>\n"
                        + str(notification).strip()
                        + "\n</internal_thoughts>"
                    )

    notes = payload.get("notes_to_add")
    if isinstance(notes, list) and notes:
        rendered_notes = []
        for item in notes[:8]:
            if isinstance(item, dict) and item.get("message"):
                rendered_notes.append(f"- {item.get('message')}")
        if rendered_notes:
            parts.append("**Notes added**\n" + "\n".join(rendered_notes))

    goals = payload.get("goals_to_add_or_update")
    if isinstance(goals, list) and goals:
        rendered_goals = []
        for item in goals[:8]:
            if isinstance(item, dict) and item.get("message"):
                goal_id = item.get("goal_id") or "goal"
                rendered_goals.append(f"- `{goal_id}`: {item.get('message')}")
        if rendered_goals:
            parts.append("**Goals touched**\n" + "\n".join(rendered_goals))

    return "\n\n".join(parts) if parts else text


def _auxiliary_messages_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    messages = _artifact_messages_from_pact(pact_tree)
    out: list[dict[str, Any]] = []
    for message in messages:
        item = dict(message)
        content = str(item.get("content") or "")
        if item.get("role") == "user" and content.lstrip().startswith("# Review Notice"):
            content = _summarise_review_notice(content)
        elif item.get("role") == "assistant":
            content = _format_auxiliary_decision_text(content)
        item["content"] = content
        out.append(item)
    return out


def _auxiliary_tool_calls_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    """Extract auxiliary tool traffic as chat tool rows.

    The normal chat extractor intentionally skips tool_call/tool_result nodes.
    Auxiliary inspection is different: the peer branch is the Overseer's own
    transcript, so its tool calls are first-class rows.
    """

    rows: list[dict[str, Any]] = []
    now = int(time.time() * 1000)

    def node_type(node: dict[str, Any]) -> str:
        return str(node.get("nodeType") or node.get("type") or "")

    def created_ms(node: dict[str, Any], fallback: int) -> int:
        try:
            ns = int(node.get("created_at_ns") or 0)
        except Exception:
            ns = 0
        return ns // 1_000_000 if ns > 0 else fallback

    def first_tool_result(node: dict[str, Any]) -> dict[str, Any] | None:
        for child in node.get("children", []) or []:
            if isinstance(child, dict) and node_type(child) in {
                "tool_result",
                "scaffold_result",
            }:
                return child
        return None

    def result_payload(result_node: dict[str, Any] | None) -> Any:
        if result_node is None:
            return None
        if "content" in result_node:
            return result_node.get("content")
        if "result" in result_node:
            return result_node.get("result")
        return result_node

    def visit(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if node_type(node) in {"tool_call", "scaffold_call"}:
            index = len(rows)
            result_node = first_tool_result(node)
            tool_call_id = str(node.get("tool_call_id") or node.get("id") or "")
            name = str(
                node.get("tool_name")
                or node.get("operation_name")
                or node.get("scaffold_type")
                or "tool"
            )
            params = node.get("parameters")
            if not isinstance(params, dict):
                params = {}
            result = result_payload(result_node)
            rows.append(
                {
                    "id": str(node.get("id") or tool_call_id or f"aux-tool-{index}"),
                    "kind": "tool_call",
                    "name": name,
                    "params": params,
                    "status": "done" if result_node is not None else "running",
                    "result": result,
                    "timestamp": created_ms(node, now + index),
                    "toolCallId": tool_call_id or None,
                    "sequence": index,
                    "rowSource": "auxiliary_pact",
                }
            )
        for child in node.get("children", []) or []:
            visit(child)

    visit(pact_tree)
    return rows


def _auxiliary_branch_snapshot_from_session(session_id: str) -> dict[str, Any]:
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    peer_dir = _resolve_auxiliary_peer_session_dir(session_id, meta)
    warnings: list[str] = []
    messages: list[dict[str, Any]] = []
    tool_calls: list[dict[str, Any]] = []
    peer_meta: dict[str, Any] = {}
    if peer_dir is None:
        warnings.append("No Egregore peer PACT branch was found for this auxiliary row.")
    else:
        peer_meta = _read_session_meta(peer_dir) or {}
        pact_path = peer_dir / "pact" / "current.pact"
        try:
            pact_tree = json.loads(pact_path.read_text(encoding="utf-8"))
            messages = _auxiliary_messages_from_pact(pact_tree)
            tool_calls = _auxiliary_tool_calls_from_pact(pact_tree)
        except Exception:
            logger.exception("[aux-branch] failed to read peer PACT branch: %s", pact_path)
            warnings.append(f"Failed to read peer PACT branch: {pact_path}")

    context_debug = {
        "source": "auxiliary_branch",
        "lens_session_id": session_id,
        "peer_session_id": peer_dir.name if peer_dir is not None else None,
        "peer_session_dir": str(peer_dir) if peer_dir is not None else None,
        "target_branch_id": meta.get("target_branch_id") or meta.get("parent_id"),
        "auxiliary_kind": _normalise_auxiliary_kind(meta.get("auxiliary_kind")),
        "auxiliary_events": meta.get("auxiliary_events") if isinstance(meta.get("auxiliary_events"), list) else [],
        "warnings": warnings,
    }
    return {
        "episode": int(peer_meta.get("current_turn_index") or meta.get("current_cycle") or 0),
        "scaffolds": [],
        "history": [],
        "active": None,
        "provider": meta.get("provider") or peer_meta.get("provider"),
        "messages": messages,
        "tool_calls": tool_calls,
        "context_debug": context_debug,
    }


def _resolve_session_sidecar_path(session_dir: Path, raw_path: Any) -> Path | None:
    if not raw_path:
        return None
    try:
        path = Path(str(raw_path)).expanduser()
    except Exception:
        return None
    if not path.is_absolute():
        path = session_dir / path
    return path


def _count_jsonl_records(path: Path | None) -> int | None:
    if path is None or not path.exists():
        return None
    try:
        with path.open("r", encoding="utf-8") as handle:
            return sum(1 for line in handle if line.strip())
    except Exception:
        logger.exception("Failed to count JSONL records at %s", path)
        return None


def _dedupe_paths(paths: list[Path | None]) -> list[Path]:
    out: list[Path] = []
    seen: set[str] = set()
    for path in paths:
        if path is None:
            continue
        marker = str(path)
        if marker in seen:
            continue
        seen.add(marker)
        out.append(path)
    return out


def _context_request_path_candidates(
    session_id: str,
    meta: dict[str, Any] | None = None,
) -> list[Path]:
    session_dir = SESSIONS_ROOT / session_id
    meta = meta if isinstance(meta, dict) else (_read_session_meta(session_dir) or {})
    return _dedupe_paths(
        [
            _resolve_session_sidecar_path(session_dir, meta.get("raw_requests_path")),
            session_dir / "raw_req.jsonl",
            _resolve_session_sidecar_path(session_dir, meta.get("provider_requests_path")),
            session_dir / "provider_requests.jsonl",
            session_dir / "provider_requests.json",
        ]
    )


def _context_request_source_path(session_id: str) -> Path | None:
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    for path in _context_request_path_candidates(session_id, meta):
        if path.exists():
            return path
    return None


def _normalize_context_request_record(item: Any, index: int) -> dict[str, Any]:
    if not isinstance(item, dict):
        return {
            "version": 1,
            "request_index": index,
            "provider_request": {"value": item},
        }
    if "provider_request" in item:
        record = dict(item)
        record.setdefault("request_index", index)
        return record
    return {
        "version": 1,
        "request_index": index,
        "cycle": item.get("cycle") or item.get("episode"),
        "episode": item.get("episode") or item.get("cycle"),
        "provider_request": item,
    }


_CONTEXT_REQUEST_METRIC_KEYS = (
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
    "model",
    "provider",
)

_CONTEXT_REQUEST_ACCOUNTING_KEYS = {
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
}


def _merge_context_outbound_request_metrics(
    records: list[dict[str, Any]],
    meta: dict[str, Any],
) -> list[dict[str, Any]]:
    raw_log = meta.get("outbound_ai_request_log") or []
    if not isinstance(raw_log, list) or not raw_log:
        return records

    by_index: dict[int, dict[str, Any]] = {}
    ordered: list[dict[str, Any]] = []
    for fallback_index, item in enumerate(raw_log):
        if not isinstance(item, dict):
            continue
        ordered.append(item)
        try:
            count = int(item.get("count") or 0)
        except Exception:
            count = 0
        if count > 0:
            by_index[count - 1] = item

    merged: list[dict[str, Any]] = []
    for fallback_index, record in enumerate(records):
        try:
            request_index = int(record.get("request_index"))
        except Exception:
            request_index = fallback_index
        metrics = by_index.get(request_index)
        if metrics is None and fallback_index < len(ordered):
            metrics = ordered[fallback_index]
        if not metrics:
            merged.append(record)
            continue
        next_record = dict(record)
        for key in _CONTEXT_REQUEST_METRIC_KEYS:
            value = metrics.get(key)
            if value is not None and (
                key in _CONTEXT_REQUEST_ACCOUNTING_KEYS or next_record.get(key) is None
            ):
                next_record[key] = value
        if any(metrics.get(key) is not None for key in _CONTEXT_REQUEST_ACCOUNTING_KEYS):
            next_record["request_metric_source"] = "outbound_http_payload"
        merged.append(next_record)
    return merged


def _read_context_request_records(session_id: str, *, limit: int = 200) -> list[dict[str, Any]]:
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    path = _context_request_source_path(session_id)
    if path is None or not path.exists():
        return []
    try:
        if path.suffix == ".jsonl":
            raw_items: list[Any] = []
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    stripped = line.strip()
                    if stripped:
                        raw_items.append(json.loads(stripped))
        else:
            loaded = json.loads(path.read_text())
            raw_items = loaded if isinstance(loaded, list) else [loaded]

        if limit > 0 and len(raw_items) > limit:
            start_index = len(raw_items) - limit
            raw_items = raw_items[-limit:]
        else:
            start_index = 0
        records = [
            _normalize_context_request_record(item, start_index + index)
            for index, item in enumerate(raw_items)
        ]
        return _merge_context_outbound_request_metrics(records, meta)
    except Exception:
        logger.exception("[context-explorer] failed to read raw requests: %s", path)
        return []


def _request_cycle_value(record: dict[str, Any]) -> int | None:
    for key in ("cycle", "episode", "message_cycle"):
        value = record.get(key)
        if isinstance(value, int):
            return value
        try:
            if value is not None:
                return int(value)
        except Exception:
            pass
    return None


def _select_context_request_record(
    records: list[dict[str, Any]],
    *,
    selector: int | str,
    snapshot: dict[str, Any],
) -> dict[str, Any] | None:
    if not records:
        return None
    normalized = str(selector or "current")
    if normalized not in {"current", "live", "now"}:
        debug = snapshot.get("context_debug") if isinstance(snapshot, dict) else None
        snap_meta = debug.get("snapshot") if isinstance(debug, dict) else None
        target_cycle = None
        if isinstance(snap_meta, dict):
            target_cycle = snap_meta.get("message_cycle")
        if target_cycle is None:
            target_cycle = snapshot.get("episode") if isinstance(snapshot, dict) else None
        try:
            target_cycle_int = int(target_cycle) if target_cycle is not None else None
        except Exception:
            target_cycle_int = None
        if target_cycle_int is not None:
            exact = [
                record for record in records
                if _request_cycle_value(record) == target_cycle_int
            ]
            if exact:
                return exact[-1]
            earlier = [
                record for record in records
                if (
                    _request_cycle_value(record) is not None
                    and _request_cycle_value(record) <= target_cycle_int
                )
            ]
            if earlier:
                return earlier[-1]
    return records[-1]


def _attach_raw_requests_to_context_debug(
    snapshot: dict[str, Any],
    *,
    session_id: str,
    selector: int | str,
) -> None:
    records = _read_context_request_records(session_id)
    if not records:
        return
    debug = snapshot.setdefault("context_debug", {})
    if not isinstance(debug, dict):
        return
    selected = _select_context_request_record(
        records,
        selector=selector,
        snapshot=snapshot,
    )
    provider_request = selected.get("provider_request") if isinstance(selected, dict) else None
    if provider_request is not None and debug.get("provider_request") in (None, {}, []):
        debug["provider_request"] = provider_request
    debug["provider_request_log"] = records
    source_path = _context_request_source_path(session_id)
    debug["provider_request_source"] = {
        "path": str(source_path) if source_path else None,
        "count": len(records),
        "selected_request_index": selected.get("request_index")
        if isinstance(selected, dict)
        else None,
    }


def _read_session_ui(session_id: str) -> dict[str, Any] | None:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            row = conn.execute(
                """
                SELECT title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                WHERE session_id = ?
                """,
                (session_id,),
            ).fetchone()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite row for %s", session_id)
        return None
    if row is None:
        return None
    title, title_source, project_id, archived_at, created_at, updated_at = row
    return {
        "title": title,
        "title_source": title_source,
        "project_id": project_id,
        "archived_at": archived_at,
        "created_at": created_at,
        "updated_at": updated_at,
    }


def _read_session_ui_map() -> dict[str, dict[str, Any]]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT session_id, title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                """
            ).fetchall()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite title map")
        return {}
    out: dict[str, dict[str, Any]] = {}
    for session_id, title, title_source, project_id, archived_at, created_at, updated_at in rows:
        out[str(session_id)] = {
            "title": title,
            "title_source": title_source,
            "project_id": project_id,
            "archived_at": archived_at,
            "created_at": created_at,
            "updated_at": updated_at,
        }
    return out


def _write_session_ui_title(session_id: str, title: str, source: str) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    cleaned = _clean_generated_title(title) if source == "semantic" else str(title).strip()
    if not cleaned:
        cleaned = "New session"
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    title = excluded.title,
                    title_source = excluded.title_source,
                    updated_at = excluded.updated_at
                """,
                (session_id, cleaned, source, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to write title for %s", session_id)
        raise


def _normalize_project_name(name: str) -> str:
    return " ".join(str(name or "").split()).strip()


def _project_id_from_name(name: str) -> str:
    normalized = _normalize_project_name(name)
    slug = "".join(
        ch.lower() if ch.isalnum() else "-"
        for ch in normalized
    ).strip("-")
    slug = "-".join(part for part in slug.split("-") if part)
    return slug[:48] or uuid.uuid4().hex


def _ensure_project(name: str) -> dict[str, Any]:
    normalized = _normalize_project_name(name)
    if not normalized:
        raise RuntimeError("project name cannot be empty")
    now = time.time()
    project_id = _project_id_from_name(normalized)
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                "SELECT id, name, created_at, updated_at FROM projects WHERE name = ? COLLATE NOCASE",
                (normalized,),
            ).fetchone()
            if existing is None:
                suffix = 2
                candidate_id = project_id
                while conn.execute(
                    "SELECT 1 FROM projects WHERE id = ?",
                    (candidate_id,),
                ).fetchone() is not None:
                    candidate_id = f"{project_id}-{suffix}"
                    suffix += 1
                conn.execute(
                    """
                    INSERT INTO projects (id, name, created_at, updated_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (candidate_id, normalized, now, now),
                )
                return {
                    "id": candidate_id,
                    "name": normalized,
                    "created_at": now,
                    "updated_at": now,
                }
            project_id, project_name, created_at, updated_at = existing
            return {
                "id": project_id,
                "name": project_name,
                "created_at": created_at,
                "updated_at": updated_at,
            }
    except Exception:
        logger.exception("[projects] failed to ensure project %r", normalized)
        raise


def _set_session_project(
    session_id: str,
    project_id: str | None,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    try:
        with _connect_ui_cache_db() as conn:
            if project_id is not None:
                exists = conn.execute(
                    "SELECT 1 FROM projects WHERE id = ?",
                    (project_id,),
                ).fetchone()
                if exists is None:
                    raise RuntimeError(f"project not found: {project_id}")
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    project_id,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, project_id, now, now),
            )
            if project_id is not None:
                conn.execute(
                    "UPDATE projects SET updated_at = ? WHERE id = ?",
                    (now, project_id),
                )
    except Exception:
        logger.exception("[projects] failed to set project for %s", session_id)
        raise


def _set_session_archived(
    session_id: str,
    archived: bool,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    archived_at = now if archived else None
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    archived_at,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    archived_at = excluded.archived_at,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, archived_at, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to set archived=%s for %s", archived, session_id)
        raise


def _set_auxiliary_children_archived(
    parent_session_id: str,
    archived: bool,
) -> list[str]:
    """Archive/restore auxiliary rows owned by a worker session.

    Auxiliary branches are inspection surfaces for a worker, not independent
    user-facing conversations. They follow the worker lifecycle while keeping
    their own session files available for audit/debugging.
    """
    parent_session_id = _validate_cache_session_id(parent_session_id)
    changed: list[str] = []
    if not SESSIONS_ROOT.exists():
        return changed
    for child in SESSIONS_ROOT.iterdir():
        if not child.is_dir() or child.name == parent_session_id:
            continue
        try:
            meta = _read_session_meta(child)
        except Exception:
            logger.debug("[session-ui] skipping unreadable session meta for %s", child.name)
            continue
        if not meta or meta.get("branch_kind") != "auxiliary":
            continue
        parent_id = str(meta.get("parent_id") or "")
        target_id = str(meta.get("target_branch_id") or "")
        parent_branch_id = str(meta.get("parent_branch_id") or "")
        if parent_session_id not in {parent_id, target_id, parent_branch_id}:
            continue
        title = _session_display_title(child.name, meta, _read_session_ui(child.name))
        _set_session_archived(child.name, archived, fallback_title=title)
        changed.append(child.name)
    return changed


def _read_projects() -> list[ProjectMeta]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    p.id,
                    p.name,
                    p.created_at,
                    p.updated_at,
                    COUNT(s.session_id) AS session_count
                FROM projects p
                LEFT JOIN session_ui s
                    ON s.project_id = p.id
                    AND s.archived_at IS NULL
                GROUP BY p.id, p.name, p.created_at, p.updated_at
                ORDER BY p.updated_at DESC, p.name COLLATE NOCASE ASC
                """
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to list projects")
        return []
    return [
        ProjectMeta(
            id=str(project_id),
            name=str(name),
            created_at=int(float(created_at) * 1000),
            updated_at=int(float(updated_at) * 1000),
            session_count=int(session_count or 0),
        )
        for project_id, name, created_at, updated_at, session_count in rows
    ]


def _project_meta_by_id(project_id: str) -> ProjectMeta | None:
    for project in _read_projects():
        if project.id == project_id:
            return project
    return None


def _delete_session_ui(session_id: str) -> bool:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute("DELETE FROM session_ui WHERE session_id = ?", (session_id,))
        return True
    except Exception:
        logger.exception("[session-ui] failed to delete row for %s", session_id)
        return False


def _session_display_title(
    session_id: str,
    meta: dict[str, Any],
    ui: dict[str, Any] | None,
) -> str:
    if ui:
        title = str(ui.get("title") or "").strip()
        if title:
            return title
    return str(meta.get("title") or session_id[:8])


def _session_current_cycle(meta: dict[str, Any]) -> int | None:
    for key in ("current_cycle", "current_cycle_number", "cycle"):
        value = meta.get(key)
        if isinstance(value, dict):
            value = value.get("number") or value.get("cycle")
        try:
            if value is not None:
                return max(0, int(value))
        except (TypeError, ValueError):
            pass
    chat_head = meta.get("chat_head")
    if isinstance(chat_head, dict):
        try:
            count = int(chat_head.get("message_count") or 0)
        except (TypeError, ValueError):
            count = 0
        if count > 0:
            return max(0, (count - 1) // 2)
    return None


def _meta_to_model(
    session_id: str,
    meta: dict[str, Any],
    session_ui_by_id: dict[str, dict[str, Any]] | None = None,
) -> SessionMeta:
    runtime = _runtime_registry.get(session_id)
    terminal = _session_terminal_chat_state(session_id)
    if not terminal.get("kind"):
        terminal = _session_chat_head_state(meta)
    ui = (
        session_ui_by_id.get(session_id)
        if session_ui_by_id is not None
        else _read_session_ui(session_id)
    )
    profile_snapshot = meta.get("profile_snapshot")
    profile_id = meta.get("profile_id")
    chat_head = meta.get("chat_head")
    branch_kind = str(meta.get("branch_kind")) if meta.get("branch_kind") else None
    auxiliary_kind = (
        _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
        if meta.get("auxiliary_kind")
        else None
    )
    title = _session_display_title(session_id, meta, ui)
    if branch_kind == "auxiliary" and auxiliary_kind:
        title = _auxiliary_title(auxiliary_kind)
    return SessionMeta(
        id=session_id,
        title=title,
        provider=meta.get("provider", "?"),
        scaffolds=meta.get("scaffolds", []),
        created_at=meta.get("created_at", 0),
        updated_at=meta.get("updated_at", 0),
        current_cycle=_session_current_cycle(meta),
        parent_id=str(meta.get("parent_id")) if meta.get("parent_id") else None,
        branch_id=str(meta.get("branch_id")) if meta.get("branch_id") else None,
        parent_branch_id=(
            str(meta.get("parent_branch_id")) if meta.get("parent_branch_id") else None
        ),
        branch_kind=branch_kind,
        auxiliary_kind=auxiliary_kind,
        target_branch_id=(
            str(meta.get("target_branch_id")) if meta.get("target_branch_id") else None
        ),
        fork_ref=dict(meta.get("fork_ref")) if isinstance(meta.get("fork_ref"), dict) else None,
        auxiliary_events=[
            dict(item) for item in meta.get("auxiliary_events", [])
            if isinstance(item, dict)
        ] if isinstance(meta.get("auxiliary_events"), list) else [],
        project_id=str(ui.get("project_id")) if ui and ui.get("project_id") else None,
        is_current=(session_id == _current_session_id),
        is_running=runtime.is_running if runtime is not None else False,
        active_task_id=runtime.active_task_id if runtime is not None else None,
        hydration_state=runtime.hydration_state if runtime is not None else None,
        provider_request_count=int(meta.get("provider_request_count") or 0),
        provider_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("provider_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("provider_request_counts_by_turn"), dict)
        else {},
        outbound_ai_request_count=int(meta.get("outbound_ai_request_count") or 0),
        outbound_ai_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("outbound_ai_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("outbound_ai_request_counts_by_turn"), dict)
        else {},
        awaiting_assistant=bool(terminal.get("awaiting_assistant")),
        terminal_chat_kind=terminal.get("kind"),
        terminal_chat_role=terminal.get("role"),
        terminal_tool_status=terminal.get("tool_status"),
        profile_id=str(profile_id) if isinstance(profile_id, str) and profile_id else None,
        profile_name=(
            str(profile_snapshot.get("name"))
            if isinstance(profile_snapshot, dict) and profile_snapshot.get("name")
            else None
        ),
        chat_head=dict(chat_head) if isinstance(chat_head, dict) else None,
        archived_at=(
            int(float(ui.get("archived_at")) * 1000)
            if ui and ui.get("archived_at") is not None
            else None
        ),
    )


def _session_terminal_chat_state(session_id: str) -> dict[str, Any]:
    """Classify the final durable chat row.

    If the terminal row is a user message or a terminal tool result, the
    assistant still owes the next assistant turn. This is deliberately based on
    the persisted UI row stream rather than process-local runtime flags so it
    survives reloads and crashed turns.
    """

    try:
        rows = SESSION_UI_CACHE.row_window(
            session_id,
            "chat",
            stick_to_end=True,
            before=1,
            after=0,
        )
    except Exception:
        logger.exception("[session] failed to read terminal chat row for %s", session_id)
        return {"awaiting_assistant": False}
    if not rows:
        return {"awaiting_assistant": False}

    row = rows[-1]
    payload = row.payload if isinstance(row.payload, dict) else {}
    if row.kind == "message":
        message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
        role = str(message.get("role") or "").lower()
        return {
            "awaiting_assistant": role in {"user", "tool"},
            "kind": "message",
            "role": role or None,
            "row_id": row.row_id,
            "seq": row.seq,
        }

    if row.kind == "tool_call":
        tool = payload.get("tool_call") if isinstance(payload.get("tool_call"), dict) else {}
        status = str(tool.get("status") or "").lower()
        return {
            "awaiting_assistant": status in {"done", "error"} or not status,
            "kind": "tool_call",
            "tool_status": status or None,
            "row_id": row.row_id,
            "seq": row.seq,
        }

    return {
        "awaiting_assistant": False,
        "kind": row.kind,
        "row_id": row.row_id,
        "seq": row.seq,
    }


def _session_chat_head_state(meta: dict[str, Any]) -> dict[str, Any]:
    chat_head = meta.get("chat_head")
    if not isinstance(chat_head, dict):
        return {"awaiting_assistant": False}
    role = str(chat_head.get("head_message_role") or "").lower()
    return {
        "awaiting_assistant": role in {"user", "tool"},
        "kind": "message" if role else None,
        "role": role or None,
        "row_id": chat_head.get("head_message_id"),
        "seq": chat_head.get("message_count"),
        "source": "chat_head",
    }


def _session_title_is_placeholder(session_id: str, meta: dict[str, Any]) -> bool:
    ui = _read_session_ui(session_id)
    if ui:
        source = str(ui.get("title_source") or "").strip()
        if source in ("manual", "semantic"):
            return False
        title = str(ui.get("title") or "").strip()
    else:
        title = str(meta.get("title") or "").strip()
        source = ""
    return source in ("", "placeholder", "derived") and (
        not title or title == "New session" or title.startswith("session ")
    )


def _is_placeholder_session_title(title: str) -> bool:
    cleaned = " ".join(str(title or "").split()).strip()
    return (
        not cleaned
        or cleaned == "New session"
        or cleaned.startswith("session ")
    )


def _messages_for_session_title(
    session_id: str,
    agent: LensAgent | None = None,
) -> list[dict[str, Any]]:
    if agent is not None:
        try:
            messages = agent.chat_messages()
            if messages:
                return messages
        except Exception:
            logger.exception("[session-title] failed to read live messages")
    try:
        rows = SESSION_UI_CACHE.row_window(
            session_id,
            "chat",
            stick_to_end=True,
            before=500,
            after=0,
        )
    except Exception:
        logger.exception("[session-title] failed to read chat rows for %s", session_id)
        return []
    messages: list[dict[str, Any]] = []
    for row in rows:
        if row.kind != "message":
            continue
        payload = row.payload if isinstance(row.payload, dict) else {}
        message = payload.get("message") if isinstance(payload.get("message"), dict) else None
        if message is not None:
            messages.append(message)
    return messages


def _session_has_title_signal(messages: list[dict[str, Any]]) -> bool:
    return any(
        str(message.get("role") or "").lower() in ("user", "assistant")
        and str(message.get("content") or "").strip()
        for message in messages
    )


SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT = 24000
SESSION_TITLE_MESSAGE_CHAR_LIMIT = 1600
SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS = 18
FAST_SESSION_TITLE_MODELS: dict[str, str] = {
    "anthropic": "claude-haiku-4-5",
    "anthropic-oauth": "claude-haiku-4-5",
    "codex-oauth": "gpt-5-mini",
    "gemini": "gemini-2.5-flash-lite",
    "gemini-oauth": "gemini-3.1-flash-lite-preview",
    "google": "gemini-2.5-flash-lite",
    "opencodego": "deepseek-v4-flash",
    "openai": "gpt-4o-mini",
}


def _fast_session_title_provider(provider_id: str) -> str:
    prefix, sep, model = provider_id.partition(":")
    if not sep:
        return provider_id
    fast_model = FAST_SESSION_TITLE_MODELS.get(prefix)
    if not fast_model or model == fast_model:
        return provider_id
    fast_provider = f"{prefix}:{fast_model}"
    logger.info("[session-title] routing title generation through fast model %s -> %s", provider_id, fast_provider)
    return fast_provider


def _title_transcript(messages: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    used = 0
    for message in messages:
        role = str(message.get("role") or "").lower()
        if role not in ("user", "assistant"):
            continue
        text = str(message.get("content") or "").strip()
        if not text:
            continue
        text = " ".join(text.split())
        if len(text) > SESSION_TITLE_MESSAGE_CHAR_LIMIT:
            text = text[:SESSION_TITLE_MESSAGE_CHAR_LIMIT].rstrip()
        line = f"{role}: {text}"
        remaining = SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT - used
        if remaining <= 0:
            break
        if len(line) > remaining:
            parts.append(line[:remaining].rstrip())
            break
        parts.append(line)
        used += len(line) + 1
    return "\n".join(parts)


def _fallback_title_from_messages(messages: list[dict[str, Any]]) -> str:
    for message in messages:
        if str(message.get("role") or "").lower() != "user":
            continue
        text = str(message.get("content") or "").strip()
        if not text:
            continue
        title = " ".join(text.splitlines()[0].split())
        return _clean_generated_title(title)
    return ""


def _clean_generated_title(title: str) -> str:
    cleaned = " ".join(str(title or "").split())
    cleaned = cleaned.strip(" \t\r\n\"'`.,:;!?")
    if not cleaned:
        return ""
    if len(cleaned) > 60:
        cleaned = cleaned[:60].rstrip(" -_/.,:;")
    return cleaned


def _semantic_provider_settings(provider_id: str) -> tuple[str, dict[str, Any]]:
    provider_id = _fast_session_title_provider(provider_id)
    if provider_id.startswith("anthropic-oauth:") and _cc is not None:
        creds = _cc.read_claude_code_credentials() or {}
        token = creds.get("accessToken")
        if token:
            return (
                provider_id.replace("anthropic-oauth:", "anthropic:", 1),
                {"oauth_requested": True, "auth_token": token, "api_key": None},
            )
    if provider_id.startswith("codex-oauth:") and _codex is not None:
        creds = _codex.read_codex_credentials() or {}
        token = creds.get("access_token")
        account_id = creds.get("account_id")
        if token and account_id:
            return (
                provider_id.replace("codex-oauth:", "openai:", 1),
                {
                    "codex_oauth": True,
                    "auth_token": token,
                    "account_id": account_id,
                    "api_key": None,
                },
            )
    if provider_id.startswith("gemini-oauth:") and _gemini is not None:
        creds = _gemini.read_gemini_credentials() or {}
        token = creds.get("access_token")
        if token:
            return (
                provider_id.replace("gemini-oauth:", "gemini:", 1),
                {
                    "gemini_oauth": True,
                    "auth_token": token,
                    "project_id": _gemini.resolve_project_id() or "",
                    "api_key": None,
                },
            )
    return provider_id, {}


def _semantic_generate_session_title(provider_id: str, transcript: str) -> str:
    from egregore.core.semantic_function import semantic

    provider, provider_config = _semantic_provider_settings(provider_id)

    @semantic(
        provider=provider,
        provider_config=provider_config,
        temperature=0.2,
        max_tokens=32,
        max_retries=1,
        use_schema_override=False,
    )
    def generate_title(chat_transcript: str) -> str:
        """Generate a concise title for this chat transcript.

        Rules:
        - 3 to 7 words.
        - Name the actual topic or task.
        - Do not use "New session".
        - Do not include quotes or trailing punctuation.
        - Return only the title.

        Transcript:
        {{chat_transcript}}"""
        ...

    return _clean_generated_title(generate_title(transcript))


async def _generate_session_title_meta(
    session_id: str,
    meta: dict[str, Any],
    agent: LensAgent | None = None,
    messages: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if messages is None:
        messages = _messages_for_session_title(session_id, agent)
    transcript = _title_transcript(messages)
    provider = str(meta.get("provider") or "")
    current_title = _session_display_title(session_id, meta, _read_session_ui(session_id))
    if not transcript:
        title = _fallback_title_from_messages(messages)
    else:
        try:
            title = await asyncio.wait_for(
                asyncio.to_thread(
                    _semantic_generate_session_title,
                    provider,
                    transcript,
                ),
                timeout=SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS,
            )
        except Exception:
            logger.exception("[session-title] semantic generation failed; using fallback")
            title = _fallback_title_from_messages(messages)

    title = _clean_generated_title(title)
    if _is_placeholder_session_title(title):
        if not _is_placeholder_session_title(current_title):
            logger.info(
                "[session-title] keeping existing title for %s after placeholder generation: %r",
                session_id,
                current_title,
            )
            return meta
        logger.info(
            "[session-title] no useful title generated for %s; leaving placeholder alone",
            session_id,
        )
        return meta

    _write_session_ui_title(session_id, title, "semantic")
    logger.info("[session-title] generated %s -> %r", session_id, title)
    return meta


async def _maybe_auto_generate_session_title(
    session_id: str,
    agent: LensAgent | None,
) -> bool:
    meta = _read_session_meta(SESSIONS_ROOT / session_id)
    if not meta or not _session_title_is_placeholder(session_id, meta):
        return False
    messages = _messages_for_session_title(session_id, agent)
    if not _session_has_title_signal(messages):
        return False
    try:
        await _generate_session_title_meta(session_id, meta, agent, messages=messages)
        return True
    except Exception:
        logger.exception("[session-title] auto generation failed")
        return False


async def _maybe_auto_generate_session_title_and_emit(
    session_id: str,
    agent: LensAgent | None,
    app_handle: AppHandle,
) -> None:
    changed = await _maybe_auto_generate_session_title(session_id, agent)
    if changed:
        _emit_change(app_handle, "sessions_changed", {
            "id": session_id,
            "title_generated": True,
        })


@commands.command()
async def list_sessions(app_handle: AppHandle) -> SessionListResult:
    """Browse saved sessions for the sidebar. Sorted by updated_at desc."""
    install_frontend_log_handler(app_handle)
    sessions: list[SessionMeta] = []
    auxiliary_by_key: dict[tuple[str, str, str], SessionMeta] = {}
    session_ui_by_id = _read_session_ui_map()
    if SESSIONS_ROOT.exists():
        for child in SESSIONS_ROOT.iterdir():
            if not child.is_dir():
                continue
            meta = _read_session_meta(child)
            if meta is None:
                continue
            # Skip stub metas — sessions that only have call_mode/updated_at
            # but no provider/scaffolds. These were created by a now-fixed
            # bug in _set_session_call_mode (writing partial meta before any
            # save_session ran). Listing them in the sidebar lets the user
            # click into an unloadable session, hence the visible symptom of
            # "needs to go to profiles first" + "notes is gone".
            if not meta.get("provider"):
                logger.debug("[session] skipping stub meta in %s", child.name)
                continue
            session = _meta_to_model(child.name, meta, session_ui_by_id)
            if session.branch_kind == "auxiliary":
                parent = session.parent_id or ""
                target = session.target_branch_id or parent
                aux = session.auxiliary_kind or "auxiliary"
                key = (parent, target, aux)
                previous = auxiliary_by_key.get(key)
                if previous is None or session.updated_at >= previous.updated_at:
                    auxiliary_by_key[key] = session
                continue
            sessions.append(session)
    sessions.extend(auxiliary_by_key.values())
    sessions.sort(key=lambda s: s.updated_at, reverse=True)
    return SessionListResult(
        sessions=sessions,
        current_session_id=_current_session_id,
    )


@commands.command()
async def get_session_details(
    body: SessionDetailsArgs,
    app_handle: AppHandle,
) -> SessionDetailsResult:
    """Return filesystem details for the active or requested session."""
    install_frontend_log_handler(app_handle)
    target_session_id = body.session_id or _current_session_id
    if not target_session_id:
        return SessionDetailsResult()
    session_dir = SESSIONS_ROOT / target_session_id
    meta = _read_session_meta(session_dir)
    raw_requests_path = None
    raw_request_count = None
    if meta:
        raw_requests_path = _resolve_session_sidecar_path(
            session_dir,
            meta.get("raw_requests_path") or meta.get("provider_requests_path"),
        )
        raw_request_count = _count_jsonl_records(raw_requests_path)
        meta = dict(meta)
        terminal = _session_terminal_chat_state(target_session_id)
        if not terminal.get("kind"):
            terminal = _session_chat_head_state(meta)
        meta["terminal_chat_state"] = terminal
    return SessionDetailsResult(
        session_id=target_session_id,
        directory=str(session_dir),
        exists=session_dir.exists(),
        meta=meta,
        raw_request_count=raw_request_count,
        raw_requests_path=str(raw_requests_path) if raw_requests_path else None,
    )


@commands.command()
async def list_projects(app_handle: AppHandle) -> ProjectListResult:
    """Browse saved project buckets for the sidebar."""
    install_frontend_log_handler(app_handle)
    return ProjectListResult(projects=_read_projects())


@commands.command()
async def create_project(
    body: CreateProjectArgs,
    app_handle: AppHandle,
) -> ProjectMeta:
    """Create a project bucket, or return the existing one by name."""
    install_frontend_log_handler(app_handle)
    project = _ensure_project(body.name)
    project_id = str(project["id"])
    meta = _project_meta_by_id(project_id) or ProjectMeta(
        id=project_id,
        name=str(project["name"]),
        created_at=int(float(project["created_at"]) * 1000),
        updated_at=int(float(project["updated_at"]) * 1000),
        session_count=0,
    )
    _emit_change(app_handle, "projects_changed", {
        "id": meta.id,
        "created": True,
    })
    return meta


@commands.command()
async def set_session_project(
    body: SetSessionProjectArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Attach a session to a project, creating the project by name if needed."""
    install_frontend_log_handler(app_handle)
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")

    project_id = body.project_id
    project_name_supplied = body.project_name is not None
    if project_name_supplied:
        project_name = _normalize_project_name(body.project_name or "")
        if project_name:
            project = _ensure_project(project_name)
            project_id = str(project["id"])
        else:
            project_id = None

    current_title = _session_display_title(
        body.session_id,
        meta,
        _read_session_ui(body.session_id),
    )
    _set_session_project(body.session_id, project_id, current_title)
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "project_changed": True,
    })
    _emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "session_id": body.session_id,
    })
    return _meta_to_model(body.session_id, meta)


@commands.command()
async def save_session(body: SaveSessionArgs, app_handle: AppHandle) -> SaveSessionResult:
    """Force-save the current agent state. Returns the session id (mints
    one if no session is bound yet) and the persisted metadata."""
    global _current_session_id
    target_session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(target_session_id)
    agent = runtime.agent if runtime is not None else _agent
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent or new_session first")
    if target_session_id is None:
        target_session_id = uuid.uuid4().hex
        runtime = _runtime_for(target_session_id)
        runtime.agent = agent
        runtime.profile_id = _active_profile_id
        if _current_session_id is None:
            _bind_current_runtime(target_session_id)
    profile_id, profile_data = _profile_bundle_for_execution(target_session_id)
    session_dir = SESSIONS_ROOT / target_session_id
    ensure_manifest(
        SESSIONS_ROOT,
        target_session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    meta = agent.save_session(session_dir, title=body.title)
    if body.title is not None and body.title.strip():
        _write_session_ui_title(target_session_id, body.title.strip(), "manual")
    if runtime is not None:
        runtime.agent = agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
        _cache_touch(target_session_id, agent)
    _write_session_profile_snapshot(target_session_id, profile_id, profile_data)
    _emit_change(app_handle, "sessions_changed", {"id": target_session_id})
    return SaveSessionResult(
        session_id=target_session_id,
        meta=_meta_to_model(target_session_id, meta),
    )


@commands.command()
async def load_session(body: LoadSessionArgs, app_handle: AppHandle) -> InitResult:
    """Hydrate or select the runtime for a saved session.

    This no longer shuts down the previously selected runtime. A session can
    keep running in the background while the user views or chats in another
    one; the legacy globals are updated only as a compatibility mirror for
    commands that are not session-scoped yet.
    """
    install_frontend_log_handler(app_handle)
    load_started_at = time.perf_counter()
    session_dir = SESSIONS_ROOT / body.session_id
    if not (session_dir / "meta.json").exists():
        raise RuntimeError(f"session not found: {body.session_id}")
    if not _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")

    global _agent, _current_session_id
    runtime = _runtime_for(body.session_id)
    runtime.hydration_state = "hydrating"

    # Hydrate the session under the profile it was saved with. If the
    # session has a `profile_id` stamped on it (post-save) and that
    # profile still exists, switch to it before the rebuild so scaffold
    # configs / instructions / agent_settings come from the right place.
    # Sessions saved before this stamp existed (legacy) keep whatever
    # profile is currently active — same as before.
    saved_meta = _read_session_meta(session_dir) or {}
    session_manifest = ensure_manifest(
        SESSIONS_ROOT,
        body.session_id,
        profile_id=str(saved_meta.get("profile_id"))
        if saved_meta.get("profile_id")
        else None,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    logger.debug(
        "[session] manifest session=%s agent=%s history=%s",
        session_manifest.session_id,
        session_manifest.agent_id,
        session_manifest.history_id,
    )
    saved_profile_id = saved_meta.get("profile_id")
    # Legacy sessions (saved before we started stamping profile_id) — fall
    # back to inferring the profile from saved provider+scaffolds, then
    # stamp it so the next load is a direct lookup.
    if not (isinstance(saved_profile_id, str) and saved_profile_id):
        inferred = _infer_profile_for_legacy_session(saved_meta)
        if inferred:
            saved_profile_id = inferred
            _stamp_session_profile(body.session_id, inferred)
            logger.info(
                "[session] inferred profile %s for legacy session %s",
                inferred, body.session_id,
            )

    profile_bundle = _session_profile_bundle(body.session_id)
    if profile_bundle is None:
        profile_bundle = _new_chat_profile_bundle()
    effective_profile_id, effective_profile = profile_bundle
    logger.info(
        "[session] hydrating %s with session profile %s (new-chat default remains %s)",
        body.session_id,
        effective_profile_id,
        _active_profile_id,
    )

    # Cache hit: pointer-swap the agent. Skips the full rebuild — restore
    # of a recently-loaded session goes from seconds to instant. The
    # cached agent already has its scaffolds, history, and IPS state
    # hydrated from the previous load, so all we do is unbind the
    # current one (without shutdown — it's still live in the cache) and
    # bind the cached one.
    cached = runtime.agent or _hydration_cache.get(body.session_id)
    if cached is not None and cached.agent_id != session_manifest.history_id:
        logger.warning(
            "[session] cache identity mismatch for %s: cached_agent=%s manifest_history=%s; forcing cold restore",
            body.session_id,
            cached.agent_id,
            session_manifest.history_id,
        )
        if runtime.agent is cached:
            runtime.agent = None
        _hydration_cache.pop(body.session_id, None)
        cached = None
    if cached is not None:
        if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
            raise RuntimeError(f"stale session navigation ignored: {body.session_id}")
        agent_settings = effective_profile.get("agent_settings") or {}
        if agent_settings:
            try:
                cached.update_settings(agent_settings)
            except Exception:
                logger.exception(
                    "Failed to apply agent_settings during cached load_session"
                )
        runtime.agent = cached
        runtime.profile_id = effective_profile_id
        runtime.hydration_state = "ready"
        _bind_current_runtime(body.session_id)
        # Refresh recency
        _cache_touch(body.session_id, cached)
        logger.info("[session] cache HIT %s", body.session_id)
        snapshot_started_at = time.perf_counter()
        snapshot = cached.snapshot(fast_usage=True, include_file_tree=False)
        logger.info(
            "[boot-timing] load_session cache snapshot session=%s took=%dms total=%dms",
            body.session_id,
            int((time.perf_counter() - snapshot_started_at) * 1000),
            int((time.perf_counter() - load_started_at) * 1000),
        )
        return InitResult(
            agent_id=cached.agent_id,
            provider=cached.provider,
            scaffolds=cached.scaffold_types,
            snapshot=snapshot,
            session_id=body.session_id,
            active_task_id=runtime.active_task_id,
            running=runtime.is_running,
            profile_id=effective_profile_id,
            profile_bundle=_normalise_profile_bundle(effective_profile_id, effective_profile),
        )

    # Cache miss: do the full restore path for this session only.
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")

    # Bind current session before restore, but hydrate using the session's
    # profile bundle rather than the global new-chat default.
    _current_session_id = body.session_id
    cfgs = effective_profile.get("scaffold_configs") or {}

    def factory(ids: list[str]) -> list[Any]:
        return _instantiate_scaffolds(ids, configs=cfgs, session_id=body.session_id)

    instructions = _compose_agent_instructions(effective_profile)
    restore_started_at = time.perf_counter()
    wrapper, meta = LensAgent.restore_session(
        session_dir,
        scaffold_factory=factory,
        instructions_override=instructions,
        agent_id_override=session_manifest.history_id,
    )
    agent_settings = effective_profile.get("agent_settings") or {}
    if agent_settings:
        try:
            wrapper.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to apply agent_settings during load_session")
    logger.info(
        "[boot-timing] restore_session session=%s took=%dms",
        body.session_id,
        int((time.perf_counter() - restore_started_at) * 1000),
    )
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        try:
            await wrapper.shutdown()
        except Exception:
            logger.exception("shutdown of stale loaded session failed")
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")
    runtime.agent = wrapper
    runtime.profile_id = effective_profile_id
    runtime.hydration_state = "ready"
    _bind_current_runtime(body.session_id)
    _cache_touch(body.session_id, wrapper)
    logger.info("[session] loaded %s (provider=%s, scaffolds=%s)",
                body.session_id, meta.get("provider"), meta.get("scaffolds"))

    snapshot_started_at = time.perf_counter()
    snapshot = wrapper.snapshot(fast_usage=True, include_file_tree=False)
    logger.info(
        "[boot-timing] load_session cold snapshot session=%s took=%dms total=%dms",
        body.session_id,
        int((time.perf_counter() - snapshot_started_at) * 1000),
        int((time.perf_counter() - load_started_at) * 1000),
    )
    return InitResult(
        agent_id=wrapper.agent_id,
        provider=wrapper.provider,
        scaffolds=wrapper.scaffold_types,
        snapshot=snapshot,
        session_id=body.session_id,
        active_task_id=runtime.active_task_id,
        running=runtime.is_running,
        profile_id=effective_profile_id,
        profile_bundle=_normalise_profile_bundle(effective_profile_id, effective_profile),
    )


@commands.command()
async def clear_current_session(body: NavigationArgs, app_handle: AppHandle) -> InitResult:
    """Select the unsaved draft lane without minting a session.

    New Chat is a navigation event, but not a persistence event: the first
    successful assistant reply is what should create the durable session.
    Still, the backend must hear about the navigation so an older in-flight
    load_session cannot finish late, rebind _current_session_id, and cause the
    next draft send to bleed into that restored session.
    """
    install_frontend_log_handler(app_handle)
    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    _bind_current_runtime(None)
    logger.info(
        "[session] selected draft lane (epoch=%s, client=%s)",
        body.navigation_epoch,
        body.navigation_client_id,
    )
    return InitResult(agent_id="", provider="", scaffolds=[], snapshot={}, session_id=None)


@commands.command()
async def new_session(body: InitArgs, app_handle: AppHandle) -> InitResult:
    """Mint a fresh blank session and bind it as current.

    The previous session runtime is left alone. If it has an active turn, that
    turn keeps running in its own SessionRuntime and its events remain tagged
    with the old session_id. The new session starts cold; first chat lazy-mounts
    an agent from the active profile.

    A stub meta.json is written immediately (provider/scaffolds from the
    active profile) so the new session shows up in the sidebar before
    any chat has occurred. agent_wrapper.save_session() will overwrite
    the stub with real data on the first auto-save.
    """
    install_frontend_log_handler(app_handle)
    global _agent, _current_session_id, _active_send_task, _active_send_task_id
    if not _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError("stale new-session navigation ignored")

    # Stamp the current profile snapshot immediately so a new chat owns
    # its starting profile from birth. The user can still change it before
    # or after the first message; apply_profile stamps the session again.
    # provider/scaffolds in the stub are placeholders so list_sessions
    # doesn't filter the entry out before the real save lands.
    profile_id, profile_data = _new_chat_profile_bundle()
    new_id = uuid.uuid4().hex
    session_dir = SESSIONS_ROOT / new_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    stub_meta = {
        "title": "New session",
        "provider": body.provider or profile_data.get("provider", ""),
        "scaffolds": list(body.scaffolds or profile_data.get("scaffolds") or []),
        "instructions": "",
        "history_path": "history.jsonl",
        "created_at": now,
        "updated_at": now,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    try:
        (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
        if profile_id:
            _write_session_profile_snapshot(new_id, profile_id, profile_data)
        ensure_manifest(
            SESSIONS_ROOT,
            new_id,
            profile_id=profile_id,
            scaffold_storage_root=str(session_dir / "scaffolds"),
        )
        SESSION_UI_CACHE.upsert_state(
            new_id,
            active_surface="chat",
            layout={},
            counters={"current_cycle": 0},
            selection={
                "profile_id": profile_id,
                "provider": stub_meta["provider"],
            },
            payload={"title": "New session"},
        )
        _record_and_emit_ui_event(
            app_handle,
            {
                "event_id": uuid.uuid4().hex,
                "session_id": new_id,
                "kind": "session_created",
                "turn_id": None,
                "cycle_id": None,
                "timestamp_ms": now,
                "payload": {
                    "title": "New session",
                    "provider": stub_meta["provider"],
                    "scaffolds": stub_meta["scaffolds"],
                },
            },
        )
        _write_session_ui_title(new_id, "New session", "placeholder")
    except Exception:
        logger.exception("Failed to write stub meta for new session %s", new_id)

    runtime = _runtime_for(new_id)
    runtime.agent = None
    runtime.active_task = None
    runtime.active_task_id = None
    runtime.profile_id = profile_id
    runtime.hydration_state = "cold"
    _bind_current_runtime(new_id)
    _emit_change(app_handle, "sessions_changed", {"id": new_id, "minted": True})
    logger.info("[session] minted blank %s, awaiting first chat", new_id)
    return InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
        session_id=new_id,
        profile_id=profile_id,
        profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
    )


@commands.command()
async def reserve_branch_session(
    body: ReserveBranchSessionArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Persist a branch session identity before rewind materialization.

    Lens creates branch UI optimistically, but every visible session id must
    exist on disk immediately so reloads, rail clicks, and background
    hydration never point at a ghost id. The later rewind_session call writes
    the real history into this same session id.
    """
    install_frontend_log_handler(app_handle)
    branch_session_id = body.branch_session_id.strip()
    if not branch_session_id:
        raise RuntimeError("branch_session_id cannot be empty")

    parent_meta: dict[str, Any] = {}
    parent_ui: dict[str, Any] | None = None
    parent_project_id: str | None = None
    if body.parent_session_id:
        parent_dir = SESSIONS_ROOT / body.parent_session_id
        parent_meta = _read_session_meta(parent_dir) or {}
        if not parent_meta:
            raise RuntimeError(f"parent session not found: {body.parent_session_id}")
        parent_ui = _read_session_ui(body.parent_session_id)
        parent_project_id = parent_ui.get("project_id") if parent_ui else None

    session_dir = SESSIONS_ROOT / branch_session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    existing_meta = _read_session_meta(session_dir) or {}
    now = int(time.time() * 1000)
    parent_title = (
        _session_display_title(body.parent_session_id, parent_meta, parent_ui)
        if body.parent_session_id and parent_meta
        else "session"
    )
    title = (body.title or "").strip() or f"Branch of {parent_title}"
    parent_profile_id = (
        parent_meta.get("profile_id")
        if isinstance(parent_meta.get("profile_id"), str)
        else None
    )
    default_profile_id, default_profile = _new_chat_profile_bundle()
    profile_id = parent_profile_id or default_profile_id
    profile_data = (
        _session_profile_bundle(body.parent_session_id)[1]
        if body.parent_session_id and _session_profile_bundle(body.parent_session_id) is not None
        else default_profile
    )
    provider = body.provider or parent_meta.get("provider") or profile_data.get("provider", "")
    scaffolds = list(body.scaffolds or parent_meta.get("scaffolds") or profile_data.get("scaffolds") or [])
    stub_meta = {
        **existing_meta,
        "title": title,
        "provider": provider,
        "scaffolds": scaffolds,
        "instructions": existing_meta.get("instructions", ""),
        "history_path": existing_meta.get("history_path", "history.jsonl"),
        "created_at": existing_meta.get("created_at", now),
        "updated_at": now,
        "parent_id": body.parent_session_id,
        "branch_id": existing_meta.get("branch_id") or branch_session_id,
        "parent_branch_id": existing_meta.get("parent_branch_id") or body.parent_session_id,
        "branch_kind": body.branch_kind or existing_meta.get("branch_kind") or "worker",
        "auxiliary_kind": body.auxiliary_kind or existing_meta.get("auxiliary_kind"),
        "target_branch_id": body.target_branch_id or existing_meta.get("target_branch_id"),
        "fork_ref": body.fork_ref or existing_meta.get("fork_ref"),
        "provider_request_count": existing_meta.get("provider_request_count", 0),
        "provider_request_counts_by_turn": existing_meta.get("provider_request_counts_by_turn", {}),
        "outbound_ai_request_count": existing_meta.get("outbound_ai_request_count", 0),
        "outbound_ai_request_counts_by_turn": existing_meta.get("outbound_ai_request_counts_by_turn", {}),
        "outbound_ai_request_log": existing_meta.get("outbound_ai_request_log", []),
    }
    if profile_id:
        stub_meta["profile_id"] = profile_id
        stub_meta["profile_snapshot"] = _normalise_profile_bundle(profile_id, profile_data)
    try:
        (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
        (session_dir / str(stub_meta["history_path"])).touch(exist_ok=True)
        _write_session_ui_title(branch_session_id, title, "placeholder")
        if parent_project_id:
            _set_session_project(branch_session_id, str(parent_project_id), title)
    except Exception:
        logger.exception("[branch] failed to reserve branch session %s", branch_session_id)
        raise

    runtime = _runtime_for(branch_session_id)
    runtime.agent = runtime.agent
    runtime.active_task = None
    runtime.active_task_id = None
    runtime.profile_id = profile_id
    runtime.hydration_state = "branching"
    _bind_current_runtime(branch_session_id)
    _emit_change(app_handle, "sessions_changed", {
        "id": branch_session_id,
        "parent_id": body.parent_session_id,
        "reserved": True,
    })
    logger.info(
        "[branch] reserved session branch=%s parent=%s title=%s",
        branch_session_id,
        body.parent_session_id,
        title,
    )
    return _meta_to_model(branch_session_id, stub_meta)


@commands.command()
async def rename_session(body: RenameSessionArgs, app_handle: AppHandle) -> SessionMeta:
    """Update Lens's UI title for a session. The agent restore sidecar
    stays in meta.json; app-owned display state lives in SQLite."""
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = body.title.strip()
    if not title:
        raise RuntimeError("title cannot be empty")
    _write_session_ui_title(body.session_id, title, "manual")
    _emit_change(app_handle, "sessions_changed", {"id": body.session_id})
    return _meta_to_model(body.session_id, meta)


@commands.command()
async def generate_session_title(
    body: GenerateSessionTitleArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Generate and store a Lens UI title for a session.

    Requires at least two user interactions so a brand-new chat remains
    "New session" until there is enough semantic signal.
    """
    install_frontend_log_handler(app_handle)
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    runtime = _runtime_for_optional(body.session_id)
    agent = runtime.agent if runtime is not None else None
    await _generate_session_title_meta(body.session_id, meta, agent)
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "title_generated": True,
    })
    return _meta_to_model(body.session_id, meta)


@commands.command()
async def archive_session(
    body: ArchiveSessionArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Archive or restore a session without deleting its files."""
    install_frontend_log_handler(app_handle)
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = _session_display_title(body.session_id, meta, _read_session_ui(body.session_id))
    _set_session_archived(body.session_id, body.archived, fallback_title=title)
    auxiliary_ids: list[str] = []
    if meta.get("branch_kind") != "auxiliary":
        auxiliary_ids = _set_auxiliary_children_archived(body.session_id, body.archived)
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    _emit_change(app_handle, "projects_changed", {
        "session_id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    return _meta_to_model(body.session_id, meta)


# --- Scaffold settings + instructions ---------------------------------------

@commands.command()
async def get_scaffold_schemas(app_handle: AppHandle) -> ScaffoldSchemasResult:
    """Return the configurable param schema for every registered scaffold.
    The Settings UI uses this to render dynamic forms — one section per
    scaffold, one input per field, kind drives the input type."""
    install_frontend_log_handler(app_handle)
    schemas: list[ScaffoldSchema] = []
    for sid, entry in _SCAFFOLD_REGISTRY.items():
        cls = _scaffold_class(sid)
        if cls is None:
            continue
        schemas.append(_scaffold_schema(sid, cls, entry))
    return ScaffoldSchemasResult(scaffolds=schemas)


def _read_session_call_mode(session_id: str | None) -> str | None:
    """Per-session default send mode, set when a profile is applied.
    None when no override exists — send_message then falls back to the
    SendArgs default ("call")."""
    if session_id is None:
        return None
    meta = _read_session_meta(SESSIONS_ROOT / session_id)
    if not meta:
        return None
    cm = meta.get("call_mode")
    return _normalise_call_mode(cm)


def _normalise_call_mode(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    match value.strip().lower():
        case "call" | "acall" | "events":
            return "call"
        case "stream" | "astream":
            return "stream"
        case _:
            return None


def _stamp_session_profile(session_id: str, profile_id: str) -> None:
    """Record the profile attached to one session.

    ``_active_profile_id`` is only the new-chat default. Existing sessions are
    profile-scoped: they carry their own profile id/snapshot and must not be
    restamped from whatever profile the user selected in another session while
    this one was running in the background.
    """
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        return
    meta["profile_id"] = profile_id
    snapshot = _profile_snapshot_for_session_stamp(session_id, profile_id)
    if snapshot is not None:
        meta["profile_snapshot"] = snapshot
    meta["updated_at"] = int(time.time() * 1000)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    except Exception:
        logger.exception("Failed to stamp profile_id on session %s", session_id)


def _normalise_profile_bundle(profile_id: str, bundle: dict[str, Any]) -> dict[str, Any]:
    out = _resolve_profile_scaffold_reference(dict(bundle))
    out["id"] = profile_id
    out["source_profile_id"] = profile_id
    out["call_mode"] = _normalise_call_mode(out.get("call_mode")) or "call"
    settings = dict(out.get("agent_settings") or {})
    auxiliaries = settings.get("auxiliaries")
    next_auxiliaries = dict(auxiliaries) if isinstance(auxiliaries, dict) else {}
    legacy_overseer_profile = settings.get("overseer_profile_id")
    legacy_overseer_enabled = bool(
        settings.get("enable_peer_auxiliaries")
        or settings.get("enable_overseer")
        or legacy_overseer_profile
    )
    if legacy_overseer_enabled and not next_auxiliaries.get("overseer"):
        next_auxiliaries["overseer"] = _normalise_overseer_profile_ref(
            legacy_overseer_profile
        )
    if not next_auxiliaries.get("overseer"):
        saved_profile = _read_profile(profile_id) if "_read_profile" in globals() else None
        saved_settings = (
            saved_profile.get("agent_settings")
            if isinstance(saved_profile, dict)
            else None
        )
        if isinstance(saved_settings, dict):
            saved_auxiliaries = saved_settings.get("auxiliaries")
            if isinstance(saved_auxiliaries, dict) and saved_auxiliaries.get("overseer"):
                next_auxiliaries["overseer"] = saved_auxiliaries["overseer"]
            elif (
                saved_settings.get("enable_peer_auxiliaries")
                or saved_settings.get("enable_overseer")
                or saved_settings.get("overseer_profile_id")
            ):
                next_auxiliaries["overseer"] = _normalise_overseer_profile_ref(
                    saved_settings.get("overseer_profile_id")
                )
    for key in list(settings):
        if (
            key == "enable_peer_auxiliaries"
            or key == "enable_overseer"
            or key == "overseer_profile_name"
            or key == "overseer_profile_id"
            or key == "overseer_private_scaffold_profile_id"
            or key.startswith("overseer_")
        ):
            settings.pop(key, None)
    settings["auxiliaries"] = next_auxiliaries
    out["agent_settings"] = settings
    out.setdefault("builtin", False)
    return out


def _normalise_overseer_profile_ref(profile_ref: Any) -> str:
    legacy_ref = str(profile_ref).strip() if isinstance(profile_ref, str) else ""
    if legacy_ref in {"", "default"}:
        return DEFAULT_OVERSEER_PROFILE_ID
    return legacy_ref


def _profile_auxiliaries(profile: dict[str, Any]) -> dict[str, Any]:
    settings = profile.get("agent_settings")
    if not isinstance(settings, dict):
        return {}
    auxiliaries = settings.get("auxiliaries")
    return dict(auxiliaries) if isinstance(auxiliaries, dict) else {}


def _write_session_profile_snapshot(
    session_id: str,
    profile_id: str,
    bundle: dict[str, Any],
) -> None:
    """Persist the runtime profile owned by one session.

    The saved profile library is just presets. Once a profile is loaded into a
    session, that session carries its own snapshot so later global/new-chat
    profile changes cannot mutate background or historical sessions.
    """
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        return
    snapshot = _normalise_profile_bundle(profile_id, bundle)
    meta["profile_id"] = profile_id
    meta["profile_snapshot"] = snapshot
    meta["provider"] = snapshot.get("provider", meta.get("provider", ""))
    meta["scaffolds"] = list(snapshot.get("scaffolds") or [])
    meta["instructions"] = snapshot.get("instructions", meta.get("instructions", ""))
    meta["call_mode"] = _normalise_call_mode(snapshot.get("call_mode")) or "call"
    meta["updated_at"] = int(time.time() * 1000)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        ensure_manifest(
            SESSIONS_ROOT,
            session_id,
            profile_id=profile_id,
            scaffold_storage_root=str(session_dir / "scaffolds"),
        )
    except Exception:
        logger.exception("Failed to write session profile snapshot for %s", session_id)
    runtime = _runtime_registry.get(session_id)
    if runtime is not None:
        runtime.profile_id = profile_id


def _profile_snapshot_for_session_stamp(session_id: str, profile_id: str) -> dict[str, Any] | None:
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    existing = meta.get("profile_snapshot")
    if (
        isinstance(existing, dict)
        and (existing.get("source_profile_id") == profile_id or existing.get("id") == profile_id)
    ):
        snapshot = dict(existing)
    elif profile_id == _active_profile_id:
        snapshot = _read_current_profile() or _read_profile(profile_id)
    else:
        snapshot = _read_profile(profile_id)
    if snapshot is None:
        return None
    return _normalise_profile_bundle(profile_id, snapshot)


def _session_profile_id(session_id: str | None) -> str | None:
    if not session_id:
        return None
    runtime = _runtime_registry.get(session_id)
    if runtime is not None and runtime.profile_id:
        return runtime.profile_id
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    profile_id = meta.get("profile_id")
    return profile_id if isinstance(profile_id, str) and profile_id else None


def _session_profile_bundle(session_id: str | None) -> tuple[str, dict[str, Any]] | None:
    if not session_id:
        return None
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    profile_id = meta.get("profile_id")
    if not isinstance(profile_id, str) or not profile_id:
        return None
    snapshot = meta.get("profile_snapshot")
    bundle = dict(snapshot) if isinstance(snapshot, dict) else (_read_profile(profile_id) or {})
    if not bundle:
        return None
    return profile_id, _normalise_profile_bundle(profile_id, bundle)


def _new_chat_profile_bundle() -> tuple[str, dict[str, Any]]:
    data = _read_current_profile()
    if data is None or data.get("source_profile_id") != _active_profile_id:
        _ensure_current_profile()
        data = _read_current_profile()
    if isinstance(data, dict) and data.get("source_profile_id") != _active_profile_id:
        data = _copy_profile_to_current(_active_profile_id)
    if data is None:
        fallback = _read_profile(DEFAULT_PROFILE_ID)
        if fallback is None:
            raise RuntimeError("no current profile and default profile missing")
        data = fallback
    return _active_profile_id, _normalise_profile_bundle(_active_profile_id, data)


def _profile_bundle_for_execution(session_id: str | None = None) -> tuple[str, dict[str, Any]]:
    scoped = _session_profile_bundle(session_id)
    if scoped is not None:
        return scoped
    return _new_chat_profile_bundle()


def _infer_profile_for_legacy_session(meta: dict[str, Any]) -> str | None:
    """For sessions saved before we started stamping profile_id, find the
    profile that matches their saved provider + scaffolds. Returns None
    when no profile matches — caller keeps the current active profile.

    Matching rules: same provider, same scaffold set. If multiple
    profiles match, prefer a non-default match (custom profile beats
    the boilerplate default). Ties within that bucket pick the first."""
    saved_provider = meta.get("provider")
    if not saved_provider:
        return None
    saved_scaffolds = set(meta.get("scaffolds") or [])
    if not PROFILES_ROOT.exists():
        return None
    matches: list[str] = []
    for child in PROFILES_ROOT.iterdir():
        if not child.is_dir():
            continue
        pid = child.name
        data = _read_profile(pid)
        if not data:
            continue
        if data.get("provider") != saved_provider:
            continue
        if set(data.get("scaffolds") or []) != saved_scaffolds:
            continue
        matches.append(pid)
    if not matches:
        return None
    non_default = [pid for pid in matches if pid != DEFAULT_PROFILE_ID]
    return non_default[0] if non_default else matches[0]


def _set_session_call_mode(session_id: str, call_mode: str) -> None:
    """Update the per-session call_mode override.

    Only persists when a real session meta already exists. Skipping the
    create-empty-meta path on purpose: writing a stub `{call_mode, updated_at}`
    file for a session that has never been saved produced a ghost session in
    the sidebar that LOAD-ed with no provider, no scaffolds, no history. The
    user reported "notes is gone" + "needs to go to profiles first" — that
    was the symptom. The call_mode for a never-saved session is recovered
    on the first real save_session by the merge-from-prior logic there.
    """
    call_mode = _normalise_call_mode(call_mode) or "call"
    session_dir = SESSIONS_ROOT / session_id
    meta_path = session_dir / "meta.json"
    if not meta_path.exists():
        # Defer until save_session writes the full meta. Persist the
        # intent in process state so save_session can pick it up.
        _pending_call_mode[session_id] = call_mode
        return
    meta = _read_session_meta(session_dir) or {}
    meta["call_mode"] = call_mode
    meta["updated_at"] = int(time.time() * 1000)
    meta_path.write_text(json.dumps(meta, indent=2))


# Pending call_mode overrides for sessions that haven't been saved yet.
# Drained by save_session at the next full write so the override survives.
_pending_call_mode: dict[str, str] = {}


@commands.command()
async def get_scaffold_configs(app_handle: AppHandle) -> ScaffoldConfigsResult:
    """Return the current profile's per-scaffold configs.
    Empty dict for any scaffold the user hasn't customized."""
    _, data = _profile_bundle_for_execution(_current_session_id)
    return ScaffoldConfigsResult(configs=data.get("scaffold_configs") or {})


async def _apply_current_scaffold_profile(
    bundle: ScaffoldProfileBundle, app_handle: AppHandle
) -> InitResult:
    global _agent, _current_session_id

    _write_current_scaffold_profile(bundle)
    profile_id, current_profile = _profile_bundle_for_execution(_current_session_id)
    current_profile = dict(current_profile)
    current_profile["scaffold_profile_id"] = bundle.id
    current_profile["scaffolds"] = list(bundle.scaffolds or [])
    current_profile["scaffold_configs"] = bundle.scaffold_configs or {}
    current_profile["scaffold_instruction_profile_name"] = bundle.instruction_profile_name
    current_profile["scaffold_instructions"] = bundle.instructions or ""
    current_profile["scaffold_profile_updated_at"] = int(time.time() * 1000)
    current_profile["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        _write_session_profile_snapshot(_current_session_id, profile_id, current_profile)
    else:
        _write_current_profile(current_profile)
    _cache_evict_by_profile(profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "scaffold_profiles_changed", {"id": bundle.id, "current": True})
    _emit_change(app_handle, "profiles_changed", {"id": profile_id, "current": True})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": profile_id})

    if _agent is None:
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if _current_session_id is None:
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during scaffold profile apply(unbound) failed")
        _agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = _agent.provider
    instructions = _compose_agent_instructions(current_profile)
    agent_settings = current_profile.get("agent_settings") or {}
    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _read_session_meta(session_dir) or {}
    history_path = meta.get("history_path")

    try:
        await _agent.shutdown()
    except Exception:
        logger.exception("shutdown during scaffold profile apply failed")

    scaffold_instances = _instantiate_scaffolds(
        bundle.scaffolds, configs=bundle.scaffold_configs, session_id=_current_session_id,
    )
    _agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        auxiliaries=_profile_auxiliaries(current_profile),
    )
    _seed_default_cwd(_agent)
    if agent_settings:
        try:
            _agent.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to re-apply agent_settings after scaffold profile apply")
    if history_path and Path(history_path).exists():
        try:
            _agent._agent.history.load_history(history_path)
        except Exception:
            logger.exception("history reload after scaffold profile apply failed")
    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None:
        runtime.agent = _agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
    _cache_touch(_current_session_id, _agent)

    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
    )


@commands.command()
async def list_scaffold_profiles(app_handle: AppHandle) -> ScaffoldProfileListResult:
    install_frontend_log_handler(app_handle)
    profiles: list[ScaffoldProfileMeta] = []
    if SCAFFOLD_PROFILES_ROOT.exists():
        for child in SCAFFOLD_PROFILES_ROOT.iterdir():
            if not (child.is_file() and child.suffix == ".json"):
                continue
            if _is_generated_scaffold_profile_id(child.stem):
                continue
            data = _read_scaffold_profile(child.stem)
            if data is None:
                continue
            profiles.append(_scaffold_profile_to_meta(data))
    profiles.sort(key=lambda p: p.updated_at, reverse=True)
    return ScaffoldProfileListResult(profiles=profiles)


@commands.command()
async def get_active_scaffold_profile(app_handle: AppHandle) -> ActiveScaffoldProfileResult:
    bundle = _current_scaffold_profile_bundle()
    return ActiveScaffoldProfileResult(profile_id=bundle.id, bundle=bundle)


@commands.command()
async def get_scaffold_profile(
    body: GetScaffoldProfileArgs, app_handle: AppHandle
) -> ScaffoldProfileBundle:
    data = _read_scaffold_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
    return ScaffoldProfileBundle.model_validate(data)


@commands.command()
async def save_scaffold_profile_bundle(
    body: SaveScaffoldProfileBundleArgs, app_handle: AppHandle
) -> ScaffoldProfileMeta:
    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    existing = _read_scaffold_profile(profile_id)
    instruction_profile_name = (
        body.instruction_profile_name
        if _body_has_field(body, "instruction_profile_name")
        else (existing.get("instruction_profile_name") if existing else None)
    ) or "Default scaffold instructions"
    instructions = (
        body.instructions
        if _body_has_field(body, "instructions")
        else (existing.get("instructions") if existing else DEFAULT_SCAFFOLD_INSTRUCTIONS)
    )
    bundle = ScaffoldProfileBundle(
        id=profile_id,
        name=body.name,
        scaffolds=list(body.scaffolds or []),
        scaffold_configs=body.scaffold_configs or {},
        instruction_profile_name=instruction_profile_name,
        instructions=instructions,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=int(existing.get("created_at", now)) if existing else now,
        updated_at=now,
    )
    _write_scaffold_profile(profile_id, bundle.model_dump())
    _emit_change(app_handle, "scaffold_profiles_changed", {"id": profile_id})
    return _scaffold_profile_to_meta(bundle.model_dump())


@commands.command()
async def save_current_scaffold_profile_bundle(
    body: SaveScaffoldProfileBundleArgs, app_handle: AppHandle
) -> ActiveScaffoldProfileResult:
    now = int(time.time() * 1000)
    current = _current_scaffold_profile_bundle()
    instruction_profile_name = (
        body.instruction_profile_name
        if _body_has_field(body, "instruction_profile_name")
        else current.instruction_profile_name
    ) or "Default scaffold instructions"
    instructions = (
        body.instructions
        if _body_has_field(body, "instructions")
        else current.instructions
    )
    bundle = ScaffoldProfileBundle(
        id=body.profile_id or current.id,
        name=body.name,
        scaffolds=list(body.scaffolds or []),
        scaffold_configs=body.scaffold_configs or {},
        instruction_profile_name=instruction_profile_name,
        instructions=instructions,
        builtin=current.builtin,
        created_at=current.created_at or now,
        updated_at=now,
    )
    await _apply_current_scaffold_profile(bundle, app_handle)
    return ActiveScaffoldProfileResult(profile_id=bundle.id, bundle=bundle)


@commands.command()
async def apply_scaffold_profile(
    body: ApplyScaffoldProfileArgs, app_handle: AppHandle
) -> InitResult:
    data = _read_scaffold_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
    bundle = ScaffoldProfileBundle.model_validate(data)
    return await _apply_current_scaffold_profile(bundle, app_handle)


@commands.command()
async def delete_scaffold_profile(body: DeleteProfileArgs, app_handle: AppHandle) -> bool:
    """Remove a saved scaffold profile. Refuses builtin/default profiles."""
    data = _read_scaffold_profile(body.profile_id)
    if data is None:
        return False
    if body.profile_id == DEFAULT_SCAFFOLD_PROFILE_ID or data.get("builtin"):
        raise RuntimeError(f"cannot delete builtin scaffold profile: {body.profile_id}")
    path = _scaffold_profile_path(body.profile_id)
    try:
        path.unlink(missing_ok=True)
        if _active_scaffold_profile_id() == body.profile_id:
            _set_active_scaffold_profile_id(DEFAULT_SCAFFOLD_PROFILE_ID)
        _emit_change(app_handle, "scaffold_profiles_changed", {
            "id": body.profile_id,
            "deleted": True,
        })
        return True
    except Exception:
        logger.exception("Failed to delete scaffold profile %s", body.profile_id)
        return False


@commands.command()
async def update_scaffold_configs(
    body: UpdateScaffoldConfigsArgs, app_handle: AppHandle
) -> InitResult:
    """Persist new scaffold configs into the current profile. If a live
    agent is bound, rebuild it with the new configs;
    otherwise just write to disk and bail — the next agent boot will
    read the fresh values. Means the user can tweak settings without
    needing an agent mounted (e.g. before sending the first message).

    Scaffold params are constructor kwargs and aren't mutable on a live
    instance, so applying changes to a running agent still requires a
    rebuild + history reload.
    """
    global _agent, _current_session_id

    # Persist into the selected session profile, or into the new-chat default
    # when no session is selected.
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    if profile_data is not None:
        profile_data = dict(profile_data)
        profile_data["scaffold_configs"] = body.configs
        profile_data["scaffold_profile_updated_at"] = int(time.time() * 1000)
        profile_data["updated_at"] = int(time.time() * 1000)
        profile_data["id"] = profile_id
        profile_data["source_profile_id"] = profile_id
        if _current_session_id is not None:
            _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
        else:
            _write_current_profile(profile_data)

    # Invalidate cached agents from OTHER sessions stamped with this
    # profile — their scaffold configs are now stale.
    _cache_evict_by_profile(profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": profile_id})

    if _agent is None:
        # No live agent — just persisted to disk. Return an empty
        # InitResult so the frontend doesn't choke on the response shape.
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if _current_session_id is None:
        # Profile/settings edits should never mint a chat session. If a
        # scratch agent was booted without a bound session, drop it and let the
        # next send lazy-mount from the updated profile.
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during update_scaffold_configs(unbound) failed")
        _agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = _agent.provider
    scaffold_ids = list(_agent.scaffold_types)

    _hydration_cache.pop(_current_session_id, None)

    try:
        await _agent.shutdown()
    except Exception:
        logger.exception("shutdown during update_scaffold_configs failed")

    scaffold_instances = _instantiate_scaffolds(
        scaffold_ids, configs=body.configs, session_id=_current_session_id,
    )
    _agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=_compose_agent_instructions(profile_data),
        auxiliaries=_profile_auxiliaries(profile_data or {}),
    )
    # Re-apply the active profile's agent_settings so they survive rebuilds.
    if profile_data is not None:
        agent_settings = profile_data.get("agent_settings") or {}
        if agent_settings:
            try:
                _agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to re-apply agent_settings after scaffold rebuild")

    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _read_session_meta(session_dir) or {}
    history_path = meta.get("history_path")
    if history_path and Path(history_path).exists():
        try:
            _agent._agent.history.load_history(history_path)
        except Exception:
            logger.exception("history reload after rebuild failed")

    _cache_touch(_current_session_id, _agent)

    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
    )


# Instructions live in the current profile's `instructions.md`. The legacy
# per-session .md path is gone — current profile is the runtime source.
# Backwards-compat: the old default-instructions.md (if present) gets
# absorbed into the bootstrapped default profile by _ensure_default_profile.

@commands.command()
async def get_instructions(app_handle: AppHandle) -> InstructionsResult:
    """Read the current profile's system instructions."""
    if _current_session_id is not None:
        profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
        path = SESSIONS_ROOT / _current_session_id / "meta.json"
        content = profile_data.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK
    else:
        path = _current_profile_instructions_path()
        content = _active_profile_instructions()
    return InstructionsResult(content=content, path=str(path))


@commands.command()
async def update_instructions(
    body: UpdateInstructionsArgs, app_handle: AppHandle
) -> InstructionsResult:
    """Write instructions to current/instructions.md and hot-apply to the
    running agent. This does not mutate a saved profile preset."""
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    profile_data = dict(profile_data)
    profile_data["instructions"] = body.content
    profile_data["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        path = SESSIONS_ROOT / _current_session_id / "meta.json"
        _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
    else:
        path = _current_profile_instructions_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        _write_current_profile(profile_data)

    if _agent is not None:
        try:
            _agent.update_settings({"instructions": body.content})
        except Exception:
            logger.exception("Failed to apply instructions to running agent")

    # Drop cached agents from other sessions stamped with this profile —
    # their composed instructions are now stale.
    _cache_evict_by_profile(profile_id, except_session=_current_session_id)

    _emit_change(app_handle, "instructions_changed", {"profile_id": profile_id})
    return InstructionsResult(content=body.content, path=str(path))


# --- Agent-level settings --------------------------------------------------
#
# Exposes LensAgent.SETTINGS_FIELDS to the frontend so the Settings UI can
# tune mutable agent config (max_tool_hops, max_tool_executions, etc.)
# without rebuilding the agent. Per-scaffold params still come from
# get_scaffold_schemas / update_scaffold_configs.

class AgentSettingsResult(BaseModel):
    # Flat dict of field → value. Includes immutable read-only fields
    # (provider, scaffolds) so the UI can display them; only the
    # mutable subset is honored by update_agent_settings.
    settings: dict[str, Any]
    mutable_fields: list[str]


class UpdateAgentSettingsArgs(BaseModel):
    updates: dict[str, Any]


@commands.command()
async def get_agent_settings(app_handle: AppHandle) -> AgentSettingsResult:
    """Read the running agent's mutable config. Empty when no agent."""
    if _agent is None:
        return AgentSettingsResult(settings={}, mutable_fields=list(LensAgent.SETTINGS_FIELDS))
    return AgentSettingsResult(
        settings=_agent.get_settings(),
        mutable_fields=list(LensAgent.SETTINGS_FIELDS),
    )


@commands.command()
async def update_agent_settings(
    body: UpdateAgentSettingsArgs, app_handle: AppHandle
) -> AgentSettingsResult:
    """Persist mutable-field updates into the current profile's
    agent_settings. If a live agent is bound, also hot-apply to it.
    No agent required — settings can be edited before the agent boots
    and the next init will read them from current/."""
    # Persist the SETTINGS_FIELDS subset into the selected session profile, or
    # into the new-chat default when no session is selected.
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    durable: dict[str, Any] = {}
    if profile_data is not None:
        profile_data = dict(profile_data)
        durable = profile_data.get("agent_settings") or {}
        for k, v in body.updates.items():
            if k in LensAgent.SETTINGS_FIELDS:
                durable[k] = v
        profile_data["agent_settings"] = durable
        profile_data["updated_at"] = int(time.time() * 1000)
        try:
            if _current_session_id is not None:
                _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
            else:
                _write_current_profile(profile_data)
        except Exception:
            logger.exception("Failed to persist agent_settings into profile")

    # Hot-apply to running agent if one exists.
    settings: dict[str, Any] = durable
    if _agent is not None:
        try:
            settings = _agent.update_settings(body.updates)
        except Exception:
            logger.exception("Failed to apply agent_settings to running agent")

    # Drop cached agents from other sessions stamped with this profile —
    # their agent_settings (max_tool_hops, etc.) are now stale.
    _cache_evict_by_profile(profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": profile_id})
    return AgentSettingsResult(
        settings=settings,
        mutable_fields=list(LensAgent.SETTINGS_FIELDS),
    )


@commands.command()
async def delete_session(body: DeleteSessionArgs, app_handle: AppHandle) -> bool:
    """Drop a session folder + its referenced history file. Irreversible —
    UI should confirm before invoking."""
    import shutil
    session_dir = SESSIONS_ROOT / body.session_id
    if not session_dir.exists():
        return False
    ui = _read_session_ui(body.session_id)
    if not ui or ui.get("archived_at") is None:
        raise RuntimeError("archive the session before deleting it")

    # Best-effort: also drop the history JSON outside the session folder
    meta = _read_session_meta(session_dir)
    if meta and meta.get("history_path"):
        hp = Path(meta["history_path"])
        if hp.exists() and hp.is_file():
            try:
                hp.unlink()
            except Exception:
                logger.exception("Failed to delete history file %s", hp)

    try:
        shutil.rmtree(session_dir)
    except Exception:
        logger.exception("Failed to delete session dir %s", session_dir)
        return False

    # Drop any cached/runtime entry for this session.
    _hydration_cache.pop(body.session_id, None)
    _delete_session_ui(body.session_id)
    _delete_cached_scaffolds_sql(body.session_id)
    runtime = _runtime_registry.pop(body.session_id, None)

    global _current_session_id, _agent
    deleted_current = _current_session_id == body.session_id
    if runtime is not None and runtime.active_task is not None and not runtime.active_task.done():
        runtime.active_task.cancel()
        runtime.active_task = None
        runtime.active_task_id = None
    if deleted_current:
        # Tear down the live agent too — it's still bound to the
        # now-gone session's history. Without this, the next chat
        # auto-mints a new session id but the agent's in-memory
        # ProviderThread still carries the deleted conversation, so
        # the UI sees a "deleted" session that just got replayed.
        agent = runtime.agent if runtime is not None else _agent
        if agent is not None:
            try:
                await agent.shutdown()
            except Exception:
                logger.exception("shutdown during delete_session(current) failed")
        _bind_current_runtime(None)
    elif runtime is not None and runtime.agent is not None:
        try:
            await runtime.agent.shutdown()
        except Exception:
            logger.exception("shutdown during delete_session(background) failed")
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id, "deleted": True, "was_current": deleted_current,
    })
    _emit_change(app_handle, "projects_changed", {
        "session_id": body.session_id,
        "deleted": True,
    })
    return True


# --- Profile storage --------------------------------------------------------
#
# Each profile is a directory `profiles/<id>/` with two files:
#   profile.json       — structured settings (provider, scaffolds, configs,
#                        call_mode, agent_settings, name, timestamps, etc.)
#   instructions.md    — long-form markdown system prompt
#
# VS-Code-style: small structured config alongside roomy prose. The two
# halves are recombined into one ProfileBundle over the IPC wire so the UI
# treats them as a single object.
#
# Saved profiles are presets. Lens runs from a mutable `current/` copy so
# Settings edits do not mutate a saved profile unless the user explicitly
# saves back to one.

PROFILES_ROOT = LENS_DATA_HOME / "profiles"
PROFILES_ROOT.mkdir(parents=True, exist_ok=True)

SCAFFOLD_PROFILES_ROOT = LENS_DATA_HOME / "scaffold_profiles"
SCAFFOLD_PROFILES_ROOT.mkdir(parents=True, exist_ok=True)

CURRENT_PROFILE_ROOT = LENS_DATA_HOME / "current"
LENS_STATE_PATH = LENS_DATA_HOME / "state.json"

DEFAULT_PROFILE_ID = "default"
DEFAULT_SCAFFOLD_PROFILE_ID = "default"
DEFAULT_OVERSEER_PROFILE_ID = "overseer-default"


def _profile_dir(profile_id: str) -> Path:
    return PROFILES_ROOT / profile_id


def _profile_json_path(profile_id: str) -> Path:
    return _profile_dir(profile_id) / "profile.json"


def _profile_instructions_path(profile_id: str) -> Path:
    return _profile_dir(profile_id) / "instructions.md"


def _current_profile_json_path() -> Path:
    return CURRENT_PROFILE_ROOT / "profile.json"


def _current_profile_instructions_path() -> Path:
    return CURRENT_PROFILE_ROOT / "instructions.md"


def _scaffold_profile_path(profile_id: str) -> Path:
    return SCAFFOLD_PROFILES_ROOT / f"{profile_id}.json"


def _is_generated_scaffold_profile_id(profile_id: str) -> bool:
    return (
        profile_id != DEFAULT_SCAFFOLD_PROFILE_ID
        and (profile_id == "default-scaffolds" or profile_id.endswith("-scaffolds"))
    )


def _read_profile(profile_id: str) -> dict[str, Any] | None:
    """Load a profile from `profiles/<id>/`, recombining JSON + .md into one
    dict. Returns None if the directory doesn't exist or the JSON is unreadable.
    """
    json_path = _profile_json_path(profile_id)
    if not json_path.exists():
        return None
    try:
        data = json.loads(json_path.read_text())
    except Exception:
        logger.exception("Failed to read profile json %s", json_path)
        return None
    md_path = _profile_instructions_path(profile_id)
    if md_path.exists():
        try:
            data["instructions"] = md_path.read_text()
        except Exception:
            logger.exception("Failed to read profile instructions %s", md_path)
            data.setdefault("instructions", "")
    else:
        data.setdefault("instructions", "")
    return data


def _write_profile(profile_id: str, data: dict[str, Any]) -> None:
    """Persist a profile to `profiles/<id>/`. Splits `instructions` out of
    the JSON and writes it to instructions.md; the rest goes to profile.json.
    """
    profile_dir = _profile_dir(profile_id)
    profile_dir.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    instructions = payload.pop("instructions", "")
    payload["id"] = profile_id
    _profile_json_path(profile_id).write_text(json.dumps(payload, indent=2))
    _profile_instructions_path(profile_id).write_text(instructions or "")


def _read_profile_from_paths(json_path: Path, md_path: Path) -> dict[str, Any] | None:
    if not json_path.exists():
        return None
    try:
        data = json.loads(json_path.read_text())
    except Exception:
        logger.exception("Failed to read profile json %s", json_path)
        return None
    if md_path.exists():
        try:
            data["instructions"] = md_path.read_text()
        except Exception:
            logger.exception("Failed to read profile instructions %s", md_path)
            data.setdefault("instructions", "")
    else:
        data.setdefault("instructions", "")
    return data


def _write_profile_to_paths(json_path: Path, md_path: Path, data: dict[str, Any]) -> None:
    json_path.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    instructions = payload.pop("instructions", "")
    json_path.write_text(json.dumps(payload, indent=2))
    md_path.write_text(instructions or "")


def _read_current_profile() -> dict[str, Any] | None:
    return _read_profile_from_paths(_current_profile_json_path(), _current_profile_instructions_path())


def _write_current_profile(data: dict[str, Any]) -> None:
    payload = dict(data)
    payload["id"] = _active_profile_id
    payload.setdefault("source_profile_id", _active_profile_id)
    _write_profile_to_paths(
        _current_profile_json_path(),
        _current_profile_instructions_path(),
        payload,
    )


def _copy_profile_to_current(profile_id: str) -> dict[str, Any]:
    profile = _read_profile(profile_id)
    if profile is None:
        raise RuntimeError(f"profile not found: {profile_id}")
    now = int(time.time() * 1000)
    current = _resolve_profile_scaffold_reference(profile)
    current["id"] = profile_id
    current["source_profile_id"] = profile_id
    current["loaded_at"] = now
    scaffold_profile = _read_scaffold_profile(current.get("scaffold_profile_id") or DEFAULT_SCAFFOLD_PROFILE_ID) or {}
    current.setdefault("scaffold_profile_name", scaffold_profile.get("name") or "Current scaffolds")
    current.setdefault("scaffold_profile_created_at", scaffold_profile.get("created_at") or now)
    current.setdefault("scaffold_profile_updated_at", scaffold_profile.get("updated_at") or now)
    _write_current_profile(current)
    if isinstance(current.get("scaffold_profile_id"), str):
        _set_active_scaffold_profile_id(current["scaffold_profile_id"])
    return current


def _ensure_current_profile() -> None:
    current = _read_current_profile()
    if isinstance(current, dict) and current.get("source_profile_id") == _active_profile_id:
        return
    try:
        _copy_profile_to_current(_active_profile_id)
    except Exception:
        logger.exception("Failed to initialize current profile from %s", _active_profile_id)
        _copy_profile_to_current(DEFAULT_PROFILE_ID)


def _delete_profile_dir(profile_id: str) -> bool:
    import shutil
    pdir = _profile_dir(profile_id)
    if not pdir.exists():
        return False
    shutil.rmtree(pdir)
    return True


def _profile_to_meta(profile: dict[str, Any]) -> ProfileMeta:
    return ProfileMeta(
        id=profile.get("id", ""),
        name=profile.get("name", "(unnamed)"),
        provider=profile.get("provider", "?"),
        scaffold_profile_id=profile.get("scaffold_profile_id"),
        scaffolds=profile.get("scaffolds", []),
        created_at=profile.get("created_at", 0),
        updated_at=profile.get("updated_at", 0),
    )


def _read_scaffold_profile(profile_id: str) -> dict[str, Any] | None:
    path = _scaffold_profile_path(profile_id)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
    except Exception:
        logger.exception("Failed to read scaffold profile %s", path)
        return None
    data["id"] = profile_id
    data.setdefault("scaffolds", [])
    data.setdefault("scaffold_configs", {})
    data.setdefault("instruction_profile_name", "Default scaffold instructions")
    data.setdefault("instructions", DEFAULT_SCAFFOLD_INSTRUCTIONS)
    data.setdefault("builtin", False)
    return data


def _write_scaffold_profile(profile_id: str, data: dict[str, Any]) -> None:
    payload = dict(data)
    payload["id"] = profile_id
    SCAFFOLD_PROFILES_ROOT.mkdir(parents=True, exist_ok=True)
    _scaffold_profile_path(profile_id).write_text(json.dumps(payload, indent=2))


def _scaffold_profile_to_meta(profile: dict[str, Any]) -> ScaffoldProfileMeta:
    return ScaffoldProfileMeta(
        id=profile.get("id", ""),
        name=profile.get("name", "(unnamed)"),
        scaffolds=list(profile.get("scaffolds") or []),
        instruction_profile_name=profile.get("instruction_profile_name") or None,
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
        builtin=bool(profile.get("builtin", False)),
    )


def _default_overseer_system_message() -> str:
    try:
        from egregore.core.agent.auxilliary.prompts import load_auxiliary_prompt

        return load_auxiliary_prompt("overseer.md")
    except Exception:
        logger.exception("Failed to load bundled Overseer prompt")
        return (
            "You are the Overseer, an auxiliary reviewer for the active worker. "
            "Inspect the current work, surface risks, and propose concrete next steps."
        )


def _overseer_profile_system_message(profile: dict[str, Any]) -> str:
    message = profile.get("system_message")
    if isinstance(message, str) and message.strip():
        return message

    prompt_path = profile.get("prompt_path")
    if isinstance(prompt_path, str) and prompt_path:
        try:
            return Path(prompt_path).expanduser().read_text(encoding="utf-8")
        except Exception:
            logger.exception("Failed to read legacy overseer prompt path %s", prompt_path)

    return _default_overseer_system_message()


def _egregore_auxiliary_prompt_dir() -> Path:
    from egregore import profiles

    path = profiles.config_root() / "profiles" / "auxiliary-prompts"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _materialize_overseer_prompt(profile: dict[str, Any], profile_id: str | None) -> str:
    prompt_id = profile_id or str(profile.get("id") or "current")
    path = _egregore_auxiliary_prompt_dir() / f"{prompt_id}.md"
    path.write_text(_overseer_profile_system_message(profile), encoding="utf-8")
    return str(path)


def _profile_record_dict(profile: Any) -> dict[str, Any]:
    if hasattr(profile, "to_dict"):
        return dict(profile.to_dict())
    if isinstance(profile, dict):
        return dict(profile)
    return dict(getattr(profile, "__dict__", {}) or {})


def _overseer_provider_surface(profile: dict[str, Any]) -> str | None:
    provider_profile = profile.get("provider_profile")
    model = profile.get("model")
    provider = profile.get("provider")
    if isinstance(provider, str) and provider:
        return provider
    if isinstance(provider_profile, str) and provider_profile:
        return f"{provider_profile}:{model}" if model else provider_profile
    return None


def _split_overseer_provider_surface(surface: str | None) -> tuple[str | None, str | None]:
    if not surface:
        return None, None
    if ":" in surface:
        provider_profile, model = surface.split(":", 1)
        return provider_profile or None, model or None
    return surface, None


def _overseer_wake_policy(profile: dict[str, Any]) -> dict[str, Any]:
    policy = profile.get("wake_policy")
    return dict(policy) if isinstance(policy, dict) else {}


def _overseer_profile_awake(profile: dict[str, Any]) -> int:
    wake_policy = _overseer_wake_policy(profile)
    return int(
        wake_policy.get("first_wake")
        or profile.get("first_wake")
        or profile.get("overseer_first_wake")
        or profile.get("overseer_awake")
        or profile.get("first_wake_after_tool_hops")
        or profile.get("wake_after_tool_hops")
        or 2
    )


def _overseer_profile_cadence(profile: dict[str, Any]) -> int:
    wake_policy = _overseer_wake_policy(profile)
    return int(
        wake_policy.get("cadence")
        or profile.get("cadence")
        or profile.get("overseer_cadence")
        or profile.get("next_wake_after_tool_hops")
        or 5
    )


def _overseer_profile_optional_positive(
    profile: dict[str, Any],
    *keys: str,
) -> int | None:
    value = None
    for key in keys:
        value = profile.get(key)
        if value not in (None, ""):
            break
    if value in (None, ""):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _overseer_profile_token_threshold(profile: dict[str, Any]) -> int | None:
    wake_policy = _overseer_wake_policy(profile)
    return _overseer_profile_optional_positive(
        {**profile, **wake_policy},
        "token_threshold",
        "overseer_token_threshold",
    )


def _overseer_profile_max_tool_failures(profile: dict[str, Any]) -> int | None:
    wake_policy = _overseer_wake_policy(profile)
    return _overseer_profile_optional_positive(
        {**profile, **wake_policy},
        "max_tool_failures",
        "overseer_max_tool_failures",
    )


def _overseer_profile_consecutive_tool_failures(profile: dict[str, Any]) -> int | None:
    wake_policy = _overseer_wake_policy(profile)
    return _overseer_profile_optional_positive(
        {**profile, **wake_policy},
        "consecutive_tool_failures",
        "overseer_consecutive_tool_failures",
    )


def _overseer_profile_to_meta(profile: dict[str, Any]) -> OverseerProfileMeta:
    profile = _profile_record_dict(profile)
    awake = _overseer_profile_awake(profile)
    cadence = _overseer_profile_cadence(profile)
    token_threshold = _overseer_profile_token_threshold(profile)
    max_failures = _overseer_profile_max_tool_failures(profile)
    consecutive_failures = _overseer_profile_consecutive_tool_failures(profile)
    return OverseerProfileMeta(
        id=str(profile.get("id") or ""),
        name=str(profile.get("display_name") or profile.get("name") or "Default Overseer"),
        provider=_overseer_provider_surface(profile),
        reasoning_effort=str(profile.get("reasoning_effort") or "auto"),
        context_mode=str(profile.get("context_mode") or "summary"),
        overseer_mode=str(profile.get("overseer_mode") or "wake"),
        first_wake=awake,
        cadence=cadence,
        max_tool_failures=max_failures,
        consecutive_tool_failures=consecutive_failures,
        overseer_awake=awake,
        overseer_cadence=cadence,
        overseer_token_threshold=token_threshold,
        prompt_path=profile.get("prompt_path") or None,
        private_scaffold_profile_id=profile.get("scaffold_profile") or profile.get("private_scaffold_profile_id") or None,
        builtin=bool(profile.get("builtin", False) or profile.get("id") == DEFAULT_OVERSEER_PROFILE_ID),
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
    )


def _overseer_profile_to_runtime_settings(
    profile: dict[str, Any],
    *,
    profile_id: str | None = None,
) -> dict[str, Any]:
    profile_id = profile_id or str(profile.get("id") or DEFAULT_OVERSEER_PROFILE_ID)
    return {
        "auxiliaries": {"overseer": profile_id},
    }


def _ensure_default_overseer_profile() -> None:
    from egregore import profiles

    profiles.auxiliary_profile.get(DEFAULT_OVERSEER_PROFILE_ID)


def _migrate_generated_scaffold_profiles_to_default() -> None:
    """Collapse old per-agent scaffold clones back to the canonical default.

    A previous frontend path created scaffold profile files such as
    `<agent-id>-scaffolds` and `default-scaffolds`. Scaffold profiles should be
    real saved bundles, not one auto-cloned bundle per agent profile, so those
    legacy generated ids are rewritten to `default` and removed.
    """
    default = _read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID) or {}
    changed = False

    for child in list(PROFILES_ROOT.iterdir()) if PROFILES_ROOT.exists() else []:
        if not child.is_dir():
            continue
        profile = _read_profile(child.name)
        if profile is None:
            continue
        scaffold_profile_id = profile.get("scaffold_profile_id")
        if isinstance(scaffold_profile_id, str) and _is_generated_scaffold_profile_id(scaffold_profile_id):
            profile["scaffold_profile_id"] = DEFAULT_SCAFFOLD_PROFILE_ID
            profile["scaffolds"] = list(default.get("scaffolds") or [])
            profile["scaffold_configs"] = default.get("scaffold_configs") or {}
            profile["updated_at"] = int(time.time() * 1000)
            _write_profile(child.name, profile)
            changed = True

    current = _read_current_profile()
    if current is not None:
        scaffold_profile_id = current.get("scaffold_profile_id")
        if isinstance(scaffold_profile_id, str) and _is_generated_scaffold_profile_id(scaffold_profile_id):
            current["scaffold_profile_id"] = DEFAULT_SCAFFOLD_PROFILE_ID
            current["scaffold_profile_name"] = default.get("name") or "default"
            current["scaffolds"] = list(default.get("scaffolds") or [])
            current["scaffold_configs"] = default.get("scaffold_configs") or {}
            current["updated_at"] = int(time.time() * 1000)
            _write_current_profile(current)
            changed = True

    state = _read_state()
    active_scaffold_profile_id = state.get("active_scaffold_profile_id")
    if isinstance(active_scaffold_profile_id, str) and _is_generated_scaffold_profile_id(active_scaffold_profile_id):
        state["active_scaffold_profile_id"] = DEFAULT_SCAFFOLD_PROFILE_ID
        _write_state(state)
        changed = True

    if SCAFFOLD_PROFILES_ROOT.exists():
        for child in list(SCAFFOLD_PROFILES_ROOT.iterdir()):
            if child.is_file() and child.suffix == ".json" and _is_generated_scaffold_profile_id(child.stem):
                try:
                    child.unlink()
                    changed = True
                except Exception:
                    logger.exception("Failed to remove generated scaffold profile %s", child)

    if changed:
        logger.info("[scaffold-profile] removed generated scaffold profile clones")


def _migrate_legacy_auxiliary_settings_to_profile_map() -> None:
    """Rewrite old Lens overseer flags into Egregore profile auxiliary maps."""
    if not PROFILES_ROOT.exists():
        return
    for child in list(PROFILES_ROOT.iterdir()):
        if not child.is_dir() or not (child / "profile.json").exists():
            continue
        profile = _read_profile(child.name)
        if profile is None:
            continue
        normalised = _normalise_profile_bundle(child.name, profile)
        if (profile.get("agent_settings") or {}) != (
            normalised.get("agent_settings") or {}
        ):
            _write_profile(child.name, normalised)


def _migrate_legacy_current_profile_auxiliaries() -> None:
    current = _read_current_profile()
    if current is None:
        return
    profile_id = str(current.get("source_profile_id") or _active_profile_id)
    normalised = _normalise_profile_bundle(profile_id, current)
    if (current.get("agent_settings") or {}) != (
        normalised.get("agent_settings") or {}
    ):
        _write_current_profile(normalised)


def _migrate_legacy_session_profile_snapshots() -> None:
    if not SESSIONS_ROOT.exists():
        return
    for session_dir in list(SESSIONS_ROOT.iterdir()):
        if not session_dir.is_dir():
            continue
        meta = _read_session_meta(session_dir)
        if not isinstance(meta, dict):
            continue
        profile_id = meta.get("profile_id")
        snapshot = meta.get("profile_snapshot")
        if not isinstance(profile_id, str) or not isinstance(snapshot, dict):
            continue
        normalised = _normalise_profile_bundle(profile_id, snapshot)
        if (snapshot.get("agent_settings") or {}) == (
            normalised.get("agent_settings") or {}
        ):
            continue
        meta["profile_snapshot"] = normalised
        try:
            (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        except Exception:
            logger.exception(
                "Failed to migrate legacy session profile snapshot %s",
                session_dir.name,
            )


# --- Migration: flat profile.json -> dir shape ------------------------------
def _migrate_flat_profiles() -> None:
    """One-shot: any `profiles/<id>.json` (legacy flat shape) gets unfolded
    into `profiles/<id>/profile.json` + `profiles/<id>/instructions.md`.
    Runs idempotently — safe to call on every boot.
    """
    if not PROFILES_ROOT.exists():
        return
    for child in list(PROFILES_ROOT.iterdir()):
        if not (child.is_file() and child.suffix == ".json"):
            continue
        profile_id = child.stem
        target_dir = _profile_dir(profile_id)
        if target_dir.exists():
            # Already migrated; leave the flat file alone (it'll be cleaned
            # up below if the dir version is fully populated).
            try:
                child.unlink()
            except Exception:
                logger.exception("Failed to clean legacy profile file %s", child)
            continue
        try:
            data = json.loads(child.read_text())
        except Exception:
            logger.exception("Failed to read legacy profile %s during migration", child)
            continue
        try:
            _write_profile(profile_id, data)
            child.unlink()
            logger.info("[profile] migrated flat %s -> %s", child.name, target_dir)
        except Exception:
            logger.exception("Failed to migrate legacy profile %s", child)


# --- Default profile bootstrap ----------------------------------------------
DEFAULT_INSTRUCTIONS_FALLBACK = (
    "You are a helpful assistant running inside a desktop app."
)


DEFAULT_SCAFFOLD_INSTRUCTIONS = """# Scaffold Instruction Profile

Scaffolds are durable workspace surfaces. Use them deliberately:

- Prefer scaffold operations for state that should remain visible or recoverable.
- Treat scaffold failures as information. Read the failure, adjust the arguments,
  and retry only when the corrected call is clear.
- If a write/edit operation fails because required content is missing, re-read the
  target and send a smaller, explicit patch or content payload.
- If a shell command reports a wrapper failure but the shell surface contains
  output, inspect the shell scaffold before retrying the same command.
- If repeated tool calls fail, pause and explain what failed before trying a new
  path.
"""


def _ensure_default_profile() -> None:
    """Create `profiles/default/` if it doesn't exist. Seeds with every
    scaffold in the registry mounted (Lens's core feature — the default
    profile is supposed to be a full workspace, not an empty shell), plus
    the legacy default-instructions.md if present. `builtin=True` and
    undeletable.
    """
    if _profile_dir(DEFAULT_PROFILE_ID).exists() and _profile_json_path(DEFAULT_PROFILE_ID).exists():
        return
    legacy_default_md = LENS_DATA_HOME / "default-instructions.md"
    instructions = DEFAULT_INSTRUCTIONS_FALLBACK
    if legacy_default_md.exists():
        try:
            instructions = legacy_default_md.read_text() or instructions
        except Exception:
            logger.exception("Failed to read legacy default-instructions.md")
    now = int(time.time() * 1000)
    bundle = {
        "id": DEFAULT_PROFILE_ID,
        "name": "Default",
        "provider": "",
        "instructions": instructions,
        # Every registered scaffold mounted by default — Lens's core
        # value is the full workspace shape, not a blank slate.
        "scaffolds": list(_SCAFFOLD_REGISTRY.keys()),
        "scaffold_configs": {},
        "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
        "scaffold_profile_name": "default",
        "scaffold_profile_created_at": now,
        "scaffold_profile_updated_at": now,
        "call_mode": "call",
        "agent_settings": {},
        "builtin": True,
        "created_at": now,
        "updated_at": now,
    }
    _write_profile(DEFAULT_PROFILE_ID, bundle)
    logger.info("[profile] bootstrapped default profile with all scaffolds")


def _ensure_default_scaffold_profile() -> None:
    existing = _read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID)
    if existing is not None:
        if existing.get("name") != "default":
            existing["name"] = "default"
            existing["updated_at"] = int(time.time() * 1000)
            _write_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID, existing)
        return
    now = int(time.time() * 1000)
    data = {
        "id": DEFAULT_SCAFFOLD_PROFILE_ID,
        "name": "default",
        "scaffolds": list(_SCAFFOLD_REGISTRY.keys()),
        "scaffold_configs": {},
        "instruction_profile_name": "Default scaffold instructions",
        "instructions": DEFAULT_SCAFFOLD_INSTRUCTIONS,
        "builtin": True,
        "created_at": now,
        "updated_at": now,
    }
    _write_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID, data)
    logger.info("[scaffold-profile] bootstrapped default scaffold profile")


# --- Current profile lineage pointer ----------------------------------------
_active_profile_id: str = DEFAULT_PROFILE_ID


def _read_state() -> dict[str, Any]:
    if not LENS_STATE_PATH.exists():
        return {}
    try:
        return json.loads(LENS_STATE_PATH.read_text())
    except Exception:
        logger.exception("Failed to read lens state %s", LENS_STATE_PATH)
        return {}


def _write_state(state: dict[str, Any]) -> None:
    LENS_STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    LENS_STATE_PATH.write_text(json.dumps(state, indent=2))


def _load_active_profile_id() -> str:
    state = _read_state()
    pid = state.get("active_profile_id")
    if isinstance(pid, str) and _profile_dir(pid).exists():
        return pid
    return DEFAULT_PROFILE_ID


def _set_active_profile_id(profile_id: str) -> None:
    global _active_profile_id
    _active_profile_id = profile_id
    state = _read_state()
    state["active_profile_id"] = profile_id
    try:
        _write_state(state)
    except Exception:
        logger.exception("Failed to persist active profile id %s", profile_id)


def _active_scaffold_profile_id() -> str:
    state = _read_state()
    pid = state.get("active_scaffold_profile_id")
    if isinstance(pid, str) and _scaffold_profile_path(pid).exists():
        return pid
    return DEFAULT_SCAFFOLD_PROFILE_ID


def _set_active_scaffold_profile_id(profile_id: str) -> None:
    state = _read_state()
    state["active_scaffold_profile_id"] = profile_id
    try:
        _write_state(state)
    except Exception:
        logger.exception("Failed to persist active scaffold profile id %s", profile_id)


def _current_scaffold_profile_bundle() -> ScaffoldProfileBundle:
    _, data = _profile_bundle_for_execution(_current_session_id)
    now = int(time.time() * 1000)
    profile_id = data.get("scaffold_profile_id")
    if not isinstance(profile_id, str) or not profile_id:
        profile_id = _active_scaffold_profile_id()
    name = data.get("scaffold_profile_name")
    if not isinstance(name, str) or not name:
        saved = _read_scaffold_profile(profile_id) or {}
        name = saved.get("name") or "Current scaffolds"
    created_at = data.get("scaffold_profile_created_at")
    updated_at = data.get("scaffold_profile_updated_at")
    return ScaffoldProfileBundle(
        id=profile_id,
        name=name,
        scaffolds=list(data.get("scaffolds") or []),
        scaffold_configs=data.get("scaffold_configs") or {},
        instruction_profile_name=data.get("scaffold_instruction_profile_name")
        or data.get("instruction_profile_name")
        or None,
        instructions=data.get("scaffold_instructions")
        or data.get("instructions")
        or "",
        builtin=bool((_read_scaffold_profile(profile_id) or {}).get("builtin", False)),
        created_at=int(created_at or data.get("created_at") or now),
        updated_at=int(updated_at or data.get("updated_at") or now),
    )


def _write_current_scaffold_profile(bundle: ScaffoldProfileBundle) -> None:
    profile_id, data = _profile_bundle_for_execution(_current_session_id)
    data = dict(data)
    data["scaffolds"] = list(bundle.scaffolds or [])
    data["scaffold_configs"] = bundle.scaffold_configs or {}
    data["scaffold_profile_id"] = bundle.id
    data["scaffold_profile_name"] = bundle.name
    data["scaffold_instruction_profile_name"] = bundle.instruction_profile_name
    data["scaffold_instructions"] = bundle.instructions or ""
    data["scaffold_profile_created_at"] = bundle.created_at
    data["scaffold_profile_updated_at"] = bundle.updated_at
    data["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        _write_session_profile_snapshot(_current_session_id, profile_id, data)
    else:
        _write_current_profile(data)
    _set_active_scaffold_profile_id(bundle.id)


def _resolve_profile_scaffold_reference(data: dict[str, Any]) -> dict[str, Any]:
    """Return profile data with scaffold_profile_id resolved into scaffolds/configs.

    Saved agent profiles should reference scaffold profiles. The legacy
    embedded scaffolds/configs fields are kept as a fallback for old profiles
    and as a resolved cache for the current mutable profile.
    """
    profile = dict(data)
    scaffold_profile_id = profile.get("scaffold_profile_id")
    if not isinstance(scaffold_profile_id, str) or not scaffold_profile_id:
        scaffold_profile_id = DEFAULT_SCAFFOLD_PROFILE_ID
        profile["scaffold_profile_id"] = scaffold_profile_id
    scaffold_profile = _read_scaffold_profile(scaffold_profile_id)
    if scaffold_profile is not None:
        profile["scaffolds"] = list(scaffold_profile.get("scaffolds") or [])
        profile["scaffold_configs"] = scaffold_profile.get("scaffold_configs") or {}
        profile["scaffold_profile_name"] = scaffold_profile.get("name") or profile.get("scaffold_profile_name")
        profile["scaffold_instruction_profile_name"] = (
            scaffold_profile.get("instruction_profile_name")
            or profile.get("scaffold_instruction_profile_name")
        )
        profile["scaffold_instructions"] = (
            scaffold_profile.get("instructions")
            or profile.get("scaffold_instructions")
            or ""
        )
        profile["scaffold_profile_created_at"] = scaffold_profile.get("created_at") or profile.get("scaffold_profile_created_at")
        profile["scaffold_profile_updated_at"] = scaffold_profile.get("updated_at") or profile.get("scaffold_profile_updated_at")
    else:
        profile.setdefault("scaffolds", [])
        profile.setdefault("scaffold_configs", {})
    return profile


def _compose_agent_instructions(profile: dict[str, Any]) -> str:
    base = (profile.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK).strip()
    scaffold_instructions = (profile.get("scaffold_instructions") or "").strip()
    if not scaffold_instructions:
        return base
    profile_name = profile.get("scaffold_instruction_profile_name") or "scaffold"
    return (
        f"{base}\n\n"
        f"<scaffold_instruction_profile name=\"{profile_name}\">\n"
        f"{scaffold_instructions}\n"
        f"</scaffold_instruction_profile>"
    )


# --- One-shot session-data recovery -----------------------------------------
# Pre-overhaul, scaffold_configs + instructions lived per-session
# (sessions/<id>/meta.json["scaffold_configs"], sessions/<id>/instructions.md).
# After the overhaul they live on the active profile. Existing sessions
# still have those files on disk — orphaned. Recover the most recent one
# into the default profile so a freshly-bootstrapped default isn't empty.

def _recover_session_data_into_default() -> None:
    """If the default profile has no scaffold_configs and only the
    fallback instructions, find the freshest session with either and
    copy those slices into the default profile. Idempotent — once the
    default is populated, this is a no-op.
    """
    default_data = _read_profile(DEFAULT_PROFILE_ID)
    if default_data is None:
        return
    has_cfgs = bool(default_data.get("scaffold_configs"))
    instr_text = (default_data.get("instructions") or "").strip()
    has_real_instr = bool(instr_text) and instr_text != DEFAULT_INSTRUCTIONS_FALLBACK.strip()
    if has_cfgs and has_real_instr:
        return
    if not SESSIONS_ROOT.exists():
        return
    candidates: list[tuple[int, dict[str, Any], str | None]] = []
    for session_dir in SESSIONS_ROOT.iterdir():
        if not session_dir.is_dir():
            continue
        meta = _read_session_meta(session_dir) or {}
        cfgs = meta.get("scaffold_configs") or {}
        instr_path = session_dir / "instructions.md"
        session_instr: str | None = None
        if instr_path.exists():
            try:
                session_instr = instr_path.read_text()
            except Exception:
                session_instr = None
        if not cfgs and not (session_instr and session_instr.strip()):
            continue
        ts = int(meta.get("updated_at") or meta.get("created_at") or 0)
        candidates.append((ts, cfgs if isinstance(cfgs, dict) else {}, session_instr))
    if not candidates:
        return
    candidates.sort(key=lambda x: x[0], reverse=True)
    _, freshest_cfgs, freshest_instr = candidates[0]
    changed = False
    if not has_cfgs and freshest_cfgs:
        default_data["scaffold_configs"] = freshest_cfgs
        changed = True
    if not has_real_instr and freshest_instr and freshest_instr.strip():
        default_data["instructions"] = freshest_instr
        changed = True
    if changed:
        default_data["updated_at"] = int(time.time() * 1000)
        try:
            _write_profile(DEFAULT_PROFILE_ID, default_data)
            logger.info(
                "[profile] recovered session data into default (cfgs=%s, instr=%s)",
                bool(freshest_cfgs), bool(freshest_instr and freshest_instr.strip()),
            )
        except Exception:
            logger.exception("Failed to write recovered default profile")


def _heal_default_profile_scaffolds() -> None:
    """Repair: if the default profile already exists but has empty
    `scaffolds` (e.g. a previous bootstrap created it before we knew to
    seed every registered scaffold), populate it now. Skips if the user
    has clearly customized — non-empty scaffold_configs or a non-empty
    scaffolds list both count.
    """
    data = _read_profile(DEFAULT_PROFILE_ID)
    if data is None:
        return
    if data.get("scaffolds"):
        return
    if data.get("scaffold_configs"):
        # User has tuned configs but explicitly cleared scaffolds — leave
        # their choice alone.
        return
    data["scaffolds"] = list(_SCAFFOLD_REGISTRY.keys())
    data["updated_at"] = int(time.time() * 1000)
    try:
        _write_profile(DEFAULT_PROFILE_ID, data)
        logger.info("[profile] healed default — added all scaffolds")
    except Exception:
        logger.exception("Failed to heal default profile scaffolds")


# Run migration + bootstrap at module load so subsequent reads always see
# the new dir shape.
_migrate_flat_profiles()
_ensure_default_profile()
_ensure_default_scaffold_profile()
_ensure_default_overseer_profile()
_migrate_generated_scaffold_profiles_to_default()
_migrate_legacy_auxiliary_settings_to_profile_map()
_heal_default_profile_scaffolds()
_recover_session_data_into_default()
_active_profile_id = _load_active_profile_id()
_migrate_legacy_current_profile_auxiliaries()
_migrate_legacy_session_profile_snapshots()
_ensure_current_profile()


@commands.command()
async def list_profiles(app_handle: AppHandle) -> ProfileListResult:
    """Browse saved profiles for the sidebar. Sorted by updated_at desc."""
    install_frontend_log_handler(app_handle)
    profiles: list[ProfileMeta] = []
    if PROFILES_ROOT.exists():
        for child in PROFILES_ROOT.iterdir():
            if not child.is_dir():
                continue
            if not (child / "profile.json").exists():
                continue
            data = _read_profile(child.name)
            if data is None:
                continue
            data = _resolve_profile_scaffold_reference(data)
            profiles.append(_profile_to_meta(data))
    profiles.sort(key=lambda p: p.updated_at, reverse=True)
    return ProfileListResult(profiles=profiles)


@commands.command()
async def save_profile(body: SaveProfileArgs, app_handle: AppHandle) -> ProfileMeta:
    """Capture the running agent's config as the active profile (or a new one
    if `profile_id` is omitted).

    For the "save current state as a profile" affordance. The editor uses
    save_profile_bundle directly with a fully-built bundle.
    """
    if _agent is None:
        raise RuntimeError("agent not initialized — nothing to save as a profile")

    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    existing = _read_profile(profile_id)
    # Pull the live agent's mutable settings into agent_settings so the
    # profile carries the full runtime config.
    try:
        agent_settings = {
            k: v for k, v in _agent.get_settings().items() if k in LensAgent.SETTINGS_FIELDS
        }
    except Exception:
        logger.exception("Failed to read agent settings during save_profile")
        agent_settings = {}

    current_profile = _read_current_profile() or {}
    bundle = ProfileBundle(
        id=profile_id,
        name=body.name,
        provider=current_profile.get("provider") or _agent.provider,
        scaffold_profile_id=current_profile.get("scaffold_profile_id") or _active_scaffold_profile_id(),
        instructions=_active_profile_instructions(),
        scaffolds=current_profile.get("scaffolds") or list(_agent.scaffold_types),
        scaffold_configs=_active_profile_scaffold_configs(),
        call_mode=(
            _normalise_call_mode(current_profile.get("call_mode"))
            or _normalise_call_mode(existing.get("call_mode") if existing else None)
            or "call"
        ),
        agent_settings=current_profile.get("agent_settings") or agent_settings,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=(existing.get("created_at", now) if existing else now),
        updated_at=now,
    )

    _write_profile(profile_id, _normalise_profile_bundle(profile_id, bundle.model_dump()))
    logger.info("[profile] saved %s (%s)", profile_id, body.name)
    _emit_change(app_handle, "profiles_changed", {"id": profile_id})
    return _profile_to_meta(bundle.model_dump())


@commands.command()
async def save_profile_bundle(
    body: SaveProfileBundleArgs, app_handle: AppHandle
) -> ProfileMeta:
    """Persist a profile from a full bundle supplied by the editor.

    Doesn't require a running agent. profile_id present → overwrite
    (preserving created_at + builtin flag); absent → mint a new id.
    """
    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    existing = _read_profile(profile_id)
    scaffold_profile_id = body.scaffold_profile_id or (
        existing.get("scaffold_profile_id") if existing else None
    ) or _active_scaffold_profile_id()
    scaffold_profile = _read_scaffold_profile(scaffold_profile_id)

    bundle = ProfileBundle(
        id=profile_id,
        name=body.name,
        provider=body.provider,
        scaffold_profile_id=scaffold_profile_id,
        instructions=body.instructions,
        scaffolds=list(scaffold_profile.get("scaffolds") or []) if scaffold_profile else body.scaffolds,
        scaffold_configs=scaffold_profile.get("scaffold_configs") if scaffold_profile else body.scaffold_configs,
        call_mode=_normalise_call_mode(body.call_mode) or "call",
        agent_settings=body.agent_settings,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=(existing.get("created_at", now) if existing else now),
        updated_at=now,
    )

    normalised = _normalise_profile_bundle(profile_id, bundle.model_dump())
    _write_profile(profile_id, normalised)
    logger.info(
        "[profile] saved bundle %s (%s, provider=%s, %d scaffolds)",
        profile_id, body.name, body.provider, len(bundle.scaffolds),
    )
    _emit_change(app_handle, "profiles_changed", {"id": profile_id})
    return _profile_to_meta(normalised)


@commands.command()
async def save_current_profile_bundle(
    body: SaveProfileBundleArgs, app_handle: AppHandle
) -> ActiveProfileResult:
    """Persist Settings into the mutable current profile only.

    Saved profile presets under profiles/<id>/ are not touched by this
    command. Use save_profile_bundle/profile_id to explicitly overwrite a
    preset, or profile_id=None to create a new preset from the current draft.
    """
    now = int(time.time() * 1000)
    global _agent, _current_session_id
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = (
        body.session_id
        if explicit_session
        else _current_session_id
    )
    runtime = _runtime_for_optional(target_session_id)
    target_agent = runtime.agent if runtime is not None else (
        _agent if not explicit_session else None
    )
    session_profile = _session_profile_bundle(target_session_id)
    if session_profile is not None:
        target_profile_id, existing = session_profile
    else:
        target_profile_id = _active_profile_id
        existing = _read_current_profile() or _read_profile(_active_profile_id) or {}
    previous_provider = existing.get("provider")
    previous_scaffolds = set(existing.get("scaffolds") or [])
    previous_configs = existing.get("scaffold_configs") or {}
    created_at = existing.get("created_at", now)
    scaffold_profile_id = body.scaffold_profile_id or existing.get("scaffold_profile_id") or _active_scaffold_profile_id()
    scaffold_profile = _read_scaffold_profile(scaffold_profile_id)
    next_scaffolds = list(scaffold_profile.get("scaffolds") or []) if scaffold_profile else body.scaffolds
    next_scaffold_configs = (
        scaffold_profile.get("scaffold_configs") if scaffold_profile else body.scaffold_configs
    )
    current = ProfileBundle(
        id=target_profile_id,
        name=body.name,
        provider=body.provider,
        scaffold_profile_id=scaffold_profile_id,
        instructions=body.instructions,
        scaffolds=next_scaffolds,
        scaffold_configs=next_scaffold_configs,
        call_mode=_normalise_call_mode(body.call_mode) or "call",
        agent_settings=body.agent_settings,
        builtin=bool(existing.get("builtin", False)),
        created_at=created_at,
        updated_at=now,
    ).model_dump()
    current = _normalise_profile_bundle(target_profile_id, current)
    current["source_profile_id"] = target_profile_id
    if target_session_id is not None:
        _write_session_profile_snapshot(target_session_id, target_profile_id, current)
    else:
        _write_current_profile(current)

    if target_agent is not None and (
        previous_provider != body.provider
        or previous_scaffolds != set(next_scaffolds or [])
        or json.dumps(previous_configs, sort_keys=True) != json.dumps(next_scaffold_configs or {}, sort_keys=True)
    ):
        if target_session_id is None:
            # Editing the profile/model is not a "new chat" action. Older
            # code minted a session id here so a settings-only change could
            # show up as a fresh session. Drop the unbound scratch agent
            # instead; the next send will lazy-mount from this profile.
            try:
                await target_agent.shutdown()
            except Exception:
                logger.exception("shutdown during save_current_profile_bundle(unbound) failed")
            if _agent is target_agent:
                _agent = None
            logger.info(
                "[profile] saved current copy without minting session (source=%s, provider=%s)",
                target_profile_id, body.provider,
            )
            _cache_evict_by_profile(target_profile_id, except_session=None)
            _emit_change(app_handle, "profiles_changed", {"id": target_profile_id, "current": True})
            _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": target_profile_id})
            _emit_change(app_handle, "instructions_changed", {"profile_id": target_profile_id})
            _emit_change(app_handle, "agent_settings_changed", {"profile_id": target_profile_id})
            return ActiveProfileResult(
                profile_id=target_profile_id,
                bundle=ProfileBundle.model_validate(current),
            )
        session_dir = SESSIONS_ROOT / target_session_id
        meta = _read_session_meta(session_dir) or {}
        history_path = meta.get("history_path")
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during save_current_profile_bundle failed")
        scaffold_instances = _instantiate_scaffolds(
            next_scaffolds or [], configs=next_scaffold_configs, session_id=target_session_id,
        )
        rebuilt_agent = LensAgent(
            provider=body.provider,
            scaffolds=scaffold_instances,
            instructions=_compose_agent_instructions(current),
            auxiliaries=_profile_auxiliaries(current),
        )
        _seed_default_cwd(rebuilt_agent)
        if body.agent_settings:
            try:
                rebuilt_agent.update_settings(body.agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings after current profile rebuild")
        if history_path and Path(history_path).exists():
            try:
                rebuilt_agent._agent.history.load_history(history_path)
            except Exception:
                logger.exception("history reload after current profile rebuild failed")
        _cache_touch(target_session_id, rebuilt_agent)
        runtime = _runtime_for_optional(target_session_id)
        if runtime is not None:
            runtime.agent = rebuilt_agent
            runtime.profile_id = target_profile_id
        if target_session_id == _current_session_id:
            _agent = rebuilt_agent
    elif target_agent is not None:
        try:
            updates = dict(body.agent_settings or {})
            updates["instructions"] = _compose_agent_instructions(current)
            target_agent.update_settings(updates)
        except Exception:
            logger.exception("Failed to hot-apply current profile settings")

    logger.info(
        "[profile] saved current copy (source=%s, provider=%s, %d scaffolds)",
        target_profile_id, body.provider, len(next_scaffolds),
    )
    _cache_evict_by_profile(target_profile_id, except_session=target_session_id)
    if target_session_id is not None:
        _write_session_profile_snapshot(target_session_id, target_profile_id, current)
    _emit_change(app_handle, "profiles_changed", {"id": target_profile_id, "current": True})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": target_profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": target_profile_id})
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": target_profile_id})
    return ActiveProfileResult(
        profile_id=target_profile_id,
        bundle=ProfileBundle.model_validate(current),
    )


@commands.command()
async def get_profile(body: GetProfileArgs, app_handle: AppHandle) -> ProfileBundle:
    """Return a profile's full bundle, used by the editor modal to
    pre-fill its form when opening an existing profile."""
    data = _read_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")
    data = _resolve_profile_scaffold_reference(data)
    data["call_mode"] = _normalise_call_mode(data.get("call_mode")) or "call"
    data.setdefault("agent_settings", {})
    data.setdefault("builtin", False)
    return ProfileBundle.model_validate(data)


@commands.command()
async def apply_profile(body: ApplyProfileArgs, app_handle: AppHandle) -> InitResult:
    """Load a saved profile into the current scope.

    With a selected session, profiles are session-scoped snapshots: applying a
    preset changes that session only. With no selected session, the preset
    becomes the new-chat default. Saved presets remain immutable unless edited
    through the explicit profile editor.
    """
    install_frontend_log_handler(app_handle)
    profile = _read_profile(body.profile_id)
    if profile is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")

    global _agent, _current_session_id

    # The frontend can switch visible sessions faster than the legacy
    # `_current_session_id` mirror updates. Profile application must target the
    # visible session that initiated it, not whichever runtime the backend last
    # bound. Passing `session_id=None` explicitly means "new-chat default".
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = body.session_id if explicit_session else _current_session_id
    if body.session_id and body.session_id != _current_session_id:
        _bind_current_runtime(body.session_id)

    current_profile = _normalise_profile_bundle(body.profile_id, profile)
    runtime = _runtime_for_optional(target_session_id)
    target_agent = runtime.agent if runtime is not None else (
        _agent if not explicit_session else None
    )
    had_agent = target_agent is not None

    if target_agent is not None:
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during apply_profile failed")
        if _agent is target_agent:
            _agent = None
        if runtime is not None:
            runtime.agent = None

    if target_session_id is None:
        _set_active_profile_id(body.profile_id)
        current_profile = _copy_profile_to_current(body.profile_id)
    else:
        _write_session_profile_snapshot(target_session_id, body.profile_id, current_profile)
        _set_session_call_mode(
            target_session_id,
            _normalise_call_mode(current_profile.get("call_mode")) or "call",
        )

    if had_agent:
        cfgs = current_profile.get("scaffold_configs") or {}
        instructions = _compose_agent_instructions(current_profile)
        agent_settings = current_profile.get("agent_settings") or {}

        scaffold_instances = _instantiate_scaffolds(
            current_profile.get("scaffolds") or [], configs=cfgs, session_id=target_session_id,
        )
        rebuilt_agent = LensAgent(
            provider=current_profile["provider"],
            scaffolds=scaffold_instances,
            instructions=instructions,
            auxiliaries=_profile_auxiliaries(current_profile),
        )
        _seed_default_cwd(rebuilt_agent)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings from profile %s", body.profile_id)

        # Carry the existing session's history into the rebuilt agent so
        # the chat doesn't reset on apply.
        if target_session_id is not None:
            session_dir = SESSIONS_ROOT / target_session_id
            meta = _read_session_meta(session_dir) or {}
            history_path = meta.get("history_path")
            if history_path and Path(history_path).exists():
                try:
                    rebuilt_agent._agent.history.load_history(history_path)
                except Exception:
                    logger.exception("history reload after apply_profile failed")
            if runtime is not None:
                runtime.agent = rebuilt_agent
                runtime.profile_id = body.profile_id
                runtime.hydration_state = "ready"
            _cache_touch(target_session_id, rebuilt_agent)
        if target_session_id == _current_session_id or target_session_id is None:
            _agent = rebuilt_agent

    logger.info(
        "[profile] applied %s (scope=%s rebuilt=%s)",
        body.profile_id,
        f"session:{target_session_id}" if target_session_id else "new-chat-default",
        had_agent,
    )
    _emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": body.profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": body.profile_id})
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": body.profile_id})

    result_agent = runtime.agent if runtime is not None else _agent
    if result_agent is None:
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    return InitResult(
        agent_id=result_agent.agent_id,
        provider=result_agent.provider,
        scaffolds=result_agent.scaffold_types,
        snapshot=result_agent.snapshot(),
    )


def _persist_current_overseer_settings(updates: dict[str, Any]) -> ActiveProfileResult:
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    if profile_data is None:
        raise RuntimeError("no current profile available")

    profile_data = dict(profile_data)
    agent_settings = dict(profile_data.get("agent_settings") or {})
    agent_settings.update(updates)
    profile_data["agent_settings"] = agent_settings
    profile_data["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
    else:
        _write_current_profile(profile_data)
    return ActiveProfileResult(
        profile_id=profile_id,
        bundle=ProfileBundle.model_validate(profile_data),
    )


def _hot_apply_overseer_settings(updates: dict[str, Any]) -> None:
    runtime_updates = {
        key: value
        for key, value in updates.items()
        if key in LensAgent.SETTINGS_FIELDS
    }
    if not runtime_updates:
        return

    target_agent: LensAgent | None = None
    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None and runtime.agent is not None:
        target_agent = runtime.agent
    elif _agent is not None:
        target_agent = _agent

    if target_agent is None:
        logger.info(
            "[overseer] profile persisted; no live agent to hot-apply "
            "(session=%s, keys=%s)",
            _current_session_id,
            sorted(runtime_updates),
        )
        return

    try:
        target_agent.update_settings(runtime_updates)
        logger.info(
            "[overseer] hot-applied profile settings (session=%s, agent=%s, keys=%s)",
            _current_session_id,
            target_agent.agent_id,
            sorted(runtime_updates),
        )
    except Exception:
        logger.exception("Failed to hot-apply overseer profile settings")


@commands.command()
async def list_overseer_profiles(app_handle: AppHandle) -> OverseerProfileListResult:
    install_frontend_log_handler(app_handle)
    from egregore import profiles as eg_profiles

    items: list[OverseerProfileMeta] = []
    for profile in eg_profiles.auxiliary_profile.list():
        data = _profile_record_dict(profile)
        if data.get("auxiliary_kind") != "overseer":
            continue
        items.append(_overseer_profile_to_meta(data))
    items.sort(key=lambda p: (p.id != DEFAULT_OVERSEER_PROFILE_ID, p.name.lower()))
    return OverseerProfileListResult(profiles=items)


@commands.command()
async def get_overseer_profile(
    body: GetOverseerProfileArgs, app_handle: AppHandle
) -> OverseerProfileBundle:
    install_frontend_log_handler(app_handle)
    from egregore import profiles as eg_profiles

    try:
        profile = eg_profiles.auxiliary_profile.get(body.profile_id)
    except FileNotFoundError:
        raise RuntimeError(f"overseer profile not found: {body.profile_id}")
    data = _profile_record_dict(profile)
    meta = _overseer_profile_to_meta(data).model_dump()
    meta["system_message"] = _overseer_profile_system_message(data)
    return OverseerProfileBundle.model_validate(meta)


@commands.command()
async def save_overseer_profile_bundle(
    body: SaveOverseerProfileBundleArgs, app_handle: AppHandle
) -> OverseerProfileMeta:
    install_frontend_log_handler(app_handle)
    from egregore import profiles as eg_profiles

    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    existing: dict[str, Any] | None = None
    try:
        existing = _profile_record_dict(eg_profiles.auxiliary_profile.get(profile_id))
    except FileNotFoundError:
        existing = None
    awake = int(body.first_wake or body.overseer_awake or 2)
    cadence = int(body.cadence or body.overseer_cadence or 5)
    token_threshold = _overseer_profile_token_threshold({"overseer_token_threshold": body.overseer_token_threshold})
    max_failures = _overseer_profile_optional_positive(
        {"max_tool_failures": body.max_tool_failures},
        "max_tool_failures",
    )
    consecutive_failures = _overseer_profile_optional_positive(
        {"consecutive_tool_failures": body.consecutive_tool_failures},
        "consecutive_tool_failures",
    )
    provider_profile, model = _split_overseer_provider_surface(body.provider)
    prompt_path = body.prompt_path
    if body.system_message is not None:
        prompt_path = _materialize_overseer_prompt(
            {"system_message": body.system_message},
            profile_id,
        )
    elif not prompt_path and existing and existing.get("prompt_path"):
        prompt_path = str(existing["prompt_path"])
    profile_data = {
        "id": profile_id,
        "kind": "auxiliary_profile",
        "display_name": body.name or "Overseer",
        "auxiliary_kind": "overseer",
        "runtime": "egregore.core.agent.auxilliary.overseer:Overseer",
        "provider_profile": provider_profile,
        "model": model,
        "reasoning_effort": body.reasoning_effort or "auto",
        "context_mode": body.context_mode or "summary",
        "overseer_mode": body.overseer_mode or "wake",
        "scaffold_profile": body.private_scaffold_profile_id or "empty",
        "wake_policy": {
            "first_wake": awake,
            "cadence": cadence,
            "max_tool_failures": max_failures,
            "consecutive_tool_failures": consecutive_failures,
            "token_threshold": token_threshold,
        },
        "prompt_path": prompt_path,
        "created_at": int(existing.get("created_at") or now) if existing else now,
        "updated_at": now,
    }
    saved = eg_profiles.auxiliary_profile.save(profile_data)
    _emit_change(app_handle, "overseer_profiles_changed", {"id": profile_id})
    return _overseer_profile_to_meta(_profile_record_dict(saved))


@commands.command()
async def apply_overseer_profile(
    body: ApplyOverseerProfileArgs, app_handle: AppHandle
) -> ActiveProfileResult:
    install_frontend_log_handler(app_handle)
    from egregore import profiles as eg_profiles

    try:
        profile = _profile_record_dict(eg_profiles.auxiliary_profile.get(body.profile_id))
    except FileNotFoundError:
        raise RuntimeError(f"overseer profile not found: {body.profile_id}")
    updates = _overseer_profile_to_runtime_settings(
        profile,
        profile_id=body.profile_id,
    )
    active = _persist_current_overseer_settings(updates)
    _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    _emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": True})
    return active


@commands.command()
async def delete_overseer_profile(body: DeleteProfileArgs, app_handle: AppHandle) -> bool:
    """Remove a saved Overseer profile. Refuses builtin/default profiles."""
    from egregore import profiles as eg_profiles

    try:
        profile = _profile_record_dict(eg_profiles.auxiliary_profile.get(body.profile_id))
    except FileNotFoundError:
        return False
    if body.profile_id == DEFAULT_OVERSEER_PROFILE_ID or profile.get("builtin"):
        raise RuntimeError(f"cannot delete builtin overseer profile: {body.profile_id}")
    try:
        eg_profiles.auxiliary_profile.path_for(body.profile_id).unlink(missing_ok=True)
        current_id, current = _profile_bundle_for_execution(_current_session_id)
        settings = current.get("agent_settings") if isinstance(current, dict) else None
        auxiliaries = settings.get("auxiliaries") if isinstance(settings, dict) else None
        if isinstance(auxiliaries, dict) and auxiliaries.get("overseer") == body.profile_id:
            updates = {"auxiliaries": {k: v for k, v in auxiliaries.items() if k != "overseer"}}
            active = _persist_current_overseer_settings(updates)
            _hot_apply_overseer_settings(updates)
            _cache_evict_by_profile(active.profile_id, except_session=_current_session_id)
            _emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
            _emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": True})
        _emit_change(app_handle, "overseer_profiles_changed", {
            "id": body.profile_id,
            "deleted": True,
        })
        return True
    except Exception:
        logger.exception("Failed to delete overseer profile %s", body.profile_id)
        return False


@commands.command()
async def save_current_overseer_profile_bundle(
    body: SaveOverseerProfileBundleArgs, app_handle: AppHandle
) -> ActiveProfileResult:
    install_frontend_log_handler(app_handle)
    saved = await save_overseer_profile_bundle(
        SaveOverseerProfileBundleArgs(
            name=body.name or "Current Overseer",
            provider=body.provider,
            reasoning_effort=body.reasoning_effort,
            context_mode=body.context_mode,
            overseer_mode=body.overseer_mode,
            first_wake=body.first_wake,
            cadence=body.cadence,
            max_tool_failures=body.max_tool_failures,
            consecutive_tool_failures=body.consecutive_tool_failures,
            overseer_awake=body.overseer_awake,
            overseer_cadence=body.overseer_cadence,
            overseer_token_threshold=body.overseer_token_threshold,
            system_message=body.system_message,
            prompt_path=body.prompt_path,
            private_scaffold_profile_id=body.private_scaffold_profile_id,
            profile_id=body.profile_id,
        ),
        app_handle,
    )
    updates = {"auxiliaries": {"overseer": saved.id}}
    active = _persist_current_overseer_settings(updates)
    _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    _emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": True})
    return active


@commands.command()
async def rename_profile(body: RenameProfileArgs, app_handle: AppHandle) -> ProfileMeta:
    """Update only the name field on a profile. Cheap; no rebuild.
    Builtin profiles (e.g. default) are renameable but stay builtin."""
    profile = _read_profile(body.profile_id)
    if profile is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")
    profile["name"] = body.name
    profile["updated_at"] = int(time.time() * 1000)
    _write_profile(body.profile_id, profile)
    _emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
    return _profile_to_meta(profile)


@commands.command()
async def delete_profile(body: DeleteProfileArgs, app_handle: AppHandle) -> bool:
    """Remove a profile directory. Irreversible — UI should confirm.
    Refuses to delete the builtin default profile."""
    profile = _read_profile(body.profile_id)
    if profile is None:
        return False
    if profile.get("builtin"):
        raise RuntimeError(f"cannot delete builtin profile: {body.profile_id}")
    try:
        deleted = _delete_profile_dir(body.profile_id)
        if deleted:
            # Drop any cached agents that were built under this profile.
            # Without this, sessions stamped with a now-deleted profile
            # would continue to serve their stale agents on cache HIT.
            _cache_evict_by_profile(body.profile_id)
            _emit_change(app_handle, "profiles_changed", {"id": body.profile_id, "deleted": True})
            # If we just deleted the active profile, fall back to default.
            if body.profile_id == _active_profile_id:
                _set_active_profile_id(DEFAULT_PROFILE_ID)
        return deleted
    except Exception:
        logger.exception("Failed to delete profile %s", body.profile_id)
        return False


@commands.command()
async def get_subscription_usage(app_handle: AppHandle) -> UsageResult:
    """Subscription utilization for the currently-active OAuth provider.

    Looks at the active profile's provider id; if it matches a known
    OAuth bridge (anthropic-oauth / codex-oauth / gemini-oauth) AND
    that extension exposes a usage endpoint we know about, returns a
    normalized snapshot. Otherwise ``available=False`` and the UI
    hides the pill (matches the per-token API-key case where the
    user has no subscription quota to track).

    Today only ``anthropic-oauth`` is wired (the extension exposes
    ``fetch_usage`` against ``api.anthropic.com/api/oauth/usage``).
    Codex and Gemini will follow once each extension grows the
    equivalent — Codex pulls from response headers, Gemini calls
    ``cloudcode-pa``'s ``retrieveUserQuota``.
    """
    install_frontend_log_handler(app_handle)
    from datetime import datetime as _dt

    _, active = _profile_bundle_for_execution(_current_session_id)
    provider_id = (active or {}).get("provider") or ""

    # Anthropic / Claude Code OAuth.
    if provider_id.startswith("anthropic-oauth:"):
        if _cc is None or not hasattr(_cc, "fetch_usage"):
            return UsageResult(
                available=False,
                provider="anthropic-oauth",
                error="egregore-claude-code extension not installed",
            )
        try:
            creds = _cc.read_claude_code_credentials() or {}
            token = creds.get("accessToken") or creds.get("access_token")
            if not token:
                return UsageResult(
                    available=False,
                    provider="anthropic-oauth",
                    error="no Claude Code credentials",
                )
            snapshot = await asyncio.to_thread(_cc.fetch_usage, token)
        except Exception as e:
            logger.exception("[usage] fetch_usage failed")
            return UsageResult(
                available=False,
                provider="anthropic-oauth",
                error=str(e),
            )
        if snapshot is None:
            return UsageResult(
                available=False,
                provider="anthropic-oauth",
                error="upstream returned no data",
            )
        return UsageResult(
            available=True,
            provider="anthropic-oauth",
            buckets=[UsageBucket(
                label=b.label,
                utilization_pct=b.utilization_pct,
                resets_at=b.resets_at,
            ) for b in snapshot.buckets],
            extra=UsageExtra(
                is_enabled=snapshot.extra.is_enabled,
                monthly_limit=snapshot.extra.monthly_limit,
                used_credits=snapshot.extra.used_credits,
                utilization_pct=snapshot.extra.utilization_pct,
                currency=snapshot.extra.currency,
            ) if snapshot.extra is not None else None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    # Codex / ChatGPT-subscription OAuth.
    if provider_id.startswith("codex-oauth:"):
        if _codex is None or not hasattr(_codex, "fetch_usage"):
            return UsageResult(
                available=False,
                provider="codex-oauth",
                error="egregore-codex extension not installed",
            )
        try:
            creds = _codex.read_codex_credentials() or {}
            token = creds.get("access_token")
            account_id = creds.get("account_id")
            if not token or not account_id:
                return UsageResult(
                    available=False,
                    provider="codex-oauth",
                    error="no Codex credentials",
                )
            snapshot = await asyncio.to_thread(
                _codex.fetch_usage, token, account_id,
            )
        except Exception as e:
            logger.exception("[usage] codex fetch_usage failed")
            return UsageResult(
                available=False,
                provider="codex-oauth",
                error=str(e),
            )
        if snapshot is None:
            return UsageResult(
                available=False,
                provider="codex-oauth",
                error="upstream returned no data",
            )
        return UsageResult(
            available=True,
            provider="codex-oauth",
            plan=snapshot.plan,
            buckets=[UsageBucket(
                label=b.label,
                utilization_pct=b.utilization_pct,
                resets_at=b.resets_at,
            ) for b in snapshot.buckets],
            extra=UsageExtra(
                is_enabled=snapshot.extra.is_enabled,
                monthly_limit=snapshot.extra.monthly_limit,
                used_credits=snapshot.extra.used_credits,
                utilization_pct=snapshot.extra.utilization_pct,
                currency=snapshot.extra.currency,
            ) if snapshot.extra is not None else None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    # Gemini / Code Assist OAuth.
    if provider_id.startswith("gemini-oauth:"):
        if _gemini is None or not hasattr(_gemini, "fetch_usage"):
            return UsageResult(
                available=False,
                provider="gemini-oauth",
                error="egregore-gemini-cli extension not installed",
            )
        try:
            creds = _gemini.read_gemini_credentials() or {}
            token = creds.get("access_token")
            if not token:
                return UsageResult(
                    available=False,
                    provider="gemini-oauth",
                    error="no Gemini credentials",
                )
            project_id = await asyncio.to_thread(
                _gemini.resolve_project_id,
            )
            if not project_id:
                return UsageResult(
                    available=False,
                    provider="gemini-oauth",
                    error="no GCP project resolved",
                )
            snapshot = await asyncio.to_thread(
                _gemini.fetch_usage, token, project_id,
            )
        except Exception as e:
            logger.exception("[usage] gemini fetch_usage failed")
            return UsageResult(
                available=False,
                provider="gemini-oauth",
                error=str(e),
            )
        if snapshot is None:
            return UsageResult(
                available=False,
                provider="gemini-oauth",
                error="upstream returned no data",
            )
        return UsageResult(
            available=True,
            provider="gemini-oauth",
            plan=snapshot.plan,
            buckets=[UsageBucket(
                label=b.label,
                utilization_pct=b.utilization_pct,
                resets_at=b.resets_at,
            ) for b in snapshot.buckets],
            extra=None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    # Plain API-key paths — no subscription quota to surface.
    return UsageResult(available=False, provider=provider_id.split(":", 1)[0] or None)


@commands.command()
async def get_active_profile(app_handle: AppHandle) -> ActiveProfileResult:
    session_bundle = _session_profile_bundle(_current_session_id)
    if session_bundle is not None:
        profile_id, data = session_bundle
    else:
        profile_id, data = _new_chat_profile_bundle()
    return ActiveProfileResult(
        profile_id=profile_id,
        bundle=ProfileBundle.model_validate(data),
    )


# Helpers reading the current profile's two halves. Used as the source of
# truth for the running agent's instructions + scaffold configs.

def _active_profile_instructions() -> str:
    data = _read_current_profile()
    if data is None:
        return DEFAULT_INSTRUCTIONS_FALLBACK
    return data.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK


def _active_profile_scaffold_configs() -> dict[str, dict[str, Any]]:
    data = _read_current_profile()
    if data is None:
        return {}
    cfgs = data.get("scaffold_configs") or {}
    return cfgs if isinstance(cfgs, dict) else {}


# --- Entry point ------------------------------------------------------------

def main() -> int:
    with start_blocking_portal("asyncio") as portal:
        app = builder_factory().build(
            context=context_factory(),
            invoke_handler=commands.generate_handler(portal),
        )
        exit_code = app.run_return()
        return exit_code
