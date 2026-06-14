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


try:
    import egregore_claude_code as _cc
    logger.info("[lens] egregore-claude-code extension loaded")
except ImportError:
    _cc = None
    logger.info("[lens] egregore-claude-code not installed; anthropic-oauth disabled")

try:
    import egregore_codex as _codex
    logger.info("[lens] egregore-codex extension loaded")
except ImportError:
    _codex = None
    logger.info("[lens] egregore-codex not installed; codex-oauth disabled")

try:
    import egregore_gemini_cli as _gemini
    logger.info("[lens] egregore-gemini-cli extension loaded")
except ImportError:
    _gemini = None
    logger.info("[lens] egregore-gemini-cli not installed; gemini-oauth disabled")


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
            "provider": "anthropic-oauth",
            "available": True,
            "models": [
                {
                    "id": f"anthropic-oauth:{model['name']}",
                    "label": model["label"] + " (Claude Code login)",
                    "model": model["name"],
                }
                for model in cc_models
            ],
        })

    if _codex is not None and _codex.codex_oauth_available():
        groups.append({
            "provider": "codex-oauth",
            "available": True,
            "models": [
                {
                    "id": f"codex-oauth:{model['name']}",
                    "label": model["label"] + " (Codex login)",
                    "model": model["name"],
                }
                for model in _codex.CODEX_OAUTH_ELIGIBLE_MODELS
            ],
        })

    if _gemini is not None and _gemini.gemini_oauth_available():
        groups.append({
            "provider": "gemini-oauth",
            "available": True,
            "models": [
                {
                    "id": f"gemini-oauth:{model['name']}",
                    "label": model["label"] + " (Gemini CLI login)",
                    "model": model["name"],
                }
                for model in _gemini.GEMINI_OAUTH_ELIGIBLE_MODELS
            ],
        })

    groups.sort(key=lambda group: (not group["available"], group["provider"]))
    return groups
