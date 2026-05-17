"""Projection helpers from Lens profile bundles to Egregore profiles."""

from __future__ import annotations

from typing import Any

from lens.profile_settings import normalize_agent_settings


_KNOWN_AGENT_SETTING_KEYS = {
    "api_call_delay",
    "auxiliaries",
    "max_tool_executions",
    "max_tool_hops",
    "reasoning",
    "reasoning_effort",
    "token_budget",
    "tool_retention",
}


def split_provider_surface(surface: Any) -> tuple[str | None, str | None]:
    """Split a Lens provider surface into Egregore provider/profile + model.

    Lens historically stores provider as either ``provider`` or
    ``provider:model``. Egregore profiles keep those as separate fields.
    """
    if not isinstance(surface, str):
        return None, None
    raw = surface.strip()
    if not raw:
        return None, None
    if ":" not in raw:
        return raw, None
    provider, model = raw.split(":", 1)
    provider = provider.strip()
    model = model.strip()
    return provider or None, model or None


def project_scaffold_profile_to_egregore(
    profile_id: str,
    data: dict[str, Any],
) -> dict[str, Any]:
    configs = data.get("scaffold_configs")
    if not isinstance(configs, dict):
        configs = {}

    mounts: dict[str, dict[str, Any]] = {}
    for value in data.get("scaffolds") or []:
        scaffold_id = str(value).strip()
        if not scaffold_id:
            continue
        settings = configs.get(scaffold_id)
        mounts[scaffold_id] = {
            "type": scaffold_id,
            "enabled": True,
            "settings": dict(settings) if isinstance(settings, dict) else {},
        }

    return {
        "id": profile_id,
        "kind": "scaffold_profile",
        "display_name": data.get("name") or data.get("display_name") or profile_id,
        "description": data.get("description"),
        "scaffolds": mounts,
        "settings": {
            "instruction_profile_name": data.get("instruction_profile_name"),
            "instructions": data.get("instructions") or "",
        },
    }


def project_agent_profile_to_egregore(
    profile_id: str,
    bundle: dict[str, Any],
) -> dict[str, Any]:
    settings = normalize_agent_settings(
        bundle.get("agent_settings"),
        top_level_auxiliaries=bundle.get("auxiliaries"),
    )

    provider_profile, model = split_provider_surface(bundle.get("provider"))
    auxiliaries = settings.get("auxiliaries")
    extra_settings = {
        key: value
        for key, value in settings.items()
        if key not in _KNOWN_AGENT_SETTING_KEYS
    }

    scaffold_profile = (
        bundle.get("scaffold_profile_id")
        or bundle.get("scaffold_profile")
        or "default"
    )

    return {
        "id": profile_id,
        "kind": "agent_profile",
        "display_name": bundle.get("name") or bundle.get("display_name") or profile_id,
        "provider_profile": provider_profile,
        "model": model,
        "call_mode": bundle.get("call_mode") or "call",
        "reasoning_effort": settings.get("reasoning_effort") or "auto",
        "instructions": bundle.get("instructions") or "",
        "scaffold_profile": scaffold_profile,
        "scaffold_instruction_profile": bundle.get("scaffold_instruction_profile_name"),
        "auxiliaries": dict(auxiliaries) if isinstance(auxiliaries, dict) else {},
        "max_tool_executions": settings.get("max_tool_executions"),
        "max_tool_hops": settings.get("max_tool_hops"),
        "tool_retention": settings.get("tool_retention"),
        "token_budget": settings.get("token_budget"),
        "api_call_delay": settings.get("api_call_delay"),
        "reasoning": bool(settings.get("reasoning", False)),
        "settings": extra_settings,
    }
