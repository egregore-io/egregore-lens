"""Pure profile normalization helpers.

All helpers are stateless or accept a ``store`` / callable for reads.
No session_manager, runtime_registry, LensAgent, or overseer references.
"""

from __future__ import annotations

import hashlib
import json
import logging
from typing import Callable

from lens.domains.profiles.constants import DEFAULT_PROFILE_ID, DEFAULT_SCAFFOLD_PROFILE_ID, DEFAULT_SCAFFOLD_INSTRUCTIONS
from lens.domains.profiles.settings import normalize_agent_settings, profile_agent_settings, profile_auxiliaries
from lens.schemas import ProfileMeta, ScaffoldProfileMeta
from lens.schemas.profiles import ProfileOrigin, ProfileProvenance

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Internal type alias (avoid Any in public signatures where specific is known)
# ---------------------------------------------------------------------------

ProfileBundle = dict  # str-keyed dict representing a profile bundle


def profile_trace_summary(data: ProfileBundle | None) -> dict:
    """Return a compact log-safe summary of a profile bundle."""
    if not isinstance(data, dict):
        return {}
    scaffolds = data.get("scaffolds")
    configs = data.get("scaffold_configs")
    instructions = data.get("instructions")
    settings = data.get("agent_settings")
    return {
        "id": data.get("id"),
        "source_profile_id": data.get("source_profile_id"),
        "name": data.get("name"),
        "provider": data.get("provider"),
        "scaffold_profile_id": data.get("scaffold_profile_id"),
        "scaffold_count": len(scaffolds or []) if isinstance(scaffolds, list) else 0,
        "config_keys": sorted(configs.keys()) if isinstance(configs, dict) else [],
        "agent_setting_keys": sorted(settings.keys()) if isinstance(settings, dict) else [],
        "call_mode": data.get("call_mode"),
        "builtin": data.get("builtin"),
        "created_at": data.get("created_at"),
        "updated_at": data.get("updated_at"),
        "loaded_at": data.get("loaded_at"),
        "instruction_chars": len(instructions or "") if isinstance(instructions, str) else 0,
    }


# Internal alias for back-compat within this module
_profile_trace_summary = profile_trace_summary


# ---------------------------------------------------------------------------
# Scaffold profile hydration
# ---------------------------------------------------------------------------

def resolve_profile_scaffold_reference(
    data: ProfileBundle,
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
) -> ProfileBundle:
    """Return profile data with scaffold_profile_id resolved into scaffolds/configs.

    Saved agent profiles reference scaffold profiles. The embedded
    scaffolds/configs fields are a resolved cache for the current mutable
    profile.

    ``read_scaffold_profile`` must accept a profile id and return a dict or None
    (matches ``ProfileStore.read_scaffold_profile`` but decoupled here so this
    module carries no store singleton).
    """
    profile = dict(data)
    scaffold_profile_id = profile.get("scaffold_profile_id")
    if not isinstance(scaffold_profile_id, str) or not scaffold_profile_id:
        scaffold_profile_id = DEFAULT_SCAFFOLD_PROFILE_ID
        profile["scaffold_profile_id"] = scaffold_profile_id

    # Hydrate with default fields before reading the referenced scaffold profile
    scaffold_data = read_scaffold_profile(scaffold_profile_id)
    if scaffold_data is not None:
        profile["scaffolds"] = list(scaffold_data.get("scaffolds") or [])
        profile["scaffold_configs"] = scaffold_data.get("scaffold_configs") or {}
        profile["scaffold_profile_name"] = scaffold_data.get("name") or profile.get("scaffold_profile_name")
        profile["scaffold_instruction_profile_name"] = (
            scaffold_data.get("instruction_profile_name")
            or profile.get("scaffold_instruction_profile_name")
        )
        profile["scaffold_instructions"] = (
            scaffold_data.get("instructions")
            or profile.get("scaffold_instructions")
            or ""
        )
        profile["scaffold_profile_created_at"] = scaffold_data.get("created_at") or profile.get("scaffold_profile_created_at")
        profile["scaffold_profile_updated_at"] = scaffold_data.get("updated_at") or profile.get("scaffold_profile_updated_at")
    else:
        profile.setdefault("scaffolds", [])
        profile.setdefault("scaffold_configs", {})
    return profile


# Internal underscore alias used by normalise_profile_bundle below
_resolve_profile_scaffold_reference = resolve_profile_scaffold_reference


# ---------------------------------------------------------------------------
# Call-mode normalization
# ---------------------------------------------------------------------------

def normalise_call_mode(value: object) -> str | None:
    """Normalise a call-mode string to ``"call"`` or ``"stream"``; None for junk."""
    if not isinstance(value, str):
        return None
    match value.strip().lower():
        case "call" | "acall":
            return "call"
        # "events" is the consumption surface, not a mode — astream IS the
        # events surface with live chunks (streamchunk-cutover directive).
        case "stream" | "astream" | "events":
            return "stream"
        case _:
            return None


# ---------------------------------------------------------------------------
# Full bundle normalization
# ---------------------------------------------------------------------------

def normalise_profile_bundle(
    profile_id: str,
    bundle: ProfileBundle,
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
) -> ProfileBundle:
    """Return the canonical normalized form of a profile bundle."""
    out = _resolve_profile_scaffold_reference(dict(bundle), read_scaffold_profile)
    out["id"] = profile_id
    out["source_profile_id"] = profile_id
    out["call_mode"] = normalise_call_mode(out.get("call_mode")) or "call"
    out["agent_settings"] = normalize_agent_settings(
        out.get("agent_settings"),
        top_level_auxiliaries=out.get("auxiliaries"),
    )
    out.setdefault("builtin", False)
    # Defensive: malformed/extension-written bundles (e.g. project-concierge)
    # can omit timestamps. Default to 0 (= unknown) so ProfileBundle validation
    # never crashes get_active_profile, AND so a malformed bundle never falsely
    # wins most-recent active-profile resolution.
    out.setdefault("created_at", 0)
    out.setdefault("updated_at", 0)
    return out


def profile_auxiliaries_from_bundle(profile: ProfileBundle) -> dict:
    """Return the canonical auxiliary ref map for a bundle."""
    return profile_auxiliaries(profile)


# ---------------------------------------------------------------------------
# Semantic identity (for current-profile matching)
# ---------------------------------------------------------------------------

def semantic_profile_payload(
    data: ProfileBundle,
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
) -> dict:
    """Return the fields that make a current profile equal to a saved preset."""
    normalized = normalise_profile_bundle(
        str(data.get("source_profile_id") or data.get("id") or DEFAULT_PROFILE_ID),
        dict(data),
        read_scaffold_profile,
    )
    return {
        "name": normalized.get("name") or "",
        "provider": normalized.get("provider") or "",
        "scaffold_profile_id": normalized.get("scaffold_profile_id") or None,
        "instructions": normalized.get("instructions") or "",
        "scaffolds": list(normalized.get("scaffolds") or []),
        "scaffold_configs": normalized.get("scaffold_configs") or {},
        "call_mode": normalise_call_mode(normalized.get("call_mode")) or "call",
        "agent_settings": profile_agent_settings(normalized),
        "builtin": bool(normalized.get("builtin", False)),
    }


def profile_semantically_matches_saved(
    data: ProfileBundle,
    saved_profile_id: str,
    read_profile: Callable[[str], ProfileBundle | None],
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
) -> bool:
    saved = read_profile(saved_profile_id)
    if not isinstance(saved, dict):
        return False
    return (
        semantic_profile_payload(data, read_scaffold_profile)
        == semantic_profile_payload(saved, read_scaffold_profile)
    )


def matching_saved_profile_id(
    data: ProfileBundle,
    profile_ids: list[str],
    read_profile: Callable[[str], ProfileBundle | None],
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
    preferred_profile_id: str | None = None,
) -> str | None:
    if preferred_profile_id and profile_semantically_matches_saved(
        data, preferred_profile_id, read_profile, read_scaffold_profile
    ):
        return preferred_profile_id
    for pid in profile_ids:
        if preferred_profile_id and pid == preferred_profile_id:
            continue
        if profile_semantically_matches_saved(data, pid, read_profile, read_scaffold_profile):
            return pid
    return None


def current_profile_identity(
    data: ProfileBundle,
    source_profile_id: str | None,
    profile_ids: list[str],
    read_profile: Callable[[str], ProfileBundle | None],
    read_scaffold_profile: Callable[[str], ProfileBundle | None],
) -> tuple[str, str | None, bool]:
    matched = matching_saved_profile_id(
        data, profile_ids, read_profile, read_scaffold_profile, source_profile_id
    )
    if matched:
        return matched, matched, True
    encoded = json.dumps(
        semantic_profile_payload(data, read_scaffold_profile),
        sort_keys=True,
        separators=(",", ":"),
    )
    digest = hashlib.sha1(encoded.encode("utf-8")).hexdigest()[:12]
    return f"current:{digest}", None, False


# ---------------------------------------------------------------------------
# Meta projections
# ---------------------------------------------------------------------------

def legacy_origin_from_id(profile_id: str) -> ProfileOrigin:
    """Backfill heuristic for profiles written before provenance existed:
    `lens-`-prefixed built-ins are extension-owned, other `:`-namespaced ids
    (e.g. `project-concierge:<id>`) are system-owned, bare ids are the user's."""
    if profile_id.startswith("lens-"):
        return "extension"
    if ":" in profile_id:
        return "system"
    return "user"


def resolve_profile_origin(profile_id: str, data: ProfileBundle | None) -> ProfileOrigin:
    """The single source of truth for "who owns this profile": the stored `extra`
    provenance when present, else the legacy id heuristic (backfill-on-read).
    Shared by the picker projection and the active-pointer guard so they agree."""
    provenance = ProfileProvenance.from_extra((data or {}).get("extra"))
    if provenance is not None:
        return provenance.origin
    return legacy_origin_from_id(profile_id)


def profile_to_meta(profile: ProfileBundle) -> ProfileMeta:
    return ProfileMeta(
        id=profile.get("id", ""),
        name=profile.get("name", "(unnamed)"),
        provider=profile.get("provider", "?"),
        scaffold_profile_id=profile.get("scaffold_profile_id"),
        scaffolds=profile.get("scaffolds", []),
        origin=resolve_profile_origin(profile.get("id", ""), profile),
        created_at=profile.get("created_at", 0),
        updated_at=profile.get("updated_at", 0),
    )


def profile_metadata_to_meta(profile_id: str, profile: ProfileBundle) -> ProfileMeta:
    scaffold_profile_id = profile.get("scaffold_profile_id")
    if not isinstance(scaffold_profile_id, str) or not scaffold_profile_id:
        scaffold_profile_id = None
    return ProfileMeta(
        id=profile_id,
        name=profile.get("name") or "(unnamed)",
        provider=profile.get("provider") or "?",
        scaffold_profile_id=scaffold_profile_id,
        scaffolds=list(profile.get("scaffolds") or []),
        origin=resolve_profile_origin(profile_id, profile),
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
    )


def scaffold_profile_to_meta(profile: ProfileBundle) -> ScaffoldProfileMeta:
    return ScaffoldProfileMeta(
        id=profile.get("id", ""),
        name=profile.get("name", "(unnamed)"),
        scaffolds=list(profile.get("scaffolds") or []),
        instruction_profile_name=profile.get("instruction_profile_name") or None,
        created_at=int(profile.get("created_at") or 0),
        updated_at=int(profile.get("updated_at") or 0),
        builtin=bool(profile.get("builtin", False)),
    )


def hydrate_scaffold_profile(
    profile_id: str,
    data: ProfileBundle | None,
) -> ProfileBundle | None:
    """Backfill scaffold profile defaults. Returns None when data is None."""
    if data is None:
        return None
    out = dict(data)
    out.setdefault("scaffolds", [])
    out.setdefault("scaffold_configs", {})
    out.setdefault("instruction_profile_name", "Default scaffold instructions")
    out.setdefault("instructions", DEFAULT_SCAFFOLD_INSTRUCTIONS)
    out.setdefault("builtin", False)
    return out
