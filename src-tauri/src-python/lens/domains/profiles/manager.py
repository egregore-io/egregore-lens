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
    normalise_profile_bundle,
    profile_metadata_to_meta,
    profile_to_meta,
)
from lens.domains.profiles.store import ProfileStore
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    ApplyProfileArgs,
    DeleteProfileArgs,
    GetProfileArgs,
    InitResult,
    ProfileBundle,
    ProfileListResult,
    ProfileMeta,
    RenameProfileArgs,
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
        # (provider + scaffolds + instructions all come from the bundle then).
        self.store["active_profile_id"] = profile_id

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
            if str(self.store.get("active_profile_id") or "") == profile_id:
                self.store["active_profile_id"] = DEFAULT_PROFILE_ID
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
        payload = {
            "name": body.name,
            "provider": body.provider,
            "scaffold_profile_id": body.scaffold_profile_id,
            "instructions": body.instructions or "",
            "scaffolds": list(body.scaffolds or []),
            "scaffold_configs": dict(body.scaffold_configs or {}),
            "call_mode": body.call_mode,
            "agent_settings": dict(body.agent_settings or {}),
            "created_at": existing.get("created_at", now) if existing else now,
            "updated_at": now,
            "builtin": bool(existing.get("builtin")) if existing else False,
        }
        bundle = normalise_profile_bundle(profile_id, payload, self._store.read_scaffold_profile)
        self._store.write_profile(profile_id, bundle)
        emit_change(app_handle, "profiles_changed", {"id": profile_id})
        return profile_to_meta(bundle)
