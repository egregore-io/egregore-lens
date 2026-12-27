"""Provider/model catalog construction for Lens."""

from __future__ import annotations

import json
import logging
import os
import secrets
import stat
import threading
import time
from pathlib import Path
from typing import Any

from lens.platform_support import private_file_mode

logger = logging.getLogger(__name__)

PROVIDER_CATALOG_CACHE_FILENAME = "provider-catalog-cache.json"
PROVIDER_CATALOG_REFRESH_TTL_SEC = 6 * 3600
_PROVIDER_CATALOG_CACHE_MAX_BYTES = 8 * 1024 * 1024
_PROVIDER_CATALOG_CACHE_VERSION = 1

_CACHE_LOCK = threading.RLock()
_MEMORY_CACHE: tuple[str, float, list[dict[str, Any]]] | None = None

_extensions_loaded = False
_cc_mod: Any = None
_codex_mod: Any = None
_gemini_mod: Any = None


def _get_catalog() -> Any:
    """Lazily import egregore's provider catalog on first use."""
    from lens.appspace import configure_egregore_appspace

    configure_egregore_appspace()
    from egregore.providers import catalog

    return catalog


def _ensure_extensions_loaded() -> None:
    global _extensions_loaded, _cc_mod, _codex_mod, _gemini_mod
    if _extensions_loaded:
        return
    _extensions_loaded = True
    try:
        import egregore_claude_code as _cc

        _cc_mod = _cc
        logger.info("[lens] egregore-claude-code extension loaded")
    except ImportError:
        _cc_mod = None
        logger.info("[lens] egregore-claude-code not installed; claude-code disabled")

    try:
        import egregore_codex as _codex

        _codex_mod = _codex
        logger.info("[lens] egregore-codex extension loaded")
    except ImportError:
        _codex_mod = None
        logger.info("[lens] egregore-codex not installed; codex disabled")

    try:
        import egregore_gemini_cli as _gemini

        _gemini_mod = _gemini
        logger.info("[lens] egregore-gemini-cli extension loaded")
    except ImportError:
        _gemini_mod = None
        logger.info("[lens] egregore-gemini-cli not installed; gemini-cli disabled")


def __getattr__(name: str) -> Any:
    if name in ("_cc", "_codex", "_gemini"):
        _ensure_extensions_loaded()
        return {"_cc": _cc_mod, "_codex": _codex_mod, "_gemini": _gemini_mod}[name]
    if name == "catalog":
        return _get_catalog()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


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
    try:
        model = _get_catalog().get_model(model_id)
    except (ImportError, RuntimeError):
        return None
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
    try:
        model = _get_catalog().get_model(model_id)
    except (ImportError, RuntimeError):
        return {"attachment": True, "reasoning": True, "tool_call": True}
    if model is None:
        return {"attachment": True, "reasoning": True, "tool_call": True}
    return {
        "attachment": model.attachment,
        "reasoning": model.reasoning,
        "tool_call": model.tool_call,
    }


def _build_catalog_entries() -> list[dict[str, Any]]:
    """Build provider catalog entries including auth metadata for disk caching."""
    try:
        catalog = _get_catalog()
    except (ImportError, RuntimeError):
        return []
    _ensure_extensions_loaded()
    _cc = _cc_mod
    _codex = _codex_mod
    _gemini = _gemini_mod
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
        env_vars = [str(v) for v in (provider.env or []) if isinstance(v, str) and v]
        groups.append({
            "provider": provider.id,
            "env_vars": env_vars,
            "oauth": False,
            "available": _has_credentials(env_vars),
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
            "env_vars": [],
            "oauth": True,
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
            "env_vars": [],
            "oauth": True,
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
            "env_vars": [],
            "oauth": True,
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


def _project_catalog_groups(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Project cached/built entries into the wire catalog shape with live env checks."""
    out: list[dict[str, Any]] = []
    for entry in entries:
        is_oauth = bool(entry.get("oauth"))
        env_vars = entry.get("env_vars")
        if is_oauth:
            available = bool(entry.get("available", True))
        elif isinstance(env_vars, list):
            available = _has_credentials([str(v) for v in env_vars])
        else:
            available = bool(entry.get("available", False))
        out.append({
            "provider": entry["provider"],
            "available": available,
            "models": entry["models"],
        })
    out.sort(key=lambda group: (not group["available"], group["provider"]))
    return out


def _catalog_cache_path() -> Path:
    from lens.stores import scaffold_cache

    return scaffold_cache.UI_CACHE_DB_PATH.parent / PROVIDER_CATALOG_CACHE_FILENAME


def _write_catalog_cache(path: Path, entries: list[dict[str, Any]], *, updated_at: float) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_symlink():
            return
        payload = json.dumps(
            {
                "version": _PROVIDER_CATALOG_CACHE_VERSION,
                "updatedAt": updated_at,
                "groups": entries,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        if len(payload) > _PROVIDER_CATALOG_CACHE_MAX_BYTES:
            return
        tmp_path = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(tmp_path), flags, 0o600)
        try:
            try:
                private_file_mode(fd)
            except OSError:
                pass
            view = memoryview(payload)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
        except Exception:
            try:
                os.close(fd)
            finally:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            raise
        os.close(fd)
        try:
            os.replace(str(tmp_path), str(path))
        except Exception:
            try:
                tmp_path.unlink()
            except OSError:
                pass
            raise
    except Exception:
        logger.debug("provider catalog cache write skipped", exc_info=True)


def _read_catalog_cache_file(path: Path) -> tuple[float, list[dict[str, Any]]] | None:
    if not path.exists() or path.is_symlink():
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > _PROVIDER_CATALOG_CACHE_MAX_BYTES:
            return None
        raw = os.read(fd, _PROVIDER_CATALOG_CACHE_MAX_BYTES + 1)
        if not raw or len(raw) > _PROVIDER_CATALOG_CACHE_MAX_BYTES:
            return None
    except OSError:
        return None
    finally:
        os.close(fd)
    try:
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or data.get("version") != _PROVIDER_CATALOG_CACHE_VERSION:
            return None
        updated_at = float(data.get("updatedAt") or 0.0)
        raw_groups = data.get("groups")
        if not isinstance(raw_groups, list) or not raw_groups:
            return None
        for entry in raw_groups:
            if not isinstance(entry, dict) or not isinstance(entry.get("provider"), str) or not isinstance(entry.get("models"), list):
                return None
        return updated_at, raw_groups
    except Exception:
        return None


def read_cached_provider_catalog(*, now: float | None = None) -> tuple[list[dict[str, Any]], bool] | None:
    """Return ``(groups, is_stale)`` from RAM or disk cache without importing egregore."""
    global _MEMORY_CACHE
    path = _catalog_cache_path()
    cache_key = str(path.resolve(strict=False))
    ts_now = time.time() if now is None else float(now)
    with _CACHE_LOCK:
        if _MEMORY_CACHE is not None and _MEMORY_CACHE[0] == cache_key:
            updated_at, entries = _MEMORY_CACHE[1], _MEMORY_CACHE[2]
            is_stale = (ts_now - updated_at) >= PROVIDER_CATALOG_REFRESH_TTL_SEC
            return _project_catalog_groups(entries), is_stale
    disk = _read_catalog_cache_file(path)
    if disk is None:
        return None
    updated_at, entries = disk
    with _CACHE_LOCK:
        _MEMORY_CACHE = (cache_key, updated_at, entries)
    is_stale = (ts_now - updated_at) >= PROVIDER_CATALOG_REFRESH_TTL_SEC
    return _project_catalog_groups(entries), is_stale


def build_and_cache_catalog(*, refresh_network: bool = False) -> list[dict[str, Any]]:
    """Build the provider catalog (optionally refreshing models.dev) and update cache."""
    global _MEMORY_CACHE
    if refresh_network:
        try:
            _get_catalog().refresh(force=True)
            logger.info("models.dev catalog refreshed")
        except Exception:
            logger.exception("models.dev catalog refresh raised")
    entries = _build_catalog_entries()
    now = time.time()
    path = _catalog_cache_path()
    cache_key = str(path.resolve(strict=False))
    with _CACHE_LOCK:
        _MEMORY_CACHE = (cache_key, now, entries)
    _write_catalog_cache(path, entries, updated_at=now)
    return _project_catalog_groups(entries)


def reset_provider_catalog_cache_for_tests() -> None:
    global _MEMORY_CACHE
    with _CACHE_LOCK:
        _MEMORY_CACHE = None


def build_catalog() -> list[dict[str, Any]]:
    """Group every models.dev catalog model by provider, plus installed OAuth bridges."""
    return _project_catalog_groups(_build_catalog_entries())
