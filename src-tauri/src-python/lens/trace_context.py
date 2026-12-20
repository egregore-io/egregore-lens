"""End-to-end trace correlation and always-on structured Lens <-> Nexus JSONL log sink (T-1414)."""

from __future__ import annotations

from contextvars import ContextVar, Token
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import queue
import re
import socket
import struct
import threading
import time
from typing import Any
from urllib import error as urllib_error
from urllib import parse as urllib_parse
from urllib import request as urllib_request
import uuid

from lens.appspace import LOGS_ROOT

NEXUS_TRACE_HEADER = "X-Nexus-Trace-Id"
NEXUS_OPERATOR_TOKEN_HEADER = "X-Nexus-Operator-Token"
LENS_NEXUS_LOG_FILE = "lens-nexus.jsonl"
LENS_NEXUS_CHAT_LOG_FILE = "lens-nexus-chat.jsonl"
LENS_NEXUS_CHAT_COMPONENT = "lens.nexus.chat"
LOG_SCHEMA_VERSION = 1
MAX_ROTATE_BYTES = 10 * 1024 * 1024
MAX_ROTATE_BACKUPS = 3
MAX_INGEST_HTTP_BATCH = 200
MAX_INGEST_HTTP_BYTES = 512 * 1024
_IPC_MAX_FRAME_BYTES = 1024 * 1024
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

_CURRENT_TRACE_ID: ContextVar[str | None] = ContextVar("lens_nexus_trace_id", default=None)
_WRITE_LOCK = threading.Lock()
_SPOOL_LOCK = threading.Lock()
_TOKEN_CACHE_LOCK = threading.Lock()
_OPERATOR_TOKEN_CACHE: dict[str, tuple[str, str]] = {}
_HOSTNAME = socket.gethostname()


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


def _is_loopback_http_url(raw: str) -> bool:
    try:
        parsed = urllib_parse.urlparse(raw)
    except ValueError:
        return False
    if parsed.scheme != "http":
        return False
    host = (parsed.hostname or "").lower()
    return host in _LOOPBACK_HOSTS


def _resolve_local_gateway_url(nexus_home: Path, explicit_url: str | None = None) -> str | None:
    candidates: list[str] = []
    if explicit_url and explicit_url.strip():
        candidates.append(explicit_url.strip())
    env_url = os.environ.get("LENS_NEXUS_GATEWAY_URL", "").strip()
    if env_url:
        candidates.append(env_url)
    discovery_path = nexus_home / "gateway.json"
    try:
        if discovery_path.is_file():
            doc = json.loads(discovery_path.read_text(encoding="utf-8"))
            if isinstance(doc, dict):
                url = doc.get("url")
                if isinstance(url, str) and url.strip():
                    candidates.append(url.strip())
                else:
                    port = doc.get("port")
                    if isinstance(port, int) and 0 < port < 65536:
                        candidates.append(f"http://127.0.0.1:{port}")
    except (OSError, ValueError):
        pass
    for candidate in candidates:
        if _is_loopback_http_url(candidate):
            return candidate.rstrip("/")
    return None


def _recv_exact(sock: socket.socket, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF reading daemon IPC frame")
        buf.extend(chunk)
    return bytes(buf)


def _fetch_local_operator_token(
    nexus_home: Path,
    *,
    force_refresh: bool = False,
    denied_token: str | None = None,
) -> str | None:
    """Fetch local daemon-minted `nx_op_...` operator token over `$NEXUS_HOME/daemon-ipc-endpoint.json`."""
    cache_key = str(nexus_home)
    if force_refresh:
        # Invalidate the denied/stale entry upfront under lock so every early return
        # (invalid frame length, non-object result, missing token, or socket error)
        # cannot leave a rejected token cached. When denied_token is supplied:
        # - if another thread already cached a different (newer) token, return it
        #   immediately without evicting it or making a redundant IPC call;
        # - if cached matches denied_token, evict it and proceed to IPC.
        with _TOKEN_CACHE_LOCK:
            cached = _OPERATOR_TOKEN_CACHE.get(cache_key)
            if cached is not None:
                if denied_token is None:
                    _OPERATOR_TOKEN_CACHE.pop(cache_key, None)
                elif cached[1] == denied_token:
                    _OPERATOR_TOKEN_CACHE.pop(cache_key, None)
                else:
                    return cached[1]

    manifest_path = nexus_home / "daemon-ipc-endpoint.json"
    try:
        raw = manifest_path.read_bytes()
        if not raw or len(raw) > 8193:
            return None
        entry = json.loads(raw.decode("utf-8"))
        if not isinstance(entry, dict) or entry.get("version") != 1:
            return None
        sock_path = entry.get("path")
        ipc_token = entry.get("token")
        boot_id = entry.get("daemonBootId")
        if not (
            isinstance(sock_path, str) and sock_path.strip()
            and isinstance(ipc_token, str) and ipc_token.strip()
            and isinstance(boot_id, str) and boot_id.strip()
        ):
            return None
    except (OSError, ValueError, UnicodeDecodeError):
        return None

    if not force_refresh:
        with _TOKEN_CACHE_LOCK:
            cached = _OPERATOR_TOKEN_CACHE.get(cache_key)
            if cached is not None and cached[0] == boot_id:
                return cached[1]

    request_id = str(uuid.uuid4())
    req_payload = {
        "version": 1,
        "requestId": request_id,
        "token": ipc_token,
        "caller": {
            "name": "lens",
            "project": "default",
            "sessionId": "local-operator",
            "kind": "human",
            "locality": "local",
            "tier": "admin",
        },
        "call": {
            "mode": "query",
            "method": "local.operator.token",
            "params": None,
        },
    }
    encoded = json.dumps(req_payload, separators=(",", ":")).encode("utf-8")
    if len(encoded) > _IPC_MAX_FRAME_BYTES:
        return None
    frame = struct.pack(">I", len(encoded)) + encoded

    af_unix = getattr(socket, "AF_UNIX", None)
    if af_unix is None:
        return None
    try:
        with socket.socket(af_unix, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.75)
            sock.connect(sock_path)
            sock.sendall(frame)
            (resp_len,) = struct.unpack(">I", _recv_exact(sock, 4))
            if resp_len <= 0 or resp_len > _IPC_MAX_FRAME_BYTES:
                return None
            resp = json.loads(_recv_exact(sock, resp_len).decode("utf-8"))
    except (OSError, ValueError, EOFError):
        return None

    # DaemonIpcResponse wire contract: { version: 1, requestId, result, error: null }
    # (never includes a top-level "ok" boolean).
    if (
        not isinstance(resp, dict)
        or resp.get("version") != 1
        or resp.get("requestId") != request_id
        or resp.get("error") is not None
    ):
        return None
    result = resp.get("result")
    if not isinstance(result, dict):
        return None
    op_token = result.get("token")
    if not isinstance(op_token, str) or not op_token.strip():
        return None
    live_boot_id = result.get("daemonBootId")
    cache_boot_id = (
        live_boot_id.strip()
        if isinstance(live_boot_id, str) and live_boot_id.strip()
        else boot_id
    )

    with _TOKEN_CACHE_LOCK:
        _OPERATOR_TOKEN_CACHE[cache_key] = (cache_boot_id, op_token)
    return op_token


def _append_records_to_spool(nexus_home: Path, records: list[dict[str, Any]]) -> None:
    """Append unsent Lens records to `$NEXUS_HOME/logs/spool-lens.jsonl` for Nexus owner drain."""
    if not records:
        return
    try:
        spool = nexus_home / "logs" / "spool-lens.jsonl"
        lines = "".join(
            json.dumps(rec, ensure_ascii=False, separators=(",", ":"), default=str) + "\n"
            for rec in records
        )
        with _SPOOL_LOCK:
            spool.parent.mkdir(parents=True, exist_ok=True)
            with spool.open("a", encoding="utf-8") as handle:
                handle.write(lines)
    except OSError:
        pass


_NO_PROXY_OPENER = urllib_request.build_opener(urllib_request.ProxyHandler({}))


def _post_batch_once(
    endpoint_url: str,
    payload_bytes: bytes,
    *,
    operator_token: str | None,
    timeout: float = 1.5,
) -> int:
    headers = {"Content-Type": "application/json"}
    if operator_token:
        headers[NEXUS_OPERATOR_TOKEN_HEADER] = operator_token
    req = urllib_request.Request(
        endpoint_url,
        data=payload_bytes,
        headers=headers,
        method="POST",
    )
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            return int(getattr(resp, "status", 200))
    except urllib_error.HTTPError as err:
        return int(err.code)
    except (OSError, urllib_error.URLError, ValueError):
        return 0


def _deliver_records_to_nexus(
    nexus_home: Path,
    records: list[dict[str, Any]],
    *,
    gateway_url: str | None = None,
) -> None:
    """Forward batched Lens logs to Nexus owner via loopback `POST /api/v1/logs`; spool on failure."""
    if not records:
        return
    resolved_url = _resolve_local_gateway_url(nexus_home, explicit_url=gateway_url)
    if not resolved_url:
        _append_records_to_spool(nexus_home, records)
        return

    endpoint = f"{resolved_url}/api/v1/logs"
    op_token = _fetch_local_operator_token(nexus_home)

    # Split into chunks bounded by both record count and payload byte size.
    idx = 0
    while idx < len(records):
        chunk: list[dict[str, Any]] = []
        chunk_bytes = 20  # {"records":[]}
        while idx < len(records) and len(chunk) < MAX_INGEST_HTTP_BATCH:
            item = records[idx]
            encoded_len = len(json.dumps(item, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")) + 1
            if chunk and (chunk_bytes + encoded_len) > MAX_INGEST_HTTP_BYTES:
                break
            chunk.append(item)
            chunk_bytes += encoded_len
            idx += 1

        payload_bytes = json.dumps(
            {"records": chunk},
            ensure_ascii=False,
            separators=(",", ":"),
            default=str,
        ).encode("utf-8")

        status = _post_batch_once(endpoint, payload_bytes, operator_token=op_token)
        if status == 401:
            if op_token is None:
                # First lookup returned None: check cache (a concurrent thread may have
                # populated a fresh token) or fetch without evicting any newer entry.
                refreshed = _fetch_local_operator_token(nexus_home, force_refresh=False)
            else:
                refreshed = _fetch_local_operator_token(
                    nexus_home,
                    force_refresh=True,
                    denied_token=op_token,
                )
            if refreshed and refreshed != op_token:
                op_token = refreshed
                status = _post_batch_once(endpoint, payload_bytes, operator_token=op_token)

        if not (200 <= status < 300):
            # Gateway unavailable or rejected: fall back to owner-drained spool for remaining records.
            _append_records_to_spool(nexus_home, chunk + records[idx:])
            return


class _NexusLogsForwarder:
    """Non-blocking batched background forwarder posting Lens logs to Nexus `POST /api/v1/logs` (T-1886)."""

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
            t = threading.Thread(target=self._run, name="lens-nexus-logs-http", daemon=True)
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
    """Wait until all queued Lens records have been posted to Nexus Gateway or spooled."""
    _NEXUS_LOGS_FORWARDER.flush(timeout=timeout)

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
    """Append one always-on canonical v1 structured log record to <LOGS_ROOT>/lens-nexus.jsonl
    and forward asynchronously to Nexus via loopback `POST /api/v1/logs` with `spool-lens.jsonl` fallback (T-1414 / T-1886)."""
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
