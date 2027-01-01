"""End-to-end trace correlation and structured Lens <-> Nexus JSONL log sink."""

from __future__ import annotations

from contextvars import ContextVar, Token
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import queue
import re
import socket
import threading
import time
from typing import Any
import uuid

from lens.appspace import LOGS_ROOT

NEXUS_TRACE_HEADER = "X-Nexus-Trace-Id"
LENS_NEXUS_LOG_FILE = "lens-nexus.jsonl"
LENS_NEXUS_CHAT_LOG_FILE = "lens-nexus-chat.jsonl"
LENS_NEXUS_CHAT_COMPONENT = "lens.nexus.chat"
LOG_SCHEMA_VERSION = 1
MAX_ROTATE_BYTES = 10 * 1024 * 1024
MAX_ROTATE_BACKUPS = 3
MAX_SPOOL_BYTES = MAX_ROTATE_BYTES

_CURRENT_TRACE_ID: ContextVar[str | None] = ContextVar("lens_nexus_trace_id", default=None)
_WRITE_LOCK = threading.Lock()
_SPOOL_LOCK = threading.Lock()
_SPOOL_SEQ = 0
_HOSTNAME = socket.gethostname()
_errors_only = False


def set_bridge_log_mode(mode: str) -> None:
    """Apply the parent desktop's snapshot in this bridge process only."""
    if mode not in ("errors", "everything"):
        return
    import logging

    global _errors_only
    _errors_only = mode == "errors"
    logging.disable(logging.ERROR - 1 if _errors_only else logging.NOTSET)


def should_emit_log(level: str = "info") -> bool:
    return not _errors_only or level.strip().lower() in ("error", "critical", "fatal")


def resolve_nexus_home() -> Path | None:
    """Resolve `$NEXUS_HOME` when running outside isolated temp-root unit tests."""
    explicit = os.environ.get("NEXUS_HOME", "").strip()
    if explicit:
        return Path(explicit)
    if os.environ.get("LENS_PYTEST_SANDBOX") or os.environ.get("PYTEST_CURRENT_TEST"):
        return None
    home = Path.home() / ".nexus"
    if home.is_dir():
        return home
    return None


_LENS_SPOOL_FILE_RE = re.compile(
    r"^spool-lens-(\d{16,})-(\d+)-(\d{6,})-[0-9a-f]{8}\.jsonl$"
)


def _is_lens_spool_name(name: str) -> bool:
    return name == "spool-lens.jsonl" or bool(_LENS_SPOOL_FILE_RE.match(name))


def _spool_sort_key(name: str, mtime_ns: int) -> tuple[int, int, int, str]:
    match = _LENS_SPOOL_FILE_RE.match(name)
    if match:
        return (mtime_ns, int(match.group(1)), int(match.group(3)), name)
    return (mtime_ns, 0, 0, name)


def _prune_spool_retention(logs_dir: Path, incoming_bytes: int, max_bytes: int) -> None:
    """Prune oldest `spool-lens*.jsonl` batches so total pending bytes stay within `max_bytes`."""
    candidates: list[tuple[tuple[int, int, int, str], Path, int]] = []
    total = 0
    try:
        with os.scandir(logs_dir) as entries:
            for entry in entries:
                if not _is_lens_spool_name(entry.name):
                    continue
                try:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                total += st.st_size
                candidates.append((_spool_sort_key(entry.name, st.st_mtime_ns), Path(entry.path), st.st_size))
    except OSError:
        return

    if total + incoming_bytes <= max_bytes:
        return

    candidates.sort(key=lambda item: item[0])
    for _order_key, path, size in candidates:
        if total + incoming_bytes <= max_bytes:
            break
        try:
            if not path.is_symlink():
                path.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            continue
        total = max(0, total - size)


def _append_records_to_spool(nexus_home: Path, records: list[dict[str, Any]]) -> None:
    """Atomically publish a closed scrubbed Lens batch to `$NEXUS_HOME/logs/spool-lens-*.jsonl`."""
    global _SPOOL_SEQ
    if not records:
        return
    try:
        if nexus_home.is_symlink():
            return
        max_bytes = max(1, int(MAX_SPOOL_BYTES))
        encoded_lines = [
            (json.dumps(rec, ensure_ascii=False, separators=(",", ":"), default=str) + "\n").encode("utf-8")
            for rec in records
        ]
        # Keep the newest records within the retention ceiling if a single batch exceeds max_bytes.
        kept: list[bytes] = []
        kept_bytes = 0
        for line_bytes in reversed(encoded_lines):
            if kept and (kept_bytes + len(line_bytes)) > max_bytes:
                break
            if not kept and len(line_bytes) > max_bytes:
                continue
            kept.append(line_bytes)
            kept_bytes += len(line_bytes)
        if not kept:
            return
        kept.reverse()
        payload = b"".join(kept)

        logs_dir = nexus_home / "logs"
        with _SPOOL_LOCK:
            if logs_dir.is_symlink():
                return
            logs_dir.mkdir(parents=True, exist_ok=True)
            if logs_dir.is_symlink():
                return
            _prune_spool_retention(logs_dir, len(payload), max_bytes)
            _SPOOL_SEQ += 1
            seq = _SPOOL_SEQ
            ts_ms = int(time.time() * 1000)
            pid = os.getpid()
            nonce = uuid.uuid4().hex[:8]
            tmp_path = logs_dir / f".spool-lens.{ts_ms}.{pid}.{seq}.{nonce}.tmp"
            target_path = logs_dir / f"spool-lens-{ts_ms:016d}-{pid}-{seq:06d}-{nonce}.jsonl"

            open_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, "O_NOFOLLOW"):
                open_flags |= os.O_NOFOLLOW
            if hasattr(os, "O_BINARY"):
                open_flags |= os.O_BINARY
            fd = os.open(str(tmp_path), open_flags, 0o600)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(payload)
                    handle.flush()
                if target_path.is_symlink():
                    tmp_path.unlink(missing_ok=True)
                    return
                os.replace(tmp_path, target_path)
            except BaseException:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
                raise
    except OSError:
        pass


def _deliver_records_to_nexus(
    nexus_home: Path,
    records: list[dict[str, Any]],
    *,
    gateway_url: str | None = None,  # noqa: ARG001 - kept for signature compatibility; never uses HTTP
) -> None:
    """Write batched Lens logs directly to Nexus's local spool (never calls HTTP Gateway)."""
    if not records:
        return
    _append_records_to_spool(nexus_home, records)


class _NexusLogsForwarder:
    """Non-blocking batched background writer appending Lens logs to `$NEXUS_HOME/logs/spool-lens.jsonl`."""

    def __init__(self) -> None:
        self._queue: queue.Queue[tuple[Path, str | None, dict[str, Any]] | None] = queue.Queue(maxsize=8192)
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._flush_event = threading.Event()

    def _ensure_started(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            t = threading.Thread(target=self._run, name="lens-nexus-logs-spool", daemon=True)
            t.start()
            self._thread = t

    def enqueue(
        self,
        nexus_home: Path,
        record: dict[str, Any],
        *,
        gateway_url: str | None = None,
    ) -> None:
        self._ensure_started()
        try:
            self._queue.put_nowait((nexus_home, gateway_url, record))
        except queue.Full:
            # Never drop warn/error silently and never block the caller on HTTP/SQLite:
            # append directly to spool-lens.jsonl for Nexus owner drain.
            if str(record.get("level", "")).lower() in ("warn", "warning", "error"):
                _append_records_to_spool(nexus_home, [record])

    def flush(self, timeout: float = 2.0) -> None:
        if self._thread is None or not self._thread.is_alive():
            return
        self._flush_event.clear()
        try:
            self._queue.put(None, timeout=0.5)
        except queue.Full:
            return
        self._flush_event.wait(timeout=timeout)

    def _run(self) -> None:
        while True:
            try:
                first = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if first is None:
                self._flush_event.set()
                continue
            batches: dict[tuple[Path, str | None], list[dict[str, Any]]] = {(first[0], first[1]): [first[2]]}
            flush_requested = False
            deadline = time.monotonic() + 0.1
            count = 1
            while count < 128:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    nxt = self._queue.get(timeout=remaining)
                except queue.Empty:
                    break
                if nxt is None:
                    flush_requested = True
                    break
                batches.setdefault((nxt[0], nxt[1]), []).append(nxt[2])
                count += 1
            for (nexus_home, gw_url), recs in batches.items():
                _deliver_records_to_nexus(nexus_home, recs, gateway_url=gw_url)
            if flush_requested:
                self._flush_event.set()


_NEXUS_LOGS_FORWARDER = _NexusLogsForwarder()


def flush_nexus_logs_db_forwarder(timeout: float = 2.0) -> None:
    """Wait until all queued Lens records have been appended to the local Nexus spool."""
    _NEXUS_LOGS_FORWARDER.flush(timeout=timeout)

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), "Bearer [REDACTED]"),
    (re.compile(r"\bBasic\s+[A-Za-z0-9+/=]{8,}", re.IGNORECASE), "Basic [REDACTED]"),
    (
        re.compile(
            r"\b(authorization|cookie|set-cookie|x-nexus-csrf|x-nexus-client-key|"
            r"x-nexus-(?:program|carrier|local-ipc)-token|api[-_]?key|access[-_]?token|refresh[-_]?token|"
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
            r"(?<![A-Za-z0-9_.-])nx_sys_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?![A-Za-z0-9_-])"
        ),
        "[REDACTED]",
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
    r"client_?key|api_key|private_key|credential|prompt_body|message_body)",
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
    component: str = "lens.app",
    outcome: str | None = None,
    trace_id: str | None = None,
    agent: str | None = None,
    session_id: str | None = None,
    client_message_id: str | None = None,
    duration_ms: int | None = None,
    error: dict[str, Any] | None = None,
    data: dict[str, Any] | None = None,
    logs_root: Path | None = None,
    nexus_home: Path | None = None,
    nexus_gateway_url: str | None = None,
) -> dict[str, Any]:
    """Append one canonical revision 1 structured log record to <LOGS_ROOT>/lens-nexus.jsonl
    and queue it for local `$NEXUS_HOME/logs/spool-lens.jsonl` drain (never calls HTTP Gateway)."""
    if not should_emit_log(level):
        return {}
    ts_ms = int(time.time() * 1000)
    ts = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    norm_level = level.lower()
    if norm_level == "warning":
        norm_level = "warn"
    norm_component = (component or "lens.app").strip()
    if norm_component == "lens":
        norm_component = "lens.app"
    record: dict[str, Any] = {
        "v": LOG_SCHEMA_VERSION,
        "ts_ms": ts_ms,
        "ts": ts,
        "level": norm_level,
        "component": norm_component,
        "event": event,
        "summary": scrub_secrets(summary),
        "node": os.environ.get("NEXUS_NODE_ID") or _HOSTNAME,
    }
    resolved_trace = sanitize_trace_id(trace_id) or current_trace_id() or new_trace_id()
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
        if norm_component == LENS_NEXUS_CHAT_COMPONENT or norm_component.startswith(f"{LENS_NEXUS_CHAT_COMPONENT}.")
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

    target_home = nexus_home if nexus_home is not None else (
        resolve_nexus_home() if (logs_root is None or logs_root == LOGS_ROOT) else None
    )
    if target_home is not None:
        _NEXUS_LOGS_FORWARDER.enqueue(target_home, record, gateway_url=nexus_gateway_url)
    return record
