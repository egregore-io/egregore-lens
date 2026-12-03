"""Release-available, non-secret structured Stop timing diagnostics (T-937).

Diagnostic ONLY — never authoritative. Every write is enqueued onto a bounded
non-blocking in-memory queue and persisted by a dedicated daemon writer thread
(covering both the bounded JSONL file and normal logger handlers), uses a
strict non-secret field allowlist with correlation digests only (never raw
caller identifiers), and swallows all exceptions so diagnostic I/O can never
fail, block, or alter Stop execution or turn-activity state.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_ENV_LOG_PATH = "LENS_NEXUS_STOP_DIAG_LOG"
_DEFAULT_MAX_BYTES = 512 * 1024  # 512 KiB with 1-file (.1) rotation
_DIAG_QUEUE_MAX = 512
_LOGGER_WINDOW_S = 60.0
_LOGGER_MAX_RECORDS_PER_WINDOW = 240
_LOGGER_MAX_BYTES_PER_WINDOW = 64 * 1024

_WRITE_LOCK = threading.Lock()
_QUEUE_COND = threading.Condition()
_QUEUE: deque[tuple[Path, str, int]] = deque()
_WORKER_THREAD: threading.Thread | None = None
_WRITING = False
_DROPPED_COUNT = 0

_logger_window_start = 0.0
_logger_window_records = 0
_logger_window_bytes = 0

_ALLOWED_PHASES = frozenset(
    {
        "ui_click",
        "backend_receive",
        "ws_send",
        "ack_receive",
        "receipt_receive",
        "rpc_settle",
        "verified_idle",
        "ui_clear",
    }
)
_ALLOWED_ACK_TYPES = frozenset({"interrupt.ack", "interrupt.err"})
_ALLOWED_STATES = frozenset(
    {
        "queued",
        "claimed",
        "started",
        "completed",
        "failed",
        "cancelled",
        "verifiedIdle",
    }
)
_ALLOWED_KINDS = frozenset(
    {"ok", "not_found", "unsupported", "upstream", "timeout", "error", "runtime"}
)
_ALLOWED_ATTRIBUTIONS = frozenset({"effect", "observation"})


def resolve_stop_diag_path() -> Path:
    """Return the JSONL log path, matching Lens's LENS_DATA_HOME/logs root."""
    override = os.environ.get(_ENV_LOG_PATH)
    if override and override.strip():
        return Path(override.strip()).expanduser()

    data_home_env = os.environ.get("LENS_DATA_HOME") or os.environ.get(
        "EGREGORE_LENS_DATA_HOME"
    )
    if data_home_env and data_home_env.strip():
        data_home = Path(data_home_env.strip()).expanduser()
    else:
        xdg_data_home = os.environ.get("XDG_DATA_HOME")
        if xdg_data_home and xdg_data_home.strip():
            data_home = Path(xdg_data_home.strip()).expanduser() / "egregore-lens"
        else:
            data_home = Path.home() / ".local" / "share" / "egregore-lens"
    return data_home / "logs" / "nexus-stop-diag.jsonl"


def stop_id_for(client_message_id: str) -> str:
    """Return the deterministic 16-hex SHA-256 correlation digest."""
    return hashlib.sha256(client_message_id.encode("utf-8")).hexdigest()[:16]


def _digest_optional(value: Any, *, max_len: int = 512) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > max_len:
        return None
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _safe_enum(value: Any, allowed: frozenset[str]) -> str | None:
    if isinstance(value, str) and value in allowed:
        return value
    return None


def _safe_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value == value and abs(value) != float("inf"):
        return int(round(value))
    return None


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value == value and abs(value) != float("inf"):
        return round(float(value), 3)
    return None


def _emit_to_logger(json_line: str) -> None:
    """Emit to normal plugin logger with bounded per-window retention."""
    global _logger_window_start, _logger_window_records, _logger_window_bytes
    now = time.monotonic()
    if _logger_window_start == 0.0 or (now - _logger_window_start) >= _LOGGER_WINDOW_S:
        _logger_window_start = now
        _logger_window_records = 0
        _logger_window_bytes = 0
    line_bytes = len(json_line.encode("utf-8"))
    if (
        _logger_window_records >= _LOGGER_MAX_RECORDS_PER_WINDOW
        or (_logger_window_bytes + line_bytes) > _LOGGER_MAX_BYTES_PER_WINDOW
    ):
        return
    _logger_window_records += 1
    _logger_window_bytes += line_bytes
    try:
        logger.info("t937_stop_diag %s", json_line)
    except Exception:
        pass


def _write_bounded_line(path: Path, line_bytes: bytes, max_bytes: int) -> None:
    if max_bytes <= 0 or len(line_bytes) > max_bytes:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with _WRITE_LOCK:
        try:
            current_size = path.stat().st_size if path.exists() else 0
        except OSError:
            current_size = 0
        if current_size > 0 and current_size + len(line_bytes) > max_bytes:
            backup = path.with_name(f"{path.name}.1")
            os.replace(path, backup)
        with open(path, "ab") as fh:
            fh.write(line_bytes)
            fh.flush()


def _diag_writer_loop() -> None:
    global _WRITING
    while True:
        with _QUEUE_COND:
            while not _QUEUE:
                _WRITING = False
                _QUEUE_COND.notify_all()
                _QUEUE_COND.wait()
            item = _QUEUE.popleft()
            _WRITING = True
        try:
            path, json_line, max_bytes = item
            _emit_to_logger(json_line)
            _write_bounded_line(
                path,
                (json_line + "\n").encode("utf-8"),
                max_bytes,
            )
        except Exception:
            pass
        finally:
            with _QUEUE_COND:
                _WRITING = False
                if not _QUEUE:
                    _QUEUE_COND.notify_all()


def _enqueue_diag(path: Path, json_line: str, max_bytes: int) -> bool:
    global _WORKER_THREAD, _DROPPED_COUNT
    with _QUEUE_COND:
        if len(_QUEUE) >= _DIAG_QUEUE_MAX:
            _DROPPED_COUNT += 1
            return False
        _QUEUE.append((path, json_line, max_bytes))
        if _WORKER_THREAD is None or not _WORKER_THREAD.is_alive():
            _WORKER_THREAD = threading.Thread(
                target=_diag_writer_loop,
                name="nexus-stop-diag-writer",
                daemon=True,
            )
            _WORKER_THREAD.start()
        _QUEUE_COND.notify_all()
        return True


def flush_stop_diag(timeout: float = 2.0) -> bool:
    """Wait for queued diagnostic writes to drain (for deterministic tests)."""
    deadline = time.monotonic() + max(0.0, float(timeout))
    with _QUEUE_COND:
        while _QUEUE or _WRITING:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            _QUEUE_COND.wait(timeout=remaining)
        return True


def stop_diag_dropped_count() -> int:
    """Return count of dropped diagnostic records due to bounded queue saturation."""
    with _QUEUE_COND:
        return _DROPPED_COUNT


def emit_stop_diag(
    phase: str,
    *,
    client_message_id: str,
    session_id: str | None = None,
    node: str | None = None,
    is_remote: bool | None = None,
    command_id: str | None = None,
    state: str | None = None,
    ack_type: str | None = None,
    status: int | None = None,
    kind: str | None = None,
    owner: str | None = None,
    has_owner: bool | None = None,
    attribution: str | None = None,
    revision: int | None = None,
    seq: int | None = None,
    interrupted: bool | None = None,
    turn_active: bool | None = None,
    elapsed_ms: float | int | None = None,
    ts_ms: int | float | None = None,
    recorded_at_ms: int | float | None = None,
    mono_ms: float | None = None,
    max_bytes: int = _DEFAULT_MAX_BYTES,
) -> None:
    """Enqueue one allowlisted, non-secret Stop diagnostic record asynchronously.

    Never blocks on disk or logger I/O and never raises.
    """
    try:
        safe_phase = _safe_enum(phase, _ALLOWED_PHASES)
        if (
            safe_phase is None
            or not isinstance(client_message_id, str)
            or not client_message_id.strip()
            or len(client_message_id) > 512
        ):
            return

        now_ts_ms = int(time.time() * 1000)
        resolved_ts = _safe_int(ts_ms)
        if resolved_ts is None or resolved_ts < 0:
            resolved_ts = now_ts_ms
        resolved_mono = _safe_float(mono_ms)
        if resolved_mono is None:
            resolved_mono = round(time.monotonic() * 1000.0, 3)

        remote_flag = (
            is_remote
            if isinstance(is_remote, bool)
            else bool(isinstance(node, str) and node.strip())
        )

        record: dict[str, Any] = {
            "event": "t937_stop_diag",
            "phase": safe_phase,
            "tsMs": resolved_ts,
            "monoMs": resolved_mono,
            "stopId": stop_id_for(client_message_id),
            "isRemote": remote_flag,
        }
        if safe_phase == "ui_click":
            rec_ts = _safe_int(recorded_at_ms)
            record["recordedAtMs"] = (
                rec_ts if rec_ts is not None and rec_ts >= 0 else now_ts_ms
            )

        session_digest = _digest_optional(session_id)
        if session_digest is not None:
            record["sessionDigest"] = session_digest

        command_digest = _digest_optional(command_id)
        if command_digest is not None:
            record["commandDigest"] = command_digest

        safe_state = _safe_enum(state, _ALLOWED_STATES)
        if safe_state is not None:
            record["state"] = safe_state

        safe_ack = _safe_enum(ack_type, _ALLOWED_ACK_TYPES)
        if safe_ack is not None:
            record["ackType"] = safe_ack

        if isinstance(status, int) and not isinstance(status, bool):
            record["status"] = status

        safe_kind = _safe_enum(kind, _ALLOWED_KINDS)
        if safe_kind is not None:
            record["kind"] = safe_kind

        if safe_phase in ("verified_idle", "ui_clear"):
            if isinstance(has_owner, bool):
                record["hasOwner"] = has_owner
            elif isinstance(owner, str):
                record["hasOwner"] = bool(owner.strip())
            safe_attr = _safe_enum(attribution, _ALLOWED_ATTRIBUTIONS)
            if safe_attr is not None:
                record["attribution"] = safe_attr

        if safe_phase in ("verified_idle", "ui_clear", "receipt_receive"):
            if isinstance(revision, int) and not isinstance(revision, bool):
                record["revision"] = revision

        if safe_phase in ("verified_idle", "receipt_receive"):
            if isinstance(seq, int) and not isinstance(seq, bool):
                record["seq"] = seq

        if isinstance(interrupted, bool):
            record["interrupted"] = interrupted

        if isinstance(turn_active, bool):
            record["turnActive"] = turn_active

        safe_elapsed = _safe_float(elapsed_ms)
        if safe_elapsed is not None and safe_elapsed >= 0.0:
            record["elapsedMs"] = safe_elapsed

        json_line = json.dumps(record, separators=(",", ":"), sort_keys=False)
        path = resolve_stop_diag_path()
        _enqueue_diag(
            path,
            json_line,
            max_bytes if max_bytes > 0 else _DEFAULT_MAX_BYTES,
        )
    except Exception:
        return
