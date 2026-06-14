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
from typing import TYPE_CHECKING

from lens.bridge_events import emit_change
from lens.domains.profiles.bootstrap import ProfileBootstrap
from lens.domains.profiles.normalize import (
    normalise_profile_bundle,
    profile_metadata_to_meta,
    profile_to_meta,
)
from lens.domains.profiles.store import ProfileStore
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    GetProfileArgs,
    ProfileBundle,
    ProfileListResult,
    ProfileMeta,
    RenameProfileArgs,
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
