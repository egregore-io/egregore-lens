"""Forward Python log records to the Lens frontend as 'log' Tauri events.

Installed at module import (root logger + egregore.* + lens.*). Records emitted
before an AppHandle is available — most of Egregore's noisy import-time
logging — are buffered, then flushed on first command call when we capture
the handle via `install_frontend_log_handler(app_handle)`.

Why both buffer + lazy attach:
- Tauri's app_handle.emit() needs an AppHandle, which only exists once a
  command runs.
- We want Egregore's logger output that fires *during* import (before any
  command), so we install the handler at module load time and hold records
  until the handle arrives.
"""

from __future__ import annotations

import json
import logging
import os
import re
from threading import Lock, local
from typing import Any

# pytauri is only present inside the Tauri host. Headless callers
# (lens.mcp, scripts) need to import this module without booting the
# Rust ext, so degrade to a stub when pytauri can't load. The actual
# emit path only fires when an AppHandle is attached, which never
# happens headlessly.
try:
    from pytauri import Emitter
except (ImportError, RuntimeError):
    class Emitter:  # type: ignore[no-redef]
        @staticmethod
        def emit_str(*a, **kw):
            return None

# Capture all of these — adjust if Egregore renames namespaces.
_TARGET_LOGGER_NAMES = ("", "egregore", "lens", "any_llm", "anyio")
# Root is forced to DEBUG so lens.* / egregore.* diagnostics flow, which would
# otherwise unlock 2,000+ lines/min of httpcore/httpx wire-frame chatter on
# loopback polling. Keep third-party HTTP transport loggers at WARNING unless
# explicitly enabled via LENS_DEBUG_HTTP=1.
_QUIET_THIRD_PARTY_LOGGERS = (
    "httpcore",
    "httpx",
    "hpack",
    "urllib3",
    "aiohttp.client",
)
_BUFFER_LIMIT = 5000
_IN_LOG_FORWARD = local()
_SESSION_TITLE_LOG_RE = re.compile(r"(\[session-title\]\s+generated\s+\S+)\s*->\s*.*$", re.IGNORECASE)


def _sanitize_forwarded_backend_message(record: logging.LogRecord, message: str) -> str:
    """Drop generated session titles and free-text payloads before forwarding INFO logs to Nexus."""
    if "[session-title]" in message:
        return _SESSION_TITLE_LOG_RE.sub(r"\1 -> [REDACTED_TITLE]", message)
    return message


def _forward_python_log_to_nexus(record: logging.LogRecord, message: str) -> None:
    """Mirror structured Python backend log records into unified Nexus logs.db."""
    if getattr(_IN_LOG_FORWARD, "active", False):
        return
    if record.name.startswith("lens.trace_context"):
        return
    if record.levelno < logging.INFO:
        return
    _IN_LOG_FORWARD.active = True
    try:
        from lens.trace_context import emit_lens_nexus_event

        level = record.levelname.lower()
        if level == "warning":
            level = "warn"
        elif level == "critical":
            level = "error"
        sanitized_message = _sanitize_forwarded_backend_message(record, message)
        emit_lens_nexus_event(
            event="lens.backend.log",
            summary=sanitized_message[:300],
            level=level,
            component="lens.backend",
            data={"logger": record.name, "pathname": record.filename, "lineno": record.lineno},
        )
    except Exception:
        pass
    finally:
        _IN_LOG_FORWARD.active = False


class _FrontendLogHandler(logging.Handler):
    """Logging handler that buffers records until an AppHandle is attached,
    then forwards every record as a 'log' Tauri event."""

    def __init__(self) -> None:
        super().__init__()
        self._app_handle: Any = None
        self._buffer: list[dict[str, Any]] = []
        self._lock = Lock()
        self._attached_once = False

    # --- public ------------------------------------------------------------

    def attach(self, app_handle: Any) -> tuple[int, bool]:
        """Bind the handle and flush buffered records.

        Returns (flushed_count, should_log_attach). Repeated command calls
        refresh the same handle, and background calls passing None must never
        detach an active handle or trigger repeated attach log lines.
        """
        if app_handle is None:
            return 0, False
        with self._lock:
            first_attach = not self._attached_once
            handle_changed = self._app_handle is not app_handle
            self._app_handle = app_handle
            self._attached_once = True
            buffered = list(self._buffer)
            self._buffer.clear()
        for payload in buffered:
            self._safe_emit(payload)
        return len(buffered), bool(first_attach or buffered or handle_changed)

    # --- handler protocol --------------------------------------------------

    def emit(self, record: logging.LogRecord) -> None:
        try:
            message = record.getMessage()
            payload = {
                "ts": int(record.created * 1000),
                "level": record.levelname,
                "logger": record.name,
                "message": message,
            }
        except Exception:
            self.handleError(record)
            return

        _forward_python_log_to_nexus(record, message)

        with self._lock:
            handle = self._app_handle
            if handle is None:
                # Buffer with cap (drop oldest)
                self._buffer.append(payload)
                if len(self._buffer) > _BUFFER_LIMIT:
                    del self._buffer[: len(self._buffer) - _BUFFER_LIMIT]
                return

        self._safe_emit(payload)

    # --- internals ---------------------------------------------------------

    def _safe_emit(self, payload: dict[str, Any]) -> None:
        try:
            Emitter.emit_str(self._app_handle, "log", json.dumps(payload))
        except Exception:
            # An emit failure shouldn't crash the producer; swallow.
            pass


def _default_log_level() -> int:
    return logging.DEBUG if os.environ.get("LENS_DEBUG_LOGS") == "1" else logging.INFO


# Singleton — installed exactly once at import time.
_handler = _FrontendLogHandler()
_handler.setLevel(_default_log_level())


def _install() -> None:
    """Attach the singleton to root + each named logger."""
    default_level = _default_log_level()
    _handler.setLevel(default_level)
    for name in _TARGET_LOGGER_NAMES:
        lg = logging.getLogger(name)
        # Keep production at INFO (opt-in DEBUG via LENS_DEBUG_LOGS=1) so
        # loopback polling does not flood lens.log or logs.sqlite3.
        if lg.level == logging.NOTSET or lg.level > default_level or (
            default_level == logging.INFO and lg.level == logging.DEBUG
        ):
            lg.setLevel(default_level)
        # Avoid duplicate attach if reloaded.
        if _handler not in lg.handlers:
            lg.addHandler(_handler)
        if name:
            lg.propagate = False
        # Belt and braces — even if propagation got disabled upstream, we
        # have a direct attachment on each named logger.
    if os.environ.get("LENS_DEBUG_HTTP") != "1":
        for name in _QUIET_THIRD_PARTY_LOGGERS:
            lg = logging.getLogger(name)
            if lg.level == logging.NOTSET:
                lg.setLevel(logging.WARNING)


_install()


def install_frontend_log_handler(app_handle: Any, level: int | None = None) -> None:
    """Idempotently bind the handler to a Tauri AppHandle. First call flushes
    every record buffered since module import."""
    if app_handle is None:
        return
    _handler.setLevel(_default_log_level() if level is None else level)
    flushed, should_log = _handler.attach(app_handle)
    if should_log:
        logging.getLogger(__name__).info(
            "Frontend log bridge attached (flushed %d buffered records)", flushed
        )


# --- file sink -----------------------------------------------------------
#
# Rotating log file at <LENS_DATA_HOME>/logs/lens.log so users can grep the
# full log after the fact (the in-app Logs panel only shows the live stream).
# 10MB × 5 backups keeps disk usage bounded.

_FILE_HANDLER_INSTALLED = False


def install_file_log_handler(log_dir: Any, level: int | None = None) -> None:
    """Attach a RotatingFileHandler writing to log_dir/lens.log. Idempotent —
    safe to call multiple times. log_dir is created if missing."""
    global _FILE_HANDLER_INSTALLED
    if _FILE_HANDLER_INSTALLED:
        return
    from logging.handlers import RotatingFileHandler
    from pathlib import Path

    effective_level = _default_log_level() if level is None else level
    log_dir = Path(log_dir)
    log_dir.mkdir(parents=True, exist_ok=True)
    fh = RotatingFileHandler(
        log_dir / "lens.log",
        maxBytes=10 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    fh.setLevel(effective_level)
    fh.setFormatter(logging.Formatter(
        "%(asctime)s %(levelname)s %(name)s: %(message)s"
    ))
    for name in _TARGET_LOGGER_NAMES:
        lg = logging.getLogger(name)
        if fh not in lg.handlers:
            lg.addHandler(fh)
        if name:
            lg.propagate = False
    _FILE_HANDLER_INSTALLED = True
    logging.getLogger(__name__).info("File log sink installed at %s", log_dir / "lens.log")
