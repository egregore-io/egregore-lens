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
import hashlib
import logging
import os
import sys
import time
import uuid
from datetime import datetime as _dt
from pathlib import Path
from types import ModuleType
from typing import Any, Callable

import json

from .appspace import (
    AGENTS_ROOT,
    CACHE_ROOT,
    EGREGORE_SESSIONS_ROOT,
    LENS_DATA_HOME,
    LOGS_ROOT,
    SESSIONS_ROOT,
    configure_egregore_appspace,
)

from anyio.from_thread import start_blocking_portal
from dotenv import load_dotenv

configure_egregore_appspace()

from egregore.providers.data import data_manager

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
            self._registered_commands: dict[str, Any] = {}
        def command(self, *a, **kw):
            def decorator(fn):
                self._registered_commands[fn.__name__] = fn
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

from .direct_agent import LensAgent
from .context_artifact_reader import (
    context_explorer_snapshot_from_artifacts,
    list_rewind_snapshots_from_artifacts,
    resolve_rewind_target_for_message_from_artifacts,
    _messages_from_pact as _artifact_messages_from_pact,
)
from .commands import register_all_commands
from .commands.context_explorer import register as _register_context_explorer_commands
from .commands.workspace import register as _register_workspace_commands
from .commands.usage import register as _register_usage_commands
from .commands.themes import register as _register_themes_commands
from .commands.session import register as _register_session_commands
from .commands.display_shape import register as _register_display_shape_commands
from .commands.scaffolds import register as _register_scaffolds_commands
from .commands.profiles import register as _register_profiles_commands
from .commands.agents import register as _register_agents_commands
from .event_store import SessionEventStore
from .display_shape_store import DisplayShapeStore
from .json_patch import _apply_json_patch, _make_json_patch
from .json_safety import json_dumps
from .profiles.store import (
    CURRENT_PROFILE_ROOT,
    DEFAULT_OVERSEER_PROFILE_ID,
    DEFAULT_PROFILE_ID,
    DEFAULT_SCAFFOLD_PROFILE_ID,
    LENS_STATE_PATH,
    PROFILES_ROOT,
    SCAFFOLD_PROFILES_ROOT,
    _current_profile_instructions_path,
    _current_profile_json_path,
    _delete_profile_dir,
    _profile_dir,
    _profile_instructions_path,
    _profile_json_path,
    _read_profile,
    _read_profile_metadata,
    _read_profile_from_paths,
    _read_state,
    _scaffold_profile_path,
    _write_profile,
    _write_profile_to_paths,
    _write_state,
)
from .bridge_parts import load_bridge_shard, sync_bridge_shard_namespaces
from .session_manifest import ensure_manifest, load_manifest, save_manifest
from .schemas import (
    InitArgs,
    InvokeScaffoldArgs,
    InvokeScaffoldResult,
    SendArgs,
    ContinueSessionArgs,
    Message,
    SendResult,
    SendStartResult,
    StopSendResult,
    StopSendArgs,
    RespondControlArgs,
    SetStepSimulatorModeArgs,
    ResolveStepSimulatorChoiceArgs,
    InjectMessageArgs,
    InjectMessageResult,
    InitResult,
    UsageBucket,
    UsageExtra,
    UsageResult,
    ScaffoldStateArgs,
    ScaffoldStateMetadata,
    ScaffoldStateRecord,
    ScaffoldStateResult,
    ScaffoldStatesResult,
    SessionToolInfo,
    SessionToolsResult,
    ScaffoldInfo,
    ScaffoldListResult,
    ProviderModel,
    ProviderGroup,
    ProviderListResult,
    SessionMeta,
    SessionListResult,
    SessionDetailsResult,
    SessionDetailsArgs,
    ArchiveSessionArgs,
    AddProjectResourceArgs,
    ProjectMeta,
    Project,
    ProjectDetail,
    ProjectListResult,
    ProjectResource,
    ProjectResourceRelation,
    ProjectRuntimeLink,
    ProjectTrustPolicy,
    ProjectWorkLink,
    ProjectDoc,
    ProjectDocSummary,
    ProjectDocsListArgs,
    ProjectDocsListResult,
    ProjectDocReadArgs,
    ProjectDocWriteArgs,
    ProjectDocPromoteArgs,
    ProjectDocIndexArgs,
    ProjectDocIndexResult,
    ProjectDashboardLayoutArgs,
    ProjectDashboardLayoutWriteArgs,
    ProjectDashboardLayoutResult,
    ProjectWorkspaceArgs,
    ProjectWorkspaceResult,
    ProjectGitChange,
    ProjectGitChangesArgs,
    ProjectGitChangesResult,
    ProjectPlanComment,
    ProjectPlanCommentAddArgs,
    ProjectPlanCommentAuthor,
    ProjectPlanCommentReply,
    ProjectPlanCommentReplyArgs,
    ProjectPlanCommentResolveArgs,
    ProjectPlanCommentsGetArgs,
    ProjectPlanCommentsResult,
    ActionItem,
    ActionItemAssignee,
    ActionItemOrigin,
    ActionItemsListResult,
    ActionItemCreateArgs,
    ActionItemUpdateArgs,
    ActionItemDeleteArgs,
    CreateProjectArgs,
    GetProjectArgs,
    UpdateProjectArgs,
    UpdateProjectResourceArgs,
    RemoveProjectResourceArgs,
    SaveSessionArgs,
    SaveSessionResult,
    ExportConversationArgs,
    ExportConversationResult,
    ReadWorkspaceFileArgs,
    ReadWorkspaceTreeArgs,
    WorkspaceFileReadResult,
    WorkspaceTreeNode,
    WorkspaceTreeResult,
    OpenExternalEditorArgs,
    OpenExternalEditorResult,
    AppendSessionEventArgs,
    ListSessionEventsArgs,
    ListSessionToolTimelineEventsArgs,
    SessionEventsResult,
    UpsertSessionUiStateArgs,
    UpsertSurfaceStateArgs,
    UiRowWindowArgs,
    UpsertUiRowArgs,
    ReplaceUiRowsArgs,
    GetSessionUiHydrationArgs,
    SessionUiHydrationResult,
    LoadSessionArgs,
    NavigationArgs,
    SessionScopedArgs,
    LensProjectionWindowArgs,
    PactStreamArgs,
    ContextExplorerSnapshotArgs,
    RewindSnapshotsArgs,
    ResolveRewindTargetArgs,
    RewindSnapshotMeta,
    RewindSnapshotsResult,
    ResolveRewindTargetResult,
    RewindSessionArgs,
    RewindSessionResult,
    ReserveBranchSessionArgs,
    RenameSessionArgs,
    GenerateSessionTitleArgs,
    SetSessionProjectArgs,
    DeleteSessionArgs,
    ProfileMeta,
    ProfileListResult,
    ProfileManagerSnapshotResult,
    AgentDefinition,
    AgentMeta,
    AgentListResult,
    SaveAgentArgs,
    GetAgentArgs,
    DeleteAgentArgs,
    ResolveAgentArgs,
    AgentResolvedRuntime,
    StartAgentTestRunArgs,
    AgentTestRunResult,
    ProfileBundle,
    ActiveProfileResult,
    SaveProfileArgs,
    SaveProfileBundleArgs,
    GetProfileArgs,
    ApplyProfileArgs,
    RenameProfileArgs,
    DeleteProfileArgs,
    OverseerProfileMeta,
    OverseerProfileListResult,
    OverseerProfileBundle,
    SaveOverseerProfileBundleArgs,
    GetOverseerProfileArgs,
    ApplyOverseerProfileArgs,
    OverseerTemplateVariable,
    OverseerTemplateVariablesResult,
    ScaffoldField,
    ScaffoldSchema,
    ScaffoldSchemasResult,
    ScaffoldConfigsResult,
    UpdateScaffoldConfigsArgs,
    ScaffoldProfileMeta,
    ScaffoldProfileListResult,
    ScaffoldProfileBundle,
    ActiveScaffoldProfileResult,
    SaveScaffoldProfileBundleArgs,
    GetScaffoldProfileArgs,
    ApplyScaffoldProfileArgs,
    InstructionsResult,
    UpdateInstructionsArgs,
    AgentSettingsResult,
    UpdateAgentSettingsArgs,
    IndexDisplayShapeArgs,
    DisplayShapeRevisionResult,
    DisplayShapeRow,
    DisplayWindowAnchor,
    GetDisplayWindowArgs,
    LayoutMeasurement,
    DisplayWindowResult,
    HydratePactViewportArgs,
    HydratePactViewportResult,
    RecordLayoutMeasurementInput,
    RecordLayoutMeasurementsArgs,
    RecordLayoutResult,
    _body_has_field,
)
from .ui_cache import SessionUiCache
from .ui_events import (
    assistant_chunks_event,
    assistant_message_event,
    make_ui_event,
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

from .provider_catalog import _cc, _codex, _gemini, build_catalog as _build_catalog
from .runtime_registry import (
    SessionRuntime,
    _runtime_for,
    _runtime_for_optional,
    _runtime_registry,
    _runtime_running,
    release_runtime_task_state,
)
from .scaffold_cache import (
    _connect_ui_cache_db,
    _delete_cached_scaffolds_sql,
    _validate_cache_session_id,
)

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

def _emit_frontend_event(app_handle: AppHandle, event: str, payload: Any) -> bool:
    """Emit a frontend event in both Tauri and Electron dev hosts.

    The Electron bridge passes an ``ElectronAppHandle`` with an ``emit`` method,
    while the Tauri host uses ``pytauri.Emitter.emit_str``. Keep this helper
    small and dependency-free because session runner callbacks use it on the
    streaming hot path.
    """
    if not isinstance(payload, str):
        # Hosts that can take structured payloads directly (Electron) skip
        # the JSON round trip; pytauri's Emitter only exposes emit_str.
        emit_payload = getattr(Emitter, "emit_payload", None)
        if callable(emit_payload):
            try:
                emit_payload(app_handle, event, payload)
                return True
            except Exception:
                if not hasattr(app_handle, "emit"):
                    raise
    encoded = payload if isinstance(payload, str) else json_dumps(payload)
    emit_str = getattr(Emitter, "emit_str", None)
    if callable(emit_str):
        try:
            emit_str(app_handle, event, encoded)
            return True
        except Exception:
            if not hasattr(app_handle, "emit"):
                raise
    emit = getattr(app_handle, "emit", None)
    if callable(emit):
        try:
            try:
                decoded = json.loads(encoded)
            except Exception:
                decoded = encoded
            emit(event, decoded)
            return True
        except Exception:
            raise
    return False


def _emit_change(app_handle: AppHandle, channel: str, payload: dict | None = None) -> None:
    try:
        _emit_frontend_event(app_handle, channel, payload or {})
    except Exception:
        logger.exception("[pubsub] emit %s failed", channel)


async def get_subscription_usage(
    app_handle: AppHandle,
    provider_id: str | None = None,
) -> UsageResult:
    """Subscription utilization for the requested OAuth provider.

    The Tauri command registry also exposes this through ``commands/usage.py``.
    Electron invokes module attributes directly, so keep this module-level
    implementation available for the Electron bridge too.
    """
    install_frontend_log_handler(app_handle)
    if not provider_id:
        _, active = _profile_bundle_for_execution(_current_session_id)
        provider_id = (active or {}).get("provider") or ""
    provider_root = provider_id.split(":", 1)[0] if provider_id else None

    def unavailable(provider: str | None, error: str | None = None) -> UsageResult:
        return UsageResult(available=False, provider=provider, error=error)

    if provider_root == "anthropic-oauth":
        if _cc is None or not hasattr(_cc, "fetch_usage"):
            return unavailable("anthropic-oauth", "egregore-claude-code extension not installed")
        try:
            creds = _cc.read_claude_code_credentials() or {}
            token = creds.get("accessToken") or creds.get("access_token")
            if not token:
                return unavailable("anthropic-oauth", "no Claude Code credentials")
            snapshot = await asyncio.to_thread(_cc.fetch_usage, token)
        except Exception as e:
            logger.exception("[usage] fetch_usage failed")
            return unavailable("anthropic-oauth", str(e))
        if snapshot is None:
            return unavailable("anthropic-oauth", "upstream returned no data")
        return UsageResult(
            available=True,
            provider="anthropic-oauth",
            buckets=[
                UsageBucket(
                    label=b.label,
                    utilization_pct=b.utilization_pct,
                    resets_at=b.resets_at,
                )
                for b in snapshot.buckets
            ],
            extra=UsageExtra(
                is_enabled=snapshot.extra.is_enabled,
                monthly_limit=snapshot.extra.monthly_limit,
                used_credits=snapshot.extra.used_credits,
                utilization_pct=snapshot.extra.utilization_pct,
                currency=snapshot.extra.currency,
            ) if snapshot.extra is not None else None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    if provider_root == "codex-oauth":
        if _codex is None or not hasattr(_codex, "fetch_usage"):
            return unavailable("codex-oauth", "egregore-codex extension not installed")
        try:
            creds = _codex.read_codex_credentials() or {}
            token = creds.get("access_token")
            account_id = creds.get("account_id")
            if not token or not account_id:
                return unavailable("codex-oauth", "no Codex credentials")
            snapshot = await asyncio.to_thread(_codex.fetch_usage, token, account_id)
        except Exception as e:
            logger.exception("[usage] codex fetch_usage failed")
            return unavailable("codex-oauth", str(e))
        if snapshot is None:
            return unavailable("codex-oauth", "upstream returned no data")
        return UsageResult(
            available=True,
            provider="codex-oauth",
            plan=snapshot.plan,
            buckets=[
                UsageBucket(
                    label=b.label,
                    utilization_pct=b.utilization_pct,
                    resets_at=b.resets_at,
                )
                for b in snapshot.buckets
            ],
            extra=UsageExtra(
                is_enabled=snapshot.extra.is_enabled,
                monthly_limit=snapshot.extra.monthly_limit,
                used_credits=snapshot.extra.used_credits,
                utilization_pct=snapshot.extra.utilization_pct,
                currency=snapshot.extra.currency,
            ) if snapshot.extra is not None else None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    if provider_root == "gemini-oauth":
        if _gemini is None or not hasattr(_gemini, "fetch_usage"):
            return unavailable("gemini-oauth", "egregore-gemini-cli extension not installed")
        try:
            creds = _gemini.read_gemini_credentials() or {}
            token = creds.get("access_token")
            if not token:
                return unavailable("gemini-oauth", "no Gemini credentials")
            project_id = await asyncio.to_thread(_gemini.resolve_project_id)
            if not project_id:
                return unavailable("gemini-oauth", "no GCP project resolved")
            snapshot = await asyncio.to_thread(_gemini.fetch_usage, token, project_id)
        except Exception as e:
            logger.exception("[usage] gemini fetch_usage failed")
            return unavailable("gemini-oauth", str(e))
        if snapshot is None:
            return unavailable("gemini-oauth", "upstream returned no data")
        return UsageResult(
            available=True,
            provider="gemini-oauth",
            plan=snapshot.plan,
            buckets=[
                UsageBucket(
                    label=b.label,
                    utilization_pct=b.utilization_pct,
                    resets_at=b.resets_at,
                )
                for b in snapshot.buckets
            ],
            extra=None,
            fetched_at=_dt.utcnow().isoformat() + "Z",
        )

    return UsageResult(available=False, provider=provider_root)


UI_CACHE_DB_PATH = CACHE_ROOT / "ui-cache.sqlite3"
SESSION_EVENT_DB_PATH = CACHE_ROOT / "session-events.sqlite3"
DISPLAY_SHAPE_DB_PATH = CACHE_ROOT / "display-shape.sqlite3"
SESSION_EVENT_STORE = SessionEventStore(SESSION_EVENT_DB_PATH)
SESSION_UI_CACHE = SessionUiCache(UI_CACHE_DB_PATH)
DISPLAY_SHAPE_STORE = DisplayShapeStore(DISPLAY_SHAPE_DB_PATH)

# Pipe all log output to a rotating file under LENS_DATA_HOME/logs/lens.log.
# Doesn't depend on app_handle so it's safe to install at module import.
try:
    from .log_bridge import install_file_log_handler
    install_file_log_handler(LOGS_ROOT)
except Exception:
    logger.exception("Failed to install file log sink")
SESSIONS_ROOT.mkdir(parents=True, exist_ok=True)
AGENTS_ROOT.mkdir(parents=True, exist_ok=True)


# Default starting cwd for fresh sessions. Most useful for the user's
# typical "agent operates in my home dir" workflow. Override per-deploy
# with LENS_DEFAULT_CWD; once a session has been used and saved, the IPS
# state.store carries the cwd forward across reloads.
DEFAULT_STARTING_CWD = os.environ.get(
    "LENS_DEFAULT_CWD",
    str(Path.home()),
)

# Visible session selection. This is UI state only: command execution must
# resolve a SessionRuntime for this id instead of treating selection as the
# authoritative runner.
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


_stopped_task_ids: set[str] = set()


def _make_runtime_event(
    runtime: SessionRuntime | None,
    kind: str,
    payload: dict[str, Any],
    *,
    task_id: str | None = None,
) -> dict[str, Any]:
    """Attach session ownership to runtime event payloads."""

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
    """Select the visible session without rebinding execution authority."""

    global _current_session_id
    _current_session_id = session_id
    # Single source of truth: de-sharded modules read bridge_state.current_session_id();
    # the local mirror + shard propagation keep still-exec'd shards consistent.
    from . import bridge_state
    bridge_state.set_current_session_id(session_id)
    for shard in globals().get("_BRIDGE_SHARDS", ()):
        setattr(shard, "_current_session_id", session_id)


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


# --- Wire shapes live in lens.schemas -------------------------------------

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


# The command registry. Previously created inside the scaffolds shard and shared
# through the exec namespace; now owned by the bridge so de-sharded shards (real
# modules that no longer dump their names into bridge globals) can still be wired
# up explicitly.
commands: Commands = Commands()


# --- Bridge implementation shards -----------------------------------------
_loaded_bridge_shards = []
for _bridge_shard in ("scaffolds", "session_runner", "sessions", "action_items", "display_shape", "profiles", "agents"):
    _loaded_bridge_shards.append(
        load_bridge_shard(_bridge_shard, package=__package__ or "lens", host_globals=globals())
    )

sync_bridge_shard_namespaces(_loaded_bridge_shards, host_globals=globals())
_BRIDGE_SHARDS = tuple(_loaded_bridge_shards)


class _BridgeModule(ModuleType):
    """Keep compatibility monkeypatches synchronized with loaded shards.

    The old bridge monolith executed every command in one module namespace.
    Shards are now real modules, but tests and headless tools still patch
    `lens.bridge.<name>`. Propagating assignments preserves that public
    compatibility while the implementation stays split.
    """

    def __setattr__(self, name: str, value: Any) -> None:
        super().__setattr__(name, value)
        if name.startswith("__"):
            return
        for shard in globals().get("_BRIDGE_SHARDS", ()):
            if hasattr(shard, name):
                setattr(shard, name, value)


sys.modules[__name__].__class__ = _BridgeModule

del _loaded_bridge_shards
del _bridge_shard

# --- Command shards ---------------------------------------------------------

register_all_commands(
    lambda: _register_context_explorer_commands(
        commands,
        logger=logger,
        sessions_root=SESSIONS_ROOT,
        get_current_session_id=lambda: _current_session_id,
        runtime_for_optional=_runtime_for_optional,
        get_agent=lambda: _draft_agent,
        auxiliary_branch_snapshot_from_session=_auxiliary_branch_snapshot_from_session,
        context_explorer_snapshot_from_artifacts=context_explorer_snapshot_from_artifacts,
        list_rewind_snapshots_from_artifacts=list_rewind_snapshots_from_artifacts,
        resolve_rewind_target_for_message_from_artifacts=resolve_rewind_target_for_message_from_artifacts,
        attach_raw_requests_to_context_debug=_attach_raw_requests_to_context_debug,
    ),
    lambda: _register_workspace_commands(
        commands,
        logger=logger,
        lens_data_home=LENS_DATA_HOME,
        default_starting_cwd=DEFAULT_STARTING_CWD,
        get_current_session_id=lambda: _current_session_id,
        runtime_for=_runtime_for,
        file_manager_state_from_cold_storage=_file_manager_state_from_cold_storage,
        install_frontend_log_handler=install_frontend_log_handler,
    ),
    lambda: _register_usage_commands(
        commands,
        logger=logger,
        get_current_session_id=lambda: _current_session_id,
        profile_bundle_for_execution=_profile_bundle_for_execution,
        install_frontend_log_handler=install_frontend_log_handler,
        claude_code=_cc,
        codex=_codex,
        gemini=_gemini,
    ),
    lambda: _register_themes_commands(commands, logger=logger),
    lambda: _register_session_commands(commands, globals()),
    lambda: _register_display_shape_commands(commands, globals()),
    lambda: _register_scaffolds_commands(commands, globals()),
    lambda: _register_profiles_commands(commands, globals()),
    lambda: _register_agents_commands(commands, globals()),
)


# --- Entry point ------------------------------------------------------------

def main() -> int:
    with start_blocking_portal("asyncio") as portal:
        app = builder_factory().build(
            context=context_factory(),
            invoke_handler=commands.generate_handler(portal),
        )
        exit_code = app.run_return()
        return exit_code
