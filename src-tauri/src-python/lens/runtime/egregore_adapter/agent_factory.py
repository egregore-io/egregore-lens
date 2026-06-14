"""Agent construction + the hydration cache — builds a ``LensAgent``.

Owns the egregore-coupled construction (egregore imports live here, lazily). It builds
the egregore agent + the ``runtime`` shared-state dict, then constructs ``LensAgent``
over both — keeping construction (factory) separate from the object (``agent.py``).
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


def build_agent(
    provider: str,
    scaffolds: list[Any] | None = None,
    instructions: str | None = None,
    *,
    agent_id: str | None = None,
    session_id: str | None = None,
    session_storage_root: str | Path | None = None,
    auxiliaries: dict[str, Any] | None = None,
) -> "LensAgent":
    """Build the egregore agent + runtime dict and return a ``LensAgent``.

    TODO(6a): port ``direct_agent.py``:531-604 (``_build_agent``: ``_ensure_lens_provenance``,
    ``egregore.Agent`` construction, scaffolds, ``ContextPager``, auxiliaries) + the helper web:
    ``_compose_scaffold_runtime_instructions`` / ``DEFAULT_INSTRUCTIONS`` (direct_agent),
    ``_seed_default_cwd`` (agent_mount), ``scaffold_runtime.public_scaffold_ids``,
    ``_normalise_lens_send_mode`` (agent_wrapper_parts/helpers), ``egregore_surface.raw_context``.
    """
    raise NotImplementedError("build_agent — port the egregore construction seam (6a)")


# TODO(6a): restore_session (direct_agent.py:1571), save_session (:1500), rewind_to (:1612),
# and the hydration LRU cache + cache_touch/cache_evict/cache_evict_by_profile
# (from bridge_runtime_cache). R5: the cache lives HERE (module-level), domain code calls in
# via this module — egregore_adapter NEVER imports lens.domains (no cycle).
