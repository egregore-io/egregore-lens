"""Provider/model catalog construction for Lens."""

from __future__ import annotations

import logging
import os
from typing import Any

from egregore.providers.data import data_manager

logger = logging.getLogger(__name__)


_PROVIDER_ENV_VARS: dict[str, list[str]] = {
    "openai": ["OPENAI_API_KEY"],
    "anthropic": ["ANTHROPIC_API_KEY"],
    "google": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "openrouter": ["OPENROUTER_API_KEY"],
    "groq": ["GROQ_API_KEY"],
    "xai": ["XAI_API_KEY"],
    "mistral": ["MISTRAL_API_KEY"],
    "cohere": ["COHERE_API_KEY"],
    "deepseek": ["DEEPSEEK_API_KEY"],
    "perplexity": ["PERPLEXITYAI_API_KEY", "PERPLEXITY_API_KEY"],
    "fireworks": ["FIREWORKS_AI_API_KEY", "FIREWORKS_API_KEY"],
    "together": ["TOGETHERAI_API_KEY", "TOGETHER_API_KEY"],
    "cerebras": ["CEREBRAS_API_KEY"],
    "moonshot": ["MOONSHOT_API_KEY"],
    "sambanova": ["SAMBANOVA_API_KEY"],
    "opencode": ["OPENCODE_API_KEY"],
    "opencodego": ["OPENCODE_API_KEY"],
}


def _provider_available(provider: str) -> bool:
    candidates = _PROVIDER_ENV_VARS.get(provider)
    if candidates is None:
        return True
    return any(os.environ.get(v) for v in candidates)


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
    """Group Egregore models by provider, including installed OAuth bridges."""
    by_provider = data_manager.list_models()

    groups: list[dict[str, Any]] = []
    for provider, models in by_provider.items():
        entries: list[dict[str, Any]] = []
        for model in models:
            name = model.get("name") or ""
            if not name:
                continue
            entries.append({
                "id": f"{provider}:{name}",
                "label": model.get("display_name") or name,
                "model": name,
            })
        if not entries:
            continue
        entries.sort(key=lambda entry: entry["id"])
        groups.append({
            "provider": provider,
            "available": _provider_available(provider),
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
