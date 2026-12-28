"""Gateway discovery and gateway-scoped authentication."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Awaitable, Callable

import httpx

from .errors import NexusConfigError


LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})
HEALTH_PATH = "/api/v1/health"
HEALTH_TIMEOUT_SECONDS = 10.0


def normalize_gateway_url(url: str) -> str:
    clean = url.strip().rstrip("/")
    parsed = httpx.URL(clean)
    if parsed.scheme not in ("http", "https") or not parsed.host:
        raise NexusConfigError(f"invalid nexus gateway URL: {url}")
    if parsed.host not in LOOPBACK_HOSTS:
        raise NexusConfigError(
            f"gateway URL {clean} is not loopback; the bundled client is "
            "limited to a local Gateway"
        )
    return clean


def nexus_home() -> Path:
    configured = os.environ.get("NEXUS_HOME")
    return Path(configured).expanduser() if configured else Path.home() / ".nexus"


@dataclass(frozen=True, slots=True)
class ResolvedGateway:
    url: str
    source: str


@dataclass(frozen=True, slots=True)
class NexusAuth:
    bearer: str | None = None
    human_cookie: str | None = None
    csrf_token: str | None = None
    gateway: str | None = None

    def bound_to(self, gateway: str) -> "NexusAuth":
        normalized = normalize_gateway_url(gateway)
        if self.gateway is None:
            return replace(self, gateway=normalized)
        if normalize_gateway_url(self.gateway) == normalized:
            return replace(self, gateway=normalized)
        return self

    def applies_to(self, gateway: str) -> bool:
        return self.gateway is not None and normalize_gateway_url(
            self.gateway
        ) == normalize_gateway_url(gateway)

    def write_authenticated_for(self, gateway: str) -> bool:
        if not self.applies_to(gateway):
            return False
        return bool(self.bearer or (self.human_cookie and self.csrf_token))

    def headers_for(self, gateway: str, *, anonymous: bool = False) -> dict[str, str]:
        if anonymous or not self.applies_to(gateway):
            return {}
        headers: dict[str, str] = {}
        if self.bearer:
            from .outbound_guard import authorization_header

            headers["Authorization"] = authorization_header(self.bearer)
        if self.human_cookie and self.csrf_token:
            headers["Cookie"] = (
                f"nexus_human={self.human_cookie}; nexus_csrf={self.csrf_token}"
            )
            headers["x-nexus-csrf"] = self.csrf_token
        elif self.human_cookie and not self.bearer:
            headers["Cookie"] = f"nexus_human={self.human_cookie}"
        return headers


async def probe_gateway(url: str) -> bool:
    from .outbound_guard import open_httpx_client

    try:
        normalized = normalize_gateway_url(url)
        async with open_httpx_client(url=normalized, timeout=HEALTH_TIMEOUT_SECONDS) as client:
            response = await client.get(normalized + HEALTH_PATH)
        return 200 <= response.status_code < 300
    except (httpx.HTTPError, NexusConfigError):
        return False


def _pid_alive(pid: int) -> bool:
    try:
        target = int(pid)
    except (ValueError, TypeError):
        return False
    if target <= 0:
        return False
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, target)
        if not handle:
            return ctypes.get_last_error() == ERROR_ACCESS_DENIED
        try:
            exit_code = wintypes.DWORD(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(target, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _read_discovery(root: Path) -> dict[str, object]:
    path = root / "gateway.json"
    if not path.is_file():
        return {}
    try:
        payload = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


async def resolve_gateway(
    *,
    env_url: str | None = None,
    manual_url: str | None = None,
    nexus_home: Path | None = None,
    legacy_url: str | None = None,
    probe: Callable[[str], Awaitable[bool]] = probe_gateway,
    pid_alive: Callable[[int], bool] = _pid_alive,
) -> ResolvedGateway:
    tried: list[tuple[str, str, str]] = []
    if manual_url:
        manual = normalize_gateway_url(manual_url)
        if await probe(manual):
            return ResolvedGateway(manual, "manual")
        tried.append((manual, "manual", "failed health"))
    elif env_url:
        return ResolvedGateway(normalize_gateway_url(env_url), "env")

    discovery = _read_discovery(nexus_home or globals()["nexus_home"]())
    discovery_url = discovery.get("url")
    if isinstance(discovery_url, str) and discovery_url.strip():
        url = normalize_gateway_url(discovery_url)
        pid = discovery.get("pid")
        if pid is not None and not pid_alive(pid):
            tried.append((url, "discovery", "stale — pid not alive"))
        elif await probe(url):
            return ResolvedGateway(url, "discovery")
        else:
            tried.append((url, "discovery", "failed health"))

    if legacy_url:
        legacy = normalize_gateway_url(legacy_url)
        if await probe(legacy):
            return ResolvedGateway(legacy, "legacy")
        tried.append((legacy, "legacy", "failed health"))

    if not tried:
        raise NexusConfigError(
            "nexus gateway not configured — set NEXUS_HOME to a Gateway "
            "discovery record or pass gateway= explicitly"
        )
    detail = "; ".join(f"{source}: {url} ({why})" for url, source, why in tried)
    raise NexusConfigError(f"no healthy nexus gateway — candidates tried: {detail}")
