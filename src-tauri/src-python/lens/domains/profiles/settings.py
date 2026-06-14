"""Canonical Lens agent-profile settings helpers.

This module owns the durable shape used by Lens profile JSON.  Keep all
normalization of agent settings and auxiliary profile refs here so the UI,
Lens bridge, and Egregore projection cannot drift into subtly different
schemas again.
"""

from __future__ import annotations

import logging
from typing import Any


logger = logging.getLogger(__name__)

AUXILIARIES_KEY = "auxiliaries"
OVERSEER_AUXILIARY_KIND = "overseer"
PAGER_AUXILIARY_KIND = "pager"
BUILTIN_AUXILIARY_KINDS = frozenset({PAGER_AUXILIARY_KIND})


def normalize_auxiliaries(value: Any) -> dict[str, str]:
    """Return a clean kind -> profile id/builtin auxiliary map.

    Existing Lens profiles store profile-backed auxiliaries as a
    ``kind -> profile_id`` map (for example ``{"overseer": "default"}``).
    Built-in auxiliaries such as the context pager have no profile record, so
    imported or hand-authored profiles may use the compact list form from the
    Lens split-view plan: ``["pager"]``. Canonical storage remains a map; a
    built-in maps to itself (``{"pager": "pager"}``).
    """
    if isinstance(value, (list, tuple, set)):
        unknown = sorted(
            str(kind)
            for kind in value
            if not (isinstance(kind, str) and kind.strip() in BUILTIN_AUXILIARY_KINDS)
        )
        if unknown:
            logger.warning(
                "Dropping unknown auxiliary kinds %s (known builtins: %s)",
                unknown,
                sorted(BUILTIN_AUXILIARY_KINDS),
            )
        return {
            str(kind): str(kind)
            for kind in value
            if isinstance(kind, str) and kind.strip() in BUILTIN_AUXILIARY_KINDS
        }
    if not isinstance(value, dict):
        return {}
    return {
        str(kind): str(profile_id)
        for kind, profile_id in value.items()
        if isinstance(kind, str)
        and kind.strip()
        and isinstance(profile_id, str)
        and profile_id.strip()
    }


def normalize_agent_settings(
    settings: Any,
    *,
    fallback: Any = None,
    top_level_auxiliaries: Any = None,
) -> dict[str, Any]:
    """Return the canonical Lens ``agent_settings`` shape.

    Lens persists auxiliary mounts under ``agent_settings.auxiliaries``.
    Egregore agent profiles persist the same map at top-level ``auxiliaries``.
    During the transition both shapes can appear in saved/current/session
    profile data, so every profile load/save path must fold them into one
    canonical field before the UI derives its toggles.

    Explicit ``{"auxiliaries": {}}`` always means "clear auxiliaries" and
    wins over fallback data.
    """
    out = dict(fallback) if isinstance(fallback, dict) else {}
    if isinstance(settings, dict):
        out.update(settings)

    auxiliaries = out.get(AUXILIARIES_KEY)
    if not isinstance(auxiliaries, dict):
        auxiliaries = top_level_auxiliaries
    out[AUXILIARIES_KEY] = normalize_auxiliaries(auxiliaries)
    return out


def profile_agent_settings(profile: dict[str, Any] | None) -> dict[str, Any]:
    """Read canonical agent settings from a Lens or Egregore-shaped profile."""
    if not isinstance(profile, dict):
        return normalize_agent_settings(None)
    return normalize_agent_settings(
        profile.get("agent_settings"),
        top_level_auxiliaries=profile.get("auxiliaries"),
    )


def profile_auxiliaries(profile: dict[str, Any] | None) -> dict[str, str]:
    """Read canonical auxiliary refs from a Lens or Egregore-shaped profile."""
    return dict(profile_agent_settings(profile).get(AUXILIARIES_KEY) or {})


def set_auxiliary_ref(
    settings: Any,
    kind: str,
    profile_id: str | None,
) -> dict[str, Any]:
    """Return settings with one auxiliary kind set or removed."""
    out = normalize_agent_settings(settings)
    auxiliaries = dict(out.get(AUXILIARIES_KEY) or {})
    if profile_id:
        auxiliaries[kind] = profile_id
    else:
        auxiliaries.pop(kind, None)
    out[AUXILIARIES_KEY] = auxiliaries
    return out
