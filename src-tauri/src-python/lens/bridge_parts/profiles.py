"""Profiles bridge shard.

Loaded by lens.bridge into the bridge global namespace during the
transition from the original monolith to domain service modules.
"""

from __future__ import annotations

from typing import Any

from lens.profile_manager import DEFAULT_PROFILE_MANAGER
from lens.profile_settings import (
    OVERSEER_AUXILIARY_KIND,
    normalize_agent_settings,
    profile_agent_settings,
    profile_auxiliaries,
    set_auxiliary_ref,
)


def _profile_trace(event: str, **fields: Any) -> None:
    logger.info(
        "[profiles:trace] %s %s",
        event,
        json.dumps(fields, sort_keys=True, default=str),
    )


def _profile_trace_summary(data: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    scaffolds = data.get("scaffolds")
    configs = data.get("scaffold_configs")
    instructions = data.get("instructions")
    settings = data.get("agent_settings")
    return {
        "id": data.get("id"),
        "source_profile_id": data.get("source_profile_id"),
        "name": data.get("name"),
        "provider": data.get("provider"),
        "scaffold_profile_id": data.get("scaffold_profile_id"),
        "scaffold_count": len(scaffolds or []) if isinstance(scaffolds, list) else 0,
        "config_keys": sorted(configs.keys()) if isinstance(configs, dict) else [],
        "agent_setting_keys": sorted(settings.keys()) if isinstance(settings, dict) else [],
        "call_mode": data.get("call_mode"),
        "builtin": data.get("builtin"),
        "created_at": data.get("created_at"),
        "updated_at": data.get("updated_at"),
        "loaded_at": data.get("loaded_at"),
        "instruction_chars": len(instructions or "") if isinstance(instructions, str) else 0,
    }


def _semantic_profile_payload(data: dict[str, Any]) -> dict[str, Any]:
    """Return the fields that make a current profile equal to a saved preset."""
    normalized = _normalise_profile_bundle(
        str(data.get("source_profile_id") or data.get("id") or DEFAULT_PROFILE_ID),
        dict(data),
    )
    return {
        "name": normalized.get("name") or "",
        "provider": normalized.get("provider") or "",
        "scaffold_profile_id": normalized.get("scaffold_profile_id") or None,
        "instructions": normalized.get("instructions") or "",
        "scaffolds": list(normalized.get("scaffolds") or []),
        "scaffold_configs": normalized.get("scaffold_configs") or {},
        "call_mode": _normalise_call_mode(normalized.get("call_mode")) or "call",
        "agent_settings": profile_agent_settings(normalized),
        "builtin": bool(normalized.get("builtin", False)),
    }


def _profile_semantically_matches_saved(
    data: dict[str, Any],
    saved_profile_id: str,
) -> bool:
    saved = _read_profile(saved_profile_id)
    if not isinstance(saved, dict):
        return False
    return _semantic_profile_payload(data) == _semantic_profile_payload(saved)


def _matching_saved_profile_id(
    data: dict[str, Any],
    preferred_profile_id: str | None = None,
) -> str | None:
    if preferred_profile_id and _profile_semantically_matches_saved(data, preferred_profile_id):
        return preferred_profile_id
    for profile_id in DEFAULT_PROFILE_MANAGER.profile_ids():
        if preferred_profile_id and profile_id == preferred_profile_id:
            continue
        if _profile_semantically_matches_saved(data, profile_id):
            return profile_id
    return None


def _current_profile_identity(data: dict[str, Any], source_profile_id: str | None) -> tuple[str, str | None, bool]:
    matched_profile_id = _matching_saved_profile_id(data, source_profile_id)
    if matched_profile_id:
        return matched_profile_id, matched_profile_id, True
    encoded = json.dumps(_semantic_profile_payload(data), sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha1(encoded.encode("utf-8")).hexdigest()[:12]
    return f"current:{digest}", None, False


def _real_profile_id_for_current_reference(
    requested_profile_id: str | None,
    *,
    session_id: str | None = None,
) -> str | None:
    """Resolve a UI current:* reference to a saved source profile when possible."""

    if not requested_profile_id or not requested_profile_id.startswith("current:"):
        _profile_trace(
            "bridge.resolve_current_reference.pass_through",
            requested_profile_id=requested_profile_id,
            session_id=session_id,
        )
        return requested_profile_id
    _profile_trace(
        "bridge.resolve_current_reference.begin",
        requested_profile_id=requested_profile_id,
        session_id=session_id,
    )
    source_profile_id, data = _profile_bundle_for_execution(session_id)
    if (
        isinstance(source_profile_id, str)
        and source_profile_id
        and not source_profile_id.startswith("current:")
        and _read_profile(source_profile_id) is not None
    ):
        _profile_trace(
            "bridge.resolve_current_reference.source_profile",
            requested_profile_id=requested_profile_id,
            session_id=session_id,
            resolved_profile_id=source_profile_id,
            **_profile_trace_summary(data),
        )
        return source_profile_id
    source_from_data = data.get("source_profile_id") if isinstance(data, dict) else None
    if (
        isinstance(source_from_data, str)
        and source_from_data
        and not source_from_data.startswith("current:")
        and _read_profile(source_from_data) is not None
    ):
        _profile_trace(
            "bridge.resolve_current_reference.source_from_data",
            requested_profile_id=requested_profile_id,
            session_id=session_id,
            resolved_profile_id=source_from_data,
            **_profile_trace_summary(data),
        )
        return source_from_data
    _profile_trace(
        "bridge.resolve_current_reference.unresolved",
        requested_profile_id=requested_profile_id,
        session_id=session_id,
        execution_source_profile_id=source_profile_id,
        **_profile_trace_summary(data if isinstance(data, dict) else None),
    )
    return None


def _active_profile_result(source_profile_id: str, data: dict[str, Any]) -> ActiveProfileResult:
    active_id, matched_profile_id, is_saved_match = _current_profile_identity(data, source_profile_id)
    bundle_data = dict(data)
    bundle_data["id"] = active_id
    bundle_data["source_profile_id"] = source_profile_id
    _profile_trace(
        "bridge.active_profile_result",
        active_id=active_id,
        result_source_profile_id=source_profile_id,
        matched_profile_id=matched_profile_id,
        is_saved_match=is_saved_match,
        **_profile_trace_summary(bundle_data),
    )
    return ActiveProfileResult(
        profile_id=active_id,
        source_profile_id=source_profile_id,
        matched_profile_id=matched_profile_id,
        is_saved_match=is_saved_match,
        bundle=ProfileBundle.model_validate(bundle_data),
    )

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
        _profile_trace("bridge.stamp_session_profile.missing_meta", session_id=session_id, profile_id=profile_id)
        return
    _profile_trace("bridge.stamp_session_profile.begin", session_id=session_id, profile_id=profile_id)
    meta["profile_id"] = profile_id
    snapshot = _profile_snapshot_for_session_stamp(session_id, profile_id)
    if snapshot is not None:
        meta["profile_snapshot"] = snapshot
    meta["updated_at"] = int(time.time() * 1000)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        _profile_trace(
            "bridge.stamp_session_profile.done",
            session_id=session_id,
            profile_id=profile_id,
            meta_path=session_dir / "meta.json",
            snapshot=bool(snapshot),
        )
    except Exception:
        logger.exception("Failed to stamp profile_id on session %s", session_id)


def _normalise_profile_bundle(profile_id: str, bundle: dict[str, Any]) -> dict[str, Any]:
    out = _resolve_profile_scaffold_reference(dict(bundle))
    out["id"] = profile_id
    out["source_profile_id"] = profile_id
    out["call_mode"] = _normalise_call_mode(out.get("call_mode")) or "call"
    out["agent_settings"] = normalize_agent_settings(
        out.get("agent_settings"),
        top_level_auxiliaries=out.get("auxiliaries"),
    )
    out.setdefault("builtin", False)
    return out


def _profile_auxiliaries(profile: dict[str, Any]) -> dict[str, Any]:
    return profile_auxiliaries(profile)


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
        _profile_trace("bridge.write_session_profile_snapshot.missing_meta", session_id=session_id, profile_id=profile_id)
        return
    snapshot = _normalise_profile_bundle(profile_id, bundle)
    _profile_trace(
        "bridge.write_session_profile_snapshot.begin",
        session_id=session_id,
        profile_id=profile_id,
        meta_path=session_dir / "meta.json",
        **_profile_trace_summary(snapshot),
    )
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
        _profile_trace(
            "bridge.write_session_profile_snapshot.done",
            session_id=session_id,
            profile_id=profile_id,
            provider=meta.get("provider"),
            call_mode=meta.get("call_mode"),
        )
    except Exception:
        logger.exception("Failed to write session profile snapshot for %s", session_id)
    runtime = _runtime_registry.get(session_id)
    if runtime is not None:
        runtime.profile_id = profile_id
        _profile_trace("bridge.write_session_profile_snapshot.runtime_bound", session_id=session_id, profile_id=profile_id)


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
    elif (
        isinstance(data, dict)
        and data.get("source_profile_id") == _active_profile_id
        and DEFAULT_PROFILE_MANAGER.current_profile_stale_for_source(
            _active_profile_id,
            data,
        )
    ):
        logger.info(
            "[profiles] refreshing stale current profile source=%s",
            _active_profile_id,
        )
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


async def get_scaffold_configs(app_handle: AppHandle) -> ScaffoldConfigsResult:
    """Return the current profile's per-scaffold configs.
    Empty dict for any scaffold the user hasn't customized."""
    _, data = _profile_bundle_for_execution(_current_session_id)
    return ScaffoldConfigsResult(configs=data.get("scaffold_configs") or {})


def _current_profile_target_agent() -> LensAgent | None:
    """Return the live agent for the selected session, or the draft agent.

    `_current_session_id` is only selection state. If it points at a saved
    session, the runtime registry owns that agent. `_draft_agent` is only valid when
    there is no selected session yet.
    """

    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None:
        return runtime.agent
    if _current_session_id is None:
        return _draft_agent
    return None


async def _apply_current_scaffold_profile(
    bundle: ScaffoldProfileBundle, app_handle: AppHandle
) -> InitResult:
    global _draft_agent, _current_session_id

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

    target_agent = _current_profile_target_agent()
    if target_agent is None:
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if _current_session_id is None:
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during scaffold profile apply(unbound) failed")
        if _draft_agent is target_agent:
            _draft_agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = target_agent.provider
    instructions = _compose_agent_instructions(current_profile)
    agent_settings = profile_agent_settings(current_profile)
    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _read_session_meta(session_dir) or {}
    history_path = meta.get("history_path")

    try:
        await target_agent.shutdown()
    except Exception:
        logger.exception("shutdown during scaffold profile apply failed")

    scaffold_instances = _instantiate_scaffolds(
        bundle.scaffolds, configs=bundle.scaffold_configs, session_id=_current_session_id,
    )
    rebuilt_agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        session_id=_current_session_id,
        session_storage_root=SESSIONS_ROOT,
        auxiliaries=_profile_auxiliaries(current_profile),
    )
    _seed_default_cwd(rebuilt_agent)
    if agent_settings:
        try:
            rebuilt_agent.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to re-apply agent_settings after scaffold profile apply")
    if history_path and Path(history_path).exists():
        try:
            rebuilt_agent._agent.history.load_history(history_path)
        except Exception:
            logger.exception("history reload after scaffold profile apply failed")
    _mark_agent_profile_mount(rebuilt_agent, profile_id, current_profile)
    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None:
        runtime.agent = rebuilt_agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
    _cache_touch(_current_session_id, rebuilt_agent)

    return InitResult(
        agent_id=rebuilt_agent.agent_id,
        provider=rebuilt_agent.provider,
        scaffolds=rebuilt_agent.scaffold_types,
        snapshot=rebuilt_agent.snapshot(),
    )


async def list_scaffold_profiles(app_handle: AppHandle) -> ScaffoldProfileListResult:
    install_frontend_log_handler(app_handle)
    profiles: list[ScaffoldProfileMeta] = []
    for profile_id in DEFAULT_PROFILE_MANAGER.scaffold_profile_ids():
        data = _read_scaffold_profile(profile_id)
        if data is None:
            continue
        profiles.append(_scaffold_profile_to_meta(data))
    profiles.sort(key=lambda p: p.updated_at, reverse=True)
    return ScaffoldProfileListResult(profiles=profiles)


async def get_active_scaffold_profile(app_handle: AppHandle) -> ActiveScaffoldProfileResult:
    bundle = _current_scaffold_profile_bundle()
    return ActiveScaffoldProfileResult(profile_id=bundle.id, bundle=bundle)


async def get_scaffold_profile(
    body: GetScaffoldProfileArgs, app_handle: AppHandle
) -> ScaffoldProfileBundle:
    data = _read_scaffold_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
    return ScaffoldProfileBundle.model_validate(data)


async def save_scaffold_profile_bundle(
    body: SaveScaffoldProfileBundleArgs, app_handle: AppHandle
) -> ScaffoldProfileMeta:
    install_frontend_log_handler(app_handle)
    now = int(time.time() * 1000)
    requested_profile_id = body.profile_id
    profile_id = _real_profile_id_for_current_reference(
        requested_profile_id,
        session_id=_current_session_id,
    ) if isinstance(requested_profile_id, str) else None
    profile_id = profile_id or uuid.uuid4().hex
    logger.info(
        "[profiles] save_scaffold_profile_bundle requested profile_id=%s generated=%s name=%s scaffolds=%d",
        profile_id,
        body.profile_id is None,
        body.name,
        len(body.scaffolds or []),
    )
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
    logger.info(
        "[profiles] save_scaffold_profile_bundle wrote profile_id=%s updated_at=%s",
        profile_id,
        bundle.updated_at,
    )
    _emit_change(app_handle, "scaffold_profiles_changed", {"id": profile_id})
    return _scaffold_profile_to_meta(bundle.model_dump())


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


async def apply_scaffold_profile(
    body: ApplyScaffoldProfileArgs, app_handle: AppHandle
) -> InitResult:
    data = _read_scaffold_profile(body.profile_id)
    if data is None:
        raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
    bundle = ScaffoldProfileBundle.model_validate(data)
    return await _apply_current_scaffold_profile(bundle, app_handle)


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
    global _draft_agent, _current_session_id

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

    target_agent = _current_profile_target_agent()
    if target_agent is None:
        # No live agent — just persisted to disk. Return an empty
        # InitResult so the frontend doesn't choke on the response shape.
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if _current_session_id is None:
        # Profile/settings edits should never mint a chat session. If a
        # scratch agent was booted without a bound session, drop it and let the
        # next send lazy-mount from the updated profile.
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during update_scaffold_configs(unbound) failed")
        if _draft_agent is target_agent:
            _draft_agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = target_agent.provider
    scaffold_ids = list(target_agent.scaffold_types)

    _hydration_cache.pop(_current_session_id, None)

    try:
        await target_agent.shutdown()
    except Exception:
        logger.exception("shutdown during update_scaffold_configs failed")

    scaffold_instances = _instantiate_scaffolds(
        scaffold_ids, configs=body.configs, session_id=_current_session_id,
    )
    rebuilt_agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=_compose_agent_instructions(profile_data),
        session_id=_current_session_id,
        session_storage_root=SESSIONS_ROOT,
        auxiliaries=_profile_auxiliaries(profile_data or {}),
    )
    # Re-apply the active profile's agent_settings so they survive rebuilds.
    if profile_data is not None:
        agent_settings = profile_agent_settings(profile_data)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to re-apply agent_settings after scaffold rebuild")

    session_dir = SESSIONS_ROOT / _current_session_id
    meta = _read_session_meta(session_dir) or {}
    history_path = meta.get("history_path")
    if history_path and Path(history_path).exists():
        try:
            rebuilt_agent._agent.history.load_history(history_path)
        except Exception:
            logger.exception("history reload after rebuild failed")

    _mark_agent_profile_mount(rebuilt_agent, profile_id, profile_data)
    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None:
        runtime.agent = rebuilt_agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
    _cache_touch(_current_session_id, rebuilt_agent)

    return InitResult(
        agent_id=rebuilt_agent.agent_id,
        provider=rebuilt_agent.provider,
        scaffolds=rebuilt_agent.scaffold_types,
        snapshot=rebuilt_agent.snapshot(),
    )


# Instructions live in the current profile overlay or the selected session snapshot.

async def get_instructions(app_handle: AppHandle) -> InstructionsResult:
    """Read the current profile's system instructions."""
    if _current_session_id is not None:
        profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
        path = SESSIONS_ROOT / _current_session_id / "meta.json"
        content = profile_data.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK
    else:
        path = Path("<virtual-current>/instructions.md")
        content = _active_profile_instructions()
    return InstructionsResult(content=content, path=str(path))


async def update_instructions(
    body: UpdateInstructionsArgs, app_handle: AppHandle
) -> InstructionsResult:
    """Write instructions to the current overlay and hot-apply to the
    running agent. This does not mutate a saved profile preset."""
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    profile_data = dict(profile_data)
    profile_data["instructions"] = body.content
    profile_data["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        path = SESSIONS_ROOT / _current_session_id / "meta.json"
        _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
    else:
        path = Path("<virtual-current>/instructions.md")
        _write_current_profile(profile_data)

    target_agent = _current_profile_target_agent()
    if target_agent is not None:
        try:
            target_agent.update_settings({"instructions": body.content})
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

async def get_agent_settings(app_handle: AppHandle) -> AgentSettingsResult:
    """Read the running agent's mutable config. Empty when no agent."""
    target_agent = _current_profile_target_agent()
    if target_agent is None:
        return AgentSettingsResult(settings={}, mutable_fields=list(LensAgent.SETTINGS_FIELDS))
    return AgentSettingsResult(
        settings=target_agent.get_settings(),
        mutable_fields=list(LensAgent.SETTINGS_FIELDS),
    )


async def update_agent_settings(
    body: UpdateAgentSettingsArgs, app_handle: AppHandle
) -> AgentSettingsResult:
    """Persist mutable-field updates into the current profile's
    agent_settings. If a live agent is bound, also hot-apply to it.
    No agent required — settings can be edited before the agent boots
    and the next init will read them from the virtual current overlay."""
    # Persist the SETTINGS_FIELDS subset into the selected session profile, or
    # into the new-chat default when no session is selected.
    profile_id, profile_data = _profile_bundle_for_execution(_current_session_id)
    durable: dict[str, Any] = {}
    if profile_data is not None:
        profile_data = dict(profile_data)
        durable = profile_agent_settings(profile_data)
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
    target_agent = _current_profile_target_agent()
    if target_agent is not None:
        try:
            settings = target_agent.update_settings(body.updates)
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

    global _current_session_id, _draft_agent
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
        agent = runtime.agent if runtime is not None else None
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
# Saved profiles are presets. Lens runs from a virtual mutable current overlay
# so Settings edits do not mutate a saved profile unless the user explicitly
# saves back to one.

def _read_current_profile() -> dict[str, Any] | None:
    return DEFAULT_PROFILE_MANAGER.read_current_profile()


def _write_current_profile(data: dict[str, Any]) -> None:
    payload = dict(data)
    source_profile_id = str(payload.get("source_profile_id") or _active_profile_id)
    active_id, _, _ = _current_profile_identity(payload, source_profile_id)
    payload["id"] = active_id
    payload["source_profile_id"] = source_profile_id
    _profile_trace(
        "bridge.write_current_profile",
        active_id=active_id,
        resolved_source_profile_id=source_profile_id,
        **_profile_trace_summary(payload),
    )
    DEFAULT_PROFILE_MANAGER.write_current_profile(payload)


def _copy_profile_to_current(profile_id: str) -> dict[str, Any]:
    _profile_trace("bridge.copy_profile_to_current.begin", profile_id=profile_id)
    profile = _read_profile(profile_id)
    if profile is None:
        _profile_trace("bridge.copy_profile_to_current.missing", profile_id=profile_id)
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
    _profile_trace("bridge.copy_profile_to_current.done", profile_id=profile_id, **_profile_trace_summary(current))
    return current


def _ensure_current_profile() -> None:
    current = _read_current_profile()
    if isinstance(current, dict) and current.get("source_profile_id") == _active_profile_id:
        _profile_trace("bridge.ensure_current_profile.present", active_profile_id=_active_profile_id, **_profile_trace_summary(current))
        return
    _profile_trace("bridge.ensure_current_profile.rebuild", active_profile_id=_active_profile_id, had_current=isinstance(current, dict))
    try:
        _copy_profile_to_current(_active_profile_id)
    except Exception:
        logger.exception("Failed to initialize current profile from %s", _active_profile_id)
        _copy_profile_to_current(DEFAULT_PROFILE_ID)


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


def _profile_metadata_to_meta(profile_id: str, profile: dict[str, Any]) -> ProfileMeta:
    scaffold_profile_id = profile.get("scaffold_profile_id")
    if not isinstance(scaffold_profile_id, str) or not scaffold_profile_id:
        scaffold_profile_id = None
    return ProfileMeta(
        id=profile_id,
        name=profile.get("name") or "(unnamed)",
        provider=profile.get("provider") or "?",
        resolved_scaffold_profile_id=scaffold_profile_id,
        scaffolds=list(profile.get("scaffolds") or []),
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
    )


def _read_scaffold_profile(profile_id: str) -> dict[str, Any] | None:
    data = DEFAULT_PROFILE_MANAGER.read_scaffold_profile(profile_id)
    if data is None:
        return None
    data.setdefault("scaffolds", [])
    data.setdefault("scaffold_configs", {})
    data.setdefault("instruction_profile_name", "Default scaffold instructions")
    data.setdefault("instructions", DEFAULT_SCAFFOLD_INSTRUCTIONS)
    data.setdefault("builtin", False)
    return data


def _write_scaffold_profile(profile_id: str, data: dict[str, Any]) -> None:
    payload = dict(data)
    payload["id"] = profile_id
    DEFAULT_PROFILE_MANAGER.write_scaffold_profile(profile_id, payload)


def _write_egregore_scaffold_profile(profile_id: str, data: dict[str, Any]) -> None:
    DEFAULT_PROFILE_MANAGER.sync_scaffold_profile(profile_id, data)


def _write_egregore_agent_profile(profile_id: str, data: dict[str, Any]) -> None:
    DEFAULT_PROFILE_MANAGER.sync_agent_profile(profile_id, data)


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
        from egregore.core.agent.auxiliary.prompts import load_auxiliary_prompt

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
            logger.exception("Failed to read overseer prompt path %s", prompt_path)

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
        concurrency=str(profile.get("concurrency") or "concurrent"),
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


DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE = """<introspective-thoughts from="wake-context">
I am taking a step back before continuing.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>"""


DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE = DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE


DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE = """<introspective-thoughts from="wake-context">
I am checking back before continuing.
This is a successive wake.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>"""


DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE = """<introspective-thoughts from="{{session_params.worker.id}}">
{{session_params.worker.message}}

When I introspect, check:
- What am I trying to finish right now?
- Did I miss anything from the current cycle?
- Are there stale files, failed tools, or notifications I need to account for?
- Should I add a note, close context, or continue without intervention?

Tool failure guidance:
If a tool fails, inspect whether the failure is caused by tool misuse, scaffold capacity, stale context, or a genuine runtime failure.
If file-manager capacity is high but no files are open, do not conclude the file manager is broken.

If the build fails after many edits, ask what smallest verification step is missing before opening more files.
</introspective-thoughts>"""


def _overseer_behavior_profile(profile: dict[str, Any]) -> dict[str, Any]:
    value = profile.get("behavior_profile")
    return value if isinstance(value, dict) else {}


def _overseer_wake_ingress_template(profile: dict[str, Any]) -> str:
    behavior = _overseer_behavior_profile(profile)
    value = behavior.get("wake_ingress_template") or profile.get("wake_ingress_template")
    return str(value) if isinstance(value, str) and value.strip() else DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE


def _overseer_first_wake_ingress_template(profile: dict[str, Any]) -> str:
    behavior = _overseer_behavior_profile(profile)
    value = (
        behavior.get("first_wake_ingress_template")
        or profile.get("first_wake_ingress_template")
        or behavior.get("wake_ingress_template")
        or profile.get("wake_ingress_template")
    )
    return (
        str(value)
        if isinstance(value, str) and value.strip()
        else DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE
    )


def _overseer_recurring_wake_ingress_template(profile: dict[str, Any]) -> str:
    behavior = _overseer_behavior_profile(profile)
    value = (
        behavior.get("recurring_wake_ingress_template")
        or profile.get("recurring_wake_ingress_template")
        or behavior.get("wake_ingress_template")
        or profile.get("wake_ingress_template")
    )
    return (
        str(value)
        if isinstance(value, str) and value.strip()
        else DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE
    )


def _overseer_introspection_request_template(profile: dict[str, Any]) -> str:
    behavior = _overseer_behavior_profile(profile)
    value = behavior.get("introspection_request_template") or profile.get("introspection_request_template")
    return (
        str(value)
        if isinstance(value, str) and value.strip()
        else DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE
    )


def _overseer_profile_to_runtime_settings(
    profile: dict[str, Any],
    *,
    profile_id: str | None = None,
) -> dict[str, Any]:
    profile_id = profile_id or str(profile.get("id") or DEFAULT_OVERSEER_PROFILE_ID)
    return set_auxiliary_ref({}, OVERSEER_AUXILIARY_KIND, profile_id)


def _ensure_default_overseer_profile() -> None:
    from egregore import profiles

    profiles.auxiliary_profile.get(DEFAULT_OVERSEER_PROFILE_ID)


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
    profile is supposed to be a full workspace, not an empty shell).
    `builtin=True` and undeletable.
    """
    if _profile_dir(DEFAULT_PROFILE_ID).exists() and _profile_json_path(DEFAULT_PROFILE_ID).exists():
        return
    instructions = DEFAULT_INSTRUCTIONS_FALLBACK
    now = int(time.time() * 1000)
    bundle = {
        "id": DEFAULT_PROFILE_ID,
        "name": "Default",
        "provider": "",
        "instructions": instructions,
        # Every registered scaffold mounted by default — Lens's core
        # value is the full workspace shape, not a blank slate.
        "scaffolds": _public_registry_scaffold_ids(),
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
        "scaffolds": _public_registry_scaffold_ids(),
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


def _load_active_profile_id() -> str:
    state = _read_state()
    pid = state.get("active_profile_id")
    if isinstance(pid, str) and not pid.startswith("current:") and _profile_dir(pid).exists():
        return pid
    return DEFAULT_PROFILE_ID


def _set_active_profile_id(profile_id: str) -> None:
    global _active_profile_id
    original_profile_id = profile_id
    if profile_id.startswith("current:"):
        resolved = _real_profile_id_for_current_reference(profile_id)
        profile_id = resolved or DEFAULT_PROFILE_ID
    _profile_trace(
        "bridge.set_active_profile_id.begin",
        requested_profile_id=original_profile_id,
        resolved_profile_id=profile_id,
        previous_profile_id=_active_profile_id,
    )
    _active_profile_id = profile_id
    state = _read_state()
    state["active_profile_id"] = profile_id
    try:
        _write_state(state)
        _profile_trace("bridge.set_active_profile_id.done", active_profile_id=profile_id)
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
    _profile_trace(
        "bridge.set_active_scaffold_profile_id.begin",
        requested_profile_id=profile_id,
        previous_profile_id=state.get("active_scaffold_profile_id"),
    )
    state["active_scaffold_profile_id"] = profile_id
    try:
        _write_state(state)
        _profile_trace("bridge.set_active_scaffold_profile_id.done", active_scaffold_profile_id=profile_id)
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

    Saved agent profiles reference scaffold profiles. The embedded
    scaffolds/configs fields are a resolved cache for the current mutable
    profile.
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
    data["scaffolds"] = _public_registry_scaffold_ids()
    data["updated_at"] = int(time.time() * 1000)
    try:
        _write_profile(DEFAULT_PROFILE_ID, data)
        logger.info("[profile] healed default — added all scaffolds")
    except Exception:
        logger.exception("Failed to heal default profile scaffolds")


# Run bootstrap at module load so subsequent reads always see required defaults.
_ensure_default_profile()
_ensure_default_scaffold_profile()
_ensure_default_overseer_profile()
_heal_default_profile_scaffolds()
_recover_session_data_into_default()
_active_profile_id = _load_active_profile_id()
_ensure_current_profile()


async def list_profiles(app_handle: AppHandle) -> ProfileListResult:
    """Browse saved profiles for the sidebar without loading markdown bodies."""
    install_frontend_log_handler(app_handle)
    profiles: list[ProfileMeta] = []
    for profile_id in DEFAULT_PROFILE_MANAGER.profile_ids():
        data = _read_profile_metadata(profile_id)
        if data is None:
            continue
        profiles.append(_profile_metadata_to_meta(profile_id, data))
    profiles.sort(key=lambda p: p.updated_at, reverse=True)
    return ProfileListResult(profiles=profiles)


def _provider_groups_snapshot() -> list[ProviderGroup]:
    try:
        return [
            ProviderGroup(
                provider=g["provider"],
                available=g["available"],
                models=[ProviderModel(**m) for m in g["models"]],
            )
            for g in _build_catalog()
        ]
    except Exception:
        logger.exception("Failed to build provider groups for profile snapshot")
        return []


async def get_profile_manager_snapshot(app_handle: AppHandle) -> ProfileManagerSnapshotResult:
    """Return the profile manager page's index data in one bridge round trip."""
    install_frontend_log_handler(app_handle)
    active = await get_active_profile(app_handle)
    profile_list = await list_profiles(app_handle)
    scaffold_profile_list = await list_scaffold_profiles(app_handle)
    overseer_profile_list = await list_overseer_profiles(app_handle)
    agent_list = await list_agents(app_handle)
    scaffold_list = await list_scaffolds(app_handle)
    schema_list = await get_scaffold_schemas(app_handle)
    return ProfileManagerSnapshotResult(
        active=active,
        profiles=profile_list.profiles,
        scaffold_profiles=scaffold_profile_list.profiles,
        overseer_profiles=overseer_profile_list.profiles,
        provider_groups=_provider_groups_snapshot(),
        agents=agent_list.agents,
        scaffolds=scaffold_list.scaffolds,
        scaffold_schemas=schema_list.scaffolds,
    )


async def save_profile(body: SaveProfileArgs, app_handle: AppHandle) -> ProfileMeta:
    """Capture the running agent's config as the active profile (or a new one
    if `profile_id` is omitted).

    For the "save current state as a profile" affordance. The editor uses
    save_profile_bundle directly with a fully-built bundle.
    """
    install_frontend_log_handler(app_handle)
    target_agent = _current_profile_target_agent()
    if target_agent is None:
        raise RuntimeError("agent not initialized — nothing to save as a profile")

    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    logger.info(
        "[profiles] save_profile requested profile_id=%s generated=%s name=%s",
        profile_id,
        body.profile_id is None or str(body.profile_id).startswith("current:"),
        body.name,
    )
    _profile_trace(
        "bridge.save_profile.begin",
        requested_profile_id=body.profile_id,
        resolved_profile_id=profile_id,
        generated=body.profile_id is None or str(body.profile_id).startswith("current:"),
        name=body.name,
        current_session_id=_current_session_id,
        target_agent_id=getattr(target_agent, "agent_id", None),
        target_provider=getattr(target_agent, "provider", None),
    )
    existing = _read_profile(profile_id)
    # Pull the live agent's mutable settings into agent_settings so the
    # profile carries the full runtime config.
    try:
        agent_settings = {
            k: v for k, v in target_agent.get_settings().items() if k in LensAgent.SETTINGS_FIELDS
        }
    except Exception:
        logger.exception("Failed to read agent settings during save_profile")
        agent_settings = {}

    _source_profile_id, current_profile = _profile_bundle_for_execution(_current_session_id)
    current_profile = dict(current_profile or {})
    bundle = ProfileBundle(
        id=profile_id,
        name=body.name,
        provider=current_profile.get("provider") or target_agent.provider,
        scaffold_profile_id=current_profile.get("scaffold_profile_id") or _active_scaffold_profile_id(),
        instructions=current_profile.get("instructions") or DEFAULT_INSTRUCTIONS_FALLBACK,
        scaffolds=current_profile.get("scaffolds") or list(target_agent.scaffold_types),
        scaffold_configs=current_profile.get("scaffold_configs") or {},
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

    normalised = _normalise_profile_bundle(profile_id, bundle.model_dump())
    _profile_trace("bridge.save_profile.normalised", profile_id=profile_id, **_profile_trace_summary(normalised))
    _write_profile(profile_id, normalised)
    logger.info("[profile] saved %s (%s)", profile_id, body.name)
    _emit_change(app_handle, "profiles_changed", {"id": profile_id})
    _profile_trace("bridge.save_profile.done", profile_id=profile_id)
    return _profile_to_meta(bundle.model_dump())


async def save_profile_bundle(
    body: SaveProfileBundleArgs, app_handle: AppHandle
) -> ProfileMeta:
    """Persist a profile from a full bundle supplied by the editor.

    Doesn't require a running agent. profile_id present → overwrite
    (preserving created_at + builtin flag); absent → mint a new id.
    """
    install_frontend_log_handler(app_handle)
    now = int(time.time() * 1000)
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = body.session_id if explicit_session else _current_session_id
    requested_profile_id = body.profile_id
    profile_id = _real_profile_id_for_current_reference(
        requested_profile_id,
        session_id=target_session_id,
    ) if isinstance(requested_profile_id, str) else None
    profile_id = profile_id or uuid.uuid4().hex
    logger.info(
        "[profiles] save_profile_bundle requested profile_id=%s generated=%s name=%s provider=%s scaffold_profile=%s",
        profile_id,
        body.profile_id is None or str(body.profile_id).startswith("current:"),
        body.name,
        body.provider,
        body.scaffold_profile_id,
    )
    _profile_trace(
        "bridge.save_profile_bundle.begin",
        requested_profile_id=requested_profile_id,
        resolved_profile_id=profile_id,
        generated=body.profile_id is None or str(body.profile_id).startswith("current:"),
        explicit_session=explicit_session,
        target_session_id=target_session_id,
        name=body.name,
        provider=body.provider,
        scaffold_profile_id=body.scaffold_profile_id,
        scaffold_count=len(body.scaffolds or []),
        config_keys=sorted((body.scaffold_configs or {}).keys()),
        call_mode=body.call_mode,
    )
    existing = _read_profile(profile_id)
    scaffold_profile_id = body.scaffold_profile_id or (
        existing.get("scaffold_profile_id") if existing else None
    ) or _active_scaffold_profile_id()
    scaffold_profile = _read_scaffold_profile(scaffold_profile_id)
    _profile_trace(
        "bridge.save_profile_bundle.resolved_inputs",
        profile_id=profile_id,
        existing=existing is not None,
        scaffold_profile_id=scaffold_profile_id,
        scaffold_profile_found=scaffold_profile is not None,
        existing_updated_at=(existing or {}).get("updated_at") if existing else None,
    )

    agent_settings = normalize_agent_settings(
        body.agent_settings,
        fallback=(existing or {}).get("agent_settings") if existing else None,
        top_level_auxiliaries=(existing or {}).get("auxiliaries") if existing else None,
    )

    bundle = ProfileBundle(
        id=profile_id,
        name=body.name,
        provider=body.provider,
        scaffold_profile_id=scaffold_profile_id,
        instructions=body.instructions,
        scaffolds=list(scaffold_profile.get("scaffolds") or []) if scaffold_profile else body.scaffolds,
        scaffold_configs=scaffold_profile.get("scaffold_configs") if scaffold_profile else body.scaffold_configs,
        call_mode=_normalise_call_mode(body.call_mode) or "call",
        agent_settings=agent_settings,
        builtin=bool(existing.get("builtin", False)) if existing else False,
        created_at=(existing.get("created_at", now) if existing else now),
        updated_at=now,
    )

    normalised = _normalise_profile_bundle(profile_id, bundle.model_dump())
    _profile_trace("bridge.save_profile_bundle.normalised", profile_id=profile_id, **_profile_trace_summary(normalised))
    _write_profile(profile_id, normalised)
    logger.info(
        "[profiles] save_profile_bundle wrote profile_id=%s updated_at=%s",
        profile_id,
        bundle.updated_at,
    )
    logger.info(
        "[profile] saved bundle %s (%s, provider=%s, %d scaffolds)",
        profile_id, body.name, body.provider, len(bundle.scaffolds),
    )
    _emit_change(app_handle, "profiles_changed", {"id": profile_id})
    _profile_trace("bridge.save_profile_bundle.done", profile_id=profile_id, updated_at=bundle.updated_at)
    return _profile_to_meta(normalised)


async def save_current_profile_bundle(
    body: SaveProfileBundleArgs, app_handle: AppHandle
) -> ActiveProfileResult:
    """Persist Settings into the mutable current profile only.

    Saved profile presets under profiles/<id>/ are not touched by this
    command. Use save_profile_bundle/profile_id to explicitly overwrite a
    preset, or profile_id=None to create a new preset from the current draft.
    """
    install_frontend_log_handler(app_handle)
    now = int(time.time() * 1000)
    global _draft_agent, _current_session_id
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = (
        body.session_id
        if explicit_session
        else _current_session_id
    )
    logger.info(
        "[profiles] save_current_profile_bundle requested name=%s provider=%s scaffold_profile=%s explicit_session=%s target_session=%s",
        body.name,
        body.provider,
        body.scaffold_profile_id,
        explicit_session,
        target_session_id,
    )
    _profile_trace(
        "bridge.save_current_profile_bundle.begin",
        requested_profile_id=body.profile_id,
        name=body.name,
        provider=body.provider,
        scaffold_profile_id=body.scaffold_profile_id,
        explicit_session=explicit_session,
        target_session_id=target_session_id,
        current_session_id=_current_session_id,
        scaffold_count=len(body.scaffolds or []),
        config_keys=sorted((body.scaffold_configs or {}).keys()),
        call_mode=body.call_mode,
    )
    runtime = _runtime_for_optional(target_session_id)
    target_agent = runtime.agent if runtime is not None else (
        _draft_agent if target_session_id is None else None
    )
    session_profile = _session_profile_bundle(target_session_id)
    if session_profile is not None:
        target_profile_id, existing = session_profile
        _profile_trace("bridge.save_current_profile_bundle.session_profile", target_session_id=target_session_id, target_profile_id=target_profile_id, **_profile_trace_summary(existing))
    else:
        target_profile_id = _active_profile_id
        existing = _read_current_profile() or _read_profile(_active_profile_id) or {}
        _profile_trace("bridge.save_current_profile_bundle.active_profile", target_profile_id=target_profile_id, **_profile_trace_summary(existing))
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
    agent_settings = normalize_agent_settings(
        body.agent_settings,
        fallback=existing.get("agent_settings") if isinstance(existing, dict) else None,
        top_level_auxiliaries=existing.get("auxiliaries") if isinstance(existing, dict) else None,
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
        agent_settings=agent_settings,
        builtin=bool(existing.get("builtin", False)),
        created_at=created_at,
        updated_at=now,
    ).model_dump()
    current = _normalise_profile_bundle(target_profile_id, current)
    current["source_profile_id"] = target_profile_id
    _profile_trace(
        "bridge.save_current_profile_bundle.normalised",
        target_profile_id=target_profile_id,
        target_session_id=target_session_id,
        target_agent_present=target_agent is not None,
        provider_changed=previous_provider != body.provider,
        scaffolds_changed=previous_scaffolds != set(next_scaffolds or []),
        configs_changed=json.dumps(previous_configs, sort_keys=True) != json.dumps(next_scaffold_configs or {}, sort_keys=True),
        requested_scaffold_profile_id=scaffold_profile_id,
        scaffold_profile_found=scaffold_profile is not None,
        **_profile_trace_summary(current),
    )
    if target_session_id is not None:
        _write_session_profile_snapshot(target_session_id, target_profile_id, current)
    else:
        _write_current_profile(current)

    if target_agent is not None and (
        previous_provider != body.provider
        or previous_scaffolds != set(next_scaffolds or [])
        or json.dumps(previous_configs, sort_keys=True) != json.dumps(next_scaffold_configs or {}, sort_keys=True)
        or not _agent_matches_profile_mount(target_agent, target_profile_id, current)
    ):
        _profile_trace(
            "bridge.save_current_profile_bundle.rebuild_needed",
            target_profile_id=target_profile_id,
            target_session_id=target_session_id,
            provider_changed=previous_provider != body.provider,
            scaffolds_changed=previous_scaffolds != set(next_scaffolds or []),
            configs_changed=json.dumps(previous_configs, sort_keys=True) != json.dumps(next_scaffold_configs or {}, sort_keys=True),
            mount_matches=_agent_matches_profile_mount(target_agent, target_profile_id, current),
        )
        if target_session_id is None:
            # Editing the profile/model is not a "new chat" action. Older
            # code minted a session id here so a settings-only change could
            # show up as a fresh session. Drop the unbound scratch agent
            # instead; the next send will lazy-mount from this profile.
            try:
                await target_agent.shutdown()
            except Exception:
                logger.exception("shutdown during save_current_profile_bundle(unbound) failed")
            if _draft_agent is target_agent:
                _draft_agent = None
            logger.info(
                "[profile] saved current copy without minting session (source=%s, provider=%s)",
                target_profile_id, body.provider,
            )
            _cache_evict_by_profile(target_profile_id, except_session=None)
            _emit_change(app_handle, "profiles_changed", {"id": target_profile_id, "current": True})
            _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": target_profile_id})
            _emit_change(app_handle, "instructions_changed", {"profile_id": target_profile_id})
            _emit_change(app_handle, "agent_settings_changed", {"profile_id": target_profile_id})
            _profile_trace("bridge.save_current_profile_bundle.done_unbound_rebuild", target_profile_id=target_profile_id)
            return _active_profile_result(target_profile_id, current)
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
            session_id=target_session_id,
            session_storage_root=SESSIONS_ROOT,
            auxiliaries=_profile_auxiliaries(current),
        )
        _seed_default_cwd(rebuilt_agent)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings after current profile rebuild")
        if history_path and Path(history_path).exists():
            try:
                rebuilt_agent._agent.history.load_history(history_path)
            except Exception:
                logger.exception("history reload after current profile rebuild failed")
        _mark_agent_profile_mount(rebuilt_agent, target_profile_id, current)
        _cache_touch(target_session_id, rebuilt_agent)
        runtime = _runtime_for_optional(target_session_id)
        if runtime is not None:
            runtime.agent = rebuilt_agent
            runtime.profile_id = target_profile_id
            _profile_trace("bridge.save_current_profile_bundle.runtime_rebuilt", target_session_id=target_session_id, target_profile_id=target_profile_id, agent_id=rebuilt_agent.agent_id)
    elif target_agent is not None:
        try:
            updates = dict(agent_settings or {})
            updates["instructions"] = _compose_agent_instructions(current)
            target_agent.update_settings(updates)
            _profile_trace("bridge.save_current_profile_bundle.hot_applied", target_profile_id=target_profile_id, target_session_id=target_session_id, update_keys=sorted(updates.keys()))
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
    _profile_trace("bridge.save_current_profile_bundle.done", target_profile_id=target_profile_id, target_session_id=target_session_id)
    return _active_profile_result(target_profile_id, current)


async def get_profile(body: GetProfileArgs, app_handle: AppHandle) -> ProfileBundle:
    """Return a profile's full bundle, used by the editor modal to
    pre-fill its form when opening an existing profile."""
    profile_id = str(body.profile_id or "").strip()
    _profile_trace("bridge.get_profile.begin", requested_profile_id=body.profile_id, profile_id=profile_id, current_session_id=_current_session_id)
    if profile_id.startswith("current:"):
        source_profile_id, data = _profile_bundle_for_execution(_current_session_id)
        data = _normalise_profile_bundle(source_profile_id, data)
        data = _resolve_profile_scaffold_reference(data)
        data["call_mode"] = _normalise_call_mode(data.get("call_mode")) or "call"
        data.setdefault("agent_settings", {})
        data.setdefault("builtin", False)
        _profile_trace("bridge.get_profile.current_ref", requested_profile_id=profile_id, result_source_profile_id=source_profile_id, **_profile_trace_summary(data))
        return ProfileBundle.model_validate(data)

    data = _read_profile(profile_id)
    if data is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")
    data = _normalise_profile_bundle(profile_id, data)
    data = _resolve_profile_scaffold_reference(data)
    data["call_mode"] = _normalise_call_mode(data.get("call_mode")) or "call"
    data.setdefault("agent_settings", {})
    data.setdefault("builtin", False)
    _profile_trace("bridge.get_profile.done", profile_id=profile_id, **_profile_trace_summary(data))
    return ProfileBundle.model_validate(data)


async def apply_profile(body: ApplyProfileArgs, app_handle: AppHandle) -> InitResult:
    """Load a saved profile into the current scope.

    Applying a saved preset updates the visible session when one is selected
    and also makes that preset the new-chat default. Saved presets remain
    immutable unless edited through the explicit profile editor.
    """
    install_frontend_log_handler(app_handle)

    global _draft_agent, _current_session_id

    # The frontend can switch visible sessions faster than the
    # `_current_session_id` mirror updates. Profile application must target the
    # visible session that initiated it, not whichever runtime the backend last
    # bound. Passing `session_id=None` explicitly means "new-chat default".
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = body.session_id if explicit_session else _current_session_id
    _profile_trace(
        "bridge.apply_profile.begin",
        requested_profile_id=body.profile_id,
        explicit_session=explicit_session,
        target_session_id=target_session_id,
        current_session_id=_current_session_id,
    )
    if body.session_id and body.session_id != _current_session_id:
        _bind_current_runtime(body.session_id)

    requested_profile_id = str(body.profile_id or "").strip()
    is_current_reference = requested_profile_id.startswith("current:")
    if is_current_reference:
        effective_profile_id, current_profile = _profile_bundle_for_execution(target_session_id)
        current_profile = _normalise_profile_bundle(effective_profile_id, current_profile)
        _profile_trace("bridge.apply_profile.current_ref", requested_profile_id=requested_profile_id, effective_profile_id=effective_profile_id, **_profile_trace_summary(current_profile))
    else:
        profile = _read_profile(requested_profile_id)
        if profile is None:
            raise RuntimeError(f"profile not found: {body.profile_id}")
        effective_profile_id = requested_profile_id
        current_profile = _normalise_profile_bundle(effective_profile_id, profile)
        _profile_trace("bridge.apply_profile.saved_ref", requested_profile_id=requested_profile_id, effective_profile_id=effective_profile_id, **_profile_trace_summary(current_profile))

    runtime = _runtime_for_optional(target_session_id)
    target_agent = runtime.agent if runtime is not None else (
        _draft_agent if target_session_id is None else None
    )
    had_agent = target_agent is not None
    _profile_trace("bridge.apply_profile.target", effective_profile_id=effective_profile_id, target_session_id=target_session_id, had_agent=had_agent)

    if target_agent is not None:
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during apply_profile failed")
        if target_session_id is None and _draft_agent is target_agent:
            _draft_agent = None
        if runtime is not None:
            runtime.agent = None

    if target_session_id is None:
        _set_active_profile_id(effective_profile_id)
        if is_current_reference:
            _write_current_profile(current_profile)
        else:
            current_profile = _copy_profile_to_current(effective_profile_id)
    else:
        if not is_current_reference:
            _set_active_profile_id(effective_profile_id)
            current_profile = _normalise_profile_bundle(
                effective_profile_id,
                _copy_profile_to_current(effective_profile_id),
            )
        _write_session_profile_snapshot(target_session_id, effective_profile_id, current_profile)
        _set_session_call_mode(
            target_session_id,
            _normalise_call_mode(current_profile.get("call_mode")) or "call",
        )

    if had_agent:
        cfgs = current_profile.get("scaffold_configs") or {}
        instructions = _compose_agent_instructions(current_profile)
        agent_settings = profile_agent_settings(current_profile)

        scaffold_instances = _instantiate_scaffolds(
            current_profile.get("scaffolds") or [], configs=cfgs, session_id=target_session_id,
        )
        rebuilt_agent = LensAgent(
            provider=current_profile["provider"],
            scaffolds=scaffold_instances,
            instructions=instructions,
            session_id=target_session_id,
            session_storage_root=SESSIONS_ROOT,
            auxiliaries=_profile_auxiliaries(current_profile),
        )
        _seed_default_cwd(rebuilt_agent)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings from profile %s", body.profile_id)
        _mark_agent_profile_mount(rebuilt_agent, effective_profile_id, current_profile)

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
                runtime.profile_id = effective_profile_id
                runtime.hydration_state = "ready"
            _cache_touch(target_session_id, rebuilt_agent)
        if target_session_id is None:
            _draft_agent = rebuilt_agent

    logger.info(
        "[profile] applied %s (scope=%s rebuilt=%s)",
        effective_profile_id,
        f"session:{target_session_id}" if target_session_id else "new-chat-default",
        had_agent,
    )
    _profile_trace(
        "bridge.apply_profile.done",
        effective_profile_id=effective_profile_id,
        target_session_id=target_session_id,
        scope=f"session:{target_session_id}" if target_session_id else "new-chat-default",
        rebuilt=had_agent,
        **_profile_trace_summary(current_profile),
    )
    _emit_change(app_handle, "profiles_changed", {"id": effective_profile_id})
    _emit_change(app_handle, "scaffold_configs_changed", {"profile_id": effective_profile_id})
    _emit_change(app_handle, "instructions_changed", {"profile_id": effective_profile_id})
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": effective_profile_id})

    result_agent = runtime.agent if runtime is not None else (
        _draft_agent if target_session_id is None else None
    )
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
    agent_settings = profile_agent_settings(profile_data)
    agent_settings.update(updates)
    profile_data["agent_settings"] = agent_settings
    profile_data["updated_at"] = int(time.time() * 1000)
    if _current_session_id is not None:
        _write_session_profile_snapshot(_current_session_id, profile_id, profile_data)
    else:
        _write_current_profile(profile_data)
    return _active_profile_result(profile_id, profile_data)


def _persist_overseer_settings_for_profile(
    updates: dict[str, Any],
    target_profile_id: str | None,
) -> ActiveProfileResult:
    """Persist Overseer selection to a specific agent profile when supplied.

    The profile editor can inspect a saved agent profile without making it the
    live chat/session profile. In that case, "Use for current profile" should
    mutate that inspected profile, not whatever session happens to be active.
    """

    if not target_profile_id:
        return _persist_current_overseer_settings(updates)

    profile_data = _read_profile(target_profile_id)
    if profile_data is None:
        raise RuntimeError(f"profile not found: {target_profile_id}")

    profile_data = _normalise_profile_bundle(target_profile_id, dict(profile_data))
    agent_settings = profile_agent_settings(profile_data)
    agent_settings.update(updates)
    profile_data["agent_settings"] = agent_settings
    profile_data["updated_at"] = int(time.time() * 1000)
    _write_profile(target_profile_id, profile_data)

    if target_profile_id == _active_profile_id:
        _write_current_profile(profile_data)

    current_session_profile_id = _session_profile_id(_current_session_id)
    if _current_session_id is not None and current_session_profile_id == target_profile_id:
        _write_session_profile_snapshot(_current_session_id, target_profile_id, profile_data)

    return _active_profile_result(target_profile_id, profile_data)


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
    elif _current_session_id is None and _draft_agent is not None:
        target_agent = _draft_agent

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
    meta["wake_ingress_template"] = _overseer_wake_ingress_template(data)
    meta["first_wake_ingress_template"] = _overseer_first_wake_ingress_template(data)
    meta["recurring_wake_ingress_template"] = _overseer_recurring_wake_ingress_template(data)
    meta["introspection_request_template"] = _overseer_introspection_request_template(data)
    return OverseerProfileBundle.model_validate(meta)


async def get_overseer_template_variables(
    app_handle: AppHandle,
) -> OverseerTemplateVariablesResult:
    install_frontend_log_handler(app_handle)
    target_agent: LensAgent | None = None
    runtime = _runtime_for_optional(_current_session_id)
    if runtime is not None and runtime.agent is not None:
        target_agent = runtime.agent
    elif _current_session_id is None and _draft_agent is not None:
        target_agent = _draft_agent

    raw_variables: dict[str, Any] = {}
    if target_agent is not None:
        agent = getattr(target_agent, "_agent", None)
        state = getattr(agent, "state", None)
        values = getattr(state, "argument_values", {}) if state is not None else {}
        if isinstance(values, dict):
            raw_variables = dict(values.get("overseer_template_variables") or {})

    if not raw_variables:
        raw_variables = {
            "session_params": {
                "description": (
                    "Hierarchical read-only runtime parameters. Use dotted paths "
                    "such as {{session_params.agent.token_budget}}."
                ),
                "value": {
                    "agent": {
                        "id": "current worker id",
                        "agent_id": "current worker id",
                        "session_id": "current session id",
                        "provider": "same as profile",
                        "model": "same as profile",
                        "reasoning_effort": "auto",
                        "max_tool_executions": None,
                        "max_tool_hops": None,
                        "tool_retention": None,
                        "token_budget": None,
                    },
                    "overseer": {
                        "kind": "overseer",
                        "peer_id": "current overseer peer id",
                        "concurrency": "concurrent",
                        "context_mode": "summary",
                        "mode": "wake",
                    },
                    "wake": {
                        "trigger_kind": "set per wake",
                        "trigger_reason": "set per wake",
                        "root_id": "set per wake",
                        "branch_id": "set per wake",
                        "session_id": "set per wake",
                        "run_id": "set per wake",
                    },
                    "worker": {
                        "id": "current worker id",
                        "system_prompt": "resolved at wake time",
                        "scaffolds": "resolved at wake time",
                        "current_cycle_context": "resolved at wake time",
                        "message": "set per introspection call",
                    },
                },
            },
            "trigger_reason": {
                "description": "Why the auxiliary woke for this cycle.",
                "value": "set per wake",
            },
            "trigger_kind": {
                "description": "Machine-readable wake type, e.g. initial_tool_hop_evaluation or periodic_tool_hop_evaluation.",
                "value": "set per wake",
            },
            "worker_system_prompt": {
                "description": "The worker system prompt moved into ingress.",
                "value": "resolved at wake time",
            },
            "worker_scaffolds": {
                "description": "Current worker scaffolds moved into ingress.",
                "value": "resolved at wake time",
            },
            "current_cycle_context": {
                "description": "The current worker cycle PACT window.",
                "value": "resolved at wake time",
            },
            "worker_id": {
                "description": "The worker branch/runtime id used by introspection requests.",
                "value": "current worker id",
            },
            "message": {
                "description": "The worker-authored introspection request body.",
                "value": "set per introspection call",
            },
            "concurrency": {
                "description": "Whether the worker continues concurrently or waits for the auxiliary.",
                "value": "concurrent",
            },
        }

    variables: list[OverseerTemplateVariable] = []
    for key, raw in raw_variables.items():
        if isinstance(raw, dict):
            variables.append(
                OverseerTemplateVariable(
                    key=str(key),
                    description=str(raw.get("description") or ""),
                    value=raw.get("value"),
                    source=str(raw.get("source") or "agent.state"),
                    readonly=bool(raw.get("readonly", True)),
                )
            )
        else:
            variables.append(
                OverseerTemplateVariable(
                    key=str(key),
                    value=raw,
                    source="agent.state",
                    readonly=True,
                )
            )
    return OverseerTemplateVariablesResult(variables=variables)


async def save_overseer_profile_bundle(
    body: SaveOverseerProfileBundleArgs, app_handle: AppHandle
) -> OverseerProfileMeta:
    install_frontend_log_handler(app_handle)
    from egregore import profiles as eg_profiles

    now = int(time.time() * 1000)
    profile_id = body.profile_id or uuid.uuid4().hex
    logger.info(
        "[profiles] save_overseer_profile_bundle requested profile_id=%s generated=%s name=%s provider=%s",
        profile_id,
        body.profile_id is None,
        body.name,
        body.provider,
    )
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
        "runtime": "egregore.core.agent.auxiliary.overseer:Overseer",
        "provider_profile": provider_profile,
        "model": model,
        "reasoning_effort": body.reasoning_effort or "auto",
        "context_mode": body.context_mode or "summary",
        "overseer_mode": body.overseer_mode or "wake",
        "concurrency": body.concurrency or "concurrent",
        "scaffold_profile": body.private_scaffold_profile_id or "empty",
        "wake_policy": {
            "first_wake": awake,
            "cadence": cadence,
            "max_tool_failures": max_failures,
            "consecutive_tool_failures": consecutive_failures,
            "token_threshold": token_threshold,
        },
        "behavior_profile": {
            "wake_ingress_template": body.wake_ingress_template
            or (
                _overseer_wake_ingress_template(existing)
                if existing
                else DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE
            ),
            "first_wake_ingress_template": body.first_wake_ingress_template
            or (
                _overseer_first_wake_ingress_template(existing)
                if existing
                else DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE
            ),
            "recurring_wake_ingress_template": body.recurring_wake_ingress_template
            or (
                _overseer_recurring_wake_ingress_template(existing)
                if existing
                else DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE
            ),
            "introspection_request_template": body.introspection_request_template
            or (
                _overseer_introspection_request_template(existing)
                if existing
                else DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE
            ),
        },
        "prompt_path": prompt_path,
        "created_at": int(existing.get("created_at") or now) if existing else now,
        "updated_at": now,
    }
    saved = eg_profiles.auxiliary_profile.save(profile_data)
    logger.info(
        "[profiles] save_overseer_profile_bundle wrote profile_id=%s prompt_path=%s",
        profile_id,
        prompt_path,
    )
    _emit_change(app_handle, "overseer_profiles_changed", {"id": profile_id})
    return _overseer_profile_to_meta(_profile_record_dict(saved))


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
    target_profile_id = body.target_profile_id or None
    active = _persist_overseer_settings_for_profile(updates, target_profile_id)
    if not target_profile_id or _session_profile_id(_current_session_id) == target_profile_id:
        _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    _emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": active.profile_id == _active_profile_id})
    return active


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
        settings = profile_agent_settings(current)
        auxiliaries = settings.get("auxiliaries") if isinstance(settings, dict) else {}
        if isinstance(auxiliaries, dict) and auxiliaries.get(OVERSEER_AUXILIARY_KIND) == body.profile_id:
            updates = set_auxiliary_ref(settings, OVERSEER_AUXILIARY_KIND, None)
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
            concurrency=body.concurrency,
            first_wake=body.first_wake,
            cadence=body.cadence,
            max_tool_failures=body.max_tool_failures,
            consecutive_tool_failures=body.consecutive_tool_failures,
            overseer_awake=body.overseer_awake,
            overseer_cadence=body.overseer_cadence,
            overseer_token_threshold=body.overseer_token_threshold,
            system_message=body.system_message,
            wake_ingress_template=body.wake_ingress_template,
            first_wake_ingress_template=body.first_wake_ingress_template,
            recurring_wake_ingress_template=body.recurring_wake_ingress_template,
            introspection_request_template=body.introspection_request_template,
            prompt_path=body.prompt_path,
            private_scaffold_profile_id=body.private_scaffold_profile_id,
            profile_id=body.profile_id,
            target_profile_id=body.target_profile_id,
        ),
        app_handle,
    )
    updates = set_auxiliary_ref({}, OVERSEER_AUXILIARY_KIND, saved.id)
    target_profile_id = body.target_profile_id or None
    active = _persist_overseer_settings_for_profile(updates, target_profile_id)
    if not target_profile_id or _session_profile_id(_current_session_id) == target_profile_id:
        _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=_current_session_id)
    _emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    _emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": active.profile_id == _active_profile_id})
    return active


async def rename_profile(body: RenameProfileArgs, app_handle: AppHandle) -> ProfileMeta:
    """Update only the name field on a profile. Cheap; no rebuild.
    Builtin profiles (e.g. default) are renameable but stay builtin."""
    _profile_trace("bridge.rename_profile.begin", profile_id=body.profile_id, name=body.name)
    profile = _read_profile(body.profile_id)
    if profile is None:
        raise RuntimeError(f"profile not found: {body.profile_id}")
    profile = _normalise_profile_bundle(body.profile_id, profile)
    profile["name"] = body.name
    profile["updated_at"] = int(time.time() * 1000)
    _write_profile(body.profile_id, profile)
    _emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
    _profile_trace("bridge.rename_profile.done", profile_id=body.profile_id, **_profile_trace_summary(profile))
    return _profile_to_meta(profile)


async def delete_profile(body: DeleteProfileArgs, app_handle: AppHandle) -> bool:
    """Remove a profile directory. Irreversible — UI should confirm.
    Refuses to delete the builtin default profile."""
    _profile_trace("bridge.delete_profile.begin", profile_id=body.profile_id, active_profile_id=_active_profile_id)
    profile = _read_profile(body.profile_id)
    if profile is None:
        return False
    if profile.get("builtin"):
        raise RuntimeError(f"cannot delete builtin profile: {body.profile_id}")
    try:
        deleted = _delete_profile_dir(body.profile_id)
        _profile_trace("bridge.delete_profile.deleted", profile_id=body.profile_id, deleted=deleted)
        if deleted:
            # Drop any cached agents that were built under this profile.
            # Without this, sessions stamped with a now-deleted profile
            # would continue to serve their stale agents on cache HIT.
            _cache_evict_by_profile(body.profile_id)
            _emit_change(app_handle, "profiles_changed", {"id": body.profile_id, "deleted": True})
            # If we just deleted the active profile, fall back to default.
            if body.profile_id == _active_profile_id:
                _set_active_profile_id(DEFAULT_PROFILE_ID)
            _profile_trace("bridge.delete_profile.done", profile_id=body.profile_id, active_profile_id=_active_profile_id)
        return deleted
    except Exception:
        logger.exception("Failed to delete profile %s", body.profile_id)
        return False


async def get_active_profile(app_handle: AppHandle) -> ActiveProfileResult:
    session_bundle = _session_profile_bundle(_current_session_id)
    if session_bundle is not None:
        profile_id, data = session_bundle
        _profile_trace("bridge.get_active_profile.session", current_session_id=_current_session_id, profile_id=profile_id, **_profile_trace_summary(data))
    else:
        profile_id, data = _new_chat_profile_bundle()
        _profile_trace("bridge.get_active_profile.new_chat", current_session_id=_current_session_id, profile_id=profile_id, **_profile_trace_summary(data))
    return _active_profile_result(profile_id, data)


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
