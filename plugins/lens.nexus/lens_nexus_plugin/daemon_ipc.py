"""Local Nexus daemon Unix-socket IPC client for fail-closed operator auth bootstrap."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import struct
import uuid

MAX_MANIFEST_BYTES = 8193
MAX_IPC_FRAME_BYTES = 1024 * 1024
DEFAULT_IPC_TIMEOUT_S = 3.0


class DaemonIpcUnavailable(RuntimeError):
    """Sanitized failure when the local Nexus daemon IPC endpoint is absent or refuses auth."""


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


def invalidate_operator_token(nexus_home: Path | None = None) -> None:
    if nexus_home is None:
        _TOKEN_CACHE.clear()
        return
    _TOKEN_CACHE.pop(str(resolve_nexus_home(nexus_home)), None)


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


async def _query_daemon_ipc_once(
    endpoint: DaemonIpcEndpoint,
    *,
    method: str,
    params: dict | None,
    timeout: float,
) -> dict:
    request_id = str(uuid.uuid4())
    request_payload = {
        "version": 1,
        "requestId": request_id,
        "token": endpoint.token,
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
            "method": method,
            "params": params,
        },
    }

    async def _round_trip() -> dict:
        writer: asyncio.StreamWriter | None = None
        try:
            reader, writer = await asyncio.open_unix_connection(endpoint.path)
            writer.write(_encode_ipc_frame(request_payload))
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
            raise DaemonIpcUnavailable(f"Local Nexus daemon IPC refused {method} request")
        result = response.get("result")
        if not isinstance(result, dict):
            raise DaemonIpcUnavailable(f"Local Nexus daemon IPC returned an invalid {method} result")
        return result

    try:
        return await asyncio.wait_for(_round_trip(), timeout=timeout)
    except DaemonIpcUnavailable:
        raise
    except (OSError, asyncio.IncompleteReadError, TimeoutError, ValueError, UnicodeDecodeError):
        raise DaemonIpcUnavailable("Local Nexus daemon IPC connection failed") from None


async def _query_operator_token_once(
    endpoint: DaemonIpcEndpoint,
    *,
    timeout: float,
) -> DaemonOperatorToken:
    result = await _query_daemon_ipc_once(
        endpoint,
        method="local.operator.token",
        params=None,
        timeout=timeout,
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


async def query_agents_doctor(
    *,
    name: str | None = None,
    include_stopped: bool = False,
    nexus_home: Path | None = None,
    timeout: float = DEFAULT_IPC_TIMEOUT_S,
) -> dict:
    """Query live `agent.doctor` truth directly from the local Nexus daemon IPC."""
    endpoint = read_daemon_ipc_endpoint(nexus_home)
    params: dict[str, object] = {"includeStopped": bool(include_stopped)}
    clean_name = name.strip() if isinstance(name, str) else ""
    if clean_name:
        params["name"] = clean_name
    return await _query_daemon_ipc_once(
        endpoint,
        method="agent.doctor",
        params=params,
        timeout=timeout,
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
        result = await _query_operator_token_once(endpoint, timeout=timeout)
    except DaemonIpcUnavailable:
        _TOKEN_CACHE.pop(cache_key, None)
        raise
    _TOKEN_CACHE[cache_key] = result
    return result
