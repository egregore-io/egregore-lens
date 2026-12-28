"""Unauthenticated Gateway reachability & round-trip latency probe."""
from __future__ import annotations

from datetime import datetime, timezone
import socket
import time
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field

from lens.plugin import PluginCommandError

_MIN_TIMEOUT_MS = 500
_MAX_TIMEOUT_MS = 15_000
_DEFAULT_TIMEOUT_MS = 4_000


class GatewayProbeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    url: str = Field(min_length=1, max_length=512)
    timeout_ms: int = Field(default=_DEFAULT_TIMEOUT_MS, alias="timeoutMs")


class GatewayProbeResult(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    reachable: bool
    status: Literal["ok", "degraded"] | None = None
    latency_ms: int | None = Field(default=None, alias="latencyMs")
    checked_at: str = Field(alias="checkedAt")
    name: str | None = None
    error: str | None = None


def _normalize_probe_url(raw_url: str) -> str:
    candidate = raw_url.strip()
    if not candidate or any(ch.isspace() for ch in candidate) or "\\" in candidate:
        raise PluginCommandError("Enter a valid http:// or https:// Gateway address.")
    parsed = urlsplit(candidate)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise PluginCommandError("Enter a valid http:// or https:// Gateway address.")
    try:
        port = parsed.port
    except ValueError:
        raise PluginCommandError("Enter a valid http:// or https:// Gateway address.") from None
    if port == 0:
        raise PluginCommandError("Enter a valid http:// or https:// Gateway address.")
    return candidate.rstrip("/")


def _checked_at_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _classify_connect_error(exc: Exception) -> str:
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, socket.gaierror):
            return "Can't resolve address"
        if isinstance(cur, ConnectionRefusedError):
            return "Connection refused"
        text = str(cur).lower()
        if any(tok in text for tok in ("name or service not known", "nodename nor servname", "getaddrinfo", "temporary failure in name resolution")):
            return "Can't resolve address"
        if "connection refused" in text or "errno 111" in text or "errno 61" in text:
            return "Connection refused"
        cur = cur.__cause__ or cur.__context__
    return "Connection failed"


class GatewayProbeCommands:
    def __init__(self, transport: Any = None) -> None:
        self.transport = transport

    async def gateway_probe(self, body: GatewayProbeRequest) -> GatewayProbeResult:
        """Probe an arbitrary (possibly unsaved) Gateway URL via unauthenticated GET /api/v1/health."""
        base_url = _normalize_probe_url(body.url)
        timeout_ms = max(_MIN_TIMEOUT_MS, min(_MAX_TIMEOUT_MS, int(body.timeout_ms)))
        timeout_s = timeout_ms / 1000.0
        health_url = f"{base_url}/api/v1/health"

        from lens_nexus.outbound_guard import open_httpx_client

        started = time.monotonic()
        try:
            async with open_httpx_client(
                url=base_url,
                transport=self.transport,
                timeout=httpx.Timeout(timeout_s, connect=timeout_s),
                trust_env=False,
                follow_redirects=False,
            ) as client:
                response = await client.get(health_url, headers={"Accept": "application/json"})
        except httpx.TimeoutException:
            return GatewayProbeResult(
                reachable=False,
                status=None,
                latencyMs=None,
                checkedAt=_checked_at_iso(),
                name=None,
                error="Timed out",
            )
        except httpx.HTTPError as exc:
            return GatewayProbeResult(
                reachable=False,
                status=None,
                latencyMs=None,
                checkedAt=_checked_at_iso(),
                name=None,
                error=_classify_connect_error(exc),
            )

        elapsed_ms = max(0, int(round((time.monotonic() - started) * 1000)))
        checked_at = _checked_at_iso()

        if 300 <= response.status_code < 400:
            return GatewayProbeResult(
                reachable=False,
                status=None,
                latencyMs=elapsed_ms,
                checkedAt=checked_at,
                name=None,
                error="Unexpected redirect",
            )

        payload: dict[str, Any] = {}
        try:
            parsed_json = response.json()
            if isinstance(parsed_json, dict):
                payload = parsed_json
        except Exception:
            payload = {}

        raw_name = payload.get("name") or payload.get("machineName") or payload.get("nodeName")
        name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else None
        raw_status = payload.get("status")

        if response.status_code == 200 and raw_status == "ok":
            return GatewayProbeResult(
                reachable=True,
                status="ok",
                latencyMs=elapsed_ms,
                checkedAt=checked_at,
                name=name,
                error=None,
            )

        if response.status_code == 503 or raw_status == "degraded":
            detail = payload.get("detail") or payload.get("error") or payload.get("store")
            short_detail = (
                str(detail).strip().splitlines()[0][:120]
                if isinstance(detail, str) and detail.strip()
                else "Gateway degraded"
            )
            return GatewayProbeResult(
                reachable=False,
                status="degraded",
                latencyMs=elapsed_ms,
                checkedAt=checked_at,
                name=name,
                error=short_detail,
            )

        return GatewayProbeResult(
            reachable=False,
            status=None,
            latencyMs=elapsed_ms,
            checkedAt=checked_at,
            name=name,
            error=f"Unexpected response ({response.status_code})",
        )
