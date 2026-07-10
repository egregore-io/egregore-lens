"""Build / ensure the live LensAgent for a session from its active profile.

ONE home for the build-from-active-profile logic, shared by ``send_message``,
``init_agent``, and the live-settings commands. egregore owns the agent's config
as session state, so a built agent's provider/model/instructions persist and
restore on reopen — there is no lens-side overlay.
"""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


def _declared_auxiliaries(source: dict[str, Any]) -> dict[str, Any]:
    """The profile/meta's auxiliaries declaration (``agent_settings.auxiliaries``).

    Must reach ``build_agent`` AT CONSTRUCTION — auxiliaries mount from the
    agent's declared list; pushing them into runtime settings after build
    (``_apply_agent_settings``) updates a dict nobody re-reads.
    """
    settings = source.get("agent_settings") if isinstance(source, dict) else None
    aux = settings.get("auxiliaries") if isinstance(settings, dict) else None
    return dict(aux) if isinstance(aux, dict) else {}


def _resume_auxiliaries(meta: dict[str, Any]) -> dict[str, Any]:
    """Meta-authoritative auxiliaries with an active-profile fallback.

    Draft/new-chat sessions persist meta WITHOUT a profile_id and with empty
    ``agent_settings``, so a resume from such a meta would silently drop the
    profile's declared auxiliaries (the pager). When the meta declares none,
    fall back to the active profile's declaration.
    """
    declared = _declared_auxiliaries(meta)
    if declared:
        return declared
    try:
        from lens.domains.profiles.store import ProfileStore

        store = ProfileStore()
        active_id = _active_profile_id(store)
        if active_id:
            return _declared_auxiliaries(_normalised_profile(active_id, store))
    except Exception:
        pass
    return {}


def _apply_agent_settings(agent: "LensAgent", source: dict[str, Any]) -> None:
    """Push a profile/meta's ``agent_settings`` into a freshly built agent.

    ``build_agent`` constructs from provider/scaffolds/instructions only — the
    tunable settings (``max_tool_hops``, ``max_tool_executions``, reasoning, …)
    live in ``agent_settings`` and are otherwise silently dropped at build.
    SETTINGS_FIELDS-gated by ``Settings.update``.
    """
    settings = source.get("agent_settings") if isinstance(source, dict) else None
    if isinstance(settings, dict) and settings:
        agent.settings.update(settings)


def _dict_copy(value: Any) -> dict[str, Any]:
    return deepcopy(value) if isinstance(value, dict) else {}


def _merge_scaffold_configs(
    profile_configs: dict[str, Any],
    session_configs: dict[str, Any],
) -> dict[str, Any]:
    """Overlay session-level scaffold config without dropping profile defaults."""
    merged = _dict_copy(profile_configs)
    for scaffold_id, config in session_configs.items():
        existing = merged.get(scaffold_id)
        if isinstance(existing, dict) and isinstance(config, dict):
            next_config = dict(existing)
            next_config.update(config)
            merged[scaffold_id] = next_config
        else:
            merged[scaffold_id] = deepcopy(config)
    return merged


def _normalised_profile(profile_id: str, store: Any) -> dict[str, Any]:
    from lens.domains.profiles.normalize import normalise_profile_bundle

    profile = store.read_profile(profile_id)
    if not isinstance(profile, dict):
        return {}
    return normalise_profile_bundle(profile_id, profile, store.read_scaffold_profile)


def _active_profile_id(store: Any) -> str | None:
    try:
        state = store.read_state()
    except Exception:
        return None
    active_id = state.get("active_profile_id") if isinstance(state, dict) else None
    return str(active_id) if isinstance(active_id, str) and active_id else None


def _effective_scaffold_configs(source: dict[str, Any], store: Any) -> dict[str, Any]:
    """Return scaffold configs for a session/profile build.

    Session meta is authoritative when it has explicit values, but old session
    metas often lack scaffold_configs entirely. In that case, resolve the saved
    profile, then the active profile, so Shell receives Lens' managed default.
    """
    session_configs = _dict_copy(source.get("scaffold_configs"))
    profile_id = (
        source.get("profile_id")
        or source.get("source_profile_id")
        or source.get("id")
    )
    if not isinstance(profile_id, str) or not profile_id:
        profile_id = _active_profile_id(store)
    if not isinstance(profile_id, str) or not profile_id:
        return session_configs
    profile = _normalised_profile(profile_id, store)
    profile_configs = _dict_copy(profile.get("scaffold_configs"))
    return _merge_scaffold_configs(profile_configs, session_configs)


def build_session_agent(session_id: str | None, store: dict[str, Any]) -> "LensAgent":
    """Build + bind the session's agent from the active profile (consume it)."""
    from lens.appspace import SESSIONS_ROOT
    from lens.domains.profiles.store import ProfileStore
    from lens.domains.scaffolds.registry import _instantiate_scaffolds
    from lens.runtime.egregore_adapter import agent_factory, runtime_registry

    active_id = str(store.get("active_profile_id") or "default")
    profile_store = ProfileStore()
    profile = _normalised_profile(active_id, profile_store)
    provider = profile.get("provider")
    if not provider:
        raise RuntimeError(f"active profile {active_id!r} has no provider; cannot build an agent")
    scaffolds = _instantiate_scaffolds(
        list(profile.get("scaffolds") or []),
        configs=_effective_scaffold_configs(profile, profile_store),
        session_id=session_id,
    )
    agent = agent_factory.build_agent(
        str(provider),
        scaffolds=scaffolds,
        instructions=profile.get("instructions"),
        session_id=session_id,
        session_storage_root=SESSIONS_ROOT,
        auxiliaries=_declared_auxiliaries(profile),
    )
    runtime_registry.bind_agent(session_id, agent)
    _apply_agent_settings(agent, profile)
    return agent


def resume_session_agent(session_id: str) -> "LensAgent":
    """Rebuild a saved session's agent from ITS OWN meta (provider/scaffolds) and let
    egregore reopen the pact + restore config. Use for reopening an existing session —
    never the new-chat default."""
    from lens.appspace import SESSIONS_ROOT
    from lens.domains.profiles.store import ProfileStore
    from lens.domains.scaffolds.registry import _instantiate_scaffolds
    from lens.runtime.egregore_adapter import agent_factory, runtime_registry
    from lens.session_meta import SessionMetaStore

    meta = SessionMetaStore(SESSIONS_ROOT).read_strict(str(session_id))
    provider = meta.get("provider")
    if not provider or provider == "?":
        raise RuntimeError(f"session {session_id!r} has no provider to rebuild from")
    scaffold_configs = _effective_scaffold_configs(meta, ProfileStore())
    scaffolds = _instantiate_scaffolds(
        list(meta.get("scaffolds") or []),
        configs=scaffold_configs,
        session_id=session_id,
    )
    agent = agent_factory.build_agent(
        str(provider),
        scaffolds=scaffolds,
        instructions=meta.get("instructions"),
        session_id=session_id,
        session_storage_root=SESSIONS_ROOT,
        auxiliaries=_resume_auxiliaries(meta),
    )
    agent.restore_provider_request_counters(meta)
    agent.restore_token_usage_counters(meta)
    agent_factory.resume_session(session_id, agent, storage_root=SESSIONS_ROOT)
    runtime_registry.bind_agent(session_id, agent)
    _apply_agent_settings(agent, meta)
    # Older sessions predate the context_window stamp — backfill it on resume
    # so the brief's context strip has its denominator without waiting for a
    # turn (the per-turn meta persist keeps it fresh thereafter).
    from lens.provider_catalog import apply_context_window

    if "context_window" not in meta:
        stamped = dict(meta)
        apply_context_window(stamped)
        if "context_window" in stamped:
            SessionMetaStore(SESSIONS_ROOT).update(
                str(session_id),
                patch={"context_window": stamped["context_window"]},
                log_context="agent-boot",
            )
    return agent


def ensure_session_agent(session_id: str | None, store: dict[str, Any]) -> "LensAgent":
    """Return the live agent for a session — building or resuming as appropriate.

    Live → reuse it. Else, an existing session on disk **resumes from its own saved
    config** (egregore restores the pact); a brand-new/draft session builds from the
    active profile (the new-chat default).
    """
    from lens.appspace import SESSIONS_ROOT
    from lens.runtime.egregore_adapter import runtime_registry
    from lens.session_meta import SessionMetaStore

    agent = runtime_registry.agent_for(session_id)
    if agent is not None:
        return agent
    if session_id and SessionMetaStore(SESSIONS_ROOT).path(str(session_id)).exists():
        return resume_session_agent(str(session_id))
    return build_session_agent(session_id, store)
