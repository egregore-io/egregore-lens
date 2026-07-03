"""lens.nexus backend — ``register(host)`` over the settled plugin contract.

The gateway is the ONLY network boundary: this module holds connection config
+ bearer (in plugin storage — never the renderer) and maps gateway READS onto
typed results (P1). Writes ride the gateway network MCP in P2.

Wire names are DERIVED by the host: ``nexus.status``, ``nexus.threads``, …
Configuration — NO invented defaults: gateway URL from
``LENS_NEXUS_GATEWAY_URL``, plugin storage (``gatewayUrl``/``bearer``), or the
legacy ``<config>/nexus.json``. Unconfigured/unreachable are FIRST-CLASS
states the surfaces render loudly.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx

from lens.plugin import BackendHost, PluginCommandError
from lens_nexus.schemas import (
    NexusAgent,
    NexusAgentArgs,
    NexusEmptyArgs,
    NexusHistoryArgs,
    NexusHistoryEntry,
    NexusHistoryResult,
    NexusMember,
    NexusMembersResult,
    NexusRuntime,
    NexusRuntimesResult,
    NexusSearchArgs,
    NexusSearchResult,
    NexusStatusResult,
    NexusThread,
    NexusThreadsResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_TIMEOUT_S = 5.0


def _legacy_config_path() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    root = Path(override).expanduser() if override else (
        Path.home() / ".config" / "egregore-lens"
    )
    return root / "nexus.json"


class NexusBackend:
    def __init__(self, host: BackendHost):
        self._host = host

    # -- config ---------------------------------------------------------------
    def _config(self) -> dict[str, Any]:
        url = os.environ.get("LENS_NEXUS_GATEWAY_URL")
        bearer = os.environ.get("LENS_NEXUS_BEARER")
        storage = self._host.storage
        stored_url = storage.get("gatewayUrl")
        stored_bearer = storage.get("bearer")
        legacy: dict[str, Any] = {}
        legacy_path = _legacy_config_path()
        if not (url or stored_url) and legacy_path.is_file():
            try:
                legacy = json.loads(legacy_path.read_text())
            except (OSError, json.JSONDecodeError) as err:
                logger.error("nexus.json unreadable at %s: %s", legacy_path, err)
        return {
            "gateway_url": url or stored_url or legacy.get("gatewayUrl"),
            "bearer": bearer or stored_bearer or legacy.get("bearer"),
        }

    def _client(self) -> tuple[httpx.AsyncClient, str]:
        cfg = self._config()
        url = cfg.get("gateway_url")
        if not url:
            raise PluginCommandError(
                "nexus gateway not configured — set LENS_NEXUS_GATEWAY_URL or"
                " store gatewayUrl in the plugin settings",
                kind="config",
            )
        headers = {}
        if cfg.get("bearer"):
            headers["Authorization"] = f"Bearer {cfg['bearer']}"
        return (
            httpx.AsyncClient(base_url=url, headers=headers, timeout=_TIMEOUT_S),
            url,
        )

    async def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        client, url = self._client()
        try:
            async with client:
                response = await client.get(path, params=params or {})
        except httpx.HTTPError as err:
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        if response.status_code >= 400:
            raise PluginCommandError(
                f"nexus gateway {response.status_code} on {path}:"
                f" {response.text[:200]}",
                kind="upstream",
            )
        return response.json()

    # -- commands (wire = nexus.<fn name>, derived by the host) ---------------
    async def status(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusStatusResult:
        cfg = self._config()
        url = cfg.get("gateway_url")
        if not url:
            return NexusStatusResult(
                configured=False, connected=False,
                error="gateway not configured",
            )
        try:
            payload = await self._get("/api/v1/capabilities")
        except PluginCommandError as err:
            return NexusStatusResult(
                configured=True, connected=False, gatewayUrl=url,
                error=str(err),
            )
        version = payload.get("version") if isinstance(payload, dict) else None
        return NexusStatusResult(
            configured=True, connected=True, gatewayUrl=url,
            capabilitiesVersion=version,
        )

    async def threads(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusThreadsResult:
        payload = await self._get("/api/v1/threads")
        rows = payload.get("threads", payload) if isinstance(payload, dict) else payload
        return NexusThreadsResult(
            threads=[NexusThread.model_validate(row) for row in rows]
        )

    async def thread_history(
        self, body: NexusHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        params: dict[str, Any] = {}
        if body.limit is not None:
            params["limit"] = body.limit
        payload = await self._get(
            f"/api/v1/threads/{body.name}/history", params=params
        )
        rows = payload.get("entries", payload) if isinstance(payload, dict) else payload
        return NexusHistoryResult(
            entries=[NexusHistoryEntry.model_validate(row) for row in rows]
        )

    async def members(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusMembersResult:
        payload = await self._get("/api/v1/members")
        rows = payload.get("members", payload) if isinstance(payload, dict) else payload
        return NexusMembersResult(
            members=[NexusMember.model_validate(row) for row in rows]
        )

    async def agent_show(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusAgent:
        payload = await self._get(f"/api/v1/agents/{body.agent_id}")
        return NexusAgent.model_validate(payload)

    async def agent_runtimes(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        payload = await self._get(f"/api/v1/agents/{body.agent_id}/runtimes")
        rows = payload.get("runtimes", payload) if isinstance(payload, dict) else payload
        return NexusRuntimesResult(
            runtimes=[NexusRuntime.model_validate(row) for row in rows]
        )

    async def runtimes(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        payload = await self._get("/api/v1/runtimes")
        rows = payload.get("runtimes", payload) if isinstance(payload, dict) else payload
        return NexusRuntimesResult(
            runtimes=[NexusRuntime.model_validate(row) for row in rows]
        )

    async def search(
        self, body: NexusSearchArgs, app_handle: "AppHandle"
    ) -> NexusSearchResult:
        params: dict[str, Any] = {"q": body.query}
        if body.limit is not None:
            params["limit"] = body.limit
        payload = await self._get("/api/v1/search", params=params)
        rows = payload.get("hits", payload) if isinstance(payload, dict) else payload
        return NexusSearchResult(hits=list(rows))


def register(host: BackendHost) -> None:
    backend = NexusBackend(host)
    host.command(backend.status)
    host.command(backend.threads)
    host.command(backend.thread_history)
    host.command(backend.members)
    host.command(backend.agent_show)
    host.command(backend.agent_runtimes)
    host.command(backend.runtimes)
    host.command(backend.search)
