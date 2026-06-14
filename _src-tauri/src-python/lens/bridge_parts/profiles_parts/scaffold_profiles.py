from lens import appspace, runtime_registry
from lens.session_manager import session_manager
from lens.bridge_parts.session_runner_parts.agent_mount import _mark_agent_profile_mount, _seed_default_cwd
from lens.bridge_parts.scaffolds import _SCAFFOLD_REGISTRY, _instantiate_scaffolds, _scaffold_class, _scaffold_schema
from lens.bridge_events import emit_change
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    ActiveProfileResult,
    ActiveScaffoldProfileResult,
    AgentSettingsResult,
    ApplyScaffoldProfileArgs,
    DeleteProfileArgs,
    DeleteSessionArgs,
    GetScaffoldProfileArgs,
    InitResult,
    InstructionsResult,
    ProfileBundle,
    ProfileMeta,
    SaveScaffoldProfileBundleArgs,
    ScaffoldConfigsResult,
    ScaffoldProfileBundle,
    ScaffoldProfileListResult,
    ScaffoldProfileMeta,
    ScaffoldSchema,
    ScaffoldSchemasResult,
    SendArgs,
    UpdateAgentSettingsArgs,
    UpdateInstructionsArgs,
    UpdateScaffoldConfigsArgs,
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
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id)
    if not meta:
        return None
    cm = meta.get("call_mode")
    return _normalise_call_mode(cm)


def _normalise_call_mode(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    match value.strip().lower():
        case "call" | "acall":
            return "call"
        # "events" is the consumption surface, not a mode — astream IS the
        # events surface with live chunks (streamchunk-cutover directive).
        case "stream" | "astream" | "events":
            return "stream"
        case _:
            return None


def _stamp_session_profile(session_id: str, profile_id: str) -> None:
    """Record the profile attached to one session.

    ``session_manager().active_profile_id`` is only the new-chat default. Existing sessions are
    profile-scoped: they carry their own profile id/snapshot and must not be
    restamped from whatever profile the user selected in another session while
    this one was running in the background.
    """
    session_dir = appspace.SESSIONS_ROOT / session_id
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
    session_dir = appspace.SESSIONS_ROOT / session_id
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
            appspace.SESSIONS_ROOT,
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
    runtime = runtime_registry._runtime_registry.get(session_id)
    if runtime is not None:
        runtime.profile_id = profile_id
        _profile_trace("bridge.write_session_profile_snapshot.runtime_bound", session_id=session_id, profile_id=profile_id)


def _profile_snapshot_for_session_stamp(session_id: str, profile_id: str) -> dict[str, Any] | None:
    session_dir = appspace.SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    existing = meta.get("profile_snapshot")
    if (
        isinstance(existing, dict)
        and (existing.get("source_profile_id") == profile_id or existing.get("id") == profile_id)
    ):
        snapshot = dict(existing)
    elif profile_id == session_manager().active_profile_id:
        snapshot = _read_current_profile() or _read_profile(profile_id)
    else:
        snapshot = _read_profile(profile_id)
    if snapshot is None:
        return None
    return _normalise_profile_bundle(profile_id, snapshot)


def _session_profile_id(session_id: str | None) -> str | None:
    if not session_id:
        return None
    runtime = runtime_registry._runtime_registry.get(session_id)
    if runtime is not None and runtime.profile_id:
        return runtime.profile_id
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id) or {}
    profile_id = meta.get("profile_id")
    return profile_id if isinstance(profile_id, str) and profile_id else None


def _session_profile_bundle(session_id: str | None) -> tuple[str, dict[str, Any]] | None:
    if not session_id:
        return None
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id) or {}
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
    if data is None or data.get("source_profile_id") != session_manager().active_profile_id:
        _ensure_current_profile()
        data = _read_current_profile()
    if isinstance(data, dict) and data.get("source_profile_id") != session_manager().active_profile_id:
        data = _copy_profile_to_current(session_manager().active_profile_id)
    elif (
        isinstance(data, dict)
        and data.get("source_profile_id") == session_manager().active_profile_id
        and DEFAULT_PROFILE_MANAGER.current_profile_stale_for_source(
            session_manager().active_profile_id,
            data,
        )
    ):
        logger.info(
            "[profiles] refreshing stale current profile source=%s",
            session_manager().active_profile_id,
        )
        data = _copy_profile_to_current(session_manager().active_profile_id)
    if data is None:
        fallback = _read_profile(DEFAULT_PROFILE_ID)
        if fallback is None:
            raise RuntimeError("no current profile and default profile missing")
        data = fallback
    return session_manager().active_profile_id, _normalise_profile_bundle(session_manager().active_profile_id, data)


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
    session_dir = appspace.SESSIONS_ROOT / session_id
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
    _, data = _profile_bundle_for_execution(session_manager().current_session_id)
    return ScaffoldConfigsResult(configs=data.get("scaffold_configs") or {})


def _current_profile_target_agent() -> LensAgent | None:
    """Return the live agent for the selected session, or the draft agent.

    `session_manager().current_session_id` is only selection state. If it points at a saved
    session, the runtime registry owns that agent. `session_manager().draft_agent` is only valid when
    there is no selected session yet.
    """

    runtime = _runtime_for_optional(session_manager().current_session_id)
    if runtime is not None:
        return runtime.agent
    if session_manager().current_session_id is None:
        return session_manager().draft_agent
    return None


async def _apply_current_scaffold_profile(
    bundle: ScaffoldProfileBundle, app_handle: AppHandle
) -> InitResult:

    _write_current_scaffold_profile(bundle)
    profile_id, current_profile = _profile_bundle_for_execution(session_manager().current_session_id)
    current_profile = dict(current_profile)
    current_profile["scaffold_profile_id"] = bundle.id
    current_profile["scaffolds"] = list(bundle.scaffolds or [])
    current_profile["scaffold_configs"] = bundle.scaffold_configs or {}
    current_profile["scaffold_instruction_profile_name"] = bundle.instruction_profile_name
    current_profile["scaffold_instructions"] = bundle.instructions or ""
    current_profile["scaffold_profile_updated_at"] = int(time.time() * 1000)
    current_profile["updated_at"] = int(time.time() * 1000)
    if session_manager().current_session_id is not None:
        _write_session_profile_snapshot(session_manager().current_session_id, profile_id, current_profile)
    else:
        _write_current_profile(current_profile)
    _cache_evict_by_profile(profile_id, except_session=session_manager().current_session_id)
    emit_change(app_handle, "scaffold_profiles_changed", {"id": bundle.id, "current": True})
    emit_change(app_handle, "profiles_changed", {"id": profile_id, "current": True})
    emit_change(app_handle, "scaffold_configs_changed", {"profile_id": profile_id})
    emit_change(app_handle, "instructions_changed", {"profile_id": profile_id})

    target_agent = _current_profile_target_agent()
    if target_agent is None:
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if session_manager().current_session_id is None:
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during scaffold profile apply(unbound) failed")
        if session_manager().draft_agent is target_agent:
            session_manager().draft_agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = target_agent.provider
    instructions = _compose_agent_instructions(current_profile)
    agent_settings = profile_agent_settings(current_profile)

    try:
        await target_agent.shutdown()
    except Exception:
        logger.exception("shutdown during scaffold profile apply failed")

    scaffold_instances = _instantiate_scaffolds(
        bundle.scaffolds, configs=bundle.scaffold_configs, session_id=session_manager().current_session_id,
    )
    rebuilt_agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        session_id=session_manager().current_session_id,
        session_storage_root=appspace.SESSIONS_ROOT,
        auxiliaries=_profile_auxiliaries(current_profile),
    )
    _seed_default_cwd(rebuilt_agent)
    if agent_settings:
        try:
            rebuilt_agent.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to re-apply agent_settings after scaffold profile apply")
    # No history replay on egregore-v2: the rebuilt agent rebinds the same
    # session.pact via session_id/session_storage_root, which IS the history.
    _mark_agent_profile_mount(rebuilt_agent, profile_id, current_profile)
    runtime = _runtime_for_optional(session_manager().current_session_id)
    if runtime is not None:
        runtime.agent = rebuilt_agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
    _cache_touch(session_manager().current_session_id, rebuilt_agent)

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
        session_id=session_manager().current_session_id,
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
    emit_change(app_handle, "scaffold_profiles_changed", {"id": profile_id})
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
        emit_change(app_handle, "scaffold_profiles_changed", {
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

    # Persist into the selected session profile, or into the new-chat default
    # when no session is selected.
    profile_id, profile_data = _profile_bundle_for_execution(session_manager().current_session_id)
    if profile_data is not None:
        profile_data = dict(profile_data)
        profile_data["scaffold_configs"] = body.configs
        profile_data["scaffold_profile_updated_at"] = int(time.time() * 1000)
        profile_data["updated_at"] = int(time.time() * 1000)
        profile_data["id"] = profile_id
        profile_data["source_profile_id"] = profile_id
        if session_manager().current_session_id is not None:
            _write_session_profile_snapshot(session_manager().current_session_id, profile_id, profile_data)
        else:
            _write_current_profile(profile_data)

    # Invalidate cached agents from OTHER sessions stamped with this
    # profile — their scaffold configs are now stale.
    _cache_evict_by_profile(profile_id, except_session=session_manager().current_session_id)
    emit_change(app_handle, "scaffold_configs_changed", {"profile_id": profile_id})

    target_agent = _current_profile_target_agent()
    if target_agent is None:
        # No live agent — just persisted to disk. Return an empty
        # InitResult so the frontend doesn't choke on the response shape.
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    if session_manager().current_session_id is None:
        # Profile/settings edits should never mint a chat session. If a
        # scratch agent was booted without a bound session, drop it and let the
        # next send lazy-mount from the updated profile.
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during update_scaffold_configs(unbound) failed")
        if session_manager().draft_agent is target_agent:
            session_manager().draft_agent = None
        return InitResult(agent_id="", provider="", scaffolds=[], snapshot={})

    provider = target_agent.provider
    scaffold_ids = list(target_agent.scaffold_types)

    _hydration_cache.pop(session_manager().current_session_id, None)

    try:
        await target_agent.shutdown()
    except Exception:
        logger.exception("shutdown during update_scaffold_configs failed")

    scaffold_instances = _instantiate_scaffolds(
        scaffold_ids, configs=body.configs, session_id=session_manager().current_session_id,
    )
    rebuilt_agent = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=_compose_agent_instructions(profile_data),
        session_id=session_manager().current_session_id,
        session_storage_root=appspace.SESSIONS_ROOT,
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

    # No history replay on egregore-v2: the rebuilt agent rebinds the same
    # session.pact via session_id/session_storage_root, which IS the history.
    _mark_agent_profile_mount(rebuilt_agent, profile_id, profile_data)
    runtime = _runtime_for_optional(session_manager().current_session_id)
    if runtime is not None:
        runtime.agent = rebuilt_agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
    _cache_touch(session_manager().current_session_id, rebuilt_agent)

    return InitResult(
        agent_id=rebuilt_agent.agent_id,
        provider=rebuilt_agent.provider,
        scaffolds=rebuilt_agent.scaffold_types,
        snapshot=rebuilt_agent.snapshot(),
    )


# Instructions live in the current profile overlay or the selected session snapshot.

async def get_instructions(app_handle: AppHandle) -> InstructionsResult:
    """Read the current profile's system instructions."""
    if session_manager().current_session_id is not None:
        profile_id, profile_data = _profile_bundle_for_execution(session_manager().current_session_id)
        path = appspace.SESSIONS_ROOT / session_manager().current_session_id / "meta.json"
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
    profile_id, profile_data = _profile_bundle_for_execution(session_manager().current_session_id)
    profile_data = dict(profile_data)
    profile_data["instructions"] = body.content
    profile_data["updated_at"] = int(time.time() * 1000)
    if session_manager().current_session_id is not None:
        path = appspace.SESSIONS_ROOT / session_manager().current_session_id / "meta.json"
        _write_session_profile_snapshot(session_manager().current_session_id, profile_id, profile_data)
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
    _cache_evict_by_profile(profile_id, except_session=session_manager().current_session_id)

    emit_change(app_handle, "instructions_changed", {"profile_id": profile_id})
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
    profile_id, profile_data = _profile_bundle_for_execution(session_manager().current_session_id)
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
            if session_manager().current_session_id is not None:
                _write_session_profile_snapshot(session_manager().current_session_id, profile_id, profile_data)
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
    _cache_evict_by_profile(profile_id, except_session=session_manager().current_session_id)
    emit_change(app_handle, "agent_settings_changed", {"profile_id": profile_id})
    return AgentSettingsResult(
        settings=settings,
        mutable_fields=list(LensAgent.SETTINGS_FIELDS),
    )


async def delete_session(body: DeleteSessionArgs, app_handle: AppHandle) -> bool:
    """Drop a session folder + its referenced history file. Irreversible —
    UI should confirm before invoking."""
    import shutil
    session_dir = appspace.SESSIONS_ROOT / body.session_id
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
    runtime = runtime_registry._runtime_registry.pop(body.session_id, None)

    deleted_current = session_manager().current_session_id == body.session_id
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
    emit_change(app_handle, "sessions_changed", {
        "id": body.session_id, "deleted": True, "was_current": deleted_current,
    })
    emit_change(app_handle, "projects_changed", {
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
    source_profile_id = str(payload.get("source_profile_id") or session_manager().active_profile_id)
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
    if isinstance(current, dict) and current.get("source_profile_id") == session_manager().active_profile_id:
        _profile_trace("bridge.ensure_current_profile.present", active_profile_id=session_manager().active_profile_id, **_profile_trace_summary(current))
        return
    _profile_trace("bridge.ensure_current_profile.rebuild", active_profile_id=session_manager().active_profile_id, had_current=isinstance(current, dict))
    try:
        _copy_profile_to_current(session_manager().active_profile_id)
    except Exception:
        logger.exception("Failed to initialize current profile from %s", session_manager().active_profile_id)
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


