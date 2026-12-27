"""Lens-owned storage namespace declaration.

This module is intentionally tiny and safe to import before Egregore. Lens
declares its appspace here, then the bridge asks Egregore to use the same
resolved roots once the runtime is imported.
"""

from __future__ import annotations

import os
import threading
from collections.abc import Callable
from pathlib import Path


APPSPACE_NAME = "egregore-lens"


def resolve_lens_data_home() -> Path:
    """Resolve Lens's app data root using the app override, then XDG."""

    override = os.environ.get("LENS_DATA_HOME") or os.environ.get("EGREGORE_LENS_DATA_HOME")
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg).expanduser() / APPSPACE_NAME
    return Path.home() / ".local" / "share" / APPSPACE_NAME


LENS_DATA_HOME = resolve_lens_data_home()
SESSIONS_ROOT = LENS_DATA_HOME / "sessions"
AGENTS_ROOT = LENS_DATA_HOME / "agents"
CACHE_ROOT = LENS_DATA_HOME / "cache"
LOGS_ROOT = LENS_DATA_HOME / "logs"
PROFILES_ROOT = LENS_DATA_HOME / "profiles"
SCAFFOLD_PROFILES_ROOT = LENS_DATA_HOME / "scaffold_profiles"
CURRENT_PROFILE_ROOT = LENS_DATA_HOME / "current"
LENS_STATE_PATH = LENS_DATA_HOME / "state.json"
LENS_EGREGORE_ROOT = LENS_DATA_HOME / "egregore"
EGREGORE_SESSIONS_ROOT = SESSIONS_ROOT
EGREGORE_EVENTS_ROOT = LENS_EGREGORE_ROOT / "events"


def declare_environment() -> None:
    """Publish Lens appspace defaults before importing Egregore."""

    os.environ.setdefault("LENS_DATA_HOME", str(LENS_DATA_HOME))
    os.environ.setdefault("EGREGORE_LENS_DATA_HOME", str(LENS_DATA_HOME))
    os.environ.setdefault("EGREGORE_APPSPACE_NAME", APPSPACE_NAME)
    os.environ.setdefault("EGREGORE_CONFIG_HOME", str(LENS_EGREGORE_ROOT / "config"))
    os.environ.setdefault("EGREGORE_DATA_HOME", str(LENS_EGREGORE_ROOT / "data"))
    os.environ.setdefault("EGREGORE_STATE_HOME", str(LENS_EGREGORE_ROOT / "state"))
    os.environ.setdefault("EGREGORE_EVENTS_ROOT", str(EGREGORE_EVENTS_ROOT))
    os.environ.setdefault("EGREGORE_SESSIONS_ROOT", str(EGREGORE_SESSIONS_ROOT))


_EGREGORE_CONFIG_LOCK = threading.Lock()
_EGREGORE_APPSPACE: object | None = None
_ON_EGREGORE_CONFIGURED: list[Callable[[], None]] = []


def is_egregore_configured() -> bool:
    """Return True once ``configure_egregore_appspace()`` has initialized Egregore."""
    return _EGREGORE_APPSPACE is not None


def register_on_egregore_configured(callback: Callable[[], None]) -> None:
    """Invoke *callback* immediately if Egregore is already initialized, else on first init."""
    run_now = False
    with _EGREGORE_CONFIG_LOCK:
        if _EGREGORE_APPSPACE is not None:
            run_now = True
        elif callback not in _ON_EGREGORE_CONFIGURED:
            _ON_EGREGORE_CONFIGURED.append(callback)
    if run_now:
        callback()


class EgregoreUnavailableError(RuntimeError):
    """Raised when an Egregore Chat code path is invoked without `egregore` installed."""


def is_egregore_available() -> bool:
    """Return True if the optional `egregore` runtime package is importable."""
    import importlib.util

    # The Nexus SDK alone provides a namespace with no runtime __init__.py.
    # Avoid importing the full runtime here: its initializer configures logging.
    spec = importlib.util.find_spec("egregore")
    return spec is not None and spec.origin is not None


def configure_egregore_appspace():
    """Initialize Egregore's process appspace for Lens (idempotent, lazy-safe)."""
    global _EGREGORE_APPSPACE
    declare_environment()
    with _EGREGORE_CONFIG_LOCK:
        if _EGREGORE_APPSPACE is not None:
            return _EGREGORE_APPSPACE
        try:
            from egregore import appspace as egregore_appspace
        except ImportError as exc:
            raise EgregoreUnavailableError(
                "Egregore Chat runtime is not included in this Lens build."
            ) from exc

        instance = egregore_appspace.init(
            APPSPACE_NAME,
            root=LENS_EGREGORE_ROOT,
            sessions_root=EGREGORE_SESSIONS_ROOT,
        )
        _EGREGORE_APPSPACE = instance
        callbacks = list(_ON_EGREGORE_CONFIGURED)
        _ON_EGREGORE_CONFIGURED.clear()
    for callback in callbacks:
        callback()
    return instance


def egregore_session_roots() -> list[Path]:
    """Candidate Egregore session roots for canonical Lens-owned artifacts."""

    roots = [
        Path(os.environ.get("EGREGORE_SESSIONS_ROOT", "")).expanduser()
        if os.environ.get("EGREGORE_SESSIONS_ROOT")
        else None,
        EGREGORE_SESSIONS_ROOT,
    ]

    out: list[Path] = []
    seen: set[str] = set()
    for root in roots:
        if root is None:
            continue
        key = str(root)
        if key in seen:
            continue
        seen.add(key)
        out.append(root)
    return out
