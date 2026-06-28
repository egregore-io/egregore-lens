"""Profiles domain — the CommandService over the persistence foundation.

``ProfileManager`` is the command surface; persistence lives in ``ProfileStore``
(``store.py``), normalization in ``normalize.py``, default-seeding in
``bootstrap.py`` (composition, not mixins — ``self.bootstrap``).

Phase 4 lands the **pure** CRUD: ``profile.list`` / ``profile.get`` (saved refs) /
``profile.rename``. The runtime-coupled commands (``apply`` / ``save`` /
``save_current`` / ``snapshot`` / ``get_active`` / ``delete``) and the ``current:``
virtual-ref path ride the execution-resolution seam and land in Phase 6 — see
``internal/plans/bridge-to-runtime/cleanup-tracker.md``.
"""

from __future__ import annotations

import logging
import time
import uuid
from typing import TYPE_CHECKING

from lens.bridge_events import emit_change
from lens.domains.profiles.bootstrap import ProfileBootstrap
from lens.domains.profiles.constants import DEFAULT_PROFILE_ID
from lens.domains.profiles.normalize import (
    current_profile_identity,
    normalise_profile_bundle,
    profile_metadata_to_meta,
    profile_to_meta,
    resolve_profile_origin,
)
from lens.domains.profiles.store import ProfileStore
from lens.log_bridge import install_frontend_log_handler
from lens.schemas.profiles import ProfileProvenance
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    ActiveProfileResult,
    ApplyProfileArgs,
    DeleteProfileArgs,
    GetProfileArgs,
    InitResult,
    ProfileBundle,
    ProfileListResult,
    ProfileManagerSnapshotResult,
    ProfileMeta,
    ProviderGroup,
    ProviderModel,
    RenameProfileArgs,
    SaveProfileArgs,
    SaveProfileBundleArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class ProfileManager(CommandService):
    name = "profile"

    def __init__(self, store: ProfileStore | None = None) -> None:
        self._store = store or ProfileStore()
        self._bootstrap: ProfileBootstrap | None = None

    @property
    def bootstrap(self) -> ProfileBootstrap:
        """Default-seeding sub-manager (lazy — breaks the manager↔store cycle)."""
        if self._bootstrap is None:
            self._bootstrap = ProfileBootstrap(self._store)
        return self._bootstrap

    def _read_active_profile_id(self) -> str | None:
        return self._store.read_state().get("active_profile_id")

    def _write_active_profile_id(self, profile_id: str) -> None:
        state = self._store.read_state()
        state["active_profile_id"] = profile_id
        self._store.write_state(state)

    def _most_recent_profile_id(self) -> str | None:
        best_id: str | None = None
        best_ts = -1
        for pid in self._store.profile_ids():
            data = self._store.read_profile(pid) or {}
            if resolve_profile_origin(pid, data) != "user":
                continue  # machine-owned profiles never win active-profile resolution
            ts = int(data.get("updated_at") or data.get("created_at") or 0)
            if ts > best_ts:
                best_id, best_ts = pid, ts
        return best_id

    def resolve_active_profile_id(self) -> str:
        """The durable pointer — a REAL saved profile. Never a magic 'default'.
        Falls back to the most-recently-updated real profile and persists the choice."""
        ids = set(self._store.profile_ids())
        current = self._read_active_profile_id()
        if current and current in ids:
            return current
        picked = self._most_recent_profile_id()
        if picked is None:
            raise RuntimeError("no saved profiles to resolve an active profile from")
        self._write_active_profile_id(picked)
        return picked

    @register_command
    async def list(self, app_handle: "AppHandle") -> ProfileListResult:  # noqa: A003 — wire: profile.list
        """Browse saved profiles for the sidebar without loading markdown bodies."""
        install_frontend_log_handler(app_handle)
        profiles: list[ProfileMeta] = []
        for profile_id in self._store.profile_ids():
            data = self._store.read_profile_metadata(profile_id)
            if data is None:
                continue
            profiles.append(profile_metadata_to_meta(profile_id, data))
        profiles.sort(key=lambda meta: meta.updated_at, reverse=True)
        return ProfileListResult(profiles=profiles)

    @register_command
    async def get(self, body: GetProfileArgs, app_handle: "AppHandle") -> ProfileBundle:
        """Return a saved profile's full bundle for the editor modal.

        The ``current:`` virtual-ref path resolves through the Phase 6 execution
        seam (``_profile_bundle_for_execution``); refusing it here is honest
        until that seam exists.  wire: profile.get
        """
        profile_id = str(body.profile_id or "").strip()
        if profile_id.startswith("current:"):
            raise NotImplementedError(
                "current: profile refs resolve through the Phase 6 execution seam"
            )
        data = self._store.read_profile(profile_id)
        if data is None:
            raise RuntimeError(f"profile not found: {body.profile_id}")
        data = normalise_profile_bundle(profile_id, data, self._store.read_scaffold_profile)
        return ProfileBundle.model_validate(data)

    @register_command
    async def rename(self, body: RenameProfileArgs, app_handle: "AppHandle") -> ProfileMeta:
        """Update only the name field on a profile. Cheap; no rebuild.

        Builtin profiles (e.g. default) are renameable but stay builtin.  wire: profile.rename
        """
        profile = self._store.read_profile(body.profile_id)
        if profile is None:
            raise RuntimeError(f"profile not found: {body.profile_id}")
        profile = normalise_profile_bundle(body.profile_id, profile, self._store.read_scaffold_profile)
        profile["name"] = body.name
        profile["updated_at"] = int(time.time() * 1000)
        self._store.write_profile(body.profile_id, profile)
        emit_change(app_handle, "profiles_changed", {"id": body.profile_id})
        return profile_to_meta(profile)

    @register_command
    async def apply_profile(self, body: ApplyProfileArgs, app_handle: "AppHandle") -> InitResult:
        """Make a saved profile active — dynamically.

        Sets the new-chat default and, when the target session already has a live
        agent, pushes the profile's provider / instructions / settings into that
        agent's config so it consumes them on its next request — no rebuild, no
        eviction. Scaffolds are registered at build time and are NOT live-mutated
        here; a profile's scaffold set takes effect when a fresh agent is built
        (new chat / new session).  wire: profile.apply_profile
        """
        install_frontend_log_handler(app_handle)
        from lens.runtime.egregore_adapter import runtime_registry

        profile_id = str(body.profile_id or "").strip()
        if not profile_id:
            raise RuntimeError("apply_profile requires a profile_id")
        if profile_id.startswith("current:"):
            raise NotImplementedError(
                "current: profile refs resolve through the Phase 6 execution seam"
            )
        bundle = self._store.read_profile(profile_id)
        if bundle is None:
            raise RuntimeError(f"profile not found: {profile_id}")
        bundle = normalise_profile_bundle(profile_id, bundle, self._store.read_scaffold_profile)

        # New-chat default: a not-yet-live session builds from this on its next send
        # (provider + scaffolds + instructions all come from the bundle then). But an
        # extension/background profile (e.g. the Action Board assistant) must NOT clobber
        # the user's durable pointer — only the user's own profile selections set it.
        if resolve_profile_origin(profile_id, bundle) == "user":
            self._write_active_profile_id(profile_id)

        # Live session: push the dynamic fields into the running agent. Scaffolds are
        # left as registered (Owner: scaffolds are registered, not live-mutated).
        session_id = body.session_id
        agent = runtime_registry.agent_for(session_id) if session_id else None
        if agent is not None:
            live = {"provider": bundle.get("provider")}
            if bundle.get("instructions") is not None:
                live["instructions"] = bundle.get("instructions")
            agent_settings = bundle.get("agent_settings")
            if isinstance(agent_settings, dict):
                live.update(agent_settings)
            agent.settings.update(live)

        emit_change(app_handle, "profiles_changed", {"id": profile_id, "session_id": session_id})
        scaffolds = [
            s if isinstance(s, str) else str(s.get("type") or s.get("id") or s)
            for s in (bundle.get("scaffolds") or [])
        ]
        return InitResult(
            agent_id=str(getattr(agent, "agent_id", "") or ""),
            provider=str(bundle.get("provider") or ""),
            scaffolds=scaffolds,
            snapshot={},  # live state arrives via bus_relay, not a re-derived snapshot
            session_id=session_id,
            active_task_id=None,
            running=bool(session_id and runtime_registry.active_task(session_id) is not None),
            profile_id=profile_id,
            profile_bundle=bundle,
        )

    @register_command
    async def delete_profile(self, body: DeleteProfileArgs, app_handle: "AppHandle") -> bool:
        """Delete a saved profile preset.

        Builtins (the default) cannot be deleted. Deleting the profile that was the
        active new-chat default falls back to default; a live agent that already
        applied it keeps running unaffected.  wire: profile.delete_profile
        """
        install_frontend_log_handler(app_handle)
        profile_id = str(body.profile_id or "").strip()
        if not profile_id:
            raise RuntimeError("delete_profile requires a profile_id")
        data = self._store.read_profile_metadata(profile_id)
        if data is None:
            return False
        if profile_id == DEFAULT_PROFILE_ID or data.get("builtin"):
            raise RuntimeError(f"cannot delete builtin profile: {profile_id}")
        deleted = self._store.delete_profile_dir(profile_id)
        if deleted:
            if (self._read_active_profile_id() or "") == profile_id:
                self._write_active_profile_id(self._most_recent_profile_id() or "")
            emit_change(app_handle, "profiles_changed", {"id": profile_id, "deleted": True})
        return deleted

    @register_command
    async def save_profile_bundle(
        self, body: SaveProfileBundleArgs, app_handle: "AppHandle"
    ) -> ProfileMeta:
        """Persist a profile from a full bundle supplied by the editor.

        No running agent required (the bundle is fully specified). ``profile_id``
        present → overwrite, preserving created_at + the builtin flag; absent →
        mint a new id. ``current:`` refs resolve through the Phase 6 execution
        seam and are refused here until it exists.  wire: profile.save_profile_bundle
        """
        install_frontend_log_handler(app_handle)
        requested = str(body.profile_id or "").strip()
        if requested.startswith("current:"):
            raise NotImplementedError(
                "current: profile refs resolve through the Phase 6 execution seam"
            )
        profile_id = requested or uuid.uuid4().hex
        existing = self._store.read_profile(profile_id) if requested else None
        now = int(time.time() * 1000)
        # Stamp provenance: explicit from the caller (extensions pass
        # origin="extension"); else, on overwrite, keep the full stored
        # provenance (org/origin/owner) — or derive origin from the legacy id
        # when it predates provenance; else a brand-new profile is the user's.
        provenance = body.provenance
        if provenance is None and existing is not None:
            provenance = ProfileProvenance.from_extra(existing.get("extra")) or (
                ProfileProvenance(origin=resolve_profile_origin(profile_id, existing))
            )
        if provenance is None:
            provenance = ProfileProvenance()
        extra = dict(existing.get("extra") or {}) if existing else {}
        extra.update(provenance.to_extra())
        payload = {
            "name": body.name,
            "provider": body.provider,
            "scaffold_profile_id": body.scaffold_profile_id,
            "instructions": body.instructions or "",
            "scaffolds": list(body.scaffolds or []),
            "scaffold_configs": dict(body.scaffold_configs or {}),
            "call_mode": body.call_mode,
            "agent_settings": dict(body.agent_settings or {}),
            "extra": extra,
            "created_at": existing.get("created_at", now) if existing else now,
            "updated_at": now,
            "builtin": bool(existing.get("builtin")) if existing else False,
        }
        bundle = normalise_profile_bundle(profile_id, payload, self._store.read_scaffold_profile)
        self._store.write_profile(profile_id, bundle)
        emit_change(app_handle, "profiles_changed", {"id": profile_id})
        return profile_to_meta(bundle)

    @register_command
    async def save_profile(self, body: SaveProfileArgs, app_handle: "AppHandle") -> ProfileMeta:
        """Capture the session's *effective* profile as a saved preset.

        The "save current state as a profile" affordance (the editor uses
        ``save_profile_bundle`` with a fully-built bundle instead). The effective
        bundle is the active saved profile read + normalised, then overlaid with
        the live agent's divergent config via ``_overlay_live_config`` — exactly
        what ``get_active_profile`` returns. ``profile_id`` present → overwrite,
        preserving created_at + the builtin flag; empty → mint a new id.
        ``current:`` refs resolve through the Phase 6 execution seam and are
        refused here until it exists.  wire: profile.save_profile
        """
        install_frontend_log_handler(app_handle)
        requested = str(body.profile_id or "").strip()
        if requested.startswith("current:"):
            raise NotImplementedError(
                "current: profile refs resolve through the Phase 6 execution seam"
            )

        active_id = self.resolve_active_profile_id()
        saved = self._store.read_profile(active_id) or {}
        bundle = normalise_profile_bundle(active_id, dict(saved), self._store.read_scaffold_profile)
        bundle = self._overlay_live_config(bundle)

        profile_id = requested or uuid.uuid4().hex
        existing = self._store.read_profile(profile_id) if requested else None
        now = int(time.time() * 1000)
        bundle["name"] = body.name
        bundle["created_at"] = existing.get("created_at", now) if existing else now
        bundle["builtin"] = bool(existing.get("builtin")) if existing else False
        bundle["updated_at"] = now
        bundle = normalise_profile_bundle(profile_id, bundle, self._store.read_scaffold_profile)
        self._store.write_profile(profile_id, bundle)
        emit_change(app_handle, "profiles_changed", {"id": profile_id})
        return profile_to_meta(bundle)

    @register_command
    async def save_current_profile_bundle(
        self, body: SaveProfileBundleArgs, app_handle: "AppHandle"
    ) -> ActiveProfileResult:
        """Persist the current working settings — NOT a saved preset.

        Applies the bundle's provider/model/instructions/settings to the live
        session agent (egregore persists those as session state) and stores the
        lens-side virtual current draft for cold / new-chat reads. Saved presets
        under ``profiles/<id>/`` are untouched (use ``save_profile_bundle`` for
        those).  wire: profile.save_current_profile_bundle
        """
        install_frontend_log_handler(app_handle)
        from lens.runtime.egregore_adapter import runtime_registry

        # Apply to the running agent — consume; egregore persists its config.
        session_id = self.store.get("current_session_id")
        agent = runtime_registry.agent_for(session_id) if session_id else None
        if agent is not None:
            live = {"provider": body.provider}
            if body.instructions is not None:
                live["instructions"] = body.instructions
            if isinstance(body.agent_settings, dict):
                live.update(body.agent_settings)
            agent.settings.update(live)

        # Store the lens-side virtual current draft (cold / new-chat read side).
        now = int(time.time() * 1000)
        payload = {
            "name": body.name,
            "provider": body.provider,
            "scaffold_profile_id": body.scaffold_profile_id,
            "instructions": body.instructions or "",
            "scaffolds": list(body.scaffolds or []),
            "scaffold_configs": dict(body.scaffold_configs or {}),
            "call_mode": body.call_mode,
            "agent_settings": dict(body.agent_settings or {}),
            "created_at": now,
            "updated_at": now,
        }
        bundle = normalise_profile_bundle("current", payload, self._store.read_scaffold_profile)
        self._store.write_current_profile(bundle)
        emit_change(app_handle, "profiles_changed", {"id": "current"})

        profile_id, matched, is_saved = current_profile_identity(
            bundle,
            None,
            self._store.profile_ids(),
            self._store.read_profile,
            self._store.read_scaffold_profile,
        )
        return ActiveProfileResult(
            profile_id=profile_id,
            bundle=ProfileBundle.model_validate(bundle),
            source_profile_id=None,
            matched_profile_id=matched,
            is_saved_match=is_saved,
        )

    @register_command
    async def get_active_profile(self, app_handle: "AppHandle") -> ActiveProfileResult:
        """Return the session's effective profile.

        The active saved profile, with any live divergence overlaid from the running
        agent (provider/model/instructions/tool-settings are live config egregore
        persists; scaffolds reflect the agent's registered set). ``current_profile_identity``
        then resolves whether that effective bundle still matches a saved preset.
        wire: profile.get_active_profile
        """
        install_frontend_log_handler(app_handle)
        active_id = self.resolve_active_profile_id()
        saved = self._store.read_profile(active_id) or {}
        bundle = normalise_profile_bundle(active_id, dict(saved), self._store.read_scaffold_profile)
        bundle = self._overlay_live_config(bundle)
        profile_id, matched, is_saved = current_profile_identity(
            bundle,
            active_id,
            self._store.profile_ids(),
            self._store.read_profile,
            self._store.read_scaffold_profile,
        )
        return ActiveProfileResult(
            profile_id=profile_id,
            bundle=ProfileBundle.model_validate(bundle),
            source_profile_id=active_id,
            matched_profile_id=matched,
            is_saved_match=is_saved,
        )

    @register_command
    async def get_profile_manager_snapshot(
        self, app_handle: "AppHandle"
    ) -> ProfileManagerSnapshotResult:
        """Return the profile manager page's index data in one round trip.

        Aggregates the active profile (with live overlay), saved profiles, scaffold
        profiles, agents, scaffolds, scaffold schemas, and provider groups. The
        cross-domain pieces are consumed from their owning services
        (``ScaffoldsService`` / ``AgentsService``), not re-derived here.
        wire: profile.get_profile_manager_snapshot
        """
        from lens.domains.agents.service import AgentsService
        from lens.domains.scaffolds.service import ScaffoldsService

        install_frontend_log_handler(app_handle)
        scaffolds_service = ScaffoldsService()
        agents_service = AgentsService()

        active = await self.get_active_profile(app_handle)
        profile_list = await self.list(app_handle)
        scaffold_profile_list = await scaffolds_service.list_scaffold_profiles(app_handle)
        agent_list = await agents_service.list_agents(app_handle)
        scaffold_list = await scaffolds_service.list(app_handle)
        schema_list = await scaffolds_service.get_scaffold_schemas(app_handle)
        return ProfileManagerSnapshotResult(
            active=active,
            profiles=profile_list.profiles,
            scaffold_profiles=scaffold_profile_list.profiles,
            provider_groups=self._provider_groups_snapshot(),
            agents=agent_list.agents,
            scaffolds=scaffold_list.scaffolds,
            scaffold_schemas=schema_list.scaffolds,
        )

    @staticmethod
    def _provider_groups_snapshot() -> list[ProviderGroup]:
        """Build the provider/model catalog for the snapshot (offline, guarded).

        Reads the cached LiteLLM catalog directly — no network refresh (the live
        providers command owns refresh); an empty list on failure keeps the page
        usable.
        """
        from lens.provider_catalog import build_catalog

        try:
            return [
                ProviderGroup(
                    provider=g["provider"],
                    available=g["available"],
                    models=[ProviderModel(**m) for m in g["models"]],
                )
                for g in build_catalog()
            ]
        except Exception:
            logger.exception("Failed to build provider groups for profile snapshot")
            return []

    def _overlay_live_config(self, bundle: dict) -> dict:
        """Overlay the running agent's live config onto a saved bundle (consume).

        Provider/instructions/tool-settings come from the live agent (egregore session
        state); scaffolds reflect its registered set. No live agent → bundle unchanged.
        """
        from lens.runtime.egregore_adapter import runtime_registry

        session_id = self.store.get("current_session_id")
        agent = runtime_registry.agent_for(session_id) if session_id else None
        if agent is None:
            return bundle
        s = agent.settings.get()
        out = dict(bundle)
        if s.get("provider"):
            out["provider"] = s["provider"]
        if s.get("instructions") is not None:
            out["instructions"] = s["instructions"]
        out["scaffolds"] = list(agent.scaffold_types)
        agent_settings = dict(out.get("agent_settings") or {})
        for key in (
            "max_tool_executions", "max_tool_hops", "tool_retention", "token_budget",
            "reasoning", "reasoning_effort", "api_call_delay", "tool_wait_escalation",
        ):
            if s.get(key) is not None:
                agent_settings[key] = s[key]
        out["agent_settings"] = agent_settings
        return out
