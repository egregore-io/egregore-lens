"""Scaffolds domain — egregore context-scaffolds (standalone, no agent).

The registry / factories / introspection / `_instantiate_scaffolds` live in
``registry.py`` (the scaffold *engine* that sessions use to mount scaffolds onto an
agent). This service exposes the standalone listing commands; the state/invoke
commands (their impls live in `session_ops`, Phase 6) and the scaffold schema/config
commands (in `scaffold_profiles`, Phase 4) join in their phases.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from lens.bus.core_events import publish_core
from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds import profiles as _profiles
from lens.domains.scaffolds import registry
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    ActiveScaffoldProfileResult,
    AgentSettingsResult,
    ApplyScaffoldProfileArgs,
    DeleteProfileArgs,
    GetScaffoldProfileArgs,
    InstructionsResult,
    InvokeScaffoldArgs,
    InvokeScaffoldResult,
    ProviderListResult,
    SaveScaffoldProfileBundleArgs,
    ScaffoldConfigsResult,
    ScaffoldListResult,
    ScaffoldProfileBundle,
    ScaffoldProfileListResult,
    ScaffoldSchemasResult,
    ScaffoldStateArgs,
    ScaffoldStateRecord,
    ScaffoldStateResult,
    ScaffoldStatesResult,
    SessionScopedArgs,
    UpdateAgentSettingsArgs,
    UpdateInstructionsArgs,
    UpdateScaffoldConfigsArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

    from lens.runtime.egregore_adapter.agent import LensAgent


class ScaffoldsService(CommandService):
    name = "scaffolds"

    # ------------------------------------------------------------------
    # Listing (existing)
    # ------------------------------------------------------------------

    @register_command
    async def list(self, app_handle: "AppHandle") -> ScaffoldListResult:  # noqa: A003 — wire: scaffolds.list
        return await registry.list_scaffolds(app_handle)

    @register_command
    async def providers(self, app_handle: "AppHandle") -> ProviderListResult:  # wire: scaffolds.providers
        return await registry.list_providers(app_handle)

    # ------------------------------------------------------------------
    # Live scaffold state — CONSUME the appspace authority (Phase 6a)
    # ------------------------------------------------------------------

    @register_command
    async def get_scaffold_state(  # wire: scaffolds.get_scaffold_state
        self, body: ScaffoldStateArgs, app_handle: "AppHandle"
    ) -> ScaffoldStateResult:
        """Read one scaffold's live state from egregore's state manager — consume, not re-derive.

        The push counterpart (live updates) is ``bus_relay`` (``scaffold.state.changed`` → AG-UI STATE).
        """
        import lens.appspace as appspace
        from lens.runtime.egregore_adapter.scaffolds import read_scaffold_state

        return ScaffoldStateResult(
            session_id=body.session_id,
            appspace=getattr(appspace, "APPSPACE_NAME", "lens"),
            scaffold_key=body.scaffold_key,
            state=read_scaffold_state(body.session_id, body.scaffold_key) or {},
            metadata={},
        )

    @register_command
    async def list_scaffold_states(  # wire: scaffolds.list_scaffold_states
        self, body: SessionScopedArgs, app_handle: "AppHandle"
    ) -> ScaffoldStatesResult:
        """Read every mounted scaffold's live state for a session — consume, not re-derive."""
        import lens.appspace as appspace
        from lens.runtime.egregore_adapter import runtime_registry
        from lens.runtime.egregore_adapter.scaffolds import read_scaffold_state

        session_id = body.session_id or self.store.get("current_session_id")
        records: list[ScaffoldStateRecord] = []
        agent = runtime_registry.agent_for(session_id) if session_id else None
        if agent is not None:
            for scaffold in agent.runtime["scaffolds"]:
                key = getattr(scaffold, "type", None)
                if not key:
                    continue
                records.append(
                    ScaffoldStateRecord(
                        scaffold_key=str(key),
                        scaffold_type=str(key),
                        state=read_scaffold_state(str(session_id), str(key)) or {},
                    )
                )
        return ScaffoldStatesResult(
            session_id=str(session_id or ""),
            appspace=getattr(appspace, "APPSPACE_NAME", "lens"),
            scaffolds=records,
        )

    @register_command
    async def invoke_scaffold(  # wire: scaffolds.invoke_scaffold
        self, body: InvokeScaffoldArgs, app_handle: "AppHandle"
    ) -> InvokeScaffoldResult:
        """Run a scaffold operation from the UI against the live agent.

        Calls the scaffold's own operation, which mutates live state; egregore
        emits ``scaffold.state.changed`` and ``bus_relay`` forwards it as an
        AG-UI STATE event. We do NOT re-derive or return a snapshot here (the old
        ``snapshot``/internals-poking path was the antipattern) — consume, not
        re-derive.  wire: scaffolds.invoke_scaffold
        """
        from lens.runtime.egregore_adapter import runtime_registry

        session_id = body.session_id or self.store.get("current_session_id")
        if not session_id:
            raise RuntimeError("invoke_scaffold requires a session_id")
        scaffold_key = body.scaffold_type or body.scaffold_key
        if not scaffold_key:
            raise RuntimeError("invoke_scaffold requires a scaffold_type or scaffold_key")
        agent = runtime_registry.agent_for(str(session_id))
        if agent is None:
            raise RuntimeError(f"no live agent for session {session_id!r}; send a message first")

        result = await agent.scaffolds.invoke(
            str(scaffold_key),
            body.operation,
            dict(body.params or {}),
            action_id=body.action_id,
        )
        return InvokeScaffoldResult(
            ok=True,
            session_id=str(session_id),
            scaffold_key=str(scaffold_key),
            operation=body.operation,
            agent_id=body.agent_id,
            result=result,
            state_invalidated=True,
            snapshot=None,
        )

    # ------------------------------------------------------------------
    # Scaffold-profile persistence + read (portable — Phase 4)
    # ------------------------------------------------------------------

    @register_command
    async def list_scaffold_profiles(  # wire: scaffolds.list_scaffold_profiles
        self, app_handle: "AppHandle"
    ) -> ScaffoldProfileListResult:
        return await _profiles.list_scaffold_profiles(app_handle, self._profile_store())

    @register_command
    async def get_scaffold_profile(  # wire: scaffolds.get_scaffold_profile
        self, body: GetScaffoldProfileArgs, app_handle: "AppHandle"
    ) -> ScaffoldProfileBundle:
        return await _profiles.get_scaffold_profile(body, app_handle, self._profile_store())

    @register_command
    async def get_active_scaffold_profile(  # wire: scaffolds.get_active_scaffold_profile
        self, app_handle: "AppHandle"
    ) -> ActiveScaffoldProfileResult:
        return await _profiles.get_active_scaffold_profile(app_handle, self._profile_store())

    @register_command
    async def save_scaffold_profile_bundle(  # wire: scaffolds.save_scaffold_profile_bundle
        self, body: SaveScaffoldProfileBundleArgs, app_handle: "AppHandle"
    ) -> ScaffoldProfileListResult:
        # Returns the full updated list so the frontend can refresh in one round-trip.
        saved = await _profiles.save_scaffold_profile_bundle(body, app_handle, self._profile_store())
        profile_key = str(getattr(saved, "id", None) or getattr(body, "profile_id", None) or "saved")
        publish_core("lens.core/settings", "scaffold_profile.changed", {"key": profile_key, "id": profile_key}, by="lens.scaffolds")
        return await _profiles.list_scaffold_profiles(app_handle, self._profile_store())

    @register_command
    async def apply_scaffold_profile(  # wire: scaffolds.apply_scaffold_profile
        self, body: ApplyScaffoldProfileArgs, app_handle: "AppHandle"
    ) -> ActiveScaffoldProfileResult:
        """Make a saved scaffold profile the active one for the next build.

        Scaffolds are *registered* at build time, not live-mutated — so this only
        flips the persisted active-scaffold-profile pointer (the same pointer
        ``get_active_scaffold_profile`` reads), and a fresh agent (new chat / new
        session) picks up the profile's scaffold set on its next build. No live
        agent is rebuilt here. Returns the now-active profile, mirroring
        ``get_active_scaffold_profile``.  wire: scaffolds.apply_scaffold_profile
        """
        store = self._profile_store()
        data = store.read_scaffold_profile(body.profile_id)
        if data is None:
            raise RuntimeError(f"scaffold profile not found: {body.profile_id}")
        _profiles._set_active_scaffold_profile_id(store, body.profile_id)
        publish_core("lens.core/settings", "scaffold_profile.changed", {"key": str(body.profile_id), "id": body.profile_id}, by="lens.scaffolds")
        return await _profiles.get_active_scaffold_profile(app_handle, store)

    @register_command
    async def delete_scaffold_profile(  # wire: scaffolds.delete_scaffold_profile
        self, body: DeleteProfileArgs, app_handle: "AppHandle"
    ) -> bool:
        deleted = await _profiles.delete_scaffold_profile(body, app_handle, self._profile_store())
        if deleted:
            publish_core(
                "lens.core/settings",
                "scaffold_profile.changed",
                {"key": str(body.profile_id), "id": body.profile_id, "deleted": True},
                by="lens.scaffolds",
            )
        return deleted

    # ------------------------------------------------------------------
    # Read-only views of current-profile data (portable — Phase 4)
    # ------------------------------------------------------------------

    @register_command
    async def get_scaffold_configs(  # wire: scaffolds.get_scaffold_configs
        self, app_handle: "AppHandle"
    ) -> ScaffoldConfigsResult:
        return await _profiles.get_scaffold_configs(
            app_handle,
            self._profile_store(),
            self.store.get("current_session_id"),
        )

    @register_command
    async def update_scaffold_configs(  # wire: scaffolds.update_scaffold_configs
        self, body: UpdateScaffoldConfigsArgs, app_handle: "AppHandle"
    ) -> ScaffoldConfigsResult:
        """Persist per-scaffold configs into the active scaffold profile.

        Scaffolds are *registered* at build time, so configs cannot be hot-applied
        to a live agent — we write them to the active scaffold profile's
        ``scaffold_configs`` (the persisted profile ``get_scaffold_configs`` falls
        back to), and the next agent build reads the fresh values. No live agent is
        mutated.  wire: scaffolds.update_scaffold_configs
        """
        import time

        store = self._profile_store()
        active = _profiles._current_scaffold_profile_bundle(store)
        bundle = active.model_dump()
        bundle["scaffold_configs"] = dict(body.configs or {})
        bundle["updated_at"] = int(time.time() * 1000)
        store.write_scaffold_profile(active.id, bundle)
        publish_core("lens.core/settings", "scaffold_configs.changed", {"key": str(active.id), "profile_id": active.id}, by="lens.scaffolds")
        return ScaffoldConfigsResult(configs=bundle["scaffold_configs"])

    @register_command
    async def get_instructions(  # wire: scaffolds.get_instructions
        self, app_handle: "AppHandle"
    ) -> InstructionsResult:
        return await _profiles.get_instructions(
            app_handle,
            self._profile_store(),
            self.store.get("current_session_id"),
        )

    @register_command
    async def get_agent_settings(  # wire: scaffolds.get_agent_settings
        self, app_handle: "AppHandle"
    ) -> AgentSettingsResult:
        return await _profiles.get_agent_settings(
            app_handle,
            self._profile_store(),
            self.store.get("current_session_id"),
        )

    # ------------------------------------------------------------------
    # Live-settings writes — CONSUME egregore session config (it persists them)
    # ------------------------------------------------------------------

    @register_command
    async def update_instructions(  # wire: scaffolds.update_instructions
        self, body: UpdateInstructionsArgs, app_handle: "AppHandle"
    ) -> InstructionsResult:
        """Apply system instructions to the live session agent.

        The change rides egregore's session config (persisted state), so it
        survives reload — no lens overlay. Requires a running agent for the
        session (the frontend boots it on open / first send).
        """
        agent = self._live_agent()
        agent.settings.update({"instructions": body.content})
        self._publish_live_setting("instructions.changed")
        return InstructionsResult(content=body.content, path="<session-live>/instructions")

    @register_command
    async def update_agent_settings(  # wire: scaffolds.update_agent_settings
        self, body: UpdateAgentSettingsArgs, app_handle: "AppHandle"
    ) -> AgentSettingsResult:
        """Apply mutable agent settings to the live session agent.

        Routed through ``Settings.update`` (gated to the live SETTINGS_FIELDS) and
        persisted by egregore as session config — survives reload, no overlay.
        """
        agent = self._live_agent()
        settings_view = agent.settings.update(dict(body.updates or {}))
        mutable_fields = ["max_tool_hops", "max_tool_executions", "max_output_tokens", "temperature"]
        applied = {k: settings_view[k] for k in mutable_fields if k in settings_view}
        self._publish_live_setting("agent_settings.changed", fields=sorted(applied))
        return AgentSettingsResult(settings=applied, mutable_fields=mutable_fields)

    # ------------------------------------------------------------------
    # Static schema introspection (portable — Phase 4)
    # ------------------------------------------------------------------

    @register_command
    async def get_scaffold_schemas(  # wire: scaffolds.get_scaffold_schemas
        self, app_handle: "AppHandle"
    ) -> ScaffoldSchemasResult:
        return await _profiles.get_scaffold_schemas(app_handle)

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _profile_store(self) -> ProfileStore:
        """Return the live ProfileStore bound to the running appspace."""
        return ProfileStore()

    def _publish_live_setting(self, event_type: str, **extra: Any) -> None:
        """A live session's instructions or agent settings changed: windows
        showing that session's profile re-read (T-1170 audit D4)."""
        session_id = self.store.get("current_session_id")
        if session_id:
            publish_core("lens.core/settings", event_type,
                         {"key": str(session_id), "session_id": str(session_id), **extra}, by="lens.scaffolds")

    def _live_agent(self) -> "LensAgent":
        """Return the running agent for the current session, or raise if none is booted."""
        from lens.runtime.egregore_adapter import runtime_registry

        session_id = self.store.get("current_session_id")
        agent = runtime_registry.agent_for(session_id) if session_id else None
        if agent is None:
            raise RuntimeError("no running agent for the current session — open or start it first")
        return agent
