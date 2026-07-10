"""Provider/model catalog construction for Lens."""

from __future__ import annotations

import logging
import os
from typing import Any

from egregore.providers import catalog

logger = logging.getLogger(__name__)


def _has_credentials(env_vars: list[str]) -> bool:
    """Usable if the provider declares no auth env, or one declared var is set.

    Auth env vars come from the catalog provider row (models.dev), so no per-provider
    key map is maintained here.
    """
    if not env_vars:
        return True
    return any(os.environ.get(v) for v in env_vars)


def context_window_for_provider(provider: str | None) -> int | None:
    """The model's context window from the models.dev catalog, or None.

    ``provider`` is the session-meta string ``"<runtime>:<model>"`` (or a bare
    model id). Windows live on catalog OFFERINGS; prefer the offering whose
    provider matches the runtime prefix, else the first offering that reports
    one. None when the catalog doesn't know — the brief renders no denominator
    rather than a plausible guess.
    """
    if not provider:
        return None
    runtime_prefix, _, model_segment = provider.partition(":")
    model_id = model_segment or runtime_prefix
    if not model_id:
        return None
    model = catalog.get_model(model_id)
    offerings = list(getattr(model, "offerings", None) or []) if model else []
    if not offerings:
        return None
    preferred = [
        offering
        for offering in offerings
        if model_segment and getattr(offering, "provider_id", None) == runtime_prefix
    ]
    for offering in preferred + offerings:
        limit = getattr(offering, "limit_context", None)
        if isinstance(limit, int) and limit > 0:
            return limit
    return None


def apply_context_window(meta: dict[str, Any]) -> None:
    """Stamp ``context_window`` onto a session meta dict when the catalog
    reports one for its provider. Mutates in place; absent provider or unknown
    model leaves the meta untouched (honesty rule)."""
    window = context_window_for_provider(
        meta.get("provider") if isinstance(meta.get("provider"), str) else None
    )
    if window is not None:
        meta["context_window"] = window


def _capability_flags(model_id: str) -> dict[str, bool]:
    """Capability flags for a model from the catalog (consume, don't guess).

    Used for the OAuth-bridge models, whose underlying model lives in the catalog under
    the vendor provider. Premium OAuth models are multimodal/reasoning/tool-capable, so
    default to True when the catalog has no row for the id.
    """
    model = catalog.get_model(model_id)
    if model is None:
        return {"attachment": True, "reasoning": True, "tool_call": True}
    return {
        "attachment": model.attachment,
        "reasoning": model.reasoning,
        "tool_call": model.tool_call,
    }


try:
    import egregore_claude_code as _cc
    logger.info("[lens] egregore-claude-code extension loaded")
except ImportError:
    _cc = None
    logger.info("[lens] egregore-claude-code not installed; claude-code disabled")

try:
    import egregore_codex as _codex
    logger.info("[lens] egregore-codex extension loaded")
except ImportError:
    _codex = None
    logger.info("[lens] egregore-codex not installed; codex disabled")

try:
    import egregore_gemini_cli as _gemini
    logger.info("[lens] egregore-gemini-cli extension loaded")
except ImportError:
    _gemini = None
    logger.info("[lens] egregore-gemini-cli not installed; gemini-cli disabled")


def build_catalog() -> list[dict[str, Any]]:
    """Group every models.dev catalog model by provider, plus installed OAuth bridges."""
    offerings_by_provider: dict[str, list[Any]] = {}
    for model in catalog.list_models():
        for offering in model.offerings:
            offerings_by_provider.setdefault(offering.provider_id, []).append(offering)

    groups: list[dict[str, Any]] = []
    for provider in catalog.list_providers():
        offerings = offerings_by_provider.get(provider.id, [])
        entries: list[dict[str, Any]] = [
            {
                "id": offering.ref,
                "label": offering.name or offering.model_id,
                "model": offering.model_id,
                "attachment": offering.attachment,
                "reasoning": offering.reasoning,
                "tool_call": offering.tool_call,
            }
            for offering in offerings
        ]
        if not entries:
            continue
        entries.sort(key=lambda entry: entry["id"])
        groups.append({
            "provider": provider.id,
            "available": _has_credentials(provider.env),
            "models": entries,
        })

    if _cc is not None and _cc.claude_code_oauth_available():
        if hasattr(_cc, "available_models"):
            try:
                creds = _cc.read_claude_code_credentials() or {}
                token = creds.get("accessToken") or creds.get("access_token")
                cc_models = _cc.available_models(auth_token=token)
            except Exception:
                cc_models = list(_cc.OAUTH_ELIGIBLE_MODELS)
        else:
            cc_models = list(_cc.OAUTH_ELIGIBLE_MODELS)
        groups.append({
            "provider": "claude-code",
            "available": True,
            "models": [
                {
                    "id": f"claude-code:{model['name']}",
                    "label": model["label"] + " (Claude Code login)",
                    "model": model["name"],
                    **_capability_flags(model["name"]),
                }
                for model in cc_models
            ],
        })

    if _codex is not None and _codex.codex_oauth_available():
        groups.append({
            "provider": "codex",
            "available": True,
            "models": [
                {
                    "id": f"codex:{model['name']}",
                    "label": model["label"] + " (Codex login)",
                    "model": model["name"],
                    **_capability_flags(model["name"]),
                }
                for model in _codex.CODEX_OAUTH_ELIGIBLE_MODELS
            ],
        })

    if _gemini is not None and _gemini.gemini_oauth_available():
        groups.append({
            "provider": "gemini-cli",
            "available": True,
            "models": [
                {
                    "id": f"gemini-cli:{model['name']}",
                    "label": model["label"] + " (Gemini CLI login)",
                    "model": model["name"],
                    **_capability_flags(model["name"]),
                }
                for model in _gemini.GEMINI_OAUTH_ELIGIBLE_MODELS
            ],
        })

    groups.sort(key=lambda group: (not group["available"], group["provider"]))
    return groups
