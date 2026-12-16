"""LiteLLM-inspired default model pricing catalog and lightweight team config store."""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Literal

from lens.appspace import resolve_lens_data_home
from lens.domains.analytics.schemas import AnalyticsConfig, ModelPriceRate

ANALYTICS_CONFIG_FILENAME = "analytics-config.json"
MAX_CONFIG_BYTES = 128 * 1024
MAX_PRICE_OVERRIDES = 256
MAX_BUDGET_RULES = 128

_CONFIG_LOCK = threading.RLock()

# Reference list-price USD per 1M tokens. Unknown models return None (never fake $0).
BUILTIN_MODEL_PRICES: dict[str, ModelPriceRate] = {
    # Anthropic Claude
    "claude-opus-4-6": ModelPriceRate(
        inputPerMillionUsd=15.0,
        outputPerMillionUsd=75.0,
        cacheReadPerMillionUsd=1.5,
        cacheCreationPerMillionUsd=18.75,
        source="builtin",
    ),
    "claude-opus-4-5": ModelPriceRate(
        inputPerMillionUsd=15.0,
        outputPerMillionUsd=75.0,
        cacheReadPerMillionUsd=1.5,
        cacheCreationPerMillionUsd=18.75,
        source="builtin",
    ),
    "claude-opus-4": ModelPriceRate(
        inputPerMillionUsd=15.0,
        outputPerMillionUsd=75.0,
        cacheReadPerMillionUsd=1.5,
        cacheCreationPerMillionUsd=18.75,
        source="builtin",
    ),
    "claude-sonnet-4-6": ModelPriceRate(
        inputPerMillionUsd=3.0,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.3,
        cacheCreationPerMillionUsd=3.75,
        source="builtin",
    ),
    "claude-sonnet-4-5": ModelPriceRate(
        inputPerMillionUsd=3.0,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.3,
        cacheCreationPerMillionUsd=3.75,
        source="builtin",
    ),
    "claude-sonnet-4": ModelPriceRate(
        inputPerMillionUsd=3.0,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.3,
        cacheCreationPerMillionUsd=3.75,
        source="builtin",
    ),
    "claude-3-7-sonnet": ModelPriceRate(
        inputPerMillionUsd=3.0,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.3,
        cacheCreationPerMillionUsd=3.75,
        source="builtin",
    ),
    "claude-3-5-sonnet": ModelPriceRate(
        inputPerMillionUsd=3.0,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.3,
        cacheCreationPerMillionUsd=3.75,
        source="builtin",
    ),
    "claude-haiku-4-5": ModelPriceRate(
        inputPerMillionUsd=0.8,
        outputPerMillionUsd=4.0,
        cacheReadPerMillionUsd=0.08,
        cacheCreationPerMillionUsd=1.0,
        source="builtin",
    ),
    "claude-3-5-haiku": ModelPriceRate(
        inputPerMillionUsd=0.8,
        outputPerMillionUsd=4.0,
        cacheReadPerMillionUsd=0.08,
        cacheCreationPerMillionUsd=1.0,
        source="builtin",
    ),
    # OpenAI / Codex
    "gpt-5.4": ModelPriceRate(
        inputPerMillionUsd=2.5,
        outputPerMillionUsd=15.0,
        cacheReadPerMillionUsd=0.25,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-5.3-codex": ModelPriceRate(
        inputPerMillionUsd=2.0,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=0.2,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-5.2-codex": ModelPriceRate(
        inputPerMillionUsd=2.0,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=0.2,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-5-codex": ModelPriceRate(
        inputPerMillionUsd=1.25,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=0.125,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-5": ModelPriceRate(
        inputPerMillionUsd=1.25,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=0.125,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-5-mini": ModelPriceRate(
        inputPerMillionUsd=0.25,
        outputPerMillionUsd=2.0,
        cacheReadPerMillionUsd=0.025,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-4.1": ModelPriceRate(
        inputPerMillionUsd=2.0,
        outputPerMillionUsd=8.0,
        cacheReadPerMillionUsd=0.5,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gpt-4o": ModelPriceRate(
        inputPerMillionUsd=2.5,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=1.25,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "o3": ModelPriceRate(
        inputPerMillionUsd=2.0,
        outputPerMillionUsd=8.0,
        cacheReadPerMillionUsd=0.5,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "o4-mini": ModelPriceRate(
        inputPerMillionUsd=1.1,
        outputPerMillionUsd=4.4,
        cacheReadPerMillionUsd=0.275,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    # Google / Antigravity
    "gemini-2.5-pro": ModelPriceRate(
        inputPerMillionUsd=1.25,
        outputPerMillionUsd=10.0,
        cacheReadPerMillionUsd=0.31,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gemini-2.5-flash": ModelPriceRate(
        inputPerMillionUsd=0.3,
        outputPerMillionUsd=2.5,
        cacheReadPerMillionUsd=0.075,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gemini-3-pro": ModelPriceRate(
        inputPerMillionUsd=2.0,
        outputPerMillionUsd=12.0,
        cacheReadPerMillionUsd=0.5,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "gemini-3-flash": ModelPriceRate(
        inputPerMillionUsd=0.5,
        outputPerMillionUsd=3.0,
        cacheReadPerMillionUsd=0.125,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    # DeepSeek
    "deepseek-v4-flash": ModelPriceRate(
        inputPerMillionUsd=0.27,
        outputPerMillionUsd=1.1,
        cacheReadPerMillionUsd=0.07,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
    "deepseek-chat": ModelPriceRate(
        inputPerMillionUsd=0.27,
        outputPerMillionUsd=1.1,
        cacheReadPerMillionUsd=0.07,
        cacheCreationPerMillionUsd=0.0,
        source="builtin",
    ),
}

_PREFIX_RE = re.compile(r"^(?:anthropic|openai|google|models|vertex|bedrock|us\.anthropic|eu\.anthropic)[/.:]", re.IGNORECASE)
_DATE_OR_TAG_SUFFIX_RE = re.compile(r"(?:-\d{8}|-\d{4}-\d{2}-\d{2}|@\d{8}|-preview(?:-\d{2}-\d{2})?|-latest|:generate.*)$", re.IGNORECASE)


def normalize_model_key(model: str | None) -> str:
    if not model:
        return ""
    cleaned = model.strip().lower()
    if not cleaned:
        return ""
    while True:
        nxt = _PREFIX_RE.sub("", cleaned)
        if nxt == cleaned:
            break
        cleaned = nxt
    return cleaned


def resolve_model_price(
    model: str | None,
    config: AnalyticsConfig,
) -> tuple[ModelPriceRate | None, Literal["builtin", "custom", "unpriced"]]:
    """Resolve pricing rate for a model ID: exact custom -> prefix custom -> exact builtin -> prefix builtin."""
    if not model or not model.strip():
        return None, "unpriced"

    raw_lower = model.strip().lower()
    norm = normalize_model_key(model)
    stripped = _DATE_OR_TAG_SUFFIX_RE.sub("", norm)

    # 1. Custom overrides (exact, normalized, stripped, or longest prefix)
    if config.model_price_overrides:
        custom_map = {k.strip().lower(): v for k, v in config.model_price_overrides.items() if k.strip()}
        for candidate in (raw_lower, norm, stripped):
            if candidate and candidate in custom_map:
                rate = custom_map[candidate].model_copy(update={"source": "custom"})
                return rate, "custom"
        best_prefix = ""
        for key in custom_map:
            if (norm.startswith(key) or stripped.startswith(key)) and len(key) > len(best_prefix):
                best_prefix = key
        if best_prefix:
            rate = custom_map[best_prefix].model_copy(update={"source": "custom"})
            return rate, "custom"

    # 2. Builtin catalog (exact, normalized, stripped, or longest prefix)
    for candidate in (raw_lower, norm, stripped):
        if candidate and candidate in BUILTIN_MODEL_PRICES:
            return BUILTIN_MODEL_PRICES[candidate], "builtin"

    best_builtin = ""
    for key in BUILTIN_MODEL_PRICES:
        if (norm.startswith(key) or stripped.startswith(key)) and len(key) > len(best_builtin):
            best_builtin = key
    if best_builtin:
        return BUILTIN_MODEL_PRICES[best_builtin], "builtin"

    return None, "unpriced"


def compute_request_cost_usd(
    *,
    model: str | None,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_creation_tokens: int,
    config: AnalyticsConfig,
) -> tuple[float | None, Literal["builtin", "custom", "unpriced"]]:
    rate, source = resolve_model_price(model, config)
    if rate is None:
        return None, "unpriced"
    cost = (
        max(0, input_tokens) * rate.input_per_million_usd
        + max(0, output_tokens) * rate.output_per_million_usd
        + max(0, cache_read_tokens) * rate.cache_read_per_million_usd
        + max(0, cache_creation_tokens) * rate.cache_creation_per_million_usd
    ) / 1_000_000.0
    if not math.isfinite(cost):
        return None, "unpriced"
    return round(cost, 8), source


def analytics_config_path(data_home: Path | None = None) -> Path:
    root = data_home if data_home is not None else resolve_lens_data_home()
    return root / ANALYTICS_CONFIG_FILENAME


def _validate_config_bounds(config: AnalyticsConfig) -> AnalyticsConfig:
    if len(config.model_price_overrides) > MAX_PRICE_OVERRIDES:
        raise ValueError(f"At most {MAX_PRICE_OVERRIDES} custom model price overrides are allowed.")
    if len(config.budgets) > MAX_BUDGET_RULES:
        raise ValueError(f"At most {MAX_BUDGET_RULES} budget rules are allowed.")
    seen_ids: set[str] = set()
    for rule in config.budgets:
        if rule.id in seen_ids:
            raise ValueError(f"Duplicate budget rule id: {rule.id}")
        seen_ids.add(rule.id)
        if not math.isfinite(rule.limit_usd) or not math.isfinite(rule.warn_at_pct):
            raise ValueError(f"Non-finite budget limit on rule {rule.id}")
    normalized_overrides: dict[str, ModelPriceRate] = {}
    for key, rate in config.model_price_overrides.items():
        cleaned_key = key.strip()
        if not cleaned_key or len(cleaned_key) > 128:
            raise ValueError("Model price override key must be 1..128 characters.")
        for val in (
            rate.input_per_million_usd,
            rate.output_per_million_usd,
            rate.cache_read_per_million_usd,
            rate.cache_creation_per_million_usd,
        ):
            if not math.isfinite(val):
                raise ValueError(f"Non-finite price rate for model {cleaned_key}")
        normalized_overrides[cleaned_key] = rate.model_copy(update={"source": "custom"})
    return config.model_copy(update={"model_price_overrides": normalized_overrides})


def load_analytics_config(config_path: Path | None = None) -> AnalyticsConfig:
    path = config_path if config_path is not None else analytics_config_path()
    with _CONFIG_LOCK:
        if path.is_symlink() or not path.is_file():
            return AnalyticsConfig()
        try:
            raw_bytes = path.read_bytes()
            if len(raw_bytes) > MAX_CONFIG_BYTES:
                return AnalyticsConfig()
            parsed = json.loads(raw_bytes.decode("utf-8"))
            return _validate_config_bounds(AnalyticsConfig.model_validate(parsed))
        except Exception:
            return AnalyticsConfig()


def save_analytics_config(
    config: AnalyticsConfig,
    config_path: Path | None = None,
) -> AnalyticsConfig:
    validated = _validate_config_bounds(config)
    path = config_path if config_path is not None else analytics_config_path()
    with _CONFIG_LOCK:
        if path.is_symlink():
            raise ValueError("Refusing to write analytics config through symlink.")
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(validated.model_dump(by_alias=True), indent=2, sort_keys=True) + "\n"
        encoded = payload.encode("utf-8")
        if len(encoded) > MAX_CONFIG_BYTES:
            raise ValueError("Analytics config exceeds maximum allowed size.")
        fd, tmp_name = tempfile.mkstemp(prefix=".analytics-config-", suffix=".tmp", dir=str(path.parent))
        tmp_path = Path(tmp_name)
        try:
            os.chmod(tmp_path, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, path)
            os.chmod(path, 0o600)
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
    return validated
