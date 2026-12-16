"""End-to-end trace correlation and always-on structured Lens <-> Nexus JSONL log sink (T-1414)."""

from __future__ import annotations

from contextvars import ContextVar, Token
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import socket
import threading
import time
import uuid
from typing import Any

from lens.appspace import LOGS_ROOT

NEXUS_TRACE_HEADER = "X-Nexus-Trace-Id"
LENS_NEXUS_LOG_FILE = "lens-nexus.jsonl"
LENS_NEXUS_CHAT_LOG_FILE = "lens-nexus-chat.jsonl"
LENS_NEXUS_CHAT_COMPONENT = "lens.nexus.chat"
LOG_SCHEMA_VERSION = 1
MAX_ROTATE_BYTES = 10 * 1024 * 1024
MAX_ROTATE_BACKUPS = 3

_CURRENT_TRACE_ID: ContextVar[str | None] = ContextVar("lens_nexus_trace_id", default=None)
_WRITE_LOCK = threading.Lock()
_HOSTNAME = socket.gethostname()

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), "Bearer [REDACTED]"),
    (re.compile(r"\bBasic\s+[A-Za-z0-9+/=]{8,}", re.IGNORECASE), "Basic [REDACTED]"),
    (
        re.compile(
            r"\b(authorization|cookie|set-cookie|x-nexus-csrf|x-nexus-client-key|"
            r"x-nexus-local-ipc-token|api[-_]?key|access[-_]?token|refresh[-_]?token|"
            r"client[-_]?secret)\s*[:=]\s*[^\s,;'\")\}\]]+",
            re.IGNORECASE,
        ),
        r"\1=[REDACTED]",
    ),
    (
        re.compile(
            r"\b(NEXUS_CLIENT_KEY|NEXUS_MCP_TOKEN|NEXUS_OPERATOR_SECRET|"
            r"ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*[^\s,;'\")\}\]]+"
        ),
        r"\1=[REDACTED]",
    ),
    (
        re.compile(
            r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|"
            r"xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b"
        ),
        "[REDACTED]",
    ),
)

_SENSITIVE_KEY_RE = re.compile(
    r"(?:token|secret|password|passwd|authorization|cookie|csrf|"
    r"client_key|api_key|private_key|credential|prompt_body|message_body)",
    re.IGNORECASE,
)


def new_trace_id() -> str:
    return f"tr_{uuid.uuid4().hex[:18]}"


def sanitize_trace_id(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 96:
        return None
    if not re.fullmatch(r"[A-Za-z0-9._:-]+", cleaned):
        return None
    return cleaned


def current_trace_id() -> str | None:
    return _CURRENT_TRACE_ID.get()


def set_trace_id(trace_id: str | None) -> Token[str | None]:
    return _CURRENT_TRACE_ID.set(sanitize_trace_id(trace_id))


def reset_trace_id(token: Token[str | None]) -> None:
    _CURRENT_TRACE_ID.reset(token)


def inject_trace_header(headers: dict[str, str]) -> dict[str, str]:
    """Attach X-Nexus-Trace-Id when a trace_id is active and header is absent."""
    trace_id = current_trace_id()
    if not trace_id:
        return headers
    for existing in headers:
        if existing.lower() == "x-nexus-trace-id":
            return headers
    return {**headers, NEXUS_TRACE_HEADER: trace_id}


def scrub_secrets(text: str) -> str:
    out = text
    for pattern, repl in _SECRET_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def scrub_data(value: Any, depth: int = 0) -> Any:
    if depth > 6 or value is None:
        return value
    if isinstance(value, str):
        return scrub_secrets(value)
    if isinstance(value, list):
        return [scrub_data(v, depth + 1) for v in value[:64]]
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            key = str(k)
            if _SENSITIVE_KEY_RE.search(key):
                cleaned[key] = "[REDACTED]"
            else:
                cleaned[key] = scrub_data(v, depth + 1)
        return cleaned
    return value


def _rotate_if_needed(path: Path) -> None:
    try:
        if not path.is_file() or path.stat().st_size < MAX_ROTATE_BYTES:
            return
        for idx in range(MAX_ROTATE_BACKUPS, 0, -1):
            src = path if idx == 1 else path.with_name(f"{path.name}.{idx - 1}")
            dst = path.with_name(f"{path.name}.{idx}")
            if src.exists():
                src.replace(dst)
    except OSError:
        pass


def emit_lens_nexus_event(
    *,
    event: str,
    summary: str,
    level: str = "info",
    component: str = "lens",
    outcome: str | None = None,
    trace_id: str | None = None,
    agent: str | None = None,
    session_id: str | None = None,
    client_message_id: str | None = None,
    duration_ms: int | None = None,
    error: dict[str, Any] | None = None,
    data: dict[str, Any] | None = None,
    logs_root: Path | None = None,
) -> dict[str, Any]:
    """Append one always-on canonical v1 structured log record to <LOGS_ROOT>/lens-nexus.jsonl."""
    ts_ms = int(time.time() * 1000)
    ts = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    record: dict[str, Any] = {
        "v": LOG_SCHEMA_VERSION,
        "ts_ms": ts_ms,
        "ts": ts,
        "level": level.lower(),
        "component": component,
        "event": event,
        "summary": scrub_secrets(summary),
        "node": os.environ.get("NEXUS_NODE_ID") or _HOSTNAME,
    }
    resolved_trace = sanitize_trace_id(trace_id) or current_trace_id()
    if resolved_trace:
        record["trace_id"] = resolved_trace
    if outcome:
        record["outcome"] = outcome
    if agent:
        record["agent"] = agent
    if session_id:
        record["session_id"] = session_id
    if client_message_id:
        record["client_message_id"] = client_message_id
    if duration_ms is not None:
        record["duration_ms"] = int(duration_ms)
    if error:
        record["error"] = scrub_data(error)
    if data:
        record["data"] = scrub_data(data)

    root = logs_root or LOGS_ROOT
    target = root / LENS_NEXUS_LOG_FILE
    chat_target = (
        root / LENS_NEXUS_CHAT_LOG_FILE
        if component == LENS_NEXUS_CHAT_COMPONENT or component.startswith(f"{LENS_NEXUS_CHAT_COMPONENT}.")
        else None
    )
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str) + "\n"
    try:
        with _WRITE_LOCK:
            target.parent.mkdir(parents=True, exist_ok=True)
            _rotate_if_needed(target)
            with target.open("a", encoding="utf-8") as handle:
                handle.write(line)
            if chat_target is not None:
                _rotate_if_needed(chat_target)
                with chat_target.open("a", encoding="utf-8") as handle:
                    handle.write(line)
    except OSError:
        pass
    return record
