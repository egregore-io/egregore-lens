"""Nexus bridge domain — the ``nexus.*`` wires over the gateway REST API.

The gateway is the ONLY network boundary (nexus decision): this service holds
the connection config + bearer (the renderer never sees credentials) and maps
gateway reads onto typed results. Writes go through the gateway's network MCP
(``POST /api/mcp``) in P2 — this module ships the P1 read surface.

Configuration — NO invented defaults: the gateway URL comes from
``LENS_NEXUS_GATEWAY_URL`` or ``<config>/nexus.json`` (``gatewayUrl`` +
optional ``bearer``). Unconfigured or unreachable is a FIRST-CLASS status the
surfaces render loudly; every other verb raises with a precise message.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx

from lens.runtime.command import CommandService, register_command
from lens.schemas.nexus import (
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


def _config_root() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".config" / "egregore-lens"


def _load_config() -> dict[str, Any]:
    """Gateway config: env wins, then <config>/nexus.json, else unconfigured."""
    url = os.environ.get("LENS_NEXUS_GATEWAY_URL")
    bearer = os.environ.get("LENS_NEXUS_BEARER")
    file_cfg: dict[str, Any] = {}
    cfg_path = _config_root() / "nexus.json"
    if cfg_path.is_file():
        try:
            file_cfg = json.loads(cfg_path.read_text())
        except (OSError, json.JSONDecodeError) as err:
            logger.error("nexus.json unreadable at %s: %s", cfg_path, err)
    return {
        "gateway_url": url or file_cfg.get("gatewayUrl"),
        "bearer": bearer or file_cfg.get("bearer"),
    }


class NexusGatewayError(RuntimeError):
    """A gateway call failed — message is renderer-facing (surfaceUserAction)."""


class NexusService(CommandService):
    name = "nexus"

    def _client(self) -> tuple[httpx.AsyncClient, str]:
        cfg = _load_config()
        url = cfg.get("gateway_url")
        if not url:
            raise NexusGatewayError(
                "nexus gateway not configured — set LENS_NEXUS_GATEWAY_URL or"
                f" gatewayUrl in {_config_root() / 'nexus.json'}"
            )
        headers = {}
        if cfg.get("bearer"):
            headers["Authorization"] = f"Bearer {cfg['bearer']}"
        return (
            httpx.AsyncClient(
                base_url=url, headers=headers, timeout=_TIMEOUT_S
            ),
            url,
        )

    async def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        client, url = self._client()
        try:
            async with client:
                response = await client.get(path, params=params or {})
        except httpx.HTTPError as err:
            raise NexusGatewayError(
                f"nexus gateway unreachable at {url}: {err}"
            ) from err
        if response.status_code >= 400:
            raise NexusGatewayError(
                f"nexus gateway {response.status_code} on {path}:"
                f" {response.text[:200]}"
            )
        return response.json()

    @register_command
    async def status(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusStatusResult:
        """Gateway health for the dashboard/error states.  wire: nexus.status"""
        cfg = _load_config()
        url = cfg.get("gateway_url")
        if not url:
            return NexusStatusResult(
                configured=False, connected=False,
                error="gateway not configured",
            )
        try:
            payload = await self._get("/api/v1/capabilities")
        except NexusGatewayError as err:
            return NexusStatusResult(
                configured=True, connected=False, gatewayUrl=url,
                error=str(err),
            )
        version = payload.get("version") if isinstance(payload, dict) else None
        return NexusStatusResult(
            configured=True, connected=True, gatewayUrl=url,
            capabilitiesVersion=version,
        )

    @register_command
    async def threads(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusThreadsResult:
        """Read thread.list.  wire: nexus.threads"""
        payload = await self._get("/api/v1/threads")
        rows = payload.get("threads", payload) if isinstance(payload, dict) else payload
        return NexusThreadsResult(
            threads=[NexusThread.model_validate(row) for row in rows]
        )

    @register_command
    async def thread_history(
        self, body: NexusHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Read thread.history.  wire: nexus.thread_history"""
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

    @register_command
    async def members(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusMembersResult:
        """Bus roster (members read, per the nexus route contract).
        wire: nexus.members"""
        payload = await self._get("/api/v1/members")
        rows = payload.get("members", payload) if isinstance(payload, dict) else payload
        return NexusMembersResult(
            members=[NexusMember.model_validate(row) for row in rows]
        )

    @register_command
    async def agent_show(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusAgent:
        """Read agent.show.  wire: nexus.agent_show"""
        payload = await self._get(f"/api/v1/agents/{body.agent_id}")
        return NexusAgent.model_validate(payload)

    @register_command
    async def agent_runtimes(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        """Read agent.runtimes for one agent.  wire: nexus.agent_runtimes"""
        payload = await self._get(f"/api/v1/agents/{body.agent_id}/runtimes")
        rows = payload.get("runtimes", payload) if isinstance(payload, dict) else payload
        return NexusRuntimesResult(
            runtimes=[NexusRuntime.model_validate(row) for row in rows]
        )

    @register_command
    async def runtimes(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        """Read agent.runtimes (all).  wire: nexus.runtimes"""
        payload = await self._get("/api/v1/runtimes")
        rows = payload.get("runtimes", payload) if isinstance(payload, dict) else payload
        return NexusRuntimesResult(
            runtimes=[NexusRuntime.model_validate(row) for row in rows]
        )

    @register_command
    async def search(
        self, body: NexusSearchArgs, app_handle: "AppHandle"
    ) -> NexusSearchResult:
        """Read search.messages.  wire: nexus.search"""
        params: dict[str, Any] = {"q": body.query}
        if body.limit is not None:
            params["limit"] = body.limit
        payload = await self._get("/api/v1/search", params=params)
        rows = payload.get("hits", payload) if isinstance(payload, dict) else payload
        return NexusSearchResult(hits=list(rows))
