"""Profiles domain — persistence foundation + the pure CRUD command surface.

Phase 4 lands persistence (``ProfileStore``), normalization, default-seeding
(``ProfileBootstrap``), and ``ProfileManager`` (``profile.list`` / ``profile.get`` /
``profile.rename``). The runtime-coupled commands land in Phase 6.
"""

from lens.domains.profiles.bootstrap import ProfileBootstrap
from lens.domains.profiles.manager import ProfileManager
from lens.domains.profiles.store import ProfileStore, ProfileStorePaths

__all__ = ["ProfileBootstrap", "ProfileManager", "ProfileStore", "ProfileStorePaths"]
