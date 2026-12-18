"""Scaffolds bridge shard.

Loaded by lens.bridge with an explicit shared namespace during the transition
from the original monolith to domain service modules.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from typing import Any, Callable, TYPE_CHECKING

from lens.appspace import SESSIONS_ROOT
from lens.bridge_defaults import DEFAULT_STARTING_CWD
from lens.schemas import (
    ProviderGroup,
    ProviderListResult,
    ProviderModel,
    ScaffoldField,
    ScaffoldInfo,
    ScaffoldListResult,
    ScaffoldSchema,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

def _file_manager_state_from_cold_storage(session_id: str) -> dict[str, Any]:
    """Best-effort file-manager state without requiring a live agent.

    Explorer should be able to show a file tree while a session is still
    lazily hydrating, but this must not materialize scaffold state from
    Lens UI caches. Runtime scaffold state is owned by Egregore/PACT; Lens
    cache rows are display-only and can be stale relative to the model
    context. Cold tree loading therefore only needs a cwd.
    """
    from .sessions import _read_session_meta

    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
    state_store = meta.get("state_store") if isinstance(meta, dict) else None
    cwd = state_store.get("cwd") if isinstance(state_store, dict) else None
    if not cwd:
        cwd = DEFAULT_STARTING_CWD or os.getcwd()
    return {"active_directory": str(cwd)}


def _make_scaffold_backend(session_id: str | None) -> Any:
    """Lens must not mount its legacy scaffold persistence into agents.

    Egregore/PACT is the canonical runtime context. The old
    ``~/.local/share/egregore-lens/scaffolds/<session>`` LocalStorage lane
    can contain stale file-manager/shell/task state and was able to leak UI
    cache back into model context during hydration. Returning None keeps
    scaffolds live in memory until PACT restores them and prevents a second
    durable state source from competing with PACT.
    """
    return None


def _make_shell(persistence_backend=None, persistence_key=None):
    """Build a Shell scaffold mounted with TauriShellBackend.

    Falls back to SubprocessBackend if the Tauri extension can't be
    imported — happens when this Python package is loaded outside the
    running Lens desktop app (e.g. from a standalone repl or a test).

    persistence_backend / persistence_key are accepted for compatibility
    with scaffold constructors. Lens intentionally passes None so PACT
    remains the only runtime context persistence path.
    """
    from egregore.core.context_scaffolds.builtins.shell_scaffold import Shell
    pkw = {"persistence_backend": persistence_backend, "persistence_key": persistence_key}
    try:
        from .tauri_shell_backend import TauriShellBackend
        backend = TauriShellBackend()
        logger.info("[shell] mounted with TauriShellBackend (Rust-side fork)")
        return Shell(backend=backend, **pkw)
    except Exception:
        logger.warning(
            "[shell] desktop shell backend unavailable; falling back to SubprocessBackend"
        )
        logger.debug("[shell] TauriShellBackend fallback details", exc_info=True)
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


def _make_egregore_control(persistence_backend=None, persistence_key=None):
    # egregore-v2 renamed EgregoreControlScaffold -> SystemControlScaffold.
    # The Lens registry id stays "egregore_control" for saved-profile compat.
    from egregore.core.context_scaffolds.builtins import SystemControlScaffold
    return SystemControlScaffold(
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
    },
    "task_list": {
        "label": "Task List",
        "description": "Claude Code–style task tracker. Statuses pending → in_progress → completed; gives the model positional awareness across multi-step work.",
        "factory": _make_task_list,
    },
    "egregore_control": {
        "label": "Egregore Control",
        "description": "Internal runtime control protocol for managed follow-up decisions.",
        "factory": _make_egregore_control,
        "internal": True,
    },
}


def _public_registry_scaffold_ids() -> list[str]:
    return [
        sid
        for sid, entry in _SCAFFOLD_REGISTRY.items()
        if not entry.get("internal")
    ]


def _instantiate_scaffolds(
    ids: list[str],
    configs: dict[str, dict[str, Any]] | None = None,
    session_id: str | None = None,
) -> list[Any]:
    """Build scaffold instances. `configs[id]` (if present) is passed as
    kwargs to that scaffold's class. Unknown kwargs are filtered against
    the introspected schema so a stale saved config can't break boot.

    `session_id` is accepted for logging and future PACT-owned restore
    hooks, but Lens no longer passes a LocalStorage backend into scaffold
    constructors. PACT is the only source allowed to hydrate model context.
    """
    configs = configs or {}
    # egregore owns the system_control scaffold: Agent construction adds it (or
    # merges into an lens-provided one) itself — egregore/core/agent/base/__init__.py.
    # So lens no longer re-derives the "shell needs egregore_control" dependency;
    # just dedup the requested ids and let egregore guarantee system_control.
    runtime_ids = list(dict.fromkeys(str(sid) for sid in ids))
    started_at = time.perf_counter()
    backend = _make_scaffold_backend(session_id)
    logger.info(
        "[scaffold-context] _instantiate_scaffolds: session_id=%s backend=%s ids=%s",
        session_id, type(backend).__name__ if backend else None, runtime_ids,
    )

    out = []
    for sid in runtime_ids:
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
                    "[scaffold-context] %s: cls(**kwargs) path, persistence=%s, key=%s, kwargs=%s",
                    sid,
                    type(kwargs.get("persistence_backend")).__name__ if kwargs.get("persistence_backend") else None,
                    kwargs.get("persistence_key"),
                    [k for k in kwargs if k != "persistence_backend"],
                )
                out.append(cls(**kwargs))
            else:
                # No config layer to apply — straight factory call.
                logger.info(
                    "[scaffold-context] %s: factory path, persistence=%s, key=%s",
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
        elif sid == "egregore_control":
            from egregore.core.context_scaffolds.builtins import SystemControlScaffold
            cls = SystemControlScaffold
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
    "position",           # Python-side alias for mount_point; don't surface a
                          # duplicate dropdown in the UI.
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
        from egregore.core.context_scaffolds import get_scaffold_operations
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


_catalog_refresh_started = False
_catalog_refresh_tasks: set[asyncio.Task[Any]] = set()


async def list_scaffolds(app_handle: AppHandle) -> ScaffoldListResult:
    """Available scaffolds the user can mount on the agent."""
    return ScaffoldListResult(
        scaffolds=[
            ScaffoldInfo(id=sid, label=entry["label"], description=entry["description"])
            for sid, entry in _SCAFFOLD_REGISTRY.items()
            if not entry.get("internal")
        ]
    )


def _schedule_background_catalog_refresh(*, refresh_network: bool, delay_sec: float = 0.0) -> None:
    """Refresh models.dev + OAuth provider catalog in the background once per boot."""
    global _catalog_refresh_started
    if _catalog_refresh_started:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    _catalog_refresh_started = True

    async def _run() -> None:
        from lens.provider_catalog import build_and_cache_catalog

        try:
            if delay_sec > 0:
                await asyncio.sleep(delay_sec)
            await asyncio.to_thread(build_and_cache_catalog, refresh_network=refresh_network)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("background provider catalog refresh failed", exc_info=True)

    task = loop.create_task(_run(), name="lens-provider-catalog-refresh")
    _catalog_refresh_tasks.add(task)
    task.add_done_callback(_catalog_refresh_tasks.discard)


def reset_provider_refresh_for_tests() -> None:
    global _catalog_refresh_started
    _catalog_refresh_started = False


async def list_providers(app_handle: AppHandle) -> ProviderListResult:
    """List models grouped by provider, cache-first with background refresh (T-1824).

    Never blocks cold start on a live ``models.dev`` network fetch or eager
    ``egregore`` import when a disk/memory cache snapshot exists.
    """
    from lens.provider_catalog import (
        build_and_cache_catalog,
        read_cached_provider_catalog,
    )

    def _to_groups(entries: list[dict[str, Any]]) -> list[ProviderGroup]:
        return [
            ProviderGroup(
                provider=g["provider"],
                available=g["available"],
                models=[ProviderModel(**m) for m in g["models"]],
            )
            for g in entries
        ]

    groups: list[ProviderGroup] | None = None
    cached = read_cached_provider_catalog()
    if cached is not None:
        raw_groups, is_stale = cached
        try:
            groups = _to_groups(raw_groups)
        except Exception:
            logger.debug("cached provider catalog failed validation; rebuilding locally", exc_info=True)
            groups = None
        else:
            if is_stale:
                _schedule_background_catalog_refresh(refresh_network=True, delay_sec=1.0)

    if groups is None:
        # Cold miss (first-ever run) or corrupt cache: build from bundled/local
        # catalog without waiting on network, cache to disk, then refresh in background.
        raw_groups = await asyncio.to_thread(build_and_cache_catalog, refresh_network=False)
        _schedule_background_catalog_refresh(refresh_network=True, delay_sec=1.0)
        groups = _to_groups(raw_groups)

    return ProviderListResult(groups=groups)
