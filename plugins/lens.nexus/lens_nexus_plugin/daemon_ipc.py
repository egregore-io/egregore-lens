"""Local Nexus daemon socket client. Every call is made as the Lens program."""
from __future__ import annotations

import asyncio
import base64
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
import hashlib
import json
import logging
import os
from pathlib import Path
import secrets
import struct
import threading
import time
from typing import Any
import uuid

from lens.program_identity import (
    LocalPolicyProbe, LEGACY_LOCAL_OPERATOR_CALLER, local_operator_caller,
)
from lens_nexus_plugin import program_authority
from lens_nexus_plugin.program_authority import ProgramUnavailable

_LOG = logging.getLogger(__name__)

MAX_MANIFEST_BYTES = 8193
MAX_IPC_FRAME_BYTES = 1024 * 1024
DEFAULT_IPC_TIMEOUT_S = 3.0


class DaemonIpcUnavailable(RuntimeError):
    """Sanitized failure when the local Nexus daemon IPC endpoint is absent or refuses auth."""


class DaemonIpcCommandRefused(RuntimeError):
    """The local Nexus daemon explicitly refused a command (nothing was committed)."""

    def __init__(
        self,
        message: str,
        *,
        code: int | str | None = None,
        data: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


class DaemonIpcCommandUncertain(RuntimeError):
    """The command frame may have reached the local Nexus daemon, so its outcome is uncertain."""


@dataclass(frozen=True)
class DaemonIpcEndpoint:
    path: str
    token: str = field(repr=False)
    daemon_boot_id: str
    created_at: int | None = None


@dataclass(frozen=True)
class DaemonOperatorToken:
    token: str = field(repr=False)
    daemon_boot_id: str
    name: str
    project: str


_TOKEN_CACHE: dict[str, DaemonOperatorToken] = {}
_CALLER_MODE_LOCK = threading.Lock()
_CALLER_MODE_CACHE: dict[tuple[str, str], str] = {}


def invalidate_operator_token(nexus_home: Path | None = None) -> None:
    if nexus_home is None:
        _TOKEN_CACHE.clear()
        return
    _TOKEN_CACHE.pop(str(resolve_nexus_home(nexus_home)), None)


def invalidate_daemon_caller_mode(nexus_home: Path | None = None) -> None:
    with _CALLER_MODE_LOCK:
        if nexus_home is None:
            _CALLER_MODE_CACHE.clear()
            return
        home_key = str(resolve_nexus_home(nexus_home))
        for key in [k for k in _CALLER_MODE_CACHE if k[0] == home_key]:
            _CALLER_MODE_CACHE.pop(key, None)


def _is_verified_legacy_method_not_found(err: object, *, method: str) -> bool:
    """True only for an unambiguous JSON-RPC -32601 method-not-found reply for `method`.

    Request/schema/caller/auth refusals (such as missing caller or invalid params)
    never qualify and must fail closed.
    """
    if not isinstance(err, dict):
        return False
    if type(err.get("code")) is not int or err["code"] != -32601:
        return False
    msg = err.get("message")
    if not isinstance(msg, str):
        return False
    normalized = msg.strip().lower()
    return normalized in (
        "method not found",
        f"method not found: {method.lower()}",
        f"unknown method: {method.lower()}",
    )


async def query_local_policy(
    nexus_home: Path | None = None,
    *,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> LocalPolicyProbe:
    """Authoritatively query the local daemon's enforcement policy without the Nexus SDK.

    Uses the OS-peer-verified `local.operator.session.status` RPC and confirms the same
    `daemonBootId` before and after the round-trip. Fails closed if the daemon is
    unreachable, reboots mid-probe, or omits a boolean `enforceOperatorLoginProof` field.
    """
    home = resolve_nexus_home(nexus_home)
    endpoint = read_daemon_ipc_endpoint(home)
    boot_before = endpoint.daemon_boot_id
    request_id = str(uuid.uuid4())
    request_payload = {
        "version": 1,
        "requestId": request_id,
        "token": endpoint.token,
        "call": {
            "mode": "query",
            "method": "local.operator.session.status",
            "params": {},
        },
    }

    async def _round_trip() -> dict:
        frame = _encode_ipc_frame(request_payload)
        if _is_windows_pipe_path(endpoint.path) or not hasattr(asyncio, "open_unix_connection"):
            response = await asyncio.to_thread(
                _windows_named_pipe_round_trip,
                endpoint.path,
                frame,
                timeout,
            )
        else:
            writer: asyncio.StreamWriter | None = None
            try:
                reader, writer = await asyncio.open_unix_connection(endpoint.path)
                writer.write(frame)
                await writer.drain()
                response = await _read_ipc_frame(reader)
            finally:
                if writer is not None:
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except OSError:
                        pass
        if response.get("version") != 1 or response.get("requestId") != request_id:
            raise DaemonIpcUnavailable("Local Nexus daemon IPC returned a mismatched policy response")
        return response

    try:
        response = await asyncio.wait_for(_round_trip(), timeout=timeout)
    except DaemonIpcUnavailable:
        raise
    except (OSError, EOFError, asyncio.IncompleteReadError, TimeoutError, ValueError, UnicodeDecodeError):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC policy query failed") from None

    boot_after = peek_daemon_boot_id(home)
    if boot_after != boot_before:
        raise DaemonIpcUnavailable("Local Nexus daemon restarted during policy check")

    err = response.get("error")
    if err is not None:
        if _is_verified_legacy_method_not_found(err, method="local.operator.session.status"):
            return LocalPolicyProbe(
                enforced=False,
                daemon_boot_id=boot_before,
                reason="legacy_method_not_found",
            )
        raise DaemonIpcUnavailable("Local Nexus daemon IPC refused local.operator.session.status")

    result = response.get("result")
    if not isinstance(result, dict):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC returned an invalid policy result")
    return LocalPolicyProbe.from_status(result, boot_before)


async def _resolve_daemon_caller(
    endpoint: DaemonIpcEndpoint,
    nexus_home: Path | None,
) -> dict[str, Any]:
    home = resolve_nexus_home(nexus_home)
    home_key = str(home)
    cache_key = (home_key, endpoint.daemon_boot_id)
    try:
        return await program_authority.daemon_caller(nexus_home)
    except ProgramUnavailable as error:
        if error.reason in ("sdk_missing", "unsupported"):
            policy = await query_local_policy(home)
            caller = local_operator_caller(
                policy, endpoint.daemon_boot_id, peek_daemon_boot_id(home), error.reason,
                purpose="daemon",
            )
            if caller is None:
                raise DaemonIpcUnavailable(
                    "Local Nexus daemon requires verified program identity"
                ) from None
            should_log = False
            with _CALLER_MODE_LOCK:
                if _CALLER_MODE_CACHE.get(cache_key) != "legacy_operator":
                    for old in [k for k in _CALLER_MODE_CACHE if k[0] == home_key]:
                        _CALLER_MODE_CACHE.pop(old, None)
                    _CALLER_MODE_CACHE[cache_key] = "legacy_operator"
                    should_log = True
            if should_log:
                _LOG.info(
                    "daemon_ipc.caller.mode boot=%s mode=legacy_operator reason=%s",
                    endpoint.daemon_boot_id,
                    error.reason,
                )
            return caller
        raise DaemonIpcUnavailable(str(error)) from None


def _non_empty_text(value: object, *, max_len: int = 4096) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped or len(stripped) > max_len or stripped != value:
        return None
    return stripped


def resolve_nexus_home(nexus_home: Path | None = None) -> Path:
    if nexus_home is not None:
        return Path(nexus_home)
    return Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")


def read_daemon_ipc_endpoint(nexus_home: Path | None = None) -> DaemonIpcEndpoint:
    home = resolve_nexus_home(nexus_home)
    manifest = home / "daemon-ipc-endpoint.json"
    try:
        with manifest.open("rb") as source:
            raw = source.read(MAX_MANIFEST_BYTES + 1)
        if not raw or len(raw) > MAX_MANIFEST_BYTES:
            raise ValueError("manifest size out of range")
        entry = json.loads(raw.decode("utf-8"))
        if not isinstance(entry, dict) or entry.get("version") != 1:
            raise ValueError("unsupported manifest version")
        sock_path = _non_empty_text(entry.get("path"), max_len=1024)
        token = _non_empty_text(entry.get("token"), max_len=2048)
        boot_id = _non_empty_text(entry.get("daemonBootId"), max_len=128)
        if not sock_path or not token or not boot_id:
            raise ValueError("missing daemon IPC endpoint fields")
        created_at = entry.get("createdAt")
        created_val = created_at if isinstance(created_at, int) and not isinstance(created_at, bool) else None
        return DaemonIpcEndpoint(
            path=sock_path,
            token=token,
            daemon_boot_id=boot_id,
            created_at=created_val,
        )
    except (OSError, ValueError, UnicodeDecodeError):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable") from None


def peek_daemon_boot_id(nexus_home: Path | None = None) -> str | None:
    """Best-effort local read of the active daemonBootId (no network, never raises)."""
    try:
        return read_daemon_ipc_endpoint(nexus_home).daemon_boot_id
    except DaemonIpcUnavailable:
        return None


async def _read_ipc_frame(reader: asyncio.StreamReader) -> dict:
    header = await reader.readexactly(4)
    (length,) = struct.unpack(">I", header)
    if length <= 0 or length > MAX_IPC_FRAME_BYTES:
        raise ValueError("IPC response frame size out of range")
    raw = await reader.readexactly(length)
    decoded = json.loads(raw.decode("utf-8"))
    if not isinstance(decoded, dict):
        raise ValueError("IPC response payload must be a JSON object")
    return decoded


def _encode_ipc_frame(payload: dict) -> bytes:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(raw) > MAX_IPC_FRAME_BYTES:
        raise ValueError("IPC request frame size out of range")
    return struct.pack(">I", len(raw)) + raw


_WIN32_PIPE_PREFIX = "\\\\.\\pipe\\"


def _is_windows_pipe_path(path: str) -> bool:
    return path.startswith(_WIN32_PIPE_PREFIX)


def _validate_windows_pipe_path(path: str) -> str:
    """Require strictly a local single-segment Windows named pipe: ``\\\\.\\pipe\\<name>``."""
    if not isinstance(path, str) or not path.startswith(_WIN32_PIPE_PREFIX):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC pipe path must be \\\\.\\pipe\\<name>")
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
        raise DaemonIpcUnavailable("Local Nexus daemon IPC pipe name must be a single local segment")
    return path


def _read_exact_pipe(stream, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = stream.read(count - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF reading Nexus daemon IPC pipe frame")
        buf.extend(chunk)
    return bytes(buf)


def _open_windows_named_pipe(path: str, timeout: float):
    import time

    _validate_windows_pipe_path(path)
    deadline = time.monotonic() + max(0.2, float(timeout))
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


def _windows_named_pipe_round_trip(
    path: str,
    frame: bytes,
    timeout: float,
    on_written=None,
    before_write: Callable[[], None] | None = None,
) -> dict:
    with _open_windows_named_pipe(path, timeout) as pipe:
        if before_write is not None:
            before_write()
        pipe.write(frame)
        if on_written is not None:
            on_written()
        pipe.flush()
        header = _read_exact_pipe(pipe, 4)
        (frame_len,) = struct.unpack(">I", header)
        if frame_len == 0 or frame_len > MAX_IPC_FRAME_BYTES:
            raise DaemonIpcUnavailable("Local Nexus daemon IPC response exceeded frame limit")
        raw = _read_exact_pipe(pipe, frame_len)
    payload = json.loads(raw.decode("utf-8"))
    if not isinstance(payload, dict):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC returned a non-object frame")
    return payload


class _ProgramListRefused(DaemonIpcUnavailable):
    """Only the read-only list has a second, local compatibility route."""


class _IpcNotFound(Exception):
    """Internal sentinel raised only when a NOT_FOUND-opt-in IPC query returns NOT_FOUND."""


async def _call_daemon(
    call: dict,
    *,
    label: str,
    nexus_home: Path | None,
    timeout: float,
    expected: type = dict,
    not_found_returns_none: bool = False,
    before_write: Callable[[], None] | None = None,
    caller_override: dict[str, Any] | None = None,
) -> Any:
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    caller = (
        dict(caller_override)
        if caller_override is not None
        else await _resolve_daemon_caller(endpoint, nexus_home)
    )
    if before_write is not None:
        before_write()
    request_id = str(uuid.uuid4())
    request_payload = {
        "version": 1,
        "requestId": request_id,
        "token": endpoint.token,
        "caller": caller,
        "call": call,
    }

    async def _round_trip() -> Any:
        frame = _encode_ipc_frame(request_payload)
        if _is_windows_pipe_path(endpoint.path) or not hasattr(asyncio, "open_unix_connection"):
            response = await asyncio.to_thread(
                _windows_named_pipe_round_trip,
                endpoint.path,
                frame,
                timeout,
                None,
                before_write,
            )
        else:
            writer: asyncio.StreamWriter | None = None
            try:
                reader, writer = await asyncio.open_unix_connection(endpoint.path)
                if before_write is not None:
                    before_write()
                writer.write(frame)
                await writer.drain()
                response = await _read_ipc_frame(reader)
            finally:
                if writer is not None:
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except OSError:
                        pass

        if response.get("version") != 1 or response.get("requestId") != request_id:
            raise DaemonIpcUnavailable("Local Nexus daemon IPC returned a mismatched response")
        if response.get("error") is not None:
            err = response.get("error")
            if not_found_returns_none and isinstance(err, dict):
                code = err.get("code")
                if code == -32003 or str(code).strip().lower() == "not_found":
                    raise _IpcNotFound()
            if (
                call.get("method") == "local.system.list" and isinstance(err, dict)
                and type(err.get("code")) is int and err["code"] == -32015
                and err.get("message") == "local.system.list requires local operator authority"
                and response.get("result") is None
            ):
                raise _ProgramListRefused("Nexus requires the local operator to list jobs")
            raise DaemonIpcUnavailable(f"Local Nexus daemon IPC refused the {label} request")
        result = response.get("result")
        if not isinstance(result, expected):
            raise DaemonIpcUnavailable(f"Local Nexus daemon IPC returned an invalid {label} result")
        return result

    try:
        return await asyncio.wait_for(_round_trip(), timeout=timeout)
    except DaemonIpcUnavailable:
        raise
    except (OSError, EOFError, asyncio.IncompleteReadError, TimeoutError, ValueError, UnicodeDecodeError):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None


async def query_agents_doctor(
    *,
    name: str | None = None,
    include_stopped: bool = False,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query live `agent.doctor` truth directly from the local Nexus daemon IPC."""
    params: dict[str, object] = {"includeStopped": bool(include_stopped)}
    clean_name = name.strip() if isinstance(name, str) else ""
    if clean_name:
        params["name"] = clean_name
    return await _call_daemon(
        {"mode": "query", "method": "agent.doctor", "params": params},
        label="agent.doctor",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_whoami(
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `whoami` directly from the local Nexus daemon IPC."""
    return await _call_daemon(
        {"mode": "query", "method": "whoami", "params": {}},
        label="whoami",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def _query_operator_token_once(
    endpoint: DaemonIpcEndpoint,
    *,
    nexus_home: Path | None,
    timeout: float,
) -> DaemonOperatorToken:
    result = await _call_daemon(
        {"mode": "query", "method": "local.operator.token", "params": None},
        label="local.operator.token",
        nexus_home=nexus_home,
        timeout=timeout,
        caller_override=LEGACY_LOCAL_OPERATOR_CALLER,
    )
    op_token = _non_empty_text(result.get("token"), max_len=4096)
    boot_id = _non_empty_text(result.get("daemonBootId"), max_len=128) or endpoint.daemon_boot_id
    name = _non_empty_text(result.get("name"), max_len=256)
    project = _non_empty_text(result.get("project"), max_len=256)
    if not op_token or not name or not project:
        raise DaemonIpcUnavailable("Local Nexus daemon IPC returned incomplete operator identity")
    return DaemonOperatorToken(
        token=op_token,
        daemon_boot_id=boot_id,
        name=name,
        project=project,
    )


async def fetch_operator_token(
    *,
    nexus_home: Path | None = None,
    force_refresh: bool = False,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> DaemonOperatorToken:
    """Fetch (or return boot-cached) local operator bootstrap token from daemon IPC."""
    home = resolve_nexus_home(nexus_home)
    cache_key = str(home)
    try:
        endpoint = read_daemon_ipc_endpoint(home)
    except DaemonIpcUnavailable:
        _TOKEN_CACHE.pop(cache_key, None)
        raise

    if not force_refresh:
        cached = _TOKEN_CACHE.get(cache_key)
        if cached is not None and cached.daemon_boot_id == endpoint.daemon_boot_id:
            return cached

    try:
        result = await _query_operator_token_once(endpoint, nexus_home=home, timeout=timeout)
    except DaemonIpcUnavailable:
        _TOKEN_CACHE.pop(cache_key, None)
        raise
    _TOKEN_CACHE[cache_key] = result
    return result


async def query_agents_roster(
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `agents.roster` directly from the local Nexus daemon IPC."""
    return await _call_daemon(
        {"mode": "query", "method": "agents.roster", "params": {}},
        label="agents.roster",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def rename_agent(
    source: str,
    target: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = 15.0,
) -> dict:
    """Rename one agent through the daemon's durable `admin.rename` command."""
    return await _call_daemon(
        {
            "mode": "command",
            "commandId": f"cmd_admin_rename_{uuid.uuid4().hex}",
            "kind": "admin.rename",
            "params": {"source": source, "target": target},
        },
        label="agent rename",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def system_call(
    verb: str,
    params: dict | None = None,
    *,
    nexus_home: Path | None = None,
    sign_registration: Callable[[], Awaitable[dict | None]] | None = None,
    before_write: Callable[[], None] | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> Any:
    """Never replay a mutation. Only a refused list can be read a second time."""
    endpoint = read_daemon_ipc_endpoint(nexus_home)

    def check():
        if read_daemon_ipc_endpoint(nexus_home) != endpoint:
            raise DaemonIpcUnavailable("Nexus changed while checking job authority")
        if before_write is not None:
            before_write()

    async def request(caller=None):
        return await _call_daemon(
            {"mode": "query", "method": f"local.system.{verb}", "params": params},
            label=f"program {verb}", nexus_home=nexus_home, timeout=timeout,
            expected=list if verb == "list" else dict,
            before_write=check, caller_override=caller,
        )

    if verb == "list":
        try:
            program = await program_authority.daemon_caller(nexus_home)
        except ProgramUnavailable as error:
            if error.reason != "sdk_missing":
                raise DaemonIpcUnavailable(str(error)) from None
            reason = error.reason
        else:
            try:
                return await request(program)
            except _ProgramListRefused:
                reason = "list_refused"
    elif verb == "register":
        if not before_write or not sign_registration or not params or "operatorProof" in params:
            raise DaemonIpcUnavailable("Review the current program before registering")
        reason = "register_click"
    else:
        return await request()

    policy = await query_local_policy(nexus_home, timeout=timeout)
    check()
    caller = local_operator_caller(
        policy, endpoint.daemon_boot_id, peek_daemon_boot_id(nexus_home), reason,
        purpose="programs",
    )
    if caller is not None:
        return await request(caller)
    if verb == "register" and policy.reason == "enforced":
        # Only a verified program can carry this login's signed registration.
        proof = await sign_registration()
        program = await program_authority.daemon_caller(nexus_home)
        if (proof and proof.get("action") == "program_register"
                and proof.get("daemonBootId") == endpoint.daemon_boot_id
                and program.get("agentId") and proof.get("carrierAgentId") == program["agentId"]):
            params = {**params, "operatorProof": proof}
            return await request(program)
    raise DaemonIpcUnavailable("Nexus requires a verified operator login for this job")


def _validate_agent_selector(agent_id: object) -> str:
    clean = _non_empty_text(agent_id, max_len=256)
    if not clean or clean in (".", "..") or "/" in clean:
        raise DaemonIpcUnavailable("Invalid local agent identifier")
    return clean


def parse_agent_auto_approve_metadata(
    result: object,
    *,
    expected_agent_id: str,
    require_explicit: bool = False,
) -> bool:
    """Extract per-agent `autoApprovePermissions` from a daemon `metadata.get`/`metadata.set` reply.

    Requires a complete `entity == "agent"` envelope with matching canonical `agentId` (never
    masking a conflicting `agentId` behind an echoed `id`) and a JSON object `metadata` bag.
    Defaults to `True` only on valid reads whose `metadata` object omits the key; writes pass
    `require_explicit=True` so an explicit boolean confirmation is mandatory.
    """
    if not isinstance(result, dict):
        raise DaemonIpcUnavailable("Local Nexus daemon returned invalid agent metadata")
    if result.get("entity") != "agent":
        raise DaemonIpcUnavailable("Local Nexus daemon returned non-agent metadata")
    returned_agent_id = _non_empty_text(result.get("agentId"), max_len=256)
    if returned_agent_id != expected_agent_id:
        raise DaemonIpcUnavailable("Local Nexus daemon returned mismatched canonical agentId")
    returned_id = result.get("id")
    if returned_id is not None and returned_id != expected_agent_id:
        raise DaemonIpcUnavailable("Local Nexus daemon returned mismatched metadata id")
    metadata = result.get("metadata")
    if not isinstance(metadata, dict):
        raise DaemonIpcUnavailable("Local Nexus daemon returned missing or malformed agent metadata")
    if "autoApprovePermissions" in metadata:
        value = metadata["autoApprovePermissions"]
        if isinstance(value, bool):
            return value
        raise DaemonIpcUnavailable("Local Nexus daemon returned invalid autoApprovePermissions value")
    if not require_explicit and "auto_approve_permissions" in metadata:
        value = metadata["auto_approve_permissions"]
        if isinstance(value, bool):
            return value
        raise DaemonIpcUnavailable("Local Nexus daemon returned invalid autoApprovePermissions value")
    if require_explicit:
        raise DaemonIpcUnavailable("Local Nexus daemon did not explicitly confirm autoApprovePermissions")
    return True


async def query_agent_auto_approve(
    agent_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> bool:
    """Read an agent's `autoApprovePermissions` setting directly from the local Nexus daemon."""
    clean_id = _validate_agent_selector(agent_id)
    result = await _call_daemon(
        {"mode": "query", "method": "metadata.get", "params": {"entity": "agent", "id": clean_id}},
        label="metadata.get",
        nexus_home=nexus_home,
        timeout=timeout,
    )
    return parse_agent_auto_approve_metadata(result, expected_agent_id=clean_id, require_explicit=False)


async def set_agent_auto_approve(
    agent_id: str,
    enabled: bool,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> bool:
    """Write an agent's `autoApprovePermissions` setting directly through the local Nexus daemon."""
    clean_id = _validate_agent_selector(agent_id)
    if not isinstance(enabled, bool):
        raise DaemonIpcUnavailable("autoApprovePermissions value must be a boolean")
    result = await _call_daemon(
        {
            "mode": "query",
            "method": "metadata.set",
            "params": {
                "entity": "agent",
                "id": clean_id,
                "metadata": {"autoApprovePermissions": enabled},
            },
        },
        label="metadata.set",
        nexus_home=nexus_home,
        timeout=timeout,
    )
    confirmed = parse_agent_auto_approve_metadata(
        result,
        expected_agent_id=clean_id,
        require_explicit=True,
    )
    if confirmed is not enabled:
        raise DaemonIpcUnavailable("Local Nexus daemon did not confirm autoApprovePermissions update")
    return confirmed


_ALLOWED_ACCOUNTS_IPC_QUERIES = frozenset(
    {
        "accounts.list",
        "accounts.get",
        "accounts.removal",
        "accounts.login.harnesses",
        "accounts.login.status",
        "accounts.proxy.get",
    }
)


def bridge_advertises_capability(capability: str, nexus_home: Path | None = None) -> bool:
    """Return True when the local lens-bridge endpoint manifest advertises `capability`."""
    home = resolve_nexus_home(nexus_home)
    manifest = home / "lens-bridge-endpoint.json"
    try:
        with manifest.open("rb") as source:
            raw = source.read(MAX_MANIFEST_BYTES + 1)
        if not raw or len(raw) > MAX_MANIFEST_BYTES:
            return False
        entry = json.loads(raw.decode("utf-8"))
        if not isinstance(entry, dict) or entry.get("version") != 1:
            return False
        caps = entry.get("capabilities")
        if not isinstance(caps, list) or capability not in caps:
            return False
        pid = entry.get("pid")
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 and os.name != "nt":
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return False
            except PermissionError:
                pass
        return True
    except (OSError, ValueError, UnicodeDecodeError):
        return False


async def send_daemon_ipc_command(
    endpoint: DaemonIpcEndpoint,
    *,
    kind: str,
    params: dict,
    idempotency_key: str,
    command_id: str | None = None,
    caller_name: str | None = None,
    nexus_home: Path | None = None,
    before_write: Callable[[], None] | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Send a single command over local daemon IPC, distinguishing pre-send vs uncertain failures."""
    request_id = str(uuid.uuid4())
    cmd_id = _non_empty_text(command_id, max_len=256) or str(uuid.uuid4())
    idem_key = _non_empty_text(idempotency_key, max_len=512)
    if not idem_key:
        raise DaemonIpcUnavailable("Command idempotency key is required")
    del caller_name  # Verified program identity is authoritative on daemon IPC.
    caller = await _resolve_daemon_caller(endpoint, nexus_home)
    if before_write is not None:
        before_write()
    request_payload = {
        "version": 1,
        "requestId": request_id,
        "token": endpoint.token,
        "caller": caller,
        "call": {
            "mode": "command",
            "commandId": cmd_id,
            "kind": kind,
            "params": params,
            "idempotencyKey": idem_key,
        },
    }
    written = False
    dispatched_thread = False

    async def _round_trip() -> dict:
        nonlocal written, dispatched_thread
        frame = _encode_ipc_frame(request_payload)
        if _is_windows_pipe_path(endpoint.path) or not hasattr(asyncio, "open_unix_connection"):
            def _mark_written() -> None:
                nonlocal written
                written = True

            dispatched_thread = True
            response = await asyncio.to_thread(
                _windows_named_pipe_round_trip,
                endpoint.path,
                frame,
                timeout,
                _mark_written,
                before_write,
            )
        else:
            writer: asyncio.StreamWriter | None = None
            try:
                reader, writer = await asyncio.open_unix_connection(endpoint.path)
                if before_write is not None:
                    before_write()
                writer.write(frame)
                written = True
                await writer.drain()
                response = await _read_ipc_frame(reader)
            finally:
                if writer is not None:
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except OSError:
                        pass

        if response.get("version") != 1 or response.get("requestId") != request_id:
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC returned a mismatched {kind} response"
            )
        error = response.get("error")
        if error is not None:
            message = error.get("message") if isinstance(error, dict) else None
            code = error.get("code") if isinstance(error, dict) else None
            clean_msg = message.strip() if isinstance(message, str) and message.strip() else f"Local Nexus daemon refused {kind}"
            code_str = str(code).strip().lower() if code is not None else ""
            is_explicit_refusal = (
                code_str in {
                    "invalid_params",
                    "invalid_request",
                    "bad_request",
                    "not_found",
                    "forbidden",
                    "unauthorized",
                    "permission_denied",
                    "refused",
                    "rejected",
                    "conflict",
                    "-32600",
                    "-32601",
                    "-32602",
                    "-32001",
                    "-32007",
                }
                or (isinstance(code, int) and not isinstance(code, bool) and 400 <= code < 500)
            )
            if is_explicit_refusal:
                raise DaemonIpcCommandRefused(clean_msg)
            raise DaemonIpcCommandUncertain(clean_msg)
        result = response.get("result")
        if not isinstance(result, dict):
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC returned an invalid {kind} result"
            )
        return result

    try:
        return await asyncio.wait_for(_round_trip(), timeout=timeout)
    except (DaemonIpcCommandRefused, DaemonIpcCommandUncertain):
        raise
    except DaemonIpcUnavailable as err:
        if written:
            raise DaemonIpcCommandUncertain(str(err)) from None
        raise
    except TimeoutError:
        if written or dispatched_thread:
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC timed out while sending {kind}"
            ) from None
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None
    except (OSError, EOFError, asyncio.IncompleteReadError, ValueError, UnicodeDecodeError):
        if written:
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC lost connection after sending {kind}"
            ) from None
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None


async def query_agent_show(
    agent_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `agent.show` directly from the local Nexus daemon IPC."""
    clean_id = _validate_agent_selector(agent_id)
    return await _call_daemon(
        {"mode": "query", "method": "agent.show", "params": {"agentId": clean_id}},
        label="agent.show",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_agent_metadata(
    agent_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Read an agent's metadata dict directly from the local Nexus daemon IPC."""
    clean_id = _validate_agent_selector(agent_id)
    return await _call_daemon(
        {"mode": "query", "method": "metadata.get", "params": {"entity": "agent", "id": clean_id}},
        label="metadata.get",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def set_agent_metadata(
    agent_id: str,
    metadata: dict,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Write agent metadata keys directly through the local Nexus daemon IPC."""
    clean_id = _validate_agent_selector(agent_id)
    if not isinstance(metadata, dict):
        raise DaemonIpcUnavailable("Agent metadata payload must be an object")
    return await _call_daemon(
        {
            "mode": "query",
            "method": "metadata.set",
            "params": {"entity": "agent", "id": clean_id, "metadata": metadata},
        },
        label="metadata.set",
        nexus_home=nexus_home,
        timeout=timeout,
    )


_LIVE_COMMAND_KEYS: dict[tuple[str, str], tuple[Any, dict[str, Any]]] = {}
_EXPLICIT_IPC_REFUSAL_CODES = frozenset(
    {
        "invalid_params",
        "invalid_request",
        "bad_request",
        "not_found",
        "forbidden",
        "unauthorized",
        "permission_denied",
        "refused",
        "rejected",
        "conflict",
        "missing_operator_proof",
        "malformed_operator_proof",
        "wrong_boot",
        "proof_expired",
        "proof_replayed",
        "untrusted_attestation",
        "target_digest_mismatch",
        "action_mismatch",
        "invalid_signature",
        "-32600",
        "-32601",
        "-32602",
        "-32001",
        "-32002",
        "-32003",
        "-32004",
        "-32005",
        "-32006",
        "-32007",
        "-32012",
        "-32014",
        "-32015",
    }
)
_RETRYABLE_ATTESTATION_CODES = frozenset({"wrong_boot", "proof_expired", "untrusted_attestation"})


def clear_live_command_key_cache() -> None:
    """Drop cached per-boot local-operator Ed25519 key attestations."""
    _LIVE_COMMAND_KEYS.clear()


def _canonical_target_digest(value: Any) -> str:
    canonical = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _is_explicit_ipc_refusal(code: object) -> bool:
    code_str = str(code).strip().lower() if code is not None else ""
    return code_str in _EXPLICIT_IPC_REFUSAL_CODES or (
        isinstance(code, int) and not isinstance(code, bool) and 400 <= code < 500
    )


async def _raw_ipc_round_trip(
    endpoint: DaemonIpcEndpoint,
    request_payload: dict[str, Any],
    *,
    kind: str,
    timeout: float,
    mark_uncertain_after_write: bool,
    before_write: Callable[[], None] | None = None,
) -> dict[str, Any]:
    written = False
    dispatched_thread = False

    async def _round_trip() -> dict[str, Any]:
        nonlocal written, dispatched_thread
        frame = _encode_ipc_frame(request_payload)
        if _is_windows_pipe_path(endpoint.path) or not hasattr(asyncio, "open_unix_connection"):
            def _mark_written() -> None:
                nonlocal written
                written = True

            dispatched_thread = True
            response = await asyncio.to_thread(
                _windows_named_pipe_round_trip,
                endpoint.path,
                frame,
                timeout,
                _mark_written,
                before_write,
            )
        else:
            writer: asyncio.StreamWriter | None = None
            try:
                reader, writer = await asyncio.open_unix_connection(endpoint.path)
                if before_write is not None:
                    before_write()
                writer.write(frame)
                written = True
                await writer.drain()
                response = await _read_ipc_frame(reader)
            finally:
                if writer is not None:
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except OSError:
                        pass
        return response

    try:
        return await asyncio.wait_for(_round_trip(), timeout=timeout)
    except DaemonIpcUnavailable as err:
        if mark_uncertain_after_write and written:
            raise DaemonIpcCommandUncertain(str(err)) from None
        raise
    except TimeoutError:
        if mark_uncertain_after_write and (written or dispatched_thread):
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC timed out while sending {kind}"
            ) from None
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None
    except (OSError, EOFError, asyncio.IncompleteReadError, ValueError, UnicodeDecodeError):
        if mark_uncertain_after_write and written:
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC lost connection after sending {kind}"
            ) from None
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None


async def _ensure_live_command_key(
    endpoint: DaemonIpcEndpoint,
    *,
    timeout: float,
    force_refresh: bool = False,
) -> tuple[Any, dict[str, Any]]:
    """Register (or reuse) an ephemeral per-boot Ed25519 key attested by the local daemon."""
    cache_key = (endpoint.path, endpoint.daemon_boot_id)
    if not force_refresh:
        cached = _LIVE_COMMAND_KEYS.get(cache_key)
        if cached is not None:
            private_key, attestation = cached
            expires_at = attestation.get("expiresAtMs")
            now_ms = int(time.time() * 1000)
            if isinstance(expires_at, int) and expires_at > now_ms + 30_000:
                return private_key, attestation
            _LIVE_COMMAND_KEYS.pop(cache_key, None)

    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    except ImportError:
        raise DaemonIpcUnavailable(
            "Local operator proof signing is unavailable in this environment"
        ) from None

    private_key = Ed25519PrivateKey.generate()
    pub_raw = private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    pub_b64 = base64.b64encode(pub_raw).decode("ascii")
    request_id = str(uuid.uuid4())
    response = await _raw_ipc_round_trip(
        endpoint,
        {
            "version": 1,
            "requestId": request_id,
            "token": endpoint.token,
            "call": {
                "mode": "query",
                "method": "local.operator.proof.register",
                "params": {"pubkey": pub_b64},
            },
        },
        kind="local.operator.proof.register",
        timeout=timeout,
        mark_uncertain_after_write=False,
    )
    if response.get("version") != 1 or response.get("requestId") != request_id:
        raise DaemonIpcUnavailable("Local Nexus daemon returned a mismatched operator key response")
    if response.get("error") is not None:
        error = response["error"]
        message = error.get("message") if isinstance(error, dict) else None
        clean_msg = (
            message.strip()
            if isinstance(message, str) and message.strip()
            else "Local Nexus daemon refused operator key registration"
        )
        raise DaemonIpcUnavailable(clean_msg)
    result = response.get("result")
    attestation = result.get("attestation") if isinstance(result, dict) else None
    if (
        not isinstance(attestation, dict)
        or not _non_empty_text(attestation.get("daemonBootId"), max_len=256)
        or not _non_empty_text(attestation.get("pubkey"), max_len=256)
        or not _non_empty_text(attestation.get("sig"), max_len=512)
    ):
        raise DaemonIpcUnavailable("Local Nexus daemon returned an invalid operator key attestation")
    _LIVE_COMMAND_KEYS[cache_key] = (private_key, attestation)
    return private_key, attestation


def _sign_live_command_proof(
    private_key: Any,
    attestation: dict[str, Any],
    *,
    call_id: str,
    method: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    boot_id = str(attestation["daemonBootId"])
    target_digest = _canonical_target_digest(
        {"callId": call_id, "method": method, "params": params}
    )
    nonce = secrets.token_hex(16)
    issued_at_ms = int(time.time() * 1000)
    signing_bytes = (
        f"nexus-operator-proof-v1\n{boot_id}\nlive.command\n{target_digest}\n{nonce}\n{issued_at_ms}"
    ).encode("utf-8")
    sig_b64 = base64.b64encode(private_key.sign(signing_bytes)).decode("ascii")
    return {
        "daemonBootId": boot_id,
        "action": "live.command",
        "targetDigest": target_digest,
        "nonce": nonce,
        "issuedAtMs": issued_at_ms,
        "attestation": attestation,
        "sig": sig_b64,
    }


async def send_live_operator_command(
    endpoint: DaemonIpcEndpoint,
    *,
    method: str,
    params: dict[str, Any],
    call_id: str,
    before_write: Callable[[], None] | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Send an operator-attributed `live.command` signed with an attested local Ed25519 key."""
    clean_call_id = _non_empty_text(call_id, max_len=256)
    if not clean_call_id:
        raise DaemonIpcCommandRefused("Command callId is required")

    for attempt in range(2):
        private_key, attestation = await _ensure_live_command_key(
            endpoint,
            timeout=timeout,
            force_refresh=attempt > 0,
        )
        proof = _sign_live_command_proof(
            private_key,
            attestation,
            call_id=clean_call_id,
            method=method,
            params=params,
        )
        if before_write is not None:
            before_write()
        request_id = str(uuid.uuid4())
        response = await _raw_ipc_round_trip(
            endpoint,
            {
                "version": 1,
                "requestId": request_id,
                "token": endpoint.token,
                "call": {
                    "mode": "query",
                    "method": "live.command",
                    "params": {
                        "callId": clean_call_id,
                        "method": method,
                        "params": params,
                        "operatorProof": proof,
                    },
                },
            },
            kind=f"live.command:{method}",
            timeout=timeout,
            mark_uncertain_after_write=True,
            before_write=before_write,
        )
        if response.get("version") != 1 or response.get("requestId") != request_id:
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC returned a mismatched {method} response"
            )
        error = response.get("error")
        if error is not None:
            message = error.get("message") if isinstance(error, dict) else None
            code = error.get("code") if isinstance(error, dict) else None
            code_str = str(code).strip().lower() if code is not None else ""
            if attempt == 0 and code_str in _RETRYABLE_ATTESTATION_CODES:
                _LIVE_COMMAND_KEYS.pop((endpoint.path, endpoint.daemon_boot_id), None)
                continue
            clean_msg = (
                message.strip()
                if isinstance(message, str) and message.strip()
                else f"Local Nexus daemon refused {method}"
            )
            if _is_explicit_ipc_refusal(code):
                error_data = error.get("data") if isinstance(error, dict) else None
                raise DaemonIpcCommandRefused(
                    clean_msg,
                    code=code,
                    data=error_data if isinstance(error_data, dict) else None,
                )
            raise DaemonIpcCommandUncertain(clean_msg)
        result = response.get("result")
        if not isinstance(result, dict):
            raise DaemonIpcCommandUncertain(
                f"Local Nexus daemon IPC returned an invalid {method} result"
            )
        if result.get("ok") is False:
            code = result.get("code")
            message = result.get("message")
            clean_msg = (
                message.strip()
                if isinstance(message, str) and message.strip()
                else f"Local Nexus daemon refused {method}"
            )
            if _is_explicit_ipc_refusal(code):
                error_data = result.get("data")
                raise DaemonIpcCommandRefused(
                    clean_msg,
                    code=code,
                    data=error_data if isinstance(error_data, dict) else None,
                )
            raise DaemonIpcCommandUncertain(clean_msg)
        inner = result.get("result")
        return inner if isinstance(inner, dict) else result

    raise DaemonIpcCommandRefused(f"Local Nexus daemon refused {method}")


async def send_message_post(
    to: dict,
    body: str,
    *,
    idempotency_key: str | None = None,
    expected_thread_id: str | None = None,
    caller_name: str | None = None,
    metadata: dict | None = None,
    nexus_home: Path | None = None,
    before_write: Callable[[], None] | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> str:
    """Send an operator-attributed DM or thread post via daemon `live.command`."""
    del caller_name  # Operator attribution is verified by daemon `live.command`.
    if not isinstance(to, dict) or not to:
        raise DaemonIpcCommandRefused("Message recipient is invalid")
    if not isinstance(body, str) or not body:
        raise DaemonIpcCommandRefused("Message body is empty")
    verb = to.get("verb")
    idem_key = _non_empty_text(idempotency_key, max_len=256) or f"msg:{uuid.uuid4().hex}"
    params: dict[str, Any] = {
        "body": body,
        "mention": [],
        "idempotencyKey": idem_key,
    }
    if verb == "post":
        thread = _non_empty_text(to.get("thread"), max_len=256)
        if not thread:
            raise DaemonIpcCommandRefused("Message thread is invalid")
        method = "message.post"
        params["thread"] = thread
        if expected_thread_id is not None:
            clean_thread_id = _non_empty_text(expected_thread_id, max_len=256)
            if not clean_thread_id:
                raise DaemonIpcCommandRefused("Expected thread ID is invalid")
            params["expectedThreadId"] = clean_thread_id
    elif verb == "dm":
        method = "message.dm"
        agent_id = to.get("agentId")
        name = to.get("name")
        if isinstance(agent_id, str) and agent_id.strip():
            params["agentId"] = _validate_agent_selector(agent_id)
        if isinstance(name, str) and name.strip():
            params["name"] = name.strip()
        if "agentId" not in params and "name" not in params:
            raise DaemonIpcCommandRefused("Message recipient is invalid")
    else:
        raise DaemonIpcCommandRefused("Message recipient is invalid")
    if isinstance(metadata, dict) and metadata:
        params["metadata"] = metadata
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    result = await send_live_operator_command(
        endpoint,
        method=method,
        params=params,
        call_id=idem_key,
        before_write=before_write,
        timeout=timeout,
    )
    message_id = _non_empty_text(result.get("messageId"), max_len=512)
    if not message_id:
        raise DaemonIpcCommandUncertain(
            "Local Nexus daemon accepted message without returning a messageId"
        )
    return message_id


async def send_dm_agent(
    agent_id: str,
    body: str,
    *,
    idempotency_key: str | None = None,
    caller_name: str | None = None,
    metadata: dict | None = None,
    nexus_home: Path | None = None,
    before_write: Callable[[], None] | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> str:
    """Send an operator-attributed DM to a local agent over daemon `live.command`."""
    clean_id = _validate_agent_selector(agent_id)
    if not isinstance(body, str) or not body:
        raise DaemonIpcCommandRefused("Message body is empty")
    idem_key = _non_empty_text(idempotency_key, max_len=256) or f"dm:{uuid.uuid4().hex}"
    return await send_message_post(
        {"verb": "dm", "agentId": clean_id},
        body,
        idempotency_key=idem_key,
        caller_name=caller_name,
        metadata=metadata,
        nexus_home=nexus_home,
        before_write=before_write,
        timeout=timeout,
    )


async def query_message_read(
    message_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict | None:
    """Query `messages.read` directly from local Nexus daemon IPC (returns None on NOT_FOUND)."""
    clean_id = _non_empty_text(message_id, max_len=512)
    if not clean_id:
        raise DaemonIpcUnavailable("Message ID is required")
    try:
        return await _call_daemon(
            {"mode": "query", "method": "messages.read", "params": {"id": clean_id}},
            label="messages.read",
            nexus_home=nexus_home,
            timeout=timeout,
            not_found_returns_none=True,
        )
    except _IpcNotFound:
        return None


async def query_messages_search(
    query: str,
    *,
    limit: int | None = None,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `messages.search` directly from local Nexus daemon IPC."""
    clean_query = query.strip() if isinstance(query, str) else ""
    if not clean_query:
        raise DaemonIpcUnavailable("Search query is required")
    params: dict[str, object] = {"query": clean_query}
    if limit is not None:
        params["limit"] = limit
    return await _call_daemon(
        {"mode": "query", "method": "messages.search", "params": params},
        label="messages.search",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_thread_metadata(
    name: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `thread.metadata.get` directly from local Nexus daemon IPC."""
    clean_name = _non_empty_text(name, max_len=256)
    if not clean_name:
        raise DaemonIpcUnavailable("Thread name is required")
    return await _call_daemon(
        {"mode": "query", "method": "thread.metadata.get", "params": {"name": clean_name}},
        label="thread.metadata.get",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_dm_recency(
    me: str | None = None,
    *,
    limit: int = 200,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `dm.recency` directly from local Nexus daemon IPC."""
    params: dict[str, object] = {"limit": limit}
    clean_me = me.strip() if isinstance(me, str) else ""
    if clean_me:
        params["me"] = clean_me
    return await _call_daemon(
        {"mode": "query", "method": "dm.recency", "params": params},
        label="dm.recency",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_channels_list(
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `channels.list` directly from the local Nexus daemon IPC."""
    return await _call_daemon(
        {"mode": "query", "method": "channels.list", "params": {}},
        label="channels.list",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_agent_runtimes(
    *,
    agent_id: str | None = None,
    include_stopped: bool = False,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `agent.runtime.list` directly from the local Nexus daemon IPC."""
    params: dict[str, object] = {}
    if agent_id is not None:
        params["agentId"] = _validate_agent_selector(agent_id)
    if include_stopped:
        params["includeStopped"] = True
    return await _call_daemon(
        {"mode": "query", "method": "agent.runtime.list", "params": params},
        label="agent.runtime.list",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_harness_availability(
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `harness.availability` directly from the local Nexus daemon IPC."""
    return await _call_daemon(
        {"mode": "query", "method": "harness.availability", "params": {}},
        label="harness.availability",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_harness_models(
    kind: str,
    *,
    refresh: bool = False,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query `harness.models` directly from the local Nexus daemon IPC."""
    clean_kind = _non_empty_text(kind, max_len=64)
    if not clean_kind:
        raise DaemonIpcUnavailable("Harness kind is required")
    params: dict[str, object] = {"kind": clean_kind}
    if refresh:
        params["refresh"] = True
    return await _call_daemon(
        {"mode": "query", "method": "harness.models", "params": params},
        label="harness.models",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def set_agent_memory_settings(
    settings: dict,
    *,
    call_id: str | None = None,
    before_write: Callable[[], None] | None = None,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Persist global/harness/agent memory settings via daemon `live.command`."""
    if not isinstance(settings, dict):
        raise DaemonIpcCommandRefused("Agent memory settings payload must be an object")
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    cmd_id = _non_empty_text(call_id, max_len=256) or f"mem:{uuid.uuid4().hex}"
    return await send_live_operator_command(
        endpoint,
        method="settings.agentMemory.set",
        params=settings,
        call_id=cmd_id,
        before_write=before_write,
        timeout=timeout,
    )


_ALLOWED_ACCOUNTS_IPC_COMMANDS = frozenset(
    {
        "accounts.rename",
        "accounts.pause",
        "accounts.resume",
        "accounts.usage.refresh",
        "accounts.remove",
        "accounts.proxy.set",
        "accounts.attach",
        "accounts.detach",
        "accounts.login.start",
        "accounts.login.cancel",
    }
)


async def query_accounts_ipc(
    method: str,
    params: dict | None = None,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query read-only accounts state directly from local Nexus daemon IPC."""
    if method not in _ALLOWED_ACCOUNTS_IPC_QUERIES:
        raise DaemonIpcUnavailable(f"Unsupported local accounts query: {method}")
    return await _call_daemon(
        {"mode": "query", "method": method, "params": params or {}},
        label=method,
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def send_accounts_ipc(
    method: str,
    params: dict[str, Any] | None = None,
    *,
    call_id: str | None = None,
    before_write: Callable[[], None] | None = None,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Execute an operator-signed accounts command over local Nexus daemon IPC."""
    if method not in _ALLOWED_ACCOUNTS_IPC_COMMANDS:
        raise DaemonIpcCommandRefused(f"Unsupported local accounts command: {method}")
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    cmd_id = _non_empty_text(call_id, max_len=256) or f"acct:{uuid.uuid4().hex}"
    return await send_live_operator_command(
        endpoint,
        method=method,
        params=params or {},
        call_id=cmd_id,
        before_write=before_write,
        timeout=timeout,
    )


async def query_plugins_list(
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Query installed Nexus plugins and live runtime states over local daemon IPC."""
    return await _call_daemon(
        {"mode": "query", "method": "plugin.list", "params": {}},
        label="plugin.list",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def query_dlq_list(
    *,
    limit: int = 50,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Query undelivered (dead-letter) messages over local Nexus daemon IPC."""
    bounded = max(1, min(int(limit), 200))
    return await _call_daemon(
        {"mode": "query", "method": "admin.dlq.list", "params": {"limit": bounded}},
        label="admin.dlq.list",
        nexus_home=nexus_home,
        timeout=timeout,
    )


async def requeue_dlq_entry(
    in_flight_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Requeue one dead-letter entry back to pending over local Nexus daemon IPC."""
    clean_id = _non_empty_text(in_flight_id, max_len=256)
    if not clean_id:
        raise DaemonIpcCommandRefused("inFlightId is required to requeue a dead-letter entry")
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    return await send_live_operator_command(
        endpoint,
        method="admin.dlq.requeue",
        params={"inFlightId": clean_id},
        call_id=f"dlq-requeue:{uuid.uuid4().hex}",
        timeout=timeout,
    )


async def purge_dlq_entry(
    in_flight_id: str,
    *,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict[str, Any]:
    """Discard one dead-letter entry permanently over local Nexus daemon IPC."""
    clean_id = _non_empty_text(in_flight_id, max_len=256)
    if not clean_id:
        raise DaemonIpcCommandRefused("inFlightId is required to dismiss a dead-letter entry")
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    return await send_live_operator_command(
        endpoint,
        method="admin.dlq.purge",
        params={"inFlightId": clean_id, "yes": True},
        call_id=f"dlq-purge:{uuid.uuid4().hex}",
        timeout=timeout,
    )
