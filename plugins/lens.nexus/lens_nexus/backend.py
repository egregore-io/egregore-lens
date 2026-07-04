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
from lens_nexus.observe import ObserveRegistry
from lens_nexus.schemas import (
    NexusCreateThreadArgs,
    NexusLoginArgs,
    NexusLoginResult,
    NexusAgent,
    NexusAgentArgs,
    NexusEmptyArgs,
    NexusHistoryArgs,
    NexusObserveArgs,
    NexusObserveEvent,
    NexusObserveTailResult,
    NexusReadMessageArgs,
    NexusReadMessageResult,
    NexusOkResult,
    NexusPostArgs,
    NexusPromptArgs,
    NexusRegisterArgs,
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


_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1", "[::1]")


def _assert_loopback(url: str) -> None:
    """The manifest declares network:localhost ONLY — a remote gateway needs
    network:internet declared instead (beatrice's audit: make the declared
    capability actually bound what the code can reach)."""
    host = httpx.URL(url).host
    if host not in _LOOPBACK_HOSTS:
        raise PluginCommandError(
            f"gateway URL {url} is not loopback, but lens.nexus declares only"
            " network:localhost — use a local gateway or declare"
            " network:internet",
            kind="config",
        )


def _gateway_discovery_path() -> Path:
    """~/.nexus/gateway.json {url,port,instanceId,authMode} — the discovery
    file the gateway will write (Earl+hugo's design, spec pending). Reading it
    now makes the plugin pick up the real gateway the day it lands; env and
    plugin storage still override."""
    return Path.home() / ".nexus" / "gateway.json"


def _legacy_config_path() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    root = Path(override).expanduser() if override else (
        Path.home() / ".config" / "egregore-lens"
    )
    return root / "nexus.json"


class NexusBackend:
    def __init__(self, host: BackendHost):
        self._host = host
        self._observers = ObserveRegistry()

    # -- config ---------------------------------------------------------------
    def _config(self) -> dict[str, Any]:
        url = os.environ.get("LENS_NEXUS_GATEWAY_URL")
        bearer = os.environ.get("LENS_NEXUS_BEARER")
        storage = self._host.storage
        stored_url = storage.get("gatewayUrl")
        stored_bearer = storage.get("bearer")
        discovered: dict[str, Any] = {}
        legacy: dict[str, Any] = {}
        if not (url or stored_url):
            discovery_path = _gateway_discovery_path()
            if discovery_path.is_file():
                try:
                    discovered = json.loads(discovery_path.read_text())
                except (OSError, json.JSONDecodeError) as err:
                    logger.error(
                        "gateway.json unreadable at %s: %s", discovery_path, err
                    )
            legacy_path = _legacy_config_path()
            if not discovered and legacy_path.is_file():
                try:
                    legacy = json.loads(legacy_path.read_text())
                except (OSError, json.JSONDecodeError) as err:
                    logger.error(
                        "nexus.json unreadable at %s: %s", legacy_path, err
                    )
        return {
            "gateway_url": url or stored_url or discovered.get("url")
            or legacy.get("gatewayUrl"),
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
        _assert_loopback(url)
        headers = {}
        if cfg.get("bearer"):
            headers["Authorization"] = f"Bearer {cfg['bearer']}"
        # The web-console session cookie (from nexus.login) carries the
        # HUMAN identity: attributed posts + the Principal that command
        # intents (session prompt-inject) REQUIRE.
        cookie_token = self._host.storage.get("humanCookie")
        if cookie_token:
            headers["Cookie"] = f"nexus_human={cookie_token}"
        return (
            httpx.AsyncClient(base_url=url, headers=headers, timeout=_TIMEOUT_S),
            url,
        )

    async def _get(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
    ) -> Any:
        client, url = self._client()
        if anonymous:
            client.headers.pop("Authorization", None)
            client.headers.pop("Cookie", None)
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

    async def dm_history(
        self, body: NexusHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Full two-way DM lane with one peer — feeds the SYNTHETIC DM
        THREAD (a DM conversation renders like a channel).
        wire: nexus.dm_history → GET /api/v1/dms/:name/history"""
        params: dict[str, Any] = {}
        if body.limit is not None:
            params["limit"] = body.limit
        if body.me:
            params["me"] = body.me
        # With an explicit viewpoint the read must be ANONYMOUS: an authed
        # caller's own name overrides ?me= at the gateway, which silently
        # turns an agent<->agent lane into the caller's (empty) lane.
        # Local-mode gateways allow unauthenticated reads; revisit with #71.
        payload = await self._get(
            f"/api/v1/dms/{body.name}/history",
            params=params,
            anonymous=bool(body.me),
        )
        rows = payload.get("entries", payload) if isinstance(payload, dict) else payload
        return NexusHistoryResult(
            entries=[NexusHistoryEntry.model_validate(row) for row in rows]
        )

    async def dm(
        self, body: NexusPromptArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """DM a peer as the operator.  wire: nexus.dm →
        POST /api/v1/messages {to: {verb: "dm", name}, body}"""
        await self._post_json(
            "/api/v1/messages",
            {"to": {"verb": "dm", "name": body.name}, "body": body.message},
        )
        return NexusOkResult()

    async def members(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusMembersResult:
        payload = await self._get("/api/v1/members")
        rows = payload.get("members", payload) if isinstance(payload, dict) else payload
        members = [NexusMember.model_validate(row) for row in rows]
        for member in members:
            if member.agent_id is None:
                member.agent_id = f"a_{member.session_id}"
            if member.agent is None:
                member.agent = "human" if member.kind == "human" else "other"
        return NexusMembersResult(members=members)

    async def agent_show(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusAgent:
        payload = await self._get(f"/api/v1/agents/{body.agent_id}")
        return NexusAgent.model_validate(payload)

    async def agent_runtimes(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        # Live route (re-pinned): /api/v1/runtimes?name=<agent name>
        payload = await self._get("/api/v1/runtimes", params={"name": body.agent_id})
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

    async def read_message(
        self, body: NexusReadMessageArgs, app_handle: "AppHandle"
    ) -> NexusReadMessageResult:
        """Resolve one bus message by id — feeds the nexus tool-chip
        envelope (who sent it, via what lane, the full body).
        wire: nexus.read_message → GET /api/v1/messages/:id"""
        payload = await self._get(f"/api/v1/messages/{body.id}")
        if not isinstance(payload, dict):
            raise PluginCommandError(
                f"unexpected message payload for {body.id}", kind="upstream"
            )
        created = payload.get("createdAt")
        return NexusReadMessageResult.model_validate(
            {
                "id": str(payload.get("id") or body.id),
                "from": payload.get("from"),
                "scope": payload.get("scope"),
                "thread": payload.get("thread"),
                "body": str(payload.get("body") or ""),
                "createdAt": created if isinstance(created, int) else None,
            }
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


    # -- writes (P2): the gateway network MCP + session prompt + identity ------
    async def _post_json(self, path: str, payload: dict[str, Any]) -> Any:
        client, url = self._client()
        try:
            async with client:
                response = await client.post(path, json=payload)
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
        return response.json() if response.content else {}

    async def _mcp_call(self, tool: str, arguments: dict[str, Any]) -> Any:
        """Write path (hugo's seam): the authed gateway network MCP —
        POST /api/mcp, JSON-RPC tools/call. Exact framing re-verified against
        the live gateway when it deploys; regression-tested against this
        shape meanwhile."""
        payload = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool, "arguments": arguments},
        }
        result = await self._post_json("/api/mcp", payload)
        if isinstance(result, dict) and result.get("error"):
            raise PluginCommandError(
                f"nexus mcp {tool}: {result['error']}", kind="upstream"
            )
        return result

    async def login(
        self, body: NexusLoginArgs, app_handle: "AppHandle"
    ) -> NexusLoginResult:
        """Web-console login (register-or-login): POST /api/login mints the
        nexus_human session cookie — the identity for attributed posts AND
        the Principal command intents require.  wire: nexus.login"""
        client, url = self._client()
        try:
            async with client:
                response = await client.post(
                    "/api/login",
                    json={"name": body.name, "password": body.password},
                )
        except httpx.HTTPError as err:
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        if response.status_code == 401:
            raise PluginCommandError(
                "login rejected — wrong password for this name", kind="user"
            )
        if response.status_code >= 400:
            raise PluginCommandError(
                f"login failed ({response.status_code}): {response.text[:150]}",
                kind="upstream",
            )
        token = response.cookies.get("nexus_human")
        if not token:
            raise PluginCommandError(
                "login succeeded but no session cookie returned",
                kind="upstream",
            )
        self._host.storage.set("humanCookie", token)
        return NexusLoginResult(name=body.name)

    async def register(
        self, body: NexusRegisterArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """First-boot identity: POST /api/v1/register (identity.register on
        the command spine).  wire: nexus.register"""
        await self._post_json("/api/v1/register", {"name": body.name})
        return NexusOkResult()

    async def create_thread(
        self, body: NexusCreateThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Create a channel: POST /api/v1/threads {name, members?} (requires
        the human cookie).  wire: nexus.create_thread"""
        payload: dict[str, Any] = {"name": body.name}
        if body.members:
            payload["members"] = body.members
        await self._post_json("/api/v1/threads", payload)
        return NexusOkResult()

    async def post(
        self, body: NexusPostArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Post to a thread as the operator.  wire: nexus.post

        Live route (re-pinned 2026-07-03, felix probe): POST /api/v1/messages
        {to: {verb: "post", thread}, body}. The /api/mcp write path from the
        parked contract was never deployed."""
        await self._post_json(
            "/api/v1/messages",
            {
                "to": {"verb": "post", "thread": body.thread},
                "body": body.message,
            },
        )
        return NexusOkResult()

    async def prompt(
        self, body: NexusPromptArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Inject a turn into an agent session.  wire: nexus.prompt

        POST /api/conversation/prompt {name, text} is SYNCHRONOUS-POLL: it
        blocks ~30s while the daemon injects the prompt and runs the target
        agent's turn (hugo). Blocking the composer on that is wrong — the
        REPLY arrives on the observe SSE (this session lane already tails it).
        So: FIRE-AND-FORGET on a daemon thread with a 45s timeout; the send
        returns immediately and the observe tail renders the injected turn +
        the reply."""
        cfg = self._config()
        url = cfg.get("gateway_url")
        if not url:
            raise PluginCommandError(
                "nexus gateway not configured", kind="config"
            )
        headers = {"Content-Type": "application/json"}
        if cfg.get("bearer"):
            headers["Authorization"] = f"Bearer {cfg['bearer']}"
        cookie = self._host.storage.get("humanCookie")
        # FAIL LOUD: injecting a turn requires a human Principal. Without a
        # stored login cookie the gateway rejects the inject — but as
        # fire-and-forget that failure was invisible, so the operator saw
        # "nothing happened". Surface it up front instead.
        if not cookie:
            raise PluginCommandError(
                "Sign in to message agents — no human identity is stored. "
                "Complete the Nexus sign-in, then try again.",
                kind="user",
            )
        headers["Cookie"] = f"nexus_human={cookie}"
        payload = {"name": body.name, "text": body.message}

        # Send the FIRST leg synchronously with a short read window: auth /
        # membership rejections (4xx) come back fast (before the ~30s turn), so
        # we can surface them loudly. If the turn is genuinely running (read
        # times out), that's success — the reply arrives on the observe tail.
        try:
            with httpx.Client(
                base_url=url, headers=headers,
                timeout=httpx.Timeout(10.0, read=6.0),
            ) as c:
                resp = c.post("/api/conversation/prompt", json=payload)
            if 400 <= resp.status_code < 500:
                raise PluginCommandError(
                    f"Nexus rejected the message ({resp.status_code}): "
                    f"{resp.text[:160]}",
                    kind="user",
                )
            if resp.status_code >= 500:
                raise PluginCommandError(
                    f"Nexus gateway error ({resp.status_code}) delivering the "
                    "message.",
                    kind="upstream",
                )
        except httpx.ReadTimeout:
            # Expected: the agent's turn is running server-side; the reply
            # streams back on the observe tail. This is the success path.
            pass
        except httpx.HTTPError as err:
            raise PluginCommandError(
                f"Nexus gateway unreachable delivering the message: {err}",
                kind="upstream",
            ) from err
        return NexusOkResult()

    # -- observe (live, never poll) ---------------------------------------------
    async def observe_tail(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusObserveTailResult:
        """Tail the AG-UI observe buffer for a session/thread; starts the
        stream reader on first call.  wire: nexus.observe_tail"""
        cfg = self._config()
        url = cfg.get("gateway_url")
        if not url:
            raise PluginCommandError(
                "nexus gateway not configured", kind="config"
            )
        _assert_loopback(url)
        headers = {}
        if cfg.get("bearer"):
            headers["Authorization"] = f"Bearer {cfg['bearer']}"
        reader = self._observers.ensure(url, headers, body.name)
        return NexusObserveTailResult(
            events=[NexusObserveEvent.model_validate(e) for e in reader.tail()],
            live=reader.live,
        )

    async def observe_stop(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Stop observing a target.  wire: nexus.observe_stop"""
        self._observers.stop(body.name)
        return NexusOkResult()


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
    host.command(backend.register)
    host.command(backend.login)
    host.command(backend.create_thread)
    host.command(backend.post)
    host.command(backend.prompt)
    host.command(backend.observe_tail)
    host.command(backend.read_message)
    host.command(backend.dm_history)
    host.command(backend.dm)
    host.command(backend.observe_stop)
