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
import logging
import os
import time
import uuid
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

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
# basicConfig may have just bumped root to INFO; keep DEBUG so the bridge
# sees egregore's debug-level chatter (the user toggles their own filter
# in the Logs UI).
logging.getLogger().setLevel(logging.DEBUG)
for _name in ("egregore", "lens", "any_llm"):
    logging.getLogger(_name).setLevel(logging.DEBUG)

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


# In-memory LRU of hydrated LensAgent instances keyed by session_id.
# Skips the full restore_session path (parse meta.json + build scaffolds
# + boot Agent + replay history) when switching back to a recently
# loaded session. Insertion order = recency; pop oldest when over cap.
# Trade-off: each cached agent holds its full PACT context + scaffold
# instances + any live subprocesses (Shell). For 3-5 sessions this is
# fine; bump if you want more headroom at the cost of RAM.
_HYDRATION_CACHE_MAX = 5
_hydration_cache: "dict[str, LensAgent]" = {}


def _cache_touch(session_id: str, agent: "LensAgent") -> None:
    """Record/refresh `session_id` as the most recent. Evicts the oldest
    entry (and shuts it down) when the cache exceeds _HYDRATION_CACHE_MAX."""
    if session_id in _hydration_cache:
        # Move to end (most recent). dict preserves insertion order.
        del _hydration_cache[session_id]
    _hydration_cache[session_id] = agent
    while len(_hydration_cache) > _HYDRATION_CACHE_MAX:
        oldest_id, oldest_agent = next(iter(_hydration_cache.items()))
        del _hydration_cache[oldest_id]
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


class InvokeScaffoldArgs(BaseModel):
    scaffold_type: str
    operation: str
    params: dict[str, Any] = {}


class InvokeScaffoldResult(BaseModel):
    ok: bool
    result: Any = None
    snapshot: dict[str, Any]


class SendArgs(BaseModel):
    content: str
    # When None, falls back to the session's per-profile default
    # (set by apply_profile) and finally to "acall". The frontend can
    # set this explicitly to override per-message.
    mode: str | None = None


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


class InjectMessageResult(BaseModel):
    queued: bool
    in_flight: bool
    priority: str


class InitResult(BaseModel):
    agent_id: str
    provider: str
    scaffolds: list[str]
    snapshot: dict[str, Any]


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
    is_current: bool = False


class SessionListResult(BaseModel):
    sessions: list[SessionMeta]
    current_session_id: str | None = None


class SaveSessionArgs(BaseModel):
    title: str | None = None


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


class LoadSessionArgs(BaseModel):
    session_id: str


class RenameSessionArgs(BaseModel):
    session_id: str
    title: str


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
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    # Default send mode for sessions booted from this profile. One of
    # "call" | "acall" | "astream". Falls back to "acall" if the profile
    # was saved before this field existed.
    call_mode: str = "acall"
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
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    call_mode: str = "acall"
    agent_settings: dict[str, Any] = {}
    profile_id: str | None = None


class GetProfileArgs(BaseModel):
    profile_id: str


class ApplyProfileArgs(BaseModel):
    profile_id: str


class RenameProfileArgs(BaseModel):
    profile_id: str
    name: str


class DeleteProfileArgs(BaseModel):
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
    backend = _make_scaffold_backend(session_id)
    logger.info(
        "[scaffold-persistence] _instantiate_scaffolds: session_id=%s backend=%s ids=%s",
        session_id, type(backend).__name__ if backend else None, ids,
    )

    out = []
    for sid in ids:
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
    return out


def _scaffold_class(sid: str) -> type | None:
    """Resolve a scaffold id to its class. Imports lazily to keep cold-
    start cost off scaffolds the user hasn't picked. Cached on the
    registry entry after first resolution."""
    entry = _SCAFFOLD_REGISTRY.get(sid)
    if entry is None:
        return None
    cls = entry.get("class")
    if cls is not None:
        return cls
    try:
        instance = entry["factory"]()
        cls = type(instance)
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


def _classify_annotation(annotationBb: Any) -> tuple[str, bool, list[str] | None]:
    """Map a typing annotation to (kind, optional, choices?) for the UI.

    kind ∈ {int, float, bool, str, select, json}. select is for Literal
    types; json is the catch-all for List/Dict/Union and other complex
    shapes the form can't render with a primitive input.
    """
    import typing as _t

    origin = _t.get_origin(annotationBb)
    args = _t.get_args(annotationBb)

    optional = False
    if origin is _t.Union:
        non_none = [a for a in args if a is not type(None)]
        if len(non_none) < len(args):
            optional = True
        if len(non_none) == 1:
            annotationBb = non_none[0]
            origin = _t.get_origin(annotationBb)
            args = _t.get_args(annotationBb)
        else:
            return ("json", optional, None)

    if origin is _t.Literal:
        return ("select", optional, [str(a) for a in args])

    if annotationBb is bool:
        return ("bool", optional, None)
    if annotationBb is int:
        return ("int", optional, None)
    if annotationBb is float:
        return ("float", optional, None)
    if annotationBb is str:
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
        annotationBb = param.annotation if param.annotation is not inspect.Parameter.empty else str
        kind, optional, choices = _classify_annotation(annotationBb)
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
    global _agent
    requested_scaffolds = list(body.scaffolds or [])

    if (
        _agent is not None
        and _agent.provider == body.provider
        and set(_agent.scaffold_types) == set(requested_scaffolds)
    ):
        return InitResult(
            agent_id=_agent.agent_id,
            provider=_agent.provider,
            scaffolds=_agent.scaffold_types,
            snapshot=_agent.snapshot(),
        )

    if _agent is not None:
        logger.info(
            "Rebuilding agent: provider %s → %s, scaffolds %s → %s",
            _agent.provider, body.provider, _agent.scaffold_types, requested_scaffolds,
        )
        await _agent.shutdown()
        _agent = None

    # Boot from the current profile's scaffold_configs + instructions.
    # Saved profiles are presets; current/ is the mutable runtime config.
    cfgs = _active_profile_scaffold_configs()
    scaffold_instances = _instantiate_scaffolds(
        requested_scaffolds, configs=cfgs, session_id=_current_session_id,
    )
    instructions = _active_profile_instructions()
    logger.info("Booting LensAgent (provider=%s, scaffolds=%s)", body.provider, requested_scaffolds)
    # Use the session id as the agent id. egregore derives per-agent
    # storage paths from agent_id (a "session" in egregore == an
    # agent_id), so unifying them here makes new sessions land at
    # `~/.local/share/egregore/agents/<session_id>/scaffolds/` and
    # restored sessions reuse the same path automatically.
    _agent = LensAgent(
        provider=body.provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        agent_id=_current_session_id,
    )
    _seed_default_cwd(_agent)
    # Apply current profile's agent_settings (max_tool_hops etc.).
    profile_data = _read_current_profile()
    if profile_data is not None:
        agent_settings = profile_data.get("agent_settings") or {}
        if agent_settings:
            try:
                _agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings during init_agent")
    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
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

    if _agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    # Reject overlapping sends. The frontend should keep the Send
    # button disabled while a turn is in flight; this is a defensive
    # guard so concurrent sends can't corrupt the agent's history.
    if _active_send_task is not None and not _active_send_task.done():
        raise RuntimeError("a turn is already in flight — wait for it to finish or stop it")

    task_id = uuid.uuid4().hex

    # Capture the values we need inside the task closure now, while
    # we're still on the dispatcher — _agent / mode / etc. could
    # otherwise drift between dispatch and task start.
    agent = _agent
    content = body.content
    session_mode = _read_session_call_mode(_current_session_id)
    mode = session_mode or body.mode or "acall"
    if session_mode and body.mode and body.mode != session_mode:
        logger.info(
            "[session] ignoring per-call mode=%s; session locked to %s",
            body.mode, session_mode,
        )

    _content_preview = content if len(content) <= 200 else content[:200] + f"… ({len(content)} chars)"
    logger.info(
        "[lens-io] send_message IN: mode=%s session=%s task=%s content=%r",
        mode, _current_session_id, task_id[:8], _content_preview,
    )

    async def _run_turn() -> None:
        global _current_session_id, _active_send_task, _active_send_task_id

        _tok_count = [0]
        _tok_bytes = [0]
        _tool_event_count = [0]
        _snapshot_count = [0]

        def on_token(delta: str) -> None:
            _tok_count[0] += 1
            _tok_bytes[0] += len(delta)
            try:
                Emitter.emit_str(app_handle, "token", json.dumps({"delta": delta}))
            except Exception:
                logger.exception("emit('token') failed")

        def on_tool_event(payload: dict) -> None:
            _tool_event_count[0] += 1
            kind = payload.get("type") or payload.get("event") or "?"
            tool = payload.get("tool_name") or payload.get("name") or ""
            tcid = payload.get("tool_call_id") or ""
            logger.info(
                "[lens-io] tool_event: kind=%s tool=%s tcid=%s",
                kind, tool, (tcid[-6:] if tcid else ""),
            )
            try:
                Emitter.emit_str(app_handle, "tool_event", json.dumps(payload))
            except Exception:
                logger.exception("emit('tool_event') failed")

        def on_snapshot(snap: dict) -> None:
            _snapshot_count[0] += 1
            try:
                Emitter.emit_str(app_handle, "snapshot", json.dumps(snap))
            except Exception:
                logger.exception("emit('snapshot') failed")

        try:
            reply = await agent.send(
                content,
                mode=mode,
                on_token=on_token,
                on_tool_event=on_tool_event,
                on_snapshot=on_snapshot,
            )

            _reply_str = str(reply) if reply is not None else ""
            _reply_preview = _reply_str if len(_reply_str) <= 200 else _reply_str[:200] + f"… ({len(_reply_str)} chars)"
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

            # Auto-save at end of turn. Mint a session id if none yet.
            try:
                was_minted = _current_session_id is None
                if _current_session_id is None:
                    _current_session_id = uuid.uuid4().hex
                    logger.info("[session] auto-minted session id %s", _current_session_id)
                agent.save_session(SESSIONS_ROOT / _current_session_id)
                _stamp_session_profile(_current_session_id, _active_profile_id)
                _emit_change(app_handle, "sessions_changed", {
                    "id": _current_session_id, "minted": was_minted,
                })
            except Exception:
                logger.exception("auto-save after send failed")

            try:
                Emitter.emit_str(app_handle, "turn_complete", json.dumps({
                    "task_id": task_id,
                    "status": "ok",
                    "message": msg.model_dump(),
                    "snapshot": agent.snapshot(),
                }))
            except Exception:
                logger.exception("emit('turn_complete') failed")

        except asyncio.CancelledError:
            logger.info("[lens-io] send_message CANCELLED: task=%s", task_id[:8])
            try:
                Emitter.emit_str(app_handle, "turn_complete", json.dumps({
                    "task_id": task_id,
                    "status": "stopped",
                }))
            except Exception:
                logger.exception("emit('turn_complete' stopped) failed")
            # Re-raise so the task is marked cancelled in asyncio bookkeeping.
            raise
        except Exception as e:
            logger.exception("[lens-io] send_message FAILED: task=%s", task_id[:8])
            try:
                Emitter.emit_str(app_handle, "turn_complete", json.dumps({
                    "task_id": task_id,
                    "status": "error",
                    "error": str(e),
                }))
            except Exception:
                logger.exception("emit('turn_complete' error) failed")
        finally:
            # Clear the in-flight handle so the next send_message can run.
            if _active_send_task_id == task_id:
                _active_send_task = None
                _active_send_task_id = None

    _active_send_task = asyncio.create_task(_run_turn(), name=f"send_message:{task_id[:8]}")
    _active_send_task_id = task_id
    return SendStartResult(task_id=task_id)


@commands.command()
async def stop_send(app_handle: AppHandle) -> StopSendResult:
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
    global _active_send_task, _active_send_task_id
    task = _active_send_task
    tid = _active_send_task_id
    if task is None or task.done():
        return StopSendResult(stopped=False, task_id=tid)

    if _agent is not None:
        try:
            inner_ctx = getattr(_agent._agent.context, '_context', _agent._agent.context)
            cancelled = inner_ctx.cancel(reason='user_stop', source='lens.stop_send')
            logger.info(
                "[lens-io] stop_send: Context.cancel returned %s (task=%s)",
                cancelled, (tid or "?")[:8],
            )
        except Exception:
            logger.exception("[lens-io] stop_send: Context.cancel raised — falling back to task.cancel only")

    task.cancel()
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
    if _agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    in_flight = _active_send_task is not None and not _active_send_task.done()
    text = (body.text or "").strip()
    priority = body.priority if body.priority in ("now", "later") else "later"

    if not text:
        return InjectMessageResult(queued=False, in_flight=in_flight, priority=priority)

    try:
        inner_ctx = getattr(_agent._agent.context, '_context', _agent._agent.context)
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
async def get_context(app_handle: AppHandle) -> dict[str, Any]:
    if _agent is None:
        return {"episode": 0, "scaffolds": [], "history": [], "active": None}
    return _agent.snapshot()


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
async def get_messages(app_handle: AppHandle) -> list[dict[str, Any]]:
    """Return the chat stream rebuilt from the agent's ProviderThread.

    Used by the frontend after load_session to repopulate ChatPane —
    Lens's local `items` React state isn't persisted, so on restore we
    rebuild it from the canonical message thread that was just restored
    into the agent.
    """
    if _agent is None:
        return []
    return _agent.chat_messages()


@commands.command()
async def invoke_scaffold(
    body: InvokeScaffoldArgs, app_handle: AppHandle
) -> InvokeScaffoldResult:
    """User → scaffold direction. Calls a scaffold's @operation method
    directly, then returns the fresh snapshot. The LLM picks up the change
    on its next turn because the scaffold renders into the prompt."""
    if _agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")
    out = await _agent.invoke_scaffold(body.scaffold_type, body.operation, body.params)

    # Auto-save mirroring send_message — UI-driven scaffold mutations
    # (adding notes, opening files, ticking tasks) need to persist too.
    # Without this, anything the user does in a side panel between
    # chat turns is lost on close. Mints a session id on first use,
    # same as send_message.
    try:
        global _current_session_id
        was_minted = _current_session_id is None
        if _current_session_id is None:
            _current_session_id = uuid.uuid4().hex
            logger.info("[session] auto-minted session id %s (via invoke_scaffold)", _current_session_id)
        _agent.save_session(SESSIONS_ROOT / _current_session_id)
        _stamp_session_profile(_current_session_id, _active_profile_id)
        _emit_change(app_handle, "sessions_changed", {
            "id": _current_session_id, "minted": was_minted,
        })
    except Exception:
        logger.exception("auto-save after invoke_scaffold failed")

    return InvokeScaffoldResult(
        ok=out["ok"], result=out.get("result"), snapshot=_agent.snapshot()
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


def _meta_to_model(session_id: str, meta: dict[str, Any]) -> SessionMeta:
    return SessionMeta(
        id=session_id,
        title=meta.get("title", session_id[:8]),
        provider=meta.get("provider", "?"),
        scaffolds=meta.get("scaffolds", []),
        created_at=meta.get("created_at", 0),
        updated_at=meta.get("updated_at", 0),
        is_current=(session_id == _current_session_id),
    )


@commands.command()
async def list_sessions(app_handle: AppHandle) -> SessionListResult:
    """Browse saved sessions for the sidebar. Sorted by updated_at desc."""
    install_frontend_log_handler(app_handle)
    sessions: list[SessionMeta] = []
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
            sessions.append(_meta_to_model(child.name, meta))
    sessions.sort(key=lambda s: s.updated_at, reverse=True)
    return SessionListResult(
        sessions=sessions,
        current_session_id=_current_session_id,
    )


@commands.command()
async def save_session(body: SaveSessionArgs, app_handle: AppHandle) -> SaveSessionResult:
    """Force-save the current agent state. Returns the session id (mints
    one if no session is bound yet) and the persisted metadata."""
    if _agent is None:
        raise RuntimeError("agent not initialized — call init_agent or new_session first")
    global _current_session_id
    if _current_session_id is None:
        _current_session_id = uuid.uuid4().hex
    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _agent.save_session(session_dir, title=body.title)
    _stamp_session_profile(_current_session_id, _active_profile_id)
    _emit_change(app_handle, "sessions_changed", {"id": _current_session_id})
    return SaveSessionResult(
        session_id=_current_session_id,
        meta=_meta_to_model(_current_session_id, meta),
    )


@commands.command()
async def load_session(body: LoadSessionArgs, app_handle: AppHandle) -> InitResult:
    """Swap the running agent for one restored from a saved session.

    Tears down the current agent (if any), rebuilds from saved meta +
    history, and binds it as the current session. The frontend should
    reload its message list from the new snapshot afterward.
    """
    install_frontend_log_handler(app_handle)
    session_dir = SESSIONS_ROOT / body.session_id
    if not (session_dir / "meta.json").exists():
        raise RuntimeError(f"session not found: {body.session_id}")

    global _agent, _current_session_id

    # Hydrate the session under the profile it was saved with. If the
    # session has a `profile_id` stamped on it (post-save) and that
    # profile still exists, switch to it before the rebuild so scaffold
    # configs / instructions / agent_settings come from the right place.
    # Sessions saved before this stamp existed (legacy) keep whatever
    # profile is currently active — same as before.
    saved_meta = _read_session_meta(session_dir) or {}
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
    if (
        isinstance(saved_profile_id, str)
        and saved_profile_id
        and saved_profile_id != _active_profile_id
        and _profile_dir(saved_profile_id).exists()
    ):
        previous_profile_id = _active_profile_id
        _set_active_profile_id(saved_profile_id)
        _emit_change(app_handle, "profiles_changed", {"id": saved_profile_id})
        _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": saved_profile_id})
        _emit_change(app_handle, "instructions_changed", {"profile_id": saved_profile_id})
        _emit_change(app_handle, "agent_settings_changed", {"profile_id": saved_profile_id})
        logger.info(
            "[session] hydrated under saved profile %s (was %s)",
            saved_profile_id, previous_profile_id,
        )
    if isinstance(saved_profile_id, str) and saved_profile_id:
        snapshot = saved_meta.get("profile_snapshot")
        if isinstance(snapshot, dict):
            current_snapshot = dict(snapshot)
            current_snapshot["id"] = saved_profile_id
            current_snapshot["source_profile_id"] = saved_profile_id
            _write_current_profile(current_snapshot)
            logger.info(
                "[session] restored current profile snapshot for %s from session %s",
                saved_profile_id, body.session_id,
            )
        elif _profile_dir(saved_profile_id).exists():
            _copy_profile_to_current(saved_profile_id)

    # Cache hit: pointer-swap the agent. Skips the full rebuild — restore
    # of a recently-loaded session goes from seconds to instant. The
    # cached agent already has its scaffolds, history, and IPS state
    # hydrated from the previous load, so all we do is unbind the
    # current one (without shutdown — it's still live in the cache) and
    # bind the cached one.
    cached = _hydration_cache.get(body.session_id)
    if cached is not None and _agent is not cached:
        # Park the outgoing agent in the cache instead of shutting it
        # down — user might switch back. _cache_touch handles eviction.
        if _agent is not None and _current_session_id is not None:
            _cache_touch(_current_session_id, _agent)
        _agent = cached
        _current_session_id = body.session_id
        # Refresh recency
        _cache_touch(body.session_id, cached)
        logger.info("[session] cache HIT %s", body.session_id)
        return InitResult(
            agent_id=_agent.agent_id,
            provider=_agent.provider,
            scaffolds=_agent.scaffold_types,
            snapshot=_agent.snapshot(),
        )

    # Cache miss: do the full restore path. Park the outgoing agent in
    # the cache (don't shut down — caller may switch back).
    if _agent is not None and _current_session_id is not None:
        _cache_touch(_current_session_id, _agent)
        _agent = None

    # Bind current session BEFORE restore so the factory closure picks up
    # the right scaffold_configs / instructions. Configs and instructions
    # come from the active profile (sessions store conversation history
    # only).
    _current_session_id = body.session_id
    cfgs = _active_profile_scaffold_configs()

    def factory(ids: list[str]) -> list[Any]:
        return _instantiate_scaffolds(ids, configs=cfgs, session_id=_current_session_id)

    instructions = _active_profile_instructions()
    wrapper, meta = LensAgent.restore_session(
        session_dir,
        scaffold_factory=factory,
        instructions_override=instructions,
    )
    _agent = wrapper
    _cache_touch(body.session_id, wrapper)
    logger.info("[session] loaded %s (provider=%s, scaffolds=%s)",
                body.session_id, meta.get("provider"), meta.get("scaffolds"))

    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
    )


@commands.command()
async def new_session(body: InitArgs, app_handle: AppHandle) -> InitResult:
    """Mint a fresh blank session and bind it as current. Tears down the
    current agent but does NOT build a new one — first chat triggers
    lazy init from the active profile, and that agent saves into the
    session id minted here.

    A stub meta.json is written immediately (provider/scaffolds from the
    active profile) so the new session shows up in the sidebar before
    any chat has occurred. agent_wrapper.save_session() will overwrite
    the stub with real data on the first auto-save.
    """
    install_frontend_log_handler(app_handle)
    global _agent, _current_session_id

    if _agent is not None:
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during new_session failed")
        _agent = None

    # Reuse the currently-bound session if it's still a blank stub
    # (no history.jsonl written yet). Avoids piling up empty entries
    # when the user clicks "+ New" repeatedly without typing.
    if _current_session_id is not None:
        cur_dir = SESSIONS_ROOT / _current_session_id
        if cur_dir.exists() and not (cur_dir / "history.jsonl").exists():
            _emit_change(app_handle, "sessions_changed", {"id": _current_session_id})
            logger.info("[session] reusing blank %s, awaiting first chat", _current_session_id)
            return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    # Don't stamp profile_id on the stub — the user may switch profiles
    # between "+ New" and their first message. The first save (after the
    # first chat) is what binds the session to whatever profile is
    # active at that moment. provider/scaffolds in the stub are
    # placeholders so list_sessions doesn't filter the entry out before
    # the real save lands.
    profile_data = _read_current_profile() or {}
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
    }
    try:
        (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
    except Exception:
        logger.exception("Failed to write stub meta for new session %s", new_id)

    _current_session_id = new_id
    _emit_change(app_handle, "sessions_changed", {"id": new_id, "minted": True})
    logger.info("[session] minted blank %s, awaiting first chat", new_id)
    return InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
    )


@commands.command()
async def rename_session(body: RenameSessionArgs, app_handle: AppHandle) -> SessionMeta:
    """Update only the title field on a session's meta.json. Cheap; no
    history I/O."""
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    meta["title"] = body.title
    meta["updated_at"] = int(time.time() * 1000)
    (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    _emit_change(app_handle, "sessions_changed", {"id": body.session_id})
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
    SendArgs default ("acall")."""
    if session_id is None:
        return None
    meta = _read_session_meta(SESSIONS_ROOT / session_id)
    if not meta:
        return None
    cm = meta.get("call_mode")
    return cm if isinstance(cm, str) and cm in ("call", "acall", "astream") else None


def _stamp_session_profile(session_id: str, profile_id: str) -> None:
    """Record which profile was active when this session saved. Loaded
    sessions switch to that profile lineage and restore the exact current
    profile snapshot the session used."""
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        return
    meta["profile_id"] = profile_id
    current = _read_current_profile()
    if current is not None:
        snapshot = dict(current)
        snapshot["id"] = profile_id
        snapshot["source_profile_id"] = profile_id
        meta["profile_snapshot"] = snapshot
    meta["updated_at"] = int(time.time() * 1000)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    except Exception:
        logger.exception("Failed to stamp profile_id on session %s", session_id)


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
    return ScaffoldConfigsResult(configs=_active_profile_scaffold_configs())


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

    # Persist into the current profile first — this is the source of truth.
    # Write happens regardless of whether an agent is mounted.
    profile_data = _read_current_profile()
    if profile_data is not None:
        profile_data["scaffold_configs"] = body.configs
        profile_data["updated_at"] = int(time.time() * 1000)
        _write_current_profile(profile_data)

    # Invalidate cached agents from OTHER sessions stamped with this
    # profile — their scaffold configs are now stale.
    _cache_evict_by_profile(_active_profile_id, except_session=_current_session_id)
    if _current_session_id is not None:
        _stamp_session_profile(_current_session_id, _active_profile_id)
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": _active_profile_id})

    if _agent is None:
        # No live agent — just persisted to disk. Return an empty
        # InitResult so the frontend doesn't choke on the response shape.
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if _current_session_id is None:
        _current_session_id = uuid.uuid4().hex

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
        instructions=_active_profile_instructions(),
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
    path = _current_profile_instructions_path()
    content = _active_profile_instructions()
    return InstructionsResult(content=content, path=str(path))


@commands.command()
async def update_instructions(
    body: UpdateInstructionsArgs, app_handle: AppHandle
) -> InstructionsResult:
    """Write instructions to current/instructions.md and hot-apply to the
    running agent. This does not mutate a saved profile preset."""
    path = _current_profile_instructions_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body.content)
    # Bump updated_at so listings sort fresh.
    profile_data = _read_current_profile()
    if profile_data is not None:
        profile_data["instructions"] = body.content
        profile_data["updated_at"] = int(time.time() * 1000)
        # _write_current_profile re-splits instructions out of the dict; pass
        # through the new content so the .md is rewritten consistently.
        _write_current_profile(profile_data)

    if _agent is not None:
        try:
            _agent.update_settings({"instructions": body.content})
        except Exception:
            logger.exception("Failed to apply instructions to running agent")

    # Drop cached agents from other sessions stamped with this profile —
    # their composed instructions are now stale.
    _cache_evict_by_profile(_active_profile_id, except_session=_current_session_id)
    if _current_session_id is not None:
        _stamp_session_profile(_current_session_id, _active_profile_id)

    _emit_change(app_handle, "instructions_changed", {"profile_id": _active_profile_id})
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
    # Persist the SETTINGS_FIELDS subset into the current profile so the
    # settings are durable. This is the source of truth.
    profile_data = _read_current_profile()
    durable: dict[str, Any] = {}
    if profile_data is not None:
        durable = profile_data.get("agent_settings") or {}
        for k, v in body.updates.items():
            if k in LensAgent.SETTINGS_FIELDS:
                durable[k] = v
        profile_data["agent_settings"] = durable
        profile_data["updated_at"] = int(time.time() * 1000)
        try:
            _write_current_profile(profile_data)
        except Exception:
            logger.exception("Failed to persist agent_settings into current profile")

    # Hot-apply to running agent if one exists.
    settings: dict[str, Any] = durable
    if _agent is not None:
        try:
            settings = _agent.update_settings(body.updates)
        except Exception:
            logger.exception("Failed to apply agent_settings to running agent")

    # Drop cached agents from other sessions stamped with this profile —
    # their agent_settings (max_tool_hops, etc.) are now stale.
    _cache_evict_by_profile(_active_profile_id, except_session=_current_session_id)
    if _current_session_id is not None:
        _stamp_session_profile(_current_session_id, _active_profile_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": _active_profile_id})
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

    # Drop any cached hydration entry for this session.
    _hydration_cache.pop(body.session_id, None)

    global _current_session_id, _agent
    deleted_current = _current_session_id == body.session_id
    if deleted_current:
        # Tear down the live agent too — it's still bound to the
        # now-gone session's history. Without this, the next chat
        # auto-mints a new session id but the agent's in-memory
        # ProviderThread still carries the deleted conversation, so
        # the UI sees a "deleted" session that just got replayed.
        if _agent is not None:
            try:
                await _agent.shutdown()
            except Exception:
                logger.exception("shutdown during delete_session(current) failed")
            _agent = None
        _current_session_id = None
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id, "deleted": True, "was_current": deleted_current,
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

CURRENT_PROFILE_ROOT = LENS_DATA_HOME / "current"
LENS_STATE_PATH = LENS_DATA_HOME / "state.json"

DEFAULT_PROFILE_ID = "default"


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
    current = dict(profile)
    current["id"] = profile_id
    current["source_profile_id"] = profile_id
    current["loaded_at"] = now
    _write_current_profile(current)
    return current


def _ensure_current_profile() -> None:
    if _read_current_profile() is not None:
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
        scaffolds=profile.get("scaffolds", []),
        created_at=profile.get("created_at", 0),
        updated_at=profile.get("updated_at", 0),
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
        "call_mode": "acall",
        "agent_settings": {},
        "builtin": True,
        "created_at": now,
        "updated_at": now,
    }
    _write_profile(DEFAULT_PROFILE_ID, bundle)
    logger.info("[profile] bootstrapped default profile with all scaffolds")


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
_heal_default_profile_scaffolds()
_recover_session_data_into_default()
_active_profile_id = _load_active_profile_id()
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
        instructions=_active_profile_instructions(),
        scaffolds=current_profile.get("scaffolds") or list(_agent.scaffold_types),
        scaffold_configs=_active_profile_scaffold_configs(),
        call_mode=current_profile.get("call_mode") or (existing.get("call_mode", "acall") if existing else "acall"),
        agent_settings=current_profile.get("agent_settings") or agent_settings,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=(existing.get("created_at", now) if existing else now),
        updated_at=now,
    )

    _write_profile(profile_id, bundle.model_dump())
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

    bundle = ProfileBundle(
        id=profile_id,
        name=body.name,
        provider=body.provider,
        instructions=body.instructions,
        scaffolds=body.scaffolds,
        scaffold_configs=body.scaffold_configs,
        call_mode=body.call_mode,
        agent_settings=body.agent_settings,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=(existing.get("created_at", now) if existing else now),
        updated_at=now,
    )

    _write_profile(profile_id, bundle.model_dump())
    logger.info(
        "[profile] saved bundle %s (%s, provider=%s, %d scaffolds)",
        profile_id, body.name, body.provider, len(body.scaffolds),
    )
    _emit_change(app_handle, "profiles_changed", {"id": profile_id})
    return _profile_to_meta(bundle.model_dump())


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
    existing = _read_current_profile() or _read_profile(_active_profile_id) or {}
    previous_provider = existing.get("provider")
    previous_scaffolds = set(existing.get("scaffolds") or [])
    previous_configs = existing.get("scaffold_configs") or {}
    created_at = existing.get("created_at", now)
    current = ProfileBundle(
        id=_active_profile_id,
        name=body.name,
        provider=body.provider,
        instructions=body.instructions,
        scaffolds=body.scaffolds,
        scaffold_configs=body.scaffold_configs,
        call_mode=body.call_mode,
        agent_settings=body.agent_settings,
        builtin=bool(existing.get("builtin", False)),
        created_at=created_at,
        updated_at=now,
    ).model_dump()
    current["source_profile_id"] = _active_profile_id
    _write_current_profile(current)

    if _agent is not None and (
        previous_provider != body.provider
        or previous_scaffolds != set(body.scaffolds or [])
        or json.dumps(previous_configs, sort_keys=True) != json.dumps(body.scaffold_configs or {}, sort_keys=True)
    ):
        if _current_session_id is None:
            _current_session_id = uuid.uuid4().hex
        session_dir = SESSIONS_ROOT / _current_session_id
        meta = _read_session_meta(session_dir) or {}
        history_path = meta.get("history_path")
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during save_current_profile_bundle failed")
        scaffold_instances = _instantiate_scaffolds(
            body.scaffolds or [], configs=body.scaffold_configs, session_id=_current_session_id,
        )
        _agent = LensAgent(
            provider=body.provider,
            scaffolds=scaffold_instances,
            instructions=body.instructions or DEFAULT_INSTRUCTIONS_FALLBACK,
        )
        _seed_default_cwd(_agent)
        if body.agent_settings:
            try:
                _agent.update_settings(body.agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings after current profile rebuild")
        if history_path and Path(history_path).exists():
            try:
                _agent._agent.history.load_history(history_path)
            except Exception:
                logger.exception("history reload after current profile rebuild failed")
        _cache_touch(_current_session_id, _agent)
    elif _agent is not None:
        try:
            updates = dict(body.agent_settings or {})
            updates["instructions"] = body.instructions
            _agent.update_settings(updates)
        except Exception:
            logger.exception("Failed to hot-apply current profile settings")

    logger.info(
        "[profile] saved current copy (source=%s, provider=%s, %d scaffolds)",
        _active_profile_id, body.provider, len(body.scaffolds),
    )
    _cache_evict_by_profile(_active_profile_id, except_session=_current_session_id)
    if _current_session_id is not None:
        _stamp_session_profile(_current_session_id, _active_profile_id)
    _emit_change(app_handle, "profiles_changed", {"id": _active_profile_id, "current": True})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": _active_profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": _active_profile_id})
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": _active_profile_id})
    return ActiveProfileResult(
        profile_id=_active_profile_id,
        bundle=ProfileBundle.model_validate(current),
    )


@commands.command()
async def get_profile(body: GetProfileArgs, app_handle: AppHandle) -> ProfileBundle:
    """Return a profile's full bundle, used by the editor modal to
    pre-fill its form when opening an existing profile."""
    data = _read_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")
    if "call_mode" not in data:
        data["call_mode"] = "acall"
    data.setdefault("agent_settings", {})
    data.setdefault("builtin", False)
    return ProfileBundle.model_validate(data)


@commands.command()
async def apply_profile(body: ApplyProfileArgs, app_handle: AppHandle) -> InitResult:
    """Apply a saved profile preset by copying it into `current/` and (if
    an agent is already mounted) rebuilding from that current copy.

    Skips the rebuild when no agent is bound — settings / profile
    switching shouldn't force-mount an agent. The next user chat will
    lazy-init from whatever profile is active by then. Stamping the
    current session's profile_id still happens regardless so meta stays
    consistent.

    Does NOT mint a new session — keeps `_current_session_id` as-is.
    The session's history (if any) is reloaded into the rebuilt agent
    so the chat continues.
    """
    install_frontend_log_handler(app_handle)
    profile = _read_profile(body.profile_id)
    if profile is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")

    global _agent, _current_session_id

    had_agent = _agent is not None
    if _agent is not None:
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during apply_profile failed")
        _agent = None

    _set_active_profile_id(body.profile_id)
    current_profile = _copy_profile_to_current(body.profile_id)

    if had_agent:
        cfgs = current_profile.get("scaffold_configs") or {}
        instructions = current_profile.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK
        agent_settings = current_profile.get("agent_settings") or {}

        scaffold_instances = _instantiate_scaffolds(
            current_profile.get("scaffolds") or [], configs=cfgs, session_id=_current_session_id,
        )
        _agent = LensAgent(
            provider=current_profile["provider"],
            scaffolds=scaffold_instances,
            instructions=instructions,
        )
        _seed_default_cwd(_agent)
        if agent_settings:
            try:
                _agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings from profile %s", body.profile_id)

        # Carry the existing session's history into the rebuilt agent so
        # the chat doesn't reset on apply.
        if _current_session_id is not None:
            session_dir = SESSIONS_ROOT / _current_session_id
            meta = _read_session_meta(session_dir) or {}
            history_path = meta.get("history_path")
            if history_path and Path(history_path).exists():
                try:
                    _agent._agent.history.load_history(history_path)
                except Exception:
                    logger.exception("history reload after apply_profile failed")
            _cache_touch(_current_session_id, _agent)

    # Stamp the session with the new profile regardless of whether we
    # rebuilt — the user chose this profile for this session, so meta on
    # disk should reflect that. Without it, load_session would switch
    # back to the previous profile (cross-contamination).
    if _current_session_id is not None:
        _set_session_call_mode(_current_session_id, current_profile.get("call_mode") or "acall")
        _stamp_session_profile(_current_session_id, body.profile_id)

    logger.info(
        "[profile] applied %s (rebuilt agent: %s, session: %s)",
        body.profile_id, had_agent, _current_session_id or "none",
    )
    _emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": body.profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": body.profile_id})
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": body.profile_id})

    if _agent is None:
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
    )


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

    active = _read_profile(_active_profile_id) or _read_profile(DEFAULT_PROFILE_ID)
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
    data = _read_current_profile()
    if data is None:
        _ensure_current_profile()
        data = _read_current_profile()
    if data is None:
        raise RuntimeError("no current profile and default profile missing")
    data.setdefault("call_mode", "acall")
    data.setdefault("agent_settings", {})
    data.setdefault("builtin", False)
    data["id"] = _active_profile_id
    return ActiveProfileResult(
        profile_id=_active_profile_id,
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
