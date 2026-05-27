"""Public Lens profile manager facade."""

from __future__ import annotations

from lens.profiles.manager import (
    DEFAULT_PROFILE_MANAGER,
    ProfileManager,
    ProfileManagerPaths,
    sorted_profiles_by_updated_at,
)

__all__ = [
    "DEFAULT_PROFILE_MANAGER",
    "ProfileManager",
    "ProfileManagerPaths",
    "sorted_profiles_by_updated_at",
]
