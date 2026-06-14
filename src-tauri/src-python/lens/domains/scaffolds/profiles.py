"""Portable scaffold-profile persistence and read helpers.

These functions own the filesystem side of scaffold profiles: CRUD on
``ProfileStore`` scaffold methods, schema introspection from the scaffold
registry, and the read-only views (configs, instructions, agent_settings)
that derive from persisted profile data.

Nothing here touches a live agent, runtime_registry, or session_manager.
Commands that rebuild or hot-apply to a running agent (apply_scaffold_profile,
update_scaffold_configs, update_instructions, update_agent_settings,
save_current_scaffold_profile_bundle, get_scaffold_state, list_scaffold_states,
list_session_tools, invoke_scaffold) live in the deferred P6a egregore seam.
"""

from __future__ import annotations

import logging
import uuid
from typing import TYPE_CHECKING

from lens.domains.profiles.constants import (
    DEFAULT_SCAFFOLD_INSTRUCTIONS,
    DEFAULT_SCAFFOLD_PROFILE_ID,
)
from lens.domains.profiles.settings import profile_agent_settings
from lens.domains.profiles.store import ProfileStore
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    ActiveScaffoldProfileResult,
    AgentSettingsResult,
    DeleteProfileArgs,
    GetScaffoldProfileArgs,
    InstructionsResult,
    SaveScaffoldProfileBundleArgs,
    ScaffoldConfigsResult,
    ScaffoldProfileBundle,
    ScaffoldProfileListResult,
    ScaffoldProfileMeta,
    ScaffoldSchema,
    ScaffoldSchemasResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Internal scaffold-profile helpers
# ---------------------------------------------------------------------------

def _coerce_scaffold_profile(data: dict) -> dict:
    """Apply canonical defaults to a raw scaffold profile dict."""
    data.setdefault("scaffolds", [])
    data.setdefault("scaffold_configs", {})
    data.setdefault("instruction_profile_name", "Default scaffold instructions")
    data.setdefault("instructions", DEFAULT_SCAFFOLD_INSTRUCTIONS)
    data.setdefault("builtin", False)
    return data


def _store_read_scaffold_profile(store: ProfileStore, profile_id: str) -> dict | None:
    data = store.read_scaffold_profile(profile_id)
    if data is None:
        return None
    return _coerce_scaffold_profile(data)


def _to_scaffold_profile_meta(profile: dict) -> ScaffoldProfileMeta:
    return ScaffoldProfileMeta(
        id=profile.get("id", ""),
        name=profile.get("name", "(unnamed)"),
        scaffolds=list(profile.get("scaffolds") or []),
        instruction_profile_name=profile.get("instruction_profile_name") or None,
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
        builtin=bool(profile.get("builtin", False)),
    )


def _active_scaffold_profile_id(store: ProfileStore) -> str:
    """Return the persisted active scaffold profile id, or the default."""
    state = store.read_state()
    aid = state.get("active_scaffold_profile_id")
    return aid if isinstance(aid, str) and aid else DEFAULT_SCAFFOLD_PROFILE_ID


def _set_active_scaffold_profile_id(store: ProfileStore, profile_id: str) -> None:
    state = store.read_state()
    state["active_scaffold_profile_id"] = profile_id
    store.write_state(state)


def _current_scaffold_profile_bundle(store: ProfileStore) -> ScaffoldProfileBundle:
    """Read the currently active scaffold profile, falling back to a default."""
    import time

    active_id = _active_scaffold_profile_id(store)
    data = _store_read_scaffold_profile(store, active_id)
    if data is None:
        # Construct a minimal in-memory default — nothing to write yet.
        now = int(time.time() * 1000)
        return ScaffoldProfileBundle(
            id=active_id,
            name="Default scaffold instructions",
            scaffolds=[],
            scaffold_configs={},
            instruction_profile_name="Default scaffold instructions",
            instructions=DEFAULT_SCAFFOLD_INSTRUCTIONS,
            builtin=True,
            created_at=now,
            updated_at=now,
        )
    return ScaffoldProfileBundle.model_validate(data)


# ---------------------------------------------------------------------------
# Public command impls (called from ScaffoldsService)
# ---------------------------------------------------------------------------

async def list_scaffold_profiles(
    app_handle: "AppHandle",
    store: ProfileStore,
) -> ScaffoldProfileListResult:
    install_frontend_log_handler(app_handle)
    profiles: list[ScaffoldProfileMeta] = []
    for profile_id in store.scaffold_profile_ids():
        data = _store_read_scaffold_profile(store, profile_id)
        if data is None:
            continue
        profiles.append(_to_scaffold_profile_meta(data))
    profiles.sort(key=lambda p: p.updated_at, reverse=True)
    return ScaffoldProfileListResult(profiles=profiles)


async def get_scaffold_profile(
    body: GetScaffoldProfileArgs,
    app_handle: "AppHandle",
    store: ProfileStore,
) -> ScaffoldProfileBundle:
    install_frontend_log_handler(app_handle)
    data = _store_read_scaffold_profile(store, body.profile_id)
    if data is None:
        raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
    return ScaffoldProfileBundle.model_validate(data)


async def get_active_scaffold_profile(
    app_handle: "AppHandle",
    store: ProfileStore,
) -> ActiveScaffoldProfileResult:
    install_frontend_log_handler(app_handle)
    bundle = _current_scaffold_profile_bundle(store)
    return ActiveScaffoldProfileResult(profile_id=bundle.id, bundle=bundle)


async def save_scaffold_profile_bundle(
    body: SaveScaffoldProfileBundleArgs,
    app_handle: "AppHandle",
    store: ProfileStore,
) -> ScaffoldProfileMeta:
    import time

    install_frontend_log_handler(app_handle)
    now = int(time.time() * 1000)

    # Resolve new vs existing profile id. A bare new_id or None → mint a UUID.
    profile_id = body.profile_id if isinstance(body.profile_id, str) and body.profile_id else None
    profile_id = profile_id or uuid.uuid4().hex
    logger.info(
        "[scaffold-profiles] save_scaffold_profile_bundle requested profile_id=%s name=%s scaffolds=%d",
        profile_id,
        body.name,
        len(body.scaffolds or []),
    )

    existing = _store_read_scaffold_profile(store, profile_id)
    instruction_profile_name = (
        body.instruction_profile_name
        if body.instruction_profile_name is not None
        else (existing.get("instruction_profile_name") if existing else None)
    ) or "Default scaffold instructions"
    instructions = (
        body.instructions
        if body.instructions is not None
        else (existing.get("instructions") if existing else DEFAULT_SCAFFOLD_INSTRUCTIONS)
    )

    bundle = ScaffoldProfileBundle(
        id=profile_id,
        name=body.name,
        scaffolds=list(body.scaffolds or []),
        scaffold_configs=body.scaffold_configs or {},
        instruction_profile_name=instruction_profile_name,
        instructions=instructions or "",
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=int(existing.get("created_at", now)) if existing else now,
        updated_at=now,
    )
    store.write_scaffold_profile(profile_id, bundle.model_dump())
    logger.info(
        "[scaffold-profiles] save_scaffold_profile_bundle wrote profile_id=%s updated_at=%s",
        profile_id,
        bundle.updated_at,
    )
    return _to_scaffold_profile_meta(bundle.model_dump())


async def delete_scaffold_profile(
    body: DeleteProfileArgs,
    app_handle: "AppHandle",
    store: ProfileStore,
) -> bool:
    install_frontend_log_handler(app_handle)
    data = _store_read_scaffold_profile(store, body.profile_id)
    if data is None:
        return False
    if body.profile_id == DEFAULT_SCAFFOLD_PROFILE_ID or data.get("builtin"):
        raise RuntimeError(f"cannot delete builtin scaffold profile: {body.profile_id}")
    deleted = store.delete_scaffold_profile(body.profile_id)
    if deleted and _active_scaffold_profile_id(store) == body.profile_id:
        _set_active_scaffold_profile_id(store, DEFAULT_SCAFFOLD_PROFILE_ID)
    return deleted


# ---------------------------------------------------------------------------
# Read-side helpers for current-profile data (no live agent)
# ---------------------------------------------------------------------------

def _session_profile_data(
    store: ProfileStore,
    current_session_id: str | None,
) -> dict | None:
    """Read the profile bundle for the current session from its meta.json.

    Returns None when there is no session or the meta file is absent/invalid.
    Session-scoped profile data does not require a live agent — it is
    persisted to disk by save_session / apply_scaffold_profile in the P6a seam.
    """
    if not current_session_id:
        return None
    from lens.appspace import SESSIONS_ROOT

    meta_path = SESSIONS_ROOT / current_session_id / "meta.json"
    if not meta_path.exists():
        return None
    try:
        import json

        meta = json.loads(meta_path.read_text())
    except Exception:
        logger.exception("[scaffold-profiles] failed to read session meta for %s", current_session_id)
        return None
    if not isinstance(meta, dict):
        return None
    snapshot = meta.get("profile_snapshot")
    return dict(snapshot) if isinstance(snapshot, dict) else None


async def get_scaffold_configs(
    app_handle: "AppHandle",
    store: ProfileStore,
    current_session_id: str | None,
) -> ScaffoldConfigsResult:
    """Return the current profile's per-scaffold configs from persisted data."""
    install_frontend_log_handler(app_handle)
    data = _session_profile_data(store, current_session_id)
    if data is None:
        # Fall back to the active scaffold profile's configs.
        bundle = _current_scaffold_profile_bundle(store)
        configs = bundle.scaffold_configs or {}
    else:
        configs = data.get("scaffold_configs") or {}
    return ScaffoldConfigsResult(configs=configs)


async def get_instructions(
    app_handle: "AppHandle",
    store: ProfileStore,
    current_session_id: str | None,
) -> InstructionsResult:
    """Read the current profile's system instructions from persisted data."""
    install_frontend_log_handler(app_handle)
    from lens.domains.profiles.constants import DEFAULT_INSTRUCTIONS_FALLBACK

    data = _session_profile_data(store, current_session_id)
    if data is not None:
        content = data.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK
        path = "<session-snapshot>/instructions"
    else:
        bundle = _current_scaffold_profile_bundle(store)
        content = bundle.instructions or DEFAULT_SCAFFOLD_INSTRUCTIONS
        path = "<virtual-current>/instructions.md"
    return InstructionsResult(content=content, path=path)


async def get_agent_settings(
    app_handle: "AppHandle",
    store: ProfileStore,
    current_session_id: str | None,
) -> AgentSettingsResult:
    """Read agent settings from the current persisted profile (no live agent required)."""
    install_frontend_log_handler(app_handle)
    data = _session_profile_data(store, current_session_id)
    if data is not None:
        settings = profile_agent_settings(data)
    else:
        settings = {}
    # Mutable fields list sourced from the known LensAgent contract.
    # Kept here as a static constant rather than importing LensAgent (live dep).
    mutable_fields = [
        "max_tool_hops",
        "max_tool_executions",
        "max_output_tokens",
        "temperature",
    ]
    return AgentSettingsResult(settings=settings, mutable_fields=mutable_fields)


# ---------------------------------------------------------------------------
# Static scaffold schema (reads only the registry — no agent)
# ---------------------------------------------------------------------------

async def get_scaffold_schemas(
    app_handle: "AppHandle",
) -> ScaffoldSchemasResult:
    """Return the configurable param schema for every registered scaffold.

    Derives from the scaffold registry in ``lens.domains.scaffolds.registry``.
    Static — no live agent or session required.
    """
    install_frontend_log_handler(app_handle)
    from lens.domains.scaffolds.registry import (
        _SCAFFOLD_REGISTRY,
        _scaffold_class,
        _scaffold_schema,
    )

    schemas: list[ScaffoldSchema] = []
    for sid, entry in _SCAFFOLD_REGISTRY.items():
        cls = _scaffold_class(sid)
        if cls is None:
            continue
        schemas.append(_scaffold_schema(sid, cls, entry))
    return ScaffoldSchemasResult(scaffolds=schemas)
