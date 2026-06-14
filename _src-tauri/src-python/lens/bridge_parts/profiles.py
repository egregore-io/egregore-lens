"""Profiles bridge module.

Loaded by lens.bridge into the bridge global namespace during the
transition from the original monolith to domain service modules.
"""

from __future__ import annotations

from typing import Any

from lens.profile_manager import DEFAULT_PROFILE_MANAGER
from lens.profile_settings import (
    OVERSEER_AUXILIARY_KIND,
    normalize_agent_settings,
    profile_agent_settings,
    profile_auxiliaries,
    set_auxiliary_ref,
)




# --- Source sections (composed into this module's namespace) ---------------
def _load_profiles_section(name: str) -> None:
    path = Path(__file__).with_name("profiles_parts") / f"{name}.py"
    exec(compile(path.read_text(), str(path), "exec"), globals(), globals())

_load_profiles_section("scaffold_profiles")
_load_profiles_section("saved_profiles")
_load_profiles_section("profile_lifecycle")
