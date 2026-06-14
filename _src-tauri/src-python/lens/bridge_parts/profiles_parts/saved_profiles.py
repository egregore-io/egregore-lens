from lens import appspace
from lens.session_manager import session_manager
from lens.bridge_parts.session_runner_parts.agent_mount import _agent_matches_profile_mount, _mark_agent_profile_mount, _seed_default_cwd
from lens.bridge_parts.scaffolds import _instantiate_scaffolds, _public_registry_scaffold_ids, list_scaffolds
from lens.bridge_events import emit_change
from lens.log_bridge import install_frontend_log_handler
from lens.bridge_parts.agents import list_agents
from lens.schemas import (
    ActiveProfileResult,
    GetProfileArgs,
    OverseerProfileMeta,
    ProfileBundle,
    ProfileListResult,
    ProfileManagerSnapshotResult,
    ProfileMeta,
    ProviderGroup,
    ProviderModel,
    SaveProfileArgs,
    SaveProfileBundleArgs,
    ScaffoldProfileBundle,
)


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
    """Seed `overseer-default` in the egregore auxiliary store when absent.

    Egregore only ships a `monitor-default` builtin, so on a fresh data dir a
    bare `.get` here raised FileNotFoundError at module load and took the
    whole bridge down with it.
    """
    from egregore import profiles

    try:
        profiles.auxiliary_profile.get(DEFAULT_OVERSEER_PROFILE_ID)
        return
    except FileNotFoundError:
        pass
    except Exception:
        logger.exception("[profile] could not read default overseer profile")
        return
    try:
        profiles.auxiliary_profile.save(
            {
                "id": DEFAULT_OVERSEER_PROFILE_ID,
                "kind": "auxiliary_profile",
                "display_name": "Overseer",
                "auxiliary_kind": OVERSEER_AUXILIARY_KIND,
                "runtime": None,
                "provider_profile": None,
                "model": None,
                "reasoning_effort": None,
                "scaffold_profile": "empty",
                "monitor_mode": "wake",
                "concurrency": "concurrent",
                "wake_policy": {
                    "first_wake": 2,
                    "cadence": 5,
                    "max_tool_failures": 2,
                    "consecutive_tool_failures": 2,
                },
            }
        )
        logger.info("[profile] seeded default overseer auxiliary profile")
    except Exception:
        logger.exception("[profile] failed to seed default overseer profile")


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


def _load_active_profile_id() -> str:
    state = _read_state()
    pid = state.get("active_profile_id")
    if isinstance(pid, str) and not pid.startswith("current:") and _profile_dir(pid).exists():
        return pid
    return DEFAULT_PROFILE_ID


def _set_active_profile_id(profile_id: str) -> None:
    original_profile_id = profile_id
    if profile_id.startswith("current:"):
        resolved = _real_profile_id_for_current_reference(profile_id)
        profile_id = resolved or DEFAULT_PROFILE_ID
    _profile_trace(
        "bridge.set_active_profile_id.begin",
        requested_profile_id=original_profile_id,
        resolved_profile_id=profile_id,
        previous_profile_id=session_manager().active_profile_id,
    )
    session_manager().active_profile_id = profile_id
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
    _, data = _profile_bundle_for_execution(session_manager().current_session_id)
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
    profile_id, data = _profile_bundle_for_execution(session_manager().current_session_id)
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
    if session_manager().current_session_id is not None:
        _write_session_profile_snapshot(session_manager().current_session_id, profile_id, data)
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
    if not appspace.SESSIONS_ROOT.exists():
        return
    candidates: list[tuple[int, dict[str, Any], str | None]] = []
    for session_dir in appspace.SESSIONS_ROOT.iterdir():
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
session_manager().active_profile_id = _load_active_profile_id()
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
        current_session_id=session_manager().current_session_id,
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

    _source_profile_id, current_profile = _profile_bundle_for_execution(session_manager().current_session_id)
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
    emit_change(app_handle, "profiles_changed", {"id": profile_id})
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
    target_session_id = body.session_id if explicit_session else session_manager().current_session_id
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
    emit_change(app_handle, "profiles_changed", {"id": profile_id})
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
    explicit_session = _body_has_field(body, "session_id")
    target_session_id = (
        body.session_id
        if explicit_session
        else session_manager().current_session_id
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
        current_session_id=session_manager().current_session_id,
        scaffold_count=len(body.scaffolds or []),
        config_keys=sorted((body.scaffold_configs or {}).keys()),
        call_mode=body.call_mode,
    )
    runtime = _runtime_for_optional(target_session_id)
    target_agent = runtime.agent if runtime is not None else (
        session_manager().draft_agent if target_session_id is None else None
    )
    session_profile = _session_profile_bundle(target_session_id)
    if session_profile is not None:
        target_profile_id, existing = session_profile
        _profile_trace("bridge.save_current_profile_bundle.session_profile", target_session_id=target_session_id, target_profile_id=target_profile_id, **_profile_trace_summary(existing))
    else:
        target_profile_id = session_manager().active_profile_id
        existing = _read_current_profile() or _read_profile(session_manager().active_profile_id) or {}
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
            if session_manager().draft_agent is target_agent:
                session_manager().draft_agent = None
            logger.info(
                "[profile] saved current copy without minting session (source=%s, provider=%s)",
                target_profile_id, body.provider,
            )
            _cache_evict_by_profile(target_profile_id, except_session=None)
            emit_change(app_handle, "profiles_changed", {"id": target_profile_id, "current": True})
            emit_change(app_handle, "scaffold_configs_changed", {"profile_id": target_profile_id})
            emit_change(app_handle, "instructions_changed", {"profile_id": target_profile_id})
            emit_change(app_handle, "agent_settings_changed", {"profile_id": target_profile_id})
            _profile_trace("bridge.save_current_profile_bundle.done_unbound_rebuild", target_profile_id=target_profile_id)
            return _active_profile_result(target_profile_id, current)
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
            session_storage_root=appspace.SESSIONS_ROOT,
            auxiliaries=_profile_auxiliaries(current),
        )
        _seed_default_cwd(rebuilt_agent)
        if agent_settings:
            try:
                rebuilt_agent.update_settings(agent_settings)
            except Exception:
                logger.exception("Failed to apply agent_settings after current profile rebuild")
        # No history replay on egregore-v2: the rebuilt agent rebinds the same
        # session.pact via session_id/session_storage_root, which IS the history.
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
    emit_change(app_handle, "profiles_changed", {"id": target_profile_id, "current": True})
    emit_change(app_handle, "scaffold_configs_changed", {"profile_id": target_profile_id})
    emit_change(app_handle, "instructions_changed", {"profile_id": target_profile_id})
    emit_change(app_handle, "agent_settings_changed", {"profile_id": target_profile_id})
    _profile_trace("bridge.save_current_profile_bundle.done", target_profile_id=target_profile_id, target_session_id=target_session_id)
    return _active_profile_result(target_profile_id, current)


async def get_profile(body: GetProfileArgs, app_handle: AppHandle) -> ProfileBundle:
    """Return a profile's full bundle, used by the editor modal to
    pre-fill its form when opening an existing profile."""
    profile_id = str(body.profile_id or "").strip()
    _profile_trace("bridge.get_profile.begin", requested_profile_id=body.profile_id, profile_id=profile_id, current_session_id=session_manager().current_session_id)
    if profile_id.startswith("current:"):
        source_profile_id, data = _profile_bundle_for_execution(session_manager().current_session_id)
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


