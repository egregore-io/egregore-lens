from lens import appspace
from lens.session_manager import session_manager
from lens.bridge_parts.session_runner_parts.agent_mount import _mark_agent_profile_mount, _seed_default_cwd
from lens.bridge_parts.scaffolds import _instantiate_scaffolds
from lens.bridge_events import emit_change
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    ActiveProfileResult,
    ApplyOverseerProfileArgs,
    ApplyProfileArgs,
    DeleteProfileArgs,
    GetOverseerProfileArgs,
    InitResult,
    OverseerProfileBundle,
    OverseerProfileListResult,
    OverseerProfileMeta,
    OverseerTemplateVariable,
    OverseerTemplateVariablesResult,
    ProfileMeta,
    RenameProfileArgs,
    SaveOverseerProfileBundleArgs,
)


async def apply_profile(body: ApplyProfileArgs, app_handle: AppHandle) -> InitResult:
    """Load a saved profile into the current scope.

    Applying a saved preset updates the visible session when one is selected
    and also makes that preset the new-chat default. Saved presets remain
    immutable unless edited through the explicit profile editor.
    """
    install_frontend_log_handler(app_handle)


    # The frontend can switch visible sessions faster than the
    # current-session selection updates. Profile application must target the
    # visible session that initiated it, not whichever runtime the backend last
    # bound. Passing `session_id=None` explicitly means "new-chat default".
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = body.session_id if explicit_session else session_manager().current_session_id
    _profile_trace(
        "bridge.apply_profile.begin",
        requested_profile_id=body.profile_id,
        explicit_session=explicit_session,
        target_session_id=target_session_id,
        current_session_id=session_manager().current_session_id,
    )
    if body.session_id and body.session_id != session_manager().current_session_id:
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
        session_manager().draft_agent if target_session_id is None else None
    )
    had_agent = target_agent is not None
    _profile_trace("bridge.apply_profile.target", effective_profile_id=effective_profile_id, target_session_id=target_session_id, had_agent=had_agent)

    if target_agent is not None:
        try:
            await target_agent.shutdown()
        except Exception:
            logger.exception("shutdown during apply_profile failed")
        if target_session_id is None and session_manager().draft_agent is target_agent:
            session_manager().draft_agent = None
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
            session_storage_root=appspace.SESSIONS_ROOT,
            auxiliaries=_profile_auxiliaries(current_profile),
        )
        _seed_default_cwd(rebuilt_agent)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings from profile %s", body.profile_id)
        _mark_agent_profile_mount(rebuilt_agent, effective_profile_id, current_profile)

        # The chat doesn't reset on apply: the rebuilt agent rebinds the same
        # session.pact via session_id/session_storage_root (egregore-v2 has no
        # history replay step — the pact IS the history).
        if target_session_id is not None:
            if runtime is not None:
                runtime.agent = rebuilt_agent
                runtime.profile_id = effective_profile_id
                runtime.hydration_state = "ready"
            _cache_touch(target_session_id, rebuilt_agent)
        if target_session_id is None:
            session_manager().draft_agent = rebuilt_agent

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
    emit_change(app_handle, "profiles_changed", {"id": effective_profile_id})
    emit_change(app_handle, "scaffold_configs_changed", {"profile_id": effective_profile_id})
    emit_change(app_handle, "instructions_changed", {"profile_id": effective_profile_id})
    emit_change(app_handle, "agent_settings_changed", {"profile_id": effective_profile_id})

    result_agent = runtime.agent if runtime is not None else (
        session_manager().draft_agent if target_session_id is None else None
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
    profile_id, profile_data = _profile_bundle_for_execution(session_manager().current_session_id)
    if profile_data is None:
        raise RuntimeError("no current profile available")

    profile_data = dict(profile_data)
    agent_settings = profile_agent_settings(profile_data)
    agent_settings.update(updates)
    profile_data["agent_settings"] = agent_settings
    profile_data["updated_at"] = int(time.time() * 1000)
    if session_manager().current_session_id is not None:
        _write_session_profile_snapshot(session_manager().current_session_id, profile_id, profile_data)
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

    if target_profile_id == session_manager().active_profile_id:
        _write_current_profile(profile_data)

    current_session_profile_id = _session_profile_id(session_manager().current_session_id)
    if session_manager().current_session_id is not None and current_session_profile_id == target_profile_id:
        _write_session_profile_snapshot(session_manager().current_session_id, target_profile_id, profile_data)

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
    runtime = _runtime_for_optional(session_manager().current_session_id)
    if runtime is not None and runtime.agent is not None:
        target_agent = runtime.agent
    elif session_manager().current_session_id is None and session_manager().draft_agent is not None:
        target_agent = session_manager().draft_agent

    if target_agent is None:
        logger.info(
            "[overseer] profile persisted; no live agent to hot-apply "
            "(session=%s, keys=%s)",
            session_manager().current_session_id,
            sorted(runtime_updates),
        )
        return

    try:
        target_agent.update_settings(runtime_updates)
        logger.info(
            "[overseer] hot-applied profile settings (session=%s, agent=%s, keys=%s)",
            session_manager().current_session_id,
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
    runtime = _runtime_for_optional(session_manager().current_session_id)
    if runtime is not None and runtime.agent is not None:
        target_agent = runtime.agent
    elif session_manager().current_session_id is None and session_manager().draft_agent is not None:
        target_agent = session_manager().draft_agent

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
    emit_change(app_handle, "overseer_profiles_changed", {"id": profile_id})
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
    if not target_profile_id or _session_profile_id(session_manager().current_session_id) == target_profile_id:
        _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=session_manager().current_session_id)
    emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": active.profile_id == session_manager().active_profile_id})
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
        current_id, current = _profile_bundle_for_execution(session_manager().current_session_id)
        settings = profile_agent_settings(current)
        auxiliaries = settings.get("auxiliaries") if isinstance(settings, dict) else {}
        if isinstance(auxiliaries, dict) and auxiliaries.get(OVERSEER_AUXILIARY_KIND) == body.profile_id:
            updates = set_auxiliary_ref(settings, OVERSEER_AUXILIARY_KIND, None)
            active = _persist_current_overseer_settings(updates)
            _hot_apply_overseer_settings(updates)
            _cache_evict_by_profile(active.profile_id, except_session=session_manager().current_session_id)
            emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
            emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": True})
        emit_change(app_handle, "overseer_profiles_changed", {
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
    if not target_profile_id or _session_profile_id(session_manager().current_session_id) == target_profile_id:
        _hot_apply_overseer_settings(updates)
    _cache_evict_by_profile(active.profile_id, except_session=session_manager().current_session_id)
    emit_change(app_handle, "agent_settings_changed", {"profile_id": active.profile_id})
    emit_change(app_handle, "profiles_changed", {"id": active.profile_id, "current": active.profile_id == session_manager().active_profile_id})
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
    emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
    _profile_trace("bridge.rename_profile.done", profile_id=body.profile_id, **_profile_trace_summary(profile))
    return _profile_to_meta(profile)


async def delete_profile(body: DeleteProfileArgs, app_handle: AppHandle) -> bool:
    """Remove a profile directory. Irreversible — UI should confirm.
    Refuses to delete the builtin default profile."""
    _profile_trace("bridge.delete_profile.begin", profile_id=body.profile_id, active_profile_id=session_manager().active_profile_id)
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
            emit_change(app_handle, "profiles_changed", {"id": body.profile_id, "deleted": True})
            # If we just deleted the active profile, fall back to default.
            if body.profile_id == session_manager().active_profile_id:
                _set_active_profile_id(DEFAULT_PROFILE_ID)
            _profile_trace("bridge.delete_profile.done", profile_id=body.profile_id, active_profile_id=session_manager().active_profile_id)
        return deleted
    except Exception:
        logger.exception("Failed to delete profile %s", body.profile_id)
        return False


async def get_active_profile(app_handle: AppHandle) -> ActiveProfileResult:
    session_bundle = _session_profile_bundle(session_manager().current_session_id)
    if session_bundle is not None:
        profile_id, data = session_bundle
        _profile_trace("bridge.get_active_profile.session", current_session_id=session_manager().current_session_id, profile_id=profile_id, **_profile_trace_summary(data))
    else:
        profile_id, data = _new_chat_profile_bundle()
        _profile_trace("bridge.get_active_profile.new_chat", current_session_id=session_manager().current_session_id, profile_id=profile_id, **_profile_trace_summary(data))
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
