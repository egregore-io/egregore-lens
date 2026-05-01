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

import logging
import os
import time
import uuid
from pathlib import Path
from typing import Any

import json

from anyio.from_thread import start_blocking_portal
from dotenv import load_dotenv
from pydantic import BaseModel
from pytauri import AppHandle, Commands, Emitter, builder_factory, context_factory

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
}


def _provider_available(provider: str) -> bool:
    candidates = _PROVIDER_ENV_VARS.get(provider)
    if candidates is None:
        return True  # unknown provider — let agent boot fail with clearer error
    return any(os.environ.get(v) for v in candidates)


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
    """XDG_DATA_HOME/egregore-lens/, with ~/.local/share fallback."""
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "egregore-lens"
    return Path.home() / ".local" / "share" / "egregore-lens"


LENS_DATA_HOME = _lens_data_home()
SESSIONS_ROOT = LENS_DATA_HOME / "sessions"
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
    mode: str = "acall"


class Message(BaseModel):
    id: str
    role: str
    content: str
    timestamp: int


class SendResult(BaseModel):
    message: Message
    snapshot: dict[str, Any]


class InitResult(BaseModel):
    agent_id: str
    provider: str
    scaffolds: list[str]
    snapshot: dict[str, Any]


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


class LoadSessionArgs(BaseModel):
    session_id: str


class RenameSessionArgs(BaseModel):
    session_id: str
    title: str


class DeleteSessionArgs(BaseModel):
    session_id: str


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

def _make_shell():
    """Build a Shell scaffold mounted with TauriShellBackend.

    Falls back to SubprocessBackend if the Tauri extension can't be
    imported — happens when this Python package is loaded outside the
    running Lens desktop app (e.g. from a standalone repl or a test).
    """
    from egregore.core.context_scaffolds.builtins.shell_scaffold import Shell
    try:
        from .tauri_shell_backend import TauriShellBackend
        backend = TauriShellBackend()
        logger.info("[shell] mounted with TauriShellBackend (Rust-side fork)")
        return Shell(backend=backend)
    except Exception:
        logger.exception("[shell] TauriShellBackend init failed; falling back to SubprocessBackend")
        return Shell()

def _make_internal_notes():
    from egregore.core.context_scaffolds import InternalNotesScaffold
    return InternalNotesScaffold()

def _make_file_manager():
    from egregore.core.context_scaffolds.builtins.file_manager import FileManagerScaffold
    return FileManagerScaffold()

def _make_task_list():
    from egregore.core.context_scaffolds.builtins import TaskList
    return TaskList()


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
) -> list[Any]:
    """Build scaffold instances. `configs[id]` (if present) is passed as
    kwargs to that scaffold's class. Unknown kwargs are filtered against
    the introspected schema so a stale saved config can't break boot."""
    configs = configs or {}
    out = []
    for sid in ids:
        entry = _SCAFFOLD_REGISTRY.get(sid)
        if entry is None:
            logger.warning("Unknown scaffold id %r — skipping", sid)
            continue
        cls = entry.get("class")
        cfg = configs.get(sid, {}) or {}
        try:
            if cls is not None and cfg:
                # Filter to known params only — drops stale fields if the
                # scaffold's __init__ surface changes between runs.
                schema = _scaffold_schema(sid, cls, entry)
                allowed = {f.name for f in schema.fields}
                kwargs = {k: v for k, v in cfg.items() if k in allowed}
                out.append(cls(**kwargs))
            else:
                out.append(entry["factory"]())
        except Exception:
            logger.exception("Failed to instantiate scaffold %r — falling back to defaults", sid)
            try:
                out.append(entry["factory"]())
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

    # Read persisted scaffold configs + instructions for the current
    # session (if any). Lets restored sessions boot with their own
    # scaffold tuning instead of always defaults.
    cfgs = _read_scaffold_configs(_current_session_id)
    scaffold_instances = _instantiate_scaffolds(requested_scaffolds, configs=cfgs)
    instructions = _load_instructions_for_session(_current_session_id)
    logger.info("Booting LensAgent (provider=%s, scaffolds=%s)", body.provider, requested_scaffolds)
    _agent = LensAgent(
        provider=body.provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
    )
    _seed_default_cwd(_agent)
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
async def send_message(body: SendArgs, app_handle: AppHandle) -> SendResult:
    """User → assistant turn. Streams tokens via 'token' events and tool
    lifecycle via 'tool_event' events."""
    if _agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    def on_token(delta: str) -> None:
        try:
            Emitter.emit_str(app_handle, "token", json.dumps({"delta": delta}))
        except Exception:
            logger.exception("emit('token') failed")

    def on_tool_event(payload: dict) -> None:
        try:
            Emitter.emit_str(app_handle, "tool_event", json.dumps(payload))
        except Exception:
            logger.exception("emit('tool_event') failed")

    def on_snapshot(snap: dict) -> None:
        try:
            Emitter.emit_str(app_handle, "snapshot", json.dumps(snap))
        except Exception:
            logger.exception("emit('snapshot') failed")

    reply = await _agent.send(
        body.content,
        mode=body.mode,
        on_token=on_token,
        on_tool_event=on_tool_event,
        on_snapshot=on_snapshot,
    )
    msg = Message(
        id=uuid.uuid4().hex,
        role="assistant",
        content=reply,
        timestamp=int(time.time() * 1000),
    )

    # Auto-save at end of turn. If the user hasn't bound a session yet,
    # mint one now so they don't lose this conversation on restart. This
    # mirrors how chat apps create a session on first message.
    try:
        global _current_session_id
        if _current_session_id is None:
            _current_session_id = uuid.uuid4().hex
            logger.info("[session] auto-minted session id %s", _current_session_id)
        _agent.save_session(SESSIONS_ROOT / _current_session_id)
    except Exception:
        logger.exception("auto-save after send failed")

    return SendResult(message=msg, snapshot=_agent.snapshot())


@commands.command()
async def get_context(app_handle: AppHandle) -> dict[str, Any]:
    if _agent is None:
        return {"episode": 0, "scaffolds": [], "history": [], "active": None}
    return _agent.snapshot()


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

    if _agent is not None:
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during load_session failed")
        _agent = None

    # Bind current session BEFORE restore so the factory closure picks up
    # the right scaffold_configs / instructions for this session.
    _current_session_id = body.session_id
    cfgs = _read_scaffold_configs(_current_session_id)

    def factory(ids: list[str]) -> list[Any]:
        return _instantiate_scaffolds(ids, configs=cfgs)

    instructions = _load_instructions_for_session(_current_session_id)
    wrapper, meta = LensAgent.restore_session(
        session_dir,
        scaffold_factory=factory,
        instructions_override=instructions,
    )
    _agent = wrapper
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
    """Start a fresh session. Tears down the current agent, mints a new
    session id, and boots a clean agent with the requested config.

    Different from init_agent: init_agent is idempotent on (provider,
    scaffolds) and reuses the running agent. new_session always rebuilds
    and rotates the session id, so the user gets a clean slate even if
    the config matches.
    """
    install_frontend_log_handler(app_handle)
    global _agent, _current_session_id

    if _agent is not None:
        try:
            await _agent.shutdown()
        except Exception:
            logger.exception("shutdown during new_session failed")
        _agent = None

    # Mint the session id BEFORE boot so default-instructions.md +
    # any existing default configs feed in cleanly. Fresh sessions have
    # no scaffold_configs.json yet — they boot with the defaults.
    _current_session_id = uuid.uuid4().hex
    scaffold_instances = _instantiate_scaffolds(body.scaffolds or [])
    instructions = _load_instructions_for_session(_current_session_id)
    _agent = LensAgent(
        provider=body.provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
    )
    _seed_default_cwd(_agent)
    logger.info("[session] new session %s (provider=%s)", _current_session_id, body.provider)
    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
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


def _read_scaffold_configs(session_id: str | None) -> dict[str, dict[str, Any]]:
    """Pull stored per-scaffold kwargs from the current session's meta."""
    if session_id is None:
        return {}
    meta = _read_session_meta(SESSIONS_ROOT / session_id)
    if not meta:
        return {}
    cfgs = meta.get("scaffold_configs") or {}
    return cfgs if isinstance(cfgs, dict) else {}


def _write_scaffold_configs(session_id: str, configs: dict[str, dict[str, Any]]) -> None:
    """Persist per-scaffold configs into the session's meta.json."""
    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    meta["scaffold_configs"] = configs
    meta["updated_at"] = int(time.time() * 1000)
    (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))


@commands.command()
async def get_scaffold_configs(app_handle: AppHandle) -> ScaffoldConfigsResult:
    """Return the per-scaffold configs persisted on the current session.
    Empty dict for any scaffold the user hasn't customized."""
    return ScaffoldConfigsResult(configs=_read_scaffold_configs(_current_session_id))


@commands.command()
async def update_scaffold_configs(
    body: UpdateScaffoldConfigsArgs, app_handle: AppHandle
) -> InitResult:
    """Persist new scaffold configs and rebuild the agent with them.

    Scaffold params are constructor kwargs and aren't mutable on a live
    instance — applying changes requires building fresh scaffolds. We
    rebuild the agent then reload the current session's history so the
    conversation stays intact across the swap.
    """
    global _agent, _current_session_id

    if _agent is None:
        raise RuntimeError("agent not initialized")
    if _current_session_id is None:
        # No bound session — mint one so the configs have somewhere to
        # live. Subsequent saves attach to this session.
        _current_session_id = uuid.uuid4().hex

    # Persist first so the rebuild reads them back consistently.
    _write_scaffold_configs(_current_session_id, body.configs)

    provider = _agent.provider
    scaffold_ids = list(_agent.scaffold_types)

    # Rebuild
    try:
        await _agent.shutdown()
    except Exception:
        logger.exception("shutdown during update_scaffold_configs failed")

    scaffold_instances = _instantiate_scaffolds(scaffold_ids, configs=body.configs)
    _agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=_load_instructions_for_session(_current_session_id),
    )

    # Reload session history into the freshly-built agent so the chat
    # doesn't reset under the user.
    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _read_session_meta(session_dir) or {}
    history_path = meta.get("history_path")
    if history_path and Path(history_path).exists():
        try:
            _agent._agent.history.load_history(history_path)
        except Exception:
            logger.exception("history reload after rebuild failed")

    return InitResult(
        agent_id=_agent.agent_id,
        provider=_agent.provider,
        scaffolds=_agent.scaffold_types,
        snapshot=_agent.snapshot(),
    )


# Instructions live as a markdown file. Per-session by default; if no
# session-specific file exists, we fall back to the default.md, then
# to the bundled default constant. Editing creates / overwrites the
# session-specific .md.
DEFAULT_INSTRUCTIONS_FILE = SESSIONS_ROOT.parent / "default-instructions.md"


def _instructions_path_for_session(session_id: str | None) -> Path:
    """Path the instructions panel reads/writes for a given session."""
    if session_id is None:
        return DEFAULT_INSTRUCTIONS_FILE
    return SESSIONS_ROOT / session_id / "instructions.md"


def _load_instructions_for_session(session_id: str | None) -> str:
    """Read instructions from disk: session file → default file → built-in."""
    candidates: list[Path] = []
    if session_id is not None:
        candidates.append(SESSIONS_ROOT / session_id / "instructions.md")
    candidates.append(DEFAULT_INSTRUCTIONS_FILE)
    for p in candidates:
        try:
            if p.exists():
                return p.read_text()
        except Exception:
            logger.exception("Failed to read instructions from %s", p)
    return "You are a helpful assistant running inside a desktop app."


@commands.command()
async def get_instructions(app_handle: AppHandle) -> InstructionsResult:
    """Read the system instructions for the current session.
    Falls back to default-instructions.md, then a built-in default."""
    path = _instructions_path_for_session(_current_session_id)
    content = _load_instructions_for_session(_current_session_id)
    return InstructionsResult(content=content, path=str(path))


@commands.command()
async def update_instructions(
    body: UpdateInstructionsArgs, app_handle: AppHandle
) -> InstructionsResult:
    """Write new instructions to disk and apply to the running agent.

    Writes to the session-specific .md if a session is bound, otherwise
    to the default. The agent's instructions are also live-updated via
    ConfigAccessor (instructions is a mutable field).
    """
    path = _instructions_path_for_session(_current_session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body.content)

    # Apply to the running agent if any
    if _agent is not None:
        try:
            _agent.update_settings({"instructions": body.content})
        except Exception:
            logger.exception("Failed to apply instructions to running agent")

    return InstructionsResult(content=body.content, path=str(path))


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

    global _current_session_id
    if _current_session_id == body.session_id:
        _current_session_id = None
    return True


# --- Entry point ------------------------------------------------------------

def main() -> int:
    with start_blocking_portal("asyncio") as portal:
        app = builder_factory().build(
            context=context_factory(),
            invoke_handler=commands.generate_handler(portal),
        )
        exit_code = app.run_return()
        return exit_code
