"""Release-available, non-secret structured Stop timing diagnostics (T-937).

Diagnostic ONLY — never authoritative. Every write is bounded, uses a strict
non-secret field allowlist, and swallows all exceptions so diagnostic I/O can
never fail, block, or alter Stop execution or turn-activity state.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_ENV_LOG_PATH = "LENS_NEXUS_STOP_DIAG_LOG"
_DEFAULT_MAX_BYTES = 512 * 1024  # 512 KiB with 1-file (.1) rotation
_LOCK = threading.Lock()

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


def _safe_id(value: Any, *, max_len: int = 256) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > max_len:
        return None
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in text):
        return None
    if "://" in text or "?" in text or "&" in text or "=" in text:
        return None
    return text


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


def _write_bounded_line(path: Path, line_bytes: bytes, max_bytes: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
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


def emit_stop_diag(
    phase: str,
    *,
    client_message_id: str,
    session_id: str | None = None,
    node: str | None = None,
    command_id: str | None = None,
    state: str | None = None,
    ack_type: str | None = None,
    status: int | None = None,
    kind: str | None = None,
    owner: str | None = None,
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
    """Emit one allowlisted, non-secret Stop diagnostic record.

    Never raises; all exceptions are swallowed.
    """
    try:
        safe_phase = _safe_enum(phase, _ALLOWED_PHASES)
        safe_cid = _safe_id(client_message_id)
        if safe_phase is None or safe_cid is None:
            return

        now_ts_ms = int(time.time() * 1000)
        resolved_ts = _safe_int(ts_ms)
        if resolved_ts is None or resolved_ts < 0:
            resolved_ts = now_ts_ms
        resolved_mono = _safe_float(mono_ms)
        if resolved_mono is None:
            resolved_mono = round(time.monotonic() * 1000.0, 3)

        record: dict[str, Any] = {
            "event": "t937_stop_diag",
            "phase": safe_phase,
            "tsMs": resolved_ts,
            "monoMs": resolved_mono,
            "clientMessageId": safe_cid,
            "stopId": stop_id_for(safe_cid),
            "node": _safe_id(node),
        }
        if safe_phase == "ui_click":
            rec_ts = _safe_int(recorded_at_ms)
            record["recordedAtMs"] = rec_ts if rec_ts is not None and rec_ts >= 0 else now_ts_ms

        safe_session = _safe_id(session_id)
        if safe_session is not None:
            record["sessionId"] = safe_session

        safe_cmd = _safe_id(command_id)
        if safe_cmd is not None:
            record["commandId"] = safe_cmd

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
            safe_owner = _safe_id(owner)
            if safe_owner is not None:
                record["owner"] = safe_owner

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
        try:
            logger.info("t937_stop_diag %s", json_line)
        except Exception:
            pass

        path = resolve_stop_diag_path()
        _write_bounded_line(
            path,
            (json_line + "\n").encode("utf-8"),
            max_bytes if max_bytes > 0 else _DEFAULT_MAX_BYTES,
        )
    except Exception:
        return
