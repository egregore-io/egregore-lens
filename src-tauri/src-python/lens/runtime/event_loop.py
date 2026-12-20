"""Preferred asyncio event-loop selection and startup logging for Lens (T-1909).

Installs ``uvloop`` on supported platforms (Linux and macOS) with a clean
fallback to Python's default ``asyncio`` event loop elsewhere (Windows or when
``uvloop`` is unavailable), and emits a structured startup log naming the
active event loop implementation.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import importlib
import logging
import sys
from typing import Any, Callable

from lens.trace_context import emit_lens_nexus_event

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class EventLoopSelection:
    name: str
    module: str
    using_uvloop: bool
    platform: str
    fallback_reason: str | None = None


def _default_import_uvloop() -> Any:
    return importlib.import_module("uvloop")


def install_preferred_event_loop(
    *,
    platform: str | None = None,
    import_uvloop: Callable[[], Any] | None = None,
) -> EventLoopSelection:
    """Install ``uvloop`` as the default asyncio event loop policy when supported."""
    current_platform = platform if platform is not None else sys.platform
    if current_platform == "win32":
        return EventLoopSelection(
            name="asyncio",
            module="asyncio",
            using_uvloop=False,
            platform=current_platform,
            fallback_reason="unsupported_platform:win32",
        )

    loader = import_uvloop if import_uvloop is not None else _default_import_uvloop
    try:
        uvloop_mod = loader()
        install = getattr(uvloop_mod, "install", None)
        if not callable(install):
            raise RuntimeError("uvloop module missing callable install()")
        install()
        return EventLoopSelection(
            name="uvloop",
            module=getattr(uvloop_mod, "__name__", "uvloop"),
            using_uvloop=True,
            platform=current_platform,
            fallback_reason=None,
        )
    except ImportError as exc:
        return EventLoopSelection(
            name="asyncio",
            module="asyncio",
            using_uvloop=False,
            platform=current_platform,
            fallback_reason=f"import_error:{exc}",
        )
    except Exception as exc:  # noqa: BLE001 - never block Lens boot on optional loop policy
        logger.warning(
            "[lens.runtime] uvloop install failed on %s; falling back to default asyncio loop",
            current_platform,
            exc_info=True,
        )
        return EventLoopSelection(
            name="asyncio",
            module="asyncio",
            using_uvloop=False,
            platform=current_platform,
            fallback_reason=f"install_error:{type(exc).__name__}:{exc}",
        )


def describe_event_loop(
    loop: asyncio.AbstractEventLoop | None = None,
    *,
    selection: EventLoopSelection | None = None,
) -> dict[str, Any]:
    """Return structured metadata describing the active asyncio event loop."""
    active_loop = loop
    if active_loop is None:
        try:
            active_loop = asyncio.get_running_loop()
        except RuntimeError:
            active_loop = None

    if active_loop is not None:
        loop_cls = type(active_loop)
        loop_module = getattr(loop_cls, "__module__", "")
        loop_class = f"{loop_module}.{loop_cls.__qualname__}" if loop_module else loop_cls.__qualname__
        using_uvloop = "uvloop" in loop_module.lower() or "uvloop" in loop_class.lower()
        loop_name = "uvloop" if using_uvloop else "asyncio"
    else:
        loop_class = "none"
        using_uvloop = bool(selection and selection.using_uvloop)
        loop_name = selection.name if selection is not None else "asyncio"

    return {
        "loop": loop_name,
        "loop_class": loop_class,
        "using_uvloop": using_uvloop,
        "platform": selection.platform if selection is not None else sys.platform,
        "fallback_reason": selection.fallback_reason if selection is not None else None,
    }


def log_active_event_loop(
    loop: asyncio.AbstractEventLoop | None = None,
    *,
    component: str = "lens.runtime",
    selection: EventLoopSelection | None = None,
) -> dict[str, Any]:
    """Log the active event loop both to Python logging and Lens structured logs."""
    info = describe_event_loop(loop, selection=selection)
    summary = (
        f"active event loop={info['loop']} ({info['loop_class']}) on {info['platform']}"
        + (f" fallback={info['fallback_reason']}" if info["fallback_reason"] else "")
    )
    logger.info("[%s] %s", component, summary)
    try:
        emit_lens_nexus_event(
            event="lens.runtime.event_loop",
            level="info",
            component=component,
            summary=summary,
            outcome="ok",
            data=info,
        )
    except Exception:  # noqa: BLE001 - logging must never disrupt startup
        pass
    return info
