"""Profiles bridge shard.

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




# --- Compatibility shards -------------------------------------------------
def _load_profiles_shard(name: str) -> None:
    shard_path = Path(__file__).with_name("profiles_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), globals())

_load_profiles_shard("part_01")
_load_profiles_shard("part_02")
_load_profiles_shard("part_03")
