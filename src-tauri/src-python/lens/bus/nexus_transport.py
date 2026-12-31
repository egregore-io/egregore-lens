"""Nexus consumer-bus transport for the Lens event bus.

Speaks Nexus's established consumer-bus protocol (``bus.create``, ``bus.register``,
``bus.subscribe``, ``bus.send``, ``bus.receive``, ``bus.ack``, ``bus.nack``,
``bus.dlq``) over three interchangeable transports:

1. :class:`NexusDaemonIpcTransport` — direct local Unix-socket daemon IPC via
   ``$NEXUS_HOME/daemon-ipc-endpoint.json`` (production desktop Lens).
2. :class:`NexusGatewayHttpTransport` — Nexus Gateway HTTP ``POST /api/v1/bus/*``
   (when a loopback Gateway URL and registered program is configured).
3. :class:`SqliteConsumerBusTransport` — faithful local SQLite implementation of
   the exact Nexus ``consumer_bus.sql`` schema (``lens-transport.db``) used in
   isolated unit tests and offline sandboxes without a running Nexus daemon.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import socket
import sqlite3
import struct
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Protocol

from lens import desktop_proof, program_identity

logger = logging.getLogger("lens.bus.nexus")

MAX_MANIFEST_BYTES = 8193
MAX_IPC_FRAME_BYTES = 2 * 1024 * 1024
DEFAULT_IPC_TIMEOUT_S = 3.0
DEFAULT_LEASE_MS = 30_000
DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
DAY_MS = 24 * 60 * 60 * 1000
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


class NexusTransportError(RuntimeError):
    """Base error for Nexus consumer-bus transport failures."""


class NexusTransportUnavailable(NexusTransportError):
    """Nexus daemon/gateway is temporarily unreachable or restarting."""

    # Why Nexus does not take Lens for Lens. Empty when it just cannot be reached.
    identity_reason: str = ""


# Not among them: a Nexus that is away or still starting, and a person who is not signed in.
_LASTING_IDENTITY_REASONS = frozenset(
    {"sdk_missing", "unsupported", "not_registered", "revoked", "delegation_missing", "invalid_response", "refused"}
)


def _refused_identity(reason: str) -> NexusTransportUnavailable:
    err = NexusTransportUnavailable(f"Nexus program identity: {reason}")
    err.identity_reason = reason if reason in _LASTING_IDENTITY_REASONS else ""
    return err


class NexusTransportConflict(NexusTransportError):
    """Nexus reported a conflict (e.g. channel already exists or idempotency mismatch)."""


class NexusTransportNotFound(NexusTransportError):
    """Nexus reported a missing channel or consumer (e.g. fresh DB after restart)."""


class NexusBusTransport(Protocol):
    kind: str

    def boot_id(self) -> str: ...

    def invalidate_cached_state(self) -> None: ...

    def create_channel(self, channel: str, channel_type: str = "normal") -> dict[str, Any]: ...

    def register_consumer(self, name: str, *, ttl_ms: int = DEFAULT_TTL_MS) -> dict[str, Any]: ...

    def subscribe_channel(
        self, name: str, channel: str, *, group: str | None = None
    ) -> dict[str, Any]: ...

    def unsubscribe_channel(self, name: str, channel: str) -> dict[str, Any]: ...

    def send(
        self,
        channel: str,
        *,
        payload_b64: str,
        idempotency_key: str | None = None,
        headers: dict[str, Any] | None = None,
        ttl_ms: int | None = None,
        key: str | None = None,
    ) -> dict[str, Any]: ...

    def receive(
        self,
        *,
        name: str | None = None,
        channel: str | None = None,
        cursor: int = 0,
        limit: int = 32,
        lease_ms: int = DEFAULT_LEASE_MS,
    ) -> dict[str, Any]: ...

    def ack(self, name: str, ids: list[str]) -> dict[str, Any]: ...

    def nack(self, name: str, ids: list[str]) -> dict[str, Any]: ...

    def dlq(
        self,
        name: str,
        *,
        action: str = "list",
        ids: list[str] | None = None,
        all_entries: bool = False,
        cursor: int = 0,
        limit: int = 32,
    ) -> dict[str, Any]: ...

    def close(self) -> None: ...


def _now_ms() -> int:
    return int(time.time() * 1000)


def _is_conflict_message(msg: str) -> bool:
    low = msg.lower()
    return "already exists" in low or "conflict" in low


def _is_not_found_message(msg: str) -> bool:
    low = msg.lower()
    return (
        "not found" in low
        or "unknown channel" in low
        or "unknown consumer" in low
        or "not registered" in low
        or "no such channel" in low
        or "no such consumer" in low
    )


def _is_unsupported_op_message(msg: str) -> bool:
    low = msg.lower()
    return (
        "unknown bus operation" in low
        or "unknown method" in low
        or "method not found" in low
        or "unsupported" in low
    )


def _is_loopback_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    return (parsed.hostname or "").lower() in _LOOPBACK_HOSTS


# ---------------------------------------------------------------------------
# 1. Production transport: Nexus local Unix-socket Daemon IPC
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _IpcEndpoint:
    path: str
    token: str = field(repr=False)
    daemon_boot_id: str


def _manifest_stat_key(nexus_home: Path) -> tuple[int, int, int] | None:
    try:
        st = (nexus_home / "daemon-ipc-endpoint.json").stat()
        return (int(st.st_mtime_ns), int(st.st_ino), int(st.st_size))
    except OSError:
        return None


def _read_ipc_endpoint(nexus_home: Path) -> tuple[_IpcEndpoint, tuple[int, int, int] | None]:
    manifest = nexus_home / "daemon-ipc-endpoint.json"
    try:
        st = manifest.stat()
        stat_key = (int(st.st_mtime_ns), int(st.st_ino), int(st.st_size))
        with manifest.open("rb") as handle:
            raw = handle.read(MAX_MANIFEST_BYTES + 1)
        if not raw or len(raw) > MAX_MANIFEST_BYTES:
            raise ValueError("manifest size out of range")
        doc = json.loads(raw.decode("utf-8"))
        if not isinstance(doc, dict) or doc.get("version") != 1:
            raise ValueError("unsupported manifest version")
        sock_path = doc.get("path")
        token = doc.get("token")
        boot = doc.get("daemonBootId")
        if (
            not isinstance(sock_path, str)
            or not sock_path.strip()
            or not isinstance(token, str)
            or not token.strip()
            or not isinstance(boot, str)
            or not boot.strip()
        ):
            raise ValueError("incomplete daemon-ipc-endpoint.json")
        return (
            _IpcEndpoint(path=sock_path.strip(), token=token.strip(), daemon_boot_id=boot.strip()),
            stat_key,
        )
    except (OSError, ValueError, UnicodeDecodeError):
        raise NexusTransportUnavailable("Local Nexus daemon IPC endpoint is unavailable") from None


def _recv_exact(sock: socket.socket, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF reading Nexus daemon IPC frame")
        buf.extend(chunk)
    return bytes(buf)


def _read_exact_stream(stream: Any, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = stream.read(count - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF reading Nexus daemon IPC pipe frame")
        buf.extend(chunk)
    return bytes(buf)


_WIN32_PIPE_PREFIX = "\\\\.\\pipe\\"


def _is_windows_pipe_path(path: str) -> bool:
    return path.startswith(_WIN32_PIPE_PREFIX)


def _validate_windows_pipe_path(path: str) -> str:
    """Require strictly a local single-segment Windows named pipe: ``\\\\.\\pipe\\<name>``."""
    if not isinstance(path, str) or not path.startswith(_WIN32_PIPE_PREFIX):
        raise ValueError("Windows IPC path must be a local \\\\.\\pipe\\<name> endpoint")
    suffix = path[len(_WIN32_PIPE_PREFIX) :]
    if (
        not suffix
        or "\\" in suffix
        or "/" in suffix
        or "\x00" in suffix
        or ":" in suffix
        or suffix in (".", "..")
        or ".." in suffix
    ):
        raise ValueError("Windows IPC pipe name must be a single local segment")
    return path


def _open_windows_named_pipe(path: str, timeout_s: float) -> Any:
    """Open a local Windows named pipe with SECURITY_IDENTIFICATION and ERROR_PIPE_BUSY retry."""
    _validate_windows_pipe_path(path)
    deadline = time.monotonic() + max(0.2, float(timeout_s))
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        import msvcrt

        GENERIC_READ = 0x80000000
        GENERIC_WRITE = 0x40000000
        OPEN_EXISTING = 3
        SECURITY_SQOS_PRESENT = 0x00100000
        SECURITY_IDENTIFICATION = 0x00010000
        ERROR_PIPE_BUSY = 231
        INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.WaitNamedPipeW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
        kernel32.WaitNamedPipeW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        while True:
            handle = kernel32.CreateFileW(
                path,
                GENERIC_READ | GENERIC_WRITE,
                0,
                None,
                OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                None,
            )
            if handle != INVALID_HANDLE_VALUE and handle is not None:
                try:
                    fd = msvcrt.open_osfhandle(handle, os.O_RDWR | getattr(os, "O_BINARY", 0))
                except BaseException:
                    kernel32.CloseHandle(handle)
                    raise
                try:
                    return os.fdopen(fd, "r+b", buffering=0)
                except BaseException:
                    os.close(fd)
                    raise
            err = ctypes.get_last_error()
            if err == ERROR_PIPE_BUSY and time.monotonic() < deadline:
                remaining_ms = max(10, min(200, int((deadline - time.monotonic()) * 1000)))
                kernel32.WaitNamedPipeW(path, remaining_ms)
                continue
            raise ctypes.WinError(err)

    while True:
        try:
            return open(path, "r+b", buffering=0)
        except OSError as exc:
            winerr = getattr(exc, "winerror", None)
            if winerr == 231 and time.monotonic() < deadline:  # ERROR_PIPE_BUSY
                time.sleep(0.02)
                continue
            raise


def _ipc_roundtrip(
    path: str, encoded: bytes, timeout_s: float, limit: int = MAX_IPC_FRAME_BYTES,
) -> bytes:
    frame = struct.pack(">I", len(encoded)) + encoded
    if _is_windows_pipe_path(path) or not hasattr(socket, "AF_UNIX"):
        with _open_windows_named_pipe(path, timeout_s) as pipe:
            pipe.write(frame)
            pipe.flush()
            header = _read_exact_stream(pipe, 4)
            (length,) = struct.unpack(">I", header)
            if length <= 0 or length > limit:
                raise NexusTransportUnavailable("IPC response frame size out of range")
            return _read_exact_stream(pipe, length)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout_s)
        sock.connect(path)
        sock.sendall(frame)
        header = _recv_exact(sock, 4)
        (length,) = struct.unpack(">I", header)
        if length <= 0 or length > limit:
            raise NexusTransportUnavailable("IPC response frame size out of range")
        return _recv_exact(sock, length)


class NexusDaemonIpcTransport:
    """Direct local Nexus daemon Unix-socket IPC client for ``bus.*`` RPCs."""

    kind = "nexus_ipc"

    def __init__(
        self,
        nexus_home: Path,
        *,
        timeout_s: float = DEFAULT_IPC_TIMEOUT_S,
    ) -> None:
        self._nexus_home = Path(nexus_home)
        self._timeout_s = max(0.2, float(timeout_s))
        self._lock = threading.Lock()
        self._endpoint: _IpcEndpoint | None = None
        self._manifest_stat: tuple[int, int, int] | None = None
        self._last_boot_id = ""
        # A registration binds its consumer, never other lanes or publishers.
        self._owners: dict[str, str] = {}
        self._logged_modes: set[str] = set()
        self._closed = False

    def _get_endpoint(self, *, refresh: bool = False) -> _IpcEndpoint:
        current_stat = _manifest_stat_key(self._nexus_home)
        with self._lock:
            if (
                not refresh
                and self._endpoint is not None
                and current_stat is not None
                and current_stat == self._manifest_stat
            ):
                return self._endpoint
        ep, stat_key = _read_ipc_endpoint(self._nexus_home)
        with self._lock:
            self._endpoint = ep
            self._manifest_stat = stat_key
            if ep.daemon_boot_id != self._last_boot_id:
                self._owners.clear()
                self._logged_modes.clear()
            self._last_boot_id = ep.daemon_boot_id
        return ep

    def _invalidate_endpoint(self) -> None:
        with self._lock:
            self._endpoint = None
            self._manifest_stat = None

    def invalidate_cached_state(self) -> None:
        self._invalidate_endpoint()

    def boot_id(self) -> str:
        try:
            return self._get_endpoint().daemon_boot_id
        except NexusTransportUnavailable:
            self._invalidate_endpoint()
            with self._lock:
                return self._last_boot_id

    def _local_caller(self, ep: _IpcEndpoint, reason: str) -> dict[str, str]:
        request_id = str(uuid.uuid4())
        frame = {
            "version": 1, "requestId": request_id, "token": ep.token,
            "call": {"mode": "query", "method": "local.operator.session.status", "params": {}},
        }
        try:
            raw = _ipc_roundtrip(ep.path, json.dumps(frame).encode(), self._timeout_s)
            reply = json.loads(raw.decode())
            current = self._get_endpoint(refresh=True)
        except (OSError, EOFError, ValueError, NexusTransportUnavailable):
            raise _refused_identity("refused") from None
        if (
            current != ep or not isinstance(reply, dict)
            or type(reply.get("version")) is not int or reply["version"] != 1
            or reply.get("requestId") != request_id or reply.get("error") is not None
            or not isinstance(reply.get("result"), dict)
        ):
            raise _refused_identity("refused")
        policy = program_identity.LocalPolicyProbe.from_status(reply["result"], ep.daemon_boot_id)
        caller = program_identity.local_operator_caller(
            policy, ep.daemon_boot_id, current.daemon_boot_id, reason, purpose="bus",
        )
        if caller is None:
            raise _refused_identity("refused")
        with self._lock:
            if reason not in self._logged_modes:
                self._logged_modes.add(reason)
                logger.info("bus.caller.mode boot=%s mode=legacy_operator reason=%s",
                            ep.daemon_boot_id, reason)
        return caller

    def _call(
        self, op: str, params: dict[str, Any], *, attribution_endpoint: tuple[str, str] | None = None,
    ) -> dict[str, Any]:
        if self._closed:
            raise NexusTransportUnavailable("Nexus IPC transport is closed")
        last_err: Exception | None = None
        attribution = attribution_endpoint is not None
        name = params.get("name")
        if attribution:
            # The board creates its restricted channel under the registered owner too.
            if op == "create" and params.get("channel") == "pact.tool_events":
                name = "lens-board-attribution"
            if name != "lens-board-attribution":
                raise _refused_identity("refused")
        refused_at = None
        for attempt in range(2):
            ep = self._get_endpoint(refresh=attempt > 0)
            if attribution and attribution_endpoint != (ep.path, ep.token):
                raise NexusTransportUnavailable("Nexus changed during board attribution")
            with self._lock:
                owner = self._owners.get(name) if name else None
            if refused_at is not None and (ep != refused_at or owner is not None):
                raise _refused_identity("refused")
            mode = "register_unauthorized" if refused_at else owner
            if desktop_proof.is_desktop_backend():
                if mode not in (None, "desktop"):
                    raise _refused_identity("refused")
                mode = "desktop"
            elif mode in (None, "program"):
                try:
                    caller_obj = program_identity.ipc_auth(self._nexus_home)
                    mode = "program"
                except program_identity.ProgramIdentityError as exc:
                    if owner or attempt or exc.reason != "sdk_missing":
                        raise _refused_identity(exc.reason) from None
                    mode = exc.reason
            if mode not in ("program", "desktop"):
                caller_obj = self._local_caller(ep, mode)
            req_id = str(uuid.uuid4())
            frame_obj = {
                "version": 1,
                "requestId": req_id,
                "token": ep.token,
                "call": {
                    "mode": "query",
                    "method": f"bus.{op}",
                    "params": params,
                },
            }
            if mode == "desktop":
                try:
                    key, att = desktop_proof.enroll(ep, self._timeout_s)
                except desktop_proof.EnrollmentError:
                    raise _refused_identity("refused") from None
                if self._get_endpoint(refresh=True) != ep:
                    raise NexusTransportUnavailable("Nexus changed during desktop enrollment")
                frame_obj["operatorProof"] = desktop_proof.sign_target(key, att, "daemon.ipc", frame_obj["call"])
            else:
                frame_obj["caller"] = caller_obj
            encoded = json.dumps(frame_obj, separators=(",", ":")).encode("utf-8")
            if len(encoded) > MAX_IPC_FRAME_BYTES:
                raise NexusTransportError(f"bus.{op} frame exceeds IPC limit")
            try:
                if attribution:
                    raw = _ipc_roundtrip(ep.path, encoded, self._timeout_s, 16 * 1024 * 1024)
                else:
                    raw = _ipc_roundtrip(ep.path, encoded, self._timeout_s)
                response = json.loads(raw.decode("utf-8"))
            except (OSError, EOFError, TimeoutError, ValueError, UnicodeDecodeError) as exc:
                self._invalidate_endpoint()
                if attribution or mode != "program":
                    raise NexusTransportUnavailable(f"Nexus IPC unavailable for bus.{op}") from None
                last_err = exc
                continue
            if not isinstance(response, dict) or response.get("requestId") != req_id:
                self._invalidate_endpoint()
                if attribution or mode != "program":
                    raise _refused_identity("refused")
                last_err = NexusTransportUnavailable("mismatched Nexus daemon IPC response")
                continue
            if (attribution or mode == "desktop") and response.get("version") != 1:
                raise _refused_identity("invalid_response")
            error = response.get("error")
            if error is not None:
                code = error.get("code") if isinstance(error, dict) else None
                msg = str(error.get("message") if isinstance(error, dict) else error)
                registration_refusal = (
                    "pact.tool_events channel and board attribution consumer are restricted "
                    "to local operator principals"
                ) if attribution else "unauthorized"
                if code == -32001 and msg == registration_refusal:
                    if (
                        attempt == 0 and op == "register" and name and owner is None
                        and mode == "program" and type(code) is int
                        and type(response.get("version")) is int and response["version"] == 1
                        and response.get("result") is None
                    ):
                        refused_at = ep
                        continue
                    raise _refused_identity("refused")
                if code == -32001 and attempt == 0 and mode == "program" and not attribution:
                    # Daemon may have rotated its boot token across a restart.
                    self._invalidate_endpoint()
                    last_err = NexusTransportUnavailable(msg)
                    continue
                if _is_conflict_message(msg):
                    raise NexusTransportConflict(msg)
                if code == -32004 or _is_not_found_message(msg):
                    raise NexusTransportNotFound(msg)
                if code == -32001:
                    raise _refused_identity("refused")
                if code == -32000:
                    raise NexusTransportUnavailable(msg)
                raise NexusTransportError(f"bus.{op} failed: {msg}")
            result = response.get("result")
            if attribution and not isinstance(result, dict):
                raise _refused_identity("invalid_response")
            if op == "register":
                if (not isinstance(result, dict) or result.get("registered") is not True
                        or result.get("name") != name):
                    raise _refused_identity("invalid_response")
                with self._lock:
                    if self._last_boot_id != ep.daemon_boot_id or self._owners.setdefault(name, mode) != mode:
                        raise _refused_identity("refused")
            return result if isinstance(result, dict) else {"result": result}
        raise NexusTransportUnavailable(f"Nexus daemon IPC unavailable for bus.{op}: {last_err}")

    def create_channel(self, channel: str, channel_type: str = "normal") -> dict[str, Any]:
        try:
            return self._call("create", {"channel": channel, "channelType": channel_type})
        except NexusTransportConflict:
            return {"channel": channel, "channelType": channel_type, "existing": True}

    def register_consumer(self, name: str, *, ttl_ms: int = DEFAULT_TTL_MS) -> dict[str, Any]:
        return self._call("register", {"name": name, "ttlMs": int(ttl_ms)})

    def subscribe_channel(
        self, name: str, channel: str, *, group: str | None = None
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"name": name, "channel": channel}
        if group:
            params["group"] = group
        return self._call("subscribe", params)

    def unsubscribe_channel(self, name: str, channel: str) -> dict[str, Any]:
        try:
            return self._call("unsubscribe", {"name": name, "channel": channel})
        except NexusTransportNotFound:
            return {"unsubscribed": True, "channel": channel}
        except NexusTransportError as err:
            if _is_unsupported_op_message(str(err)):
                return {"unsubscribed": False, "unsupported": True, "channel": channel}
            raise

    def send(
        self,
        channel: str,
        *,
        payload_b64: str,
        idempotency_key: str | None = None,
        headers: dict[str, Any] | None = None,
        ttl_ms: int | None = None,
        key: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"channel": channel, "payload": payload_b64}
        if idempotency_key:
            params["idempotencyKey"] = idempotency_key
        if headers:
            params["headers"] = headers
        if ttl_ms is not None:
            params["ttlMs"] = int(ttl_ms)
        if key is not None:
            params["key"] = key
        return self._call("send", params)

    def receive(
        self,
        *,
        name: str | None = None,
        channel: str | None = None,
        cursor: int = 0,
        limit: int = 32,
        lease_ms: int = DEFAULT_LEASE_MS,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": int(limit), "leaseMs": int(lease_ms)}
        if name:
            params["name"] = name
        if channel:
            params["channel"] = channel
        if cursor > 0:
            params["cursor"] = int(cursor)
        return self._call("receive", params)

    def ack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._call("ack", {"name": name, "ids": list(ids)})

    def nack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._call("nack", {"name": name, "ids": list(ids)})

    def dlq(
        self,
        name: str,
        *,
        action: str = "list",
        ids: list[str] | None = None,
        all_entries: bool = False,
        cursor: int = 0,
        limit: int = 32,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"name": name, "action": action, "limit": int(limit)}
        if ids:
            params["ids"] = list(ids)
        if all_entries:
            params["all"] = True
        if cursor > 0:
            params["cursor"] = int(cursor)
        return self._call("dlq", params)

    def close(self) -> None:
        self._closed = True
        self._invalidate_endpoint()


# ---------------------------------------------------------------------------
# 2. Gateway HTTP transport: POST /api/v1/bus/{op}
# ---------------------------------------------------------------------------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class NexusGatewayHttpTransport:
    """Nexus Gateway HTTP transport for ``POST /api/v1/bus/{op}``."""

    kind = "nexus_gateway"

    def __init__(
        self,
        gateway_url: str,
        *,
        nexus_home: Path | None = None,
        timeout_s: float = DEFAULT_IPC_TIMEOUT_S,
        allow_remote: bool = False,
    ) -> None:
        url = gateway_url.strip().rstrip("/")
        if not allow_remote and not _is_loopback_url(url):
            raise ValueError(f"Refusing non-loopback Nexus Gateway URL: {url!r}")
        self._gateway_url = url
        self._nexus_home = nexus_home
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        self._timeout_s = max(0.2, float(timeout_s))
        self._lock = threading.Lock()
        self._boot = f"gw_{uuid.uuid4().hex[:10]}"
        self._boot_checked_at = 0.0
        # avoid polling GET /api/v1/health every 2s while idle; transport
        # errors and 404/5xx responses call invalidate_cached_state() immediately.
        self._boot_ttl_s = 60.0
        self._closed = False

    def invalidate_cached_state(self) -> None:
        with self._lock:
            self._boot_checked_at = 0.0

    def boot_id(self) -> str:
        now = time.monotonic()
        with self._lock:
            if self._closed or (now - self._boot_checked_at) < self._boot_ttl_s:
                return self._boot
        url = f"{self._gateway_url}/api/v1/health"
        req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
        try:
            with self._opener.open(req, timeout=min(1.0, self._timeout_s)) as resp:
                raw = resp.read()
                doc = json.loads(raw.decode("utf-8")) if raw else {}
            epoch = None
            if isinstance(doc, dict):
                proj = doc.get("projection")
                if isinstance(proj, dict) and isinstance(proj.get("daemonEpoch"), str):
                    epoch = proj["daemonEpoch"].strip()
                elif isinstance(doc.get("daemonBootId"), str):
                    epoch = doc["daemonBootId"].strip()
            with self._lock:
                if epoch:
                    self._boot = epoch
                self._boot_checked_at = time.monotonic()
                return self._boot
        except (OSError, TimeoutError, ValueError):
            with self._lock:
                self._boot_checked_at = time.monotonic()
                return self._boot

    def _call(self, op: str, params: dict[str, Any]) -> dict[str, Any]:
        if self._closed:
            raise NexusTransportUnavailable("Nexus Gateway transport is closed")
        url = f"{self._gateway_url}/api/v1/bus/{op}"
        body = json.dumps(params, separators=(",", ":")).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        try:
            headers["X-Nexus-Program-Token"] = program_identity.gateway_token(
                self._gateway_url, nexus_home=self._nexus_home
            )
        except program_identity.ProgramIdentityError as exc:
            raise _refused_identity(exc.reason) from None
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with self._opener.open(req, timeout=self._timeout_s) as resp:
                raw = resp.read()
                decoded = json.loads(raw.decode("utf-8")) if raw else {}
                return decoded if isinstance(decoded, dict) else {"result": decoded}
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")[:512]
            except Exception:
                pass
            if exc.code == 409 or _is_conflict_message(err_body):
                raise NexusTransportConflict(err_body or f"HTTP {exc.code}") from None
            if exc.code == 404 or _is_not_found_message(err_body):
                self.invalidate_cached_state()
                raise NexusTransportNotFound(err_body or f"HTTP {exc.code}") from None
            if exc.code >= 500 or exc.code in (401, 403, 429):
                self.invalidate_cached_state()
                raise NexusTransportUnavailable(f"Gateway bus.{op} HTTP {exc.code}") from None
            raise NexusTransportError(f"Gateway bus.{op} HTTP {exc.code}: {err_body}") from None
        except (OSError, TimeoutError, ValueError) as exc:
            self.invalidate_cached_state()
            raise NexusTransportUnavailable(f"Gateway bus.{op} unreachable: {exc}") from None

    def create_channel(self, channel: str, channel_type: str = "normal") -> dict[str, Any]:
        try:
            return self._call("create", {"channel": channel, "channelType": channel_type})
        except NexusTransportConflict:
            return {"channel": channel, "channelType": channel_type, "existing": True}

    def register_consumer(self, name: str, *, ttl_ms: int = DEFAULT_TTL_MS) -> dict[str, Any]:
        return self._call("register", {"name": name, "ttlMs": int(ttl_ms)})

    def subscribe_channel(
        self, name: str, channel: str, *, group: str | None = None
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"name": name, "channel": channel}
        if group:
            params["group"] = group
        return self._call("subscribe", params)

    def unsubscribe_channel(self, name: str, channel: str) -> dict[str, Any]:
        try:
            return self._call("unsubscribe", {"name": name, "channel": channel})
        except NexusTransportNotFound as err:
            if _is_unsupported_op_message(str(err)):
                return {"unsubscribed": False, "unsupported": True, "channel": channel}
            return {"unsubscribed": True, "channel": channel}
        except NexusTransportError as err:
            if _is_unsupported_op_message(str(err)):
                return {"unsubscribed": False, "unsupported": True, "channel": channel}
            raise

    def send(
        self,
        channel: str,
        *,
        payload_b64: str,
        idempotency_key: str | None = None,
        headers: dict[str, Any] | None = None,
        ttl_ms: int | None = None,
        key: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"channel": channel, "payload": payload_b64}
        if idempotency_key:
            params["idempotencyKey"] = idempotency_key
        if headers:
            params["headers"] = headers
        if ttl_ms is not None:
            params["ttlMs"] = int(ttl_ms)
        if key is not None:
            params["key"] = key
        return self._call("send", params)

    def receive(
        self,
        *,
        name: str | None = None,
        channel: str | None = None,
        cursor: int = 0,
        limit: int = 32,
        lease_ms: int = DEFAULT_LEASE_MS,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": int(limit), "leaseMs": int(lease_ms)}
        if name:
            params["name"] = name
        if channel:
            params["channel"] = channel
        if cursor > 0:
            params["cursor"] = int(cursor)
        return self._call("receive", params)

    def ack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._call("ack", {"name": name, "ids": list(ids)})

    def nack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._call("nack", {"name": name, "ids": list(ids)})

    def dlq(
        self,
        name: str,
        *,
        action: str = "list",
        ids: list[str] | None = None,
        all_entries: bool = False,
        cursor: int = 0,
        limit: int = 32,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"name": name, "action": action, "limit": int(limit)}
        if ids:
            params["ids"] = list(ids)
        if all_entries:
            params["all"] = True
        if cursor > 0:
            params["cursor"] = int(cursor)
        return self._call("dlq", params)

    def close(self) -> None:
        self._closed = True


# ---------------------------------------------------------------------------
# 3. Embedded SQLite consumer_bus transport (lens-transport.db)
#    Mirrors nexus-store/migrations/identity/consumer_bus.sql semantics for
#    isolated unit tests and standalone/sandbox verification.
# ---------------------------------------------------------------------------

_CONSUMER_BUS_SCHEMA = """
CREATE TABLE IF NOT EXISTS bus_consumers (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    consumer TEXT UNIQUE NOT NULL,
    ttl INTEGER NOT NULL DEFAULT 86400000,
    cursor INTEGER NOT NULL DEFAULT 0,
    high_water INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bus_channels (
    channel TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('normal', 'ephemeral')),
    owner TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bus_subscribers (
    channel TEXT NOT NULL,
    consumer TEXT NOT NULL,
    team TEXT,
    subscribed_at INTEGER NOT NULL,
    PRIMARY KEY (channel, consumer)
);
CREATE TABLE IF NOT EXISTS delivery_obligations (
    message_id TEXT NOT NULL,
    recipient_agent_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'queued',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, recipient_agent_id)
);
CREATE TABLE IF NOT EXISTS bus_positions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    message_id TEXT NOT NULL,
    consumer TEXT NOT NULL,
    expires INTEGER NOT NULL,
    leased_until INTEGER,
    UNIQUE (message_id, consumer)
);
CREATE INDEX IF NOT EXISTS bus_receive ON bus_positions (consumer, seq);
CREATE INDEX IF NOT EXISTS bus_expire ON bus_positions (expires);
CREATE TABLE IF NOT EXISTS bus_dead (
    seq INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    message_id TEXT NOT NULL,
    consumer TEXT NOT NULL,
    capsule TEXT NOT NULL,
    dedupe TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    expired INTEGER NOT NULL,
    reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bus_latest (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    k TEXT NOT NULL,
    envelope TEXT NOT NULL,
    expires INTEGER NOT NULL,
    UNIQUE (channel, k)
);
CREATE INDEX IF NOT EXISTS bus_latest_channel ON bus_latest (channel, seq);
CREATE TABLE IF NOT EXISTS bus_receipts (
    owner TEXT NOT NULL,
    k TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    expires INTEGER NOT NULL,
    PRIMARY KEY (owner, k)
);
CREATE TABLE IF NOT EXISTS bus_audit (
    id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    consumer TEXT NOT NULL,
    actor TEXT NOT NULL,
    outcome TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bus_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
);
"""


def _validate_label(value: str) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 256
        or "@" in value
        or value.strip() != value
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise NexusTransportError(f"invalid consumer_bus label: {value!r}")
    return value


class SqliteConsumerBusTransport:
    """SQLite-backed Nexus ``consumer_bus`` transport (``lens-transport.db``).

    Implements the exact Nexus ``consumer_bus`` table layout, leases, ack/nack,
    idempotency receipts, ephemeral latest-value channels, and dead-letter queue
    so isolated unit tests exercise the complete Nexus transport protocol.
    """

    kind = "sqlite_consumer_bus"

    def __init__(
        self,
        path: Path,
        *,
        clock: Callable[[], int] = _now_ms,
        owner: str = "local-operator",
    ) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._owner = owner
        self._lock = threading.RLock()
        self._offline = False
        self._boot = f"emb_{uuid.uuid4().hex[:12]}"
        self._db_ino: int | None = None
        self._conn: sqlite3.Connection | None = None
        self._open()

    def _open(self, *, force_new_boot: bool = False) -> None:
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="core",
            slug="bus-transport",
            tables=(
                "bus_consumers",
                "bus_channels",
                "bus_subscribers",
                "delivery_obligations",
                "bus_positions",
                "bus_dead",
                "bus_latest",
                "bus_receipts",
                "bus_audit",
                "bus_meta",
            ),
            durability="rebuildable",
            storage_class="transport",
            retention="24h",
            path_override=self.path,
        )
        conn = handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
            synchronous="NORMAL",
            journal_mode="WAL",
        )
        conn.execute("PRAGMA busy_timeout=10000")
        conn.executescript(_CONSUMER_BUS_SCHEMA)
        row = conn.execute("SELECT v FROM bus_meta WHERE k = 'boot_id'").fetchone()
        if not force_new_boot and row is not None and row[0]:
            self._boot = str(row[0])
        else:
            conn.execute("INSERT OR REPLACE INTO bus_meta (k, v) VALUES ('boot_id', ?)", (self._boot,))
        try:
            self._db_ino = int(self.path.stat().st_ino)
        except OSError:
            self._db_ino = None
        self._conn = conn

    def _reopen_if_replaced(self) -> None:
        if self._offline or self._conn is None:
            return
        try:
            cur_ino = int(self.path.stat().st_ino)
        except OSError:
            cur_ino = None
        if cur_ino is not None and self._db_ino is not None and cur_ino != self._db_ino:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass
            self._conn = None
            self._boot = f"emb_{uuid.uuid4().hex[:12]}"
            self._open()

    def invalidate_cached_state(self) -> None:
        with self._lock:
            self._reopen_if_replaced()

    def boot_id(self) -> str:
        with self._lock:
            self._reopen_if_replaced()
            return self._boot

    def set_offline(self, offline: bool) -> None:
        """Test helper: simulate Nexus being down/unreachable."""
        with self._lock:
            self._offline = bool(offline)

    def simulate_restart(self, *, fresh_db: bool = False) -> str:
        """Test helper: reopen (or wipe and recreate) the backing SQLite file with a new boot_id."""
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None
            if fresh_db:
                for suffix in ("", "-wal", "-shm"):
                    p = Path(f"{self.path}{suffix}")
                    try:
                        p.unlink()
                    except FileNotFoundError:
                        pass
            self._boot = f"emb_{uuid.uuid4().hex[:12]}"
            self._open(force_new_boot=True)
            return self._boot

    def _require_conn(self) -> sqlite3.Connection:
        self._reopen_if_replaced()
        if self._offline or self._conn is None:
            raise NexusTransportUnavailable("Nexus consumer bus is offline")
        return self._conn

    def _expire_in_txn(self, conn: sqlite3.Connection, now: int) -> None:
        conn.execute("DELETE FROM bus_latest WHERE expires <= ?", (now,))
        conn.execute("DELETE FROM bus_receipts WHERE expires <= ?", (now,))
        conn.execute("DELETE FROM bus_audit WHERE at <= ?", (now - DAY_MS,))
        conn.execute(
            "INSERT OR IGNORE INTO bus_dead (seq, id, message_id, consumer, capsule, dedupe, attempt, expired, reason) "
            "SELECT p.seq, p.id, d.message_id, p.consumer, d.payload_json, d.dedupe_key, d.attempt, p.expires, 'timeout' "
            "FROM bus_positions p JOIN delivery_obligations d "
            "ON d.message_id = p.message_id AND d.recipient_agent_id = p.consumer "
            "WHERE p.expires <= ? AND d.state = 'queued'",
            (now,),
        )
        expired_pairs = conn.execute(
            "SELECT message_id, consumer FROM bus_positions WHERE expires <= ?", (now,)
        ).fetchall()
        for msg_id, consumer in expired_pairs:
            conn.execute(
                "DELETE FROM delivery_obligations WHERE message_id = ? AND recipient_agent_id = ? AND state = 'queued'",
                (msg_id, consumer),
            )
            conn.execute(
                "DELETE FROM bus_positions WHERE message_id = ? AND consumer = ?",
                (msg_id, consumer),
            )
        conn.execute("DELETE FROM bus_dead WHERE expired <= ?", (now - DAY_MS,))
        conn.execute(
            "UPDATE bus_positions SET leased_until = NULL WHERE leased_until IS NOT NULL AND leased_until <= ?",
            (now,),
        )

    def _consumer_id(self, conn: sqlite3.Connection, name: str) -> str:
        row = conn.execute(
            "SELECT consumer FROM bus_consumers WHERE name = ?", (name,)
        ).fetchone()
        if row is None:
            raise NexusTransportNotFound(f"consumer not registered: {name}")
        return str(row[0])

    def _watermark(self, conn: sqlite3.Connection, consumer: str) -> int:
        row = conn.execute(
            "SELECT cursor FROM bus_consumers WHERE consumer = ?", (consumer,)
        ).fetchone()
        return 0 if row is None else int(row[0])

    def _update_cursor(self, conn: sqlite3.Connection, consumer: str) -> None:
        row = conn.execute(
            "SELECT COALESCE((SELECT MIN(seq) - 1 FROM bus_positions WHERE consumer = ?), "
            "(SELECT high_water FROM bus_consumers WHERE consumer = ?))",
            (consumer, consumer),
        ).fetchone()
        cursor = int(row[0]) if row and row[0] is not None else 0
        conn.execute("UPDATE bus_consumers SET cursor = ? WHERE consumer = ?", (cursor, consumer))

    def create_channel(self, channel: str, channel_type: str = "normal") -> dict[str, Any]:
        ch = _validate_label(channel)
        if channel_type not in ("normal", "ephemeral"):
            raise NexusTransportError(f"invalid channelType: {channel_type!r}")
        now = self._clock()
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                conn.execute(
                    "INSERT OR IGNORE INTO bus_channels (channel, kind, owner, created_at) VALUES (?, ?, ?, ?)",
                    (ch, channel_type, self._owner, now),
                )
                row = conn.execute(
                    "SELECT kind FROM bus_channels WHERE channel = ?", (ch,)
                ).fetchone()
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return {"channel": ch, "channelType": str(row[0]) if row else channel_type}

    def register_consumer(self, name: str, *, ttl_ms: int = DEFAULT_TTL_MS) -> dict[str, Any]:
        cname = _validate_label(name)
        now = self._clock()
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                row = conn.execute(
                    "SELECT consumer FROM bus_consumers WHERE name = ?", (cname,)
                ).fetchone()
                if row is not None:
                    conn.execute(
                        "UPDATE bus_consumers SET ttl = ? WHERE name = ?",
                        (int(ttl_ms), cname),
                    )
                else:
                    conn.execute(
                        "INSERT INTO bus_consumers (name, owner, consumer, ttl) VALUES (?, ?, ?, ?)",
                        (cname, self._owner, f"c_{uuid.uuid4().hex}", int(ttl_ms)),
                    )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return {"name": cname, "registered": True}

    def subscribe_channel(
        self, name: str, channel: str, *, group: str | None = None
    ) -> dict[str, Any]:
        cname = _validate_label(name)
        ch = _validate_label(channel)
        now = self._clock()
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                ch_row = conn.execute(
                    "SELECT kind FROM bus_channels WHERE channel = ?", (ch,)
                ).fetchone()
                if ch_row is None:
                    raise NexusTransportNotFound(f"channel not found: {ch}")
                cid = self._consumer_id(conn, cname)
                conn.execute(
                    "INSERT INTO bus_subscribers (channel, consumer, team, subscribed_at) VALUES (?, ?, ?, ?) "
                    "ON CONFLICT(channel, consumer) DO UPDATE SET team = excluded.team",
                    (ch, cid, group, now),
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return {"subscribed": True, "channel": ch}

    def unsubscribe_channel(self, name: str, channel: str) -> dict[str, Any]:
        """Remove a consumer subscription and release its unacked obligations on that channel."""
        cname = _validate_label(name)
        ch = _validate_label(channel)
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT consumer FROM bus_consumers WHERE name = ?", (cname,)
                ).fetchone()
                if row is not None:
                    cid = str(row[0])
                    conn.execute(
                        "DELETE FROM bus_subscribers WHERE channel = ? AND consumer = ?",
                        (ch, cid),
                    )
                    msg_ids = [
                        str(r[0])
                        for r in conn.execute(
                            "SELECT message_id FROM delivery_obligations "
                            "WHERE recipient_agent_id = ? AND json_extract(payload_json, '$.busEnvelope.channel') = ?",
                            (cid, ch),
                        ).fetchall()
                    ]
                    for mid in msg_ids:
                        conn.execute(
                            "DELETE FROM delivery_obligations WHERE message_id = ? AND recipient_agent_id = ?",
                            (mid, cid),
                        )
                        conn.execute(
                            "DELETE FROM bus_positions WHERE message_id = ? AND consumer = ?",
                            (mid, cid),
                        )
                    self._update_cursor(conn, cid)
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return {"unsubscribed": True, "channel": ch}

    def send(
        self,
        channel: str,
        *,
        payload_b64: str,
        idempotency_key: str | None = None,
        headers: dict[str, Any] | None = None,
        ttl_ms: int | None = None,
        key: str | None = None,
    ) -> dict[str, Any]:
        ch = _validate_label(channel)
        try:
            base64.b64decode(payload_b64.encode("ascii"), validate=True)
        except Exception as exc:
            raise NexusTransportError(f"invalid base64 payload: {exc}") from None
        now = self._clock()
        eff_ttl = int(ttl_ms) if ttl_ms is not None else DEFAULT_TTL_MS
        envelope_req: dict[str, Any] = {"channel": ch, "payload": payload_b64}
        if headers:
            envelope_req["headers"] = headers
        if ttl_ms is not None:
            envelope_req["ttlMs"] = eff_ttl
        if key is not None:
            envelope_req["key"] = key
        if idempotency_key:
            envelope_req["idempotencyKey"] = idempotency_key
        fp = hashlib.sha256(
            json.dumps(envelope_req, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()

        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                row = conn.execute(
                    "SELECT kind FROM bus_channels WHERE channel = ?", (ch,)
                ).fetchone()
                if row is None:
                    raise NexusTransportNotFound(f"channel not found: {ch}")
                kind = str(row[0])
                if idempotency_key:
                    prev = conn.execute(
                        "SELECT fingerprint, result FROM bus_receipts WHERE owner = ? AND k = ?",
                        (self._owner, idempotency_key),
                    ).fetchone()
                    if prev is not None:
                        if str(prev[0]) != fp:
                            raise NexusTransportConflict("idempotency key reused for another envelope")
                        conn.execute("COMMIT")
                        return json.loads(str(prev[1]))
                msg_id = f"m_{uuid.uuid4().hex}"
                v = dict(envelope_req)
                v["id"] = msg_id
                v["messageId"] = msg_id
                v["origin"] = "lens"
                v["acceptedAt"] = now
                fanout = 0
                retain = max(DAY_MS, eff_ttl)
                if kind == "ephemeral":
                    if not key:
                        raise NexusTransportError("latest-value channel requires key")
                    conn.execute(
                        "INSERT OR REPLACE INTO bus_latest (channel, k, envelope, expires) VALUES (?, ?, ?, ?)",
                        (ch, key, json.dumps(v, separators=(",", ":")), now + eff_ttl),
                    )
                else:
                    subs = conn.execute(
                        "SELECT c.consumer, c.ttl, s.team FROM bus_consumers c "
                        "JOIN bus_subscribers s ON s.consumer = c.consumer AND s.channel = ? "
                        "ORDER BY c.high_water, c.consumer",
                        (ch,),
                    ).fetchall()
                    seen_groups: set[str] = set()
                    for cid, default_ttl, team in subs:
                        if team is not None:
                            if team in seen_groups:
                                continue
                            seen_groups.add(str(team))
                        rec_ttl = eff_ttl if ttl_ms is not None else int(default_ttl)
                        retain = max(retain, rec_ttl)
                        v_rec = dict(v, ttlMs=rec_ttl)
                        capsule = json.dumps({"busEnvelope": v_rec, "producer": self._owner}, separators=(",", ":"))
                        conn.execute(
                            "INSERT INTO delivery_obligations "
                            "(message_id, recipient_agent_id, payload_json, dedupe_key, state, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, 'queued', ?, ?)",
                            (msg_id, str(cid), capsule, f"{msg_id}:{cid}", now, now),
                        )
                        deliv_id = uuid.uuid4().hex
                        cur = conn.execute(
                            "INSERT INTO bus_positions (id, message_id, consumer, expires) VALUES (?, ?, ?, ?)",
                            (deliv_id, msg_id, str(cid), now + rec_ttl),
                        )
                        seq = int(cur.lastrowid or 0)
                        conn.execute(
                            "UPDATE bus_consumers SET high_water = MAX(high_water, ?) WHERE consumer = ?",
                            (seq, str(cid)),
                        )
                        fanout += 1
                result = {"id": msg_id, "messageId": msg_id, "admitted": True, "fanout": fanout}
                if idempotency_key:
                    conn.execute(
                        "INSERT INTO bus_receipts (owner, k, fingerprint, result, expires) VALUES (?, ?, ?, ?, ?)",
                        (self._owner, idempotency_key, fp, json.dumps(result, separators=(",", ":")), now + retain),
                    )
                conn.execute("COMMIT")
                return result
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def receive(
        self,
        *,
        name: str | None = None,
        channel: str | None = None,
        cursor: int = 0,
        limit: int = 32,
        lease_ms: int = DEFAULT_LEASE_MS,
    ) -> dict[str, Any]:
        now = self._clock()
        lim = max(1, min(100, int(limit)))
        lease = max(1, min(300_000, int(lease_ms)))
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                if channel is not None:
                    ch_row = conn.execute(
                        "SELECT kind FROM bus_channels WHERE channel = ?", (channel,)
                    ).fetchone()
                    if ch_row is not None and str(ch_row[0]) == "ephemeral":
                        rows = conn.execute(
                            "SELECT seq, envelope, expires FROM bus_latest "
                            "WHERE channel = ? AND seq > ? ORDER BY seq LIMIT ?",
                            (channel, int(cursor), lim),
                        ).fetchall()
                        deliveries: list[dict[str, Any]] = []
                        last = int(cursor)
                        for seq, raw, expires in rows:
                            v = json.loads(str(raw))
                            last = int(seq)
                            v["sequence"] = last
                            v["expiresAt"] = int(expires)
                            deliveries.append(v)
                        conn.execute("COMMIT")
                        return {"deliveries": deliveries, "cursor": last}
                if not name:
                    raise NexusTransportError("consumer name required for normal receive")
                cid = self._consumer_id(conn, name)
                rows = conn.execute(
                    "SELECT b.seq, b.id, b.expires, d.attempt, d.payload_json "
                    "FROM bus_positions b "
                    "JOIN delivery_obligations d "
                    "ON d.message_id = b.message_id AND d.recipient_agent_id = b.consumer "
                    "WHERE b.consumer = ? AND d.state = 'queued' "
                    "AND (b.leased_until IS NULL OR b.leased_until <= ?) "
                    "AND (? IS NULL OR json_extract(d.payload_json, '$.busEnvelope.channel') = ?) "
                    "ORDER BY b.seq LIMIT ?",
                    (cid, now, channel, channel, lim),
                ).fetchall()
                deliveries = []
                total_bytes = 0
                for seq, did, expires, attempt, capsule_raw in rows:
                    total_bytes += len(str(capsule_raw))
                    if total_bytes > 2 * 1024 * 1024 and deliveries:
                        break
                    capsule = json.loads(str(capsule_raw))
                    env_obj = dict(capsule["busEnvelope"])
                    env_obj["id"] = str(did)
                    env_obj["deliveryId"] = str(did)
                    env_obj["sequence"] = int(seq)
                    env_obj["attempt"] = int(attempt) + 1
                    env_obj["expiresAt"] = int(expires)
                    env_obj["leaseUntil"] = min(now + lease, int(expires))
                    deliveries.append(env_obj)
                for item in deliveries:
                    conn.execute(
                        "UPDATE bus_positions SET leased_until = MIN(expires, ?) WHERE id = ?",
                        (now + lease, item["id"]),
                    )
                    conn.execute(
                        "UPDATE delivery_obligations SET attempt = attempt + 1, updated_at = ? "
                        "WHERE message_id = ? AND recipient_agent_id = ?",
                        (now, item["messageId"], cid),
                    )
                wm = self._watermark(conn, cid)
                conn.execute("COMMIT")
                return {"deliveries": deliveries, "cursor": wm}
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def ack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._settle(name, ids, nack=False)

    def nack(self, name: str, ids: list[str]) -> dict[str, Any]:
        return self._settle(name, ids, nack=True)

    def _settle(self, name: str, ids: list[str], *, nack: bool) -> dict[str, Any]:
        if not ids:
            return {"count": 0, "cursor": 0}
        now = self._clock()
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                cid = self._consumer_id(conn, name)
                placeholders = ",".join("?" for _ in ids)
                if nack:
                    cur = conn.execute(
                        f"UPDATE bus_positions SET leased_until = NULL "
                        f"WHERE consumer = ? AND leased_until IS NOT NULL AND id IN ({placeholders})",
                        (cid, *ids),
                    )
                    count = int(cur.rowcount or 0)
                else:
                    msg_rows = conn.execute(
                        f"SELECT message_id FROM bus_positions "
                        f"WHERE consumer = ? AND leased_until IS NOT NULL AND id IN ({placeholders})",
                        (cid, *ids),
                    ).fetchall()
                    count = 0
                    for (mid,) in msg_rows:
                        c1 = conn.execute(
                            "DELETE FROM delivery_obligations "
                            "WHERE recipient_agent_id = ? AND state = 'queued' AND message_id = ?",
                            (cid, str(mid)),
                        )
                        conn.execute(
                            "DELETE FROM bus_positions WHERE consumer = ? AND message_id = ?",
                            (cid, str(mid)),
                        )
                        count += int(c1.rowcount or 0)
                    self._update_cursor(conn, cid)
                wm = self._watermark(conn, cid)
                conn.execute("COMMIT")
                return {"count": count, "cursor": wm}
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def dlq(
        self,
        name: str,
        *,
        action: str = "list",
        ids: list[str] | None = None,
        all_entries: bool = False,
        cursor: int = 0,
        limit: int = 32,
    ) -> dict[str, Any]:
        now = self._clock()
        with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._expire_in_txn(conn, now)
                cid = self._consumer_id(conn, name)
                if action in ("list", "peek"):
                    if action == "peek":
                        peek_ids = list(ids or [])
                        if not peek_ids:
                            raise NexusTransportError("provide delivery ids for peek")
                        ph = ",".join("?" for _ in peek_ids)
                        rows = conn.execute(
                            f"SELECT seq, id, message_id, attempt, expired, reason, capsule "
                            f"FROM bus_dead WHERE consumer = ? AND seq > ? AND id IN ({ph}) "
                            f"ORDER BY seq LIMIT 1",
                            (cid, int(cursor), *peek_ids),
                        ).fetchall()
                    else:
                        rows = conn.execute(
                            "SELECT seq, id, message_id, attempt, expired, reason, capsule "
                            "FROM bus_dead WHERE consumer = ? AND seq > ? ORDER BY seq LIMIT ?",
                            (cid, int(cursor), max(1, int(limit))),
                        ).fetchall()
                    entries = []
                    last = int(cursor)
                    for seq, did, mid, attempt, expired, reason, capsule in rows:
                        last = int(seq)
                        item: dict[str, Any] = {}
                        if action == "peek" and capsule:
                            raw = json.loads(str(capsule))
                            if isinstance(raw.get("busEnvelope"), dict):
                                item = dict(raw["busEnvelope"])
                        item.update(
                            {
                                "sequence": last,
                                "id": str(did),
                                "messageId": str(mid),
                                "attempt": int(attempt),
                                "deadLetteredAt": int(expired),
                                "reason": str(reason),
                            }
                        )
                        entries.append(item)
                    conn.execute("COMMIT")
                    return {"entries": entries, "cursor": last}
                if action not in ("discard", "expire", "requeue"):
                    raise NexusTransportError(f"invalid DLQ action: {action!r}")
                target_ids = list(ids or [])
                if all_entries:
                    dead_rows = conn.execute(
                        "SELECT id, message_id, capsule, dedupe, attempt FROM bus_dead WHERE consumer = ? ORDER BY seq",
                        (cid,),
                    ).fetchall()
                elif target_ids:
                    ph = ",".join("?" for _ in target_ids)
                    dead_rows = conn.execute(
                        f"SELECT id, message_id, capsule, dedupe, attempt FROM bus_dead "
                        f"WHERE consumer = ? AND id IN ({ph}) ORDER BY seq",
                        (cid, *target_ids),
                    ).fetchall()
                else:
                    dead_rows = []
                for did, mid, capsule, dedupe, attempt in dead_rows:
                    conn.execute(
                        "INSERT INTO bus_audit (id, message_id, consumer, actor, outcome, at) VALUES (?, ?, ?, ?, ?, ?)",
                        (str(did), str(mid), cid, self._owner, action, now),
                    )
                    if action == "requeue":
                        conn.execute(
                            "INSERT OR REPLACE INTO delivery_obligations "
                            "(message_id, recipient_agent_id, payload_json, dedupe_key, attempt, state, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)",
                            (str(mid), cid, str(capsule), str(dedupe), int(attempt), now, now),
                        )
                        new_did = uuid.uuid4().hex
                        conn.execute(
                            "INSERT OR REPLACE INTO bus_positions (id, message_id, consumer, expires) VALUES (?, ?, ?, ?)",
                            (new_did, str(mid), cid, now + DEFAULT_TTL_MS),
                        )
                    conn.execute("DELETE FROM bus_dead WHERE consumer = ? AND id = ?", (cid, str(did)))
                conn.execute("COMMIT")
                return {"count": len(dead_rows)}
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None


# ---------------------------------------------------------------------------
# Transport resolution
# ---------------------------------------------------------------------------

def _is_pytest_sandbox() -> bool:
    return bool(os.environ.get("LENS_PYTEST_SANDBOX") or os.environ.get("PYTEST_CURRENT_TEST"))


def resolve_nexus_bus_transport(
    data_root: Path,
    *,
    clock: Callable[[], int] = _now_ms,
    nexus_home: Path | None = None,
) -> NexusBusTransport:
    """Resolve the Nexus consumer-bus transport for a Lens data home.

    Priority:
    1. Explicit ``LENS_BUS_NEXUS_URL`` (Gateway HTTP ``/api/v1/bus/*``).
    2. Outside isolated pytest runs, local Nexus daemon IPC at ``$NEXUS_HOME``
       (default ``~/.nexus``) via ``daemon-ipc-endpoint.json``.
    3. Embedded SQLite ``consumer_bus`` at ``<data_root>/bus/lens-transport.db``
       (isolated unit tests and standalone offline runs).
    """
    explicit_url = os.environ.get("LENS_BUS_NEXUS_URL", "").strip()
    if explicit_url:
        return NexusGatewayHttpTransport(
            explicit_url,
            nexus_home=nexus_home,
        )

    if nexus_home is not None:
        return NexusDaemonIpcTransport(Path(nexus_home))

    if not _is_pytest_sandbox() and os.environ.get("LENS_BUS_TRANSPORT", "").strip().lower() != "embedded":
        env_home = os.environ.get("NEXUS_HOME", "").strip()
        candidate = Path(env_home) if env_home else (Path.home() / ".nexus")
        if candidate.is_dir() or env_home:
            return NexusDaemonIpcTransport(candidate)

    return SqliteConsumerBusTransport(Path(data_root) / "bus" / "lens-transport.db", clock=clock)
