"""Build / ensure the live LensAgent for a session from its active profile.

ONE home for the build-from-active-profile logic, shared by ``send_message``,
``init_agent``, and the live-settings commands. egregore owns the agent's config
as session state, so a built agent's provider/model/instructions persist and
restore on reopen — there is no lens-side overlay.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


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


def build_session_agent(session_id: str | None, store: dict[str, Any]) -> "LensAgent":
    """Build + bind the session's agent from the active profile (consume it)."""
    from lens.appspace import SESSIONS_ROOT
    from lens.domains.profiles.store import ProfileStore
    from lens.domains.scaffolds.registry import _instantiate_scaffolds
    from lens.runtime.egregore_adapter import agent_factory, runtime_registry

    active_id = str(store.get("active_profile_id") or "default")
    profile = ProfileStore().read_profile(active_id) or {}
    provider = profile.get("provider")
    if not provider:
        raise RuntimeError(f"active profile {active_id!r} has no provider; cannot build an agent")
    scaffolds = _instantiate_scaffolds(
        list(profile.get("scaffolds") or []),
        configs=profile.get("scaffold_configs") or {},
        session_id=session_id,
    )
    agent = agent_factory.build_agent(
        str(provider),
        scaffolds=scaffolds,
        instructions=profile.get("instructions"),
        session_id=session_id,
        session_storage_root=SESSIONS_ROOT,
    )
    runtime_registry.bind_agent(session_id, agent)
    _apply_agent_settings(agent, profile)
    return agent


def resume_session_agent(session_id: str) -> "LensAgent":
    """Rebuild a saved session's agent from ITS OWN meta (provider/scaffolds) and let
    egregore reopen the pact + restore config. Use for reopening an existing session —
    never the new-chat default."""
    import json

    from lens.appspace import SESSIONS_ROOT
    from lens.domains.scaffolds.registry import _instantiate_scaffolds
    from lens.runtime.egregore_adapter import agent_factory, runtime_registry

    meta_path = SESSIONS_ROOT / str(session_id) / "meta.json"
    meta = json.loads(meta_path.read_text())
    provider = meta.get("provider")
    if not provider or provider == "?":
        raise RuntimeError(f"session {session_id!r} has no provider to rebuild from")
    scaffolds = _instantiate_scaffolds(list(meta.get("scaffolds") or []), session_id=session_id)
    agent = agent_factory.build_agent(
        str(provider),
        scaffolds=scaffolds,
        instructions=meta.get("instructions"),
        session_id=session_id,
        session_storage_root=SESSIONS_ROOT,
    )
    agent_factory.resume_session(session_id, agent, storage_root=SESSIONS_ROOT)
    runtime_registry.bind_agent(session_id, agent)
    _apply_agent_settings(agent, meta)
    return agent


def ensure_session_agent(session_id: str | None, store: dict[str, Any]) -> "LensAgent":
    """Return the live agent for a session — building or resuming as appropriate.

    Live → reuse it. Else, an existing session on disk **resumes from its own saved
    config** (egregore restores the pact); a brand-new/draft session builds from the
    active profile (the new-chat default).
    """
    from lens.appspace import SESSIONS_ROOT
    from lens.runtime.egregore_adapter import runtime_registry

    agent = runtime_registry.agent_for(session_id)
    if agent is not None:
        return agent
    if session_id and (SESSIONS_ROOT / str(session_id) / "meta.json").exists():
        return resume_session_agent(str(session_id))
    return build_session_agent(session_id, store)
