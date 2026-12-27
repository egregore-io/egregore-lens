"""Top-level portable Nexus service client."""

from __future__ import annotations

import json
import os
from pathlib import Path

import httpx

from .config import NexusAuth, nexus_home, normalize_gateway_url, resolve_gateway
from .errors import NexusError, NexusUpstreamError
from .models import Status
from .resources import (
    AgentsResource,
    DevicesResource,
    DlqResource,
    EventsResource,
    IdentityResource,
    LinksResource,
    MembersResource,
    MessagesResource,
    SessionsResource,
    ThreadsResource,
)
from .transport.http import HttpTransport


class Nexus:
    def __init__(
        self,
        *,
        gateway: str | None = None,
        bearer: str | None = None,
        human_cookie: str | None = None,
        csrf_token: str | None = None,
        auth: NexusAuth | None = None,
        home: Path | None = None,
        timeout: float = 5.0,
        client_transport: httpx.AsyncBaseTransport | None = None,
        http_transport: HttpTransport | None = None,
    ) -> None:
        self._gateway = normalize_gateway_url(gateway) if gateway else None
        supplied_auth = auth or NexusAuth(
            bearer=bearer,
            human_cookie=human_cookie,
            csrf_token=csrf_token,
            gateway=self._gateway,
        )
        self.auth = (
            supplied_auth.bound_to(self._gateway)
            if self._gateway
            else supplied_auth
        )
        self._home = home or nexus_home()
        self._timeout = timeout
        self._client_transport = client_transport
        self._http: HttpTransport | None = http_transport
        self.identity = IdentityResource(self)
        self.devices = DevicesResource(self)
        self.dlq = DlqResource(self)
        self.links = LinksResource(self)
        self.members = MembersResource(self)
        self.agents = AgentsResource(self)
        self.threads = ThreadsResource(self)
        self.messages = MessagesResource(self)
        self.sessions = SessionsResource(self)
        self.events = EventsResource(self)

    @property
    def configured_gateway(self) -> str | None:
        return self._gateway

    async def _transport(self) -> HttpTransport:
        if self._http is not None:
            return self._http
        if self._gateway is None:
            legacy_url = self._legacy_gateway_url()
            resolved = await resolve_gateway(
                env_url=os.environ.get("LENS_NEXUS_GATEWAY_URL"),
                nexus_home=self._home,
                legacy_url=legacy_url,
            )
            self._gateway = resolved.url
            self.auth = self.auth.bound_to(resolved.url)
        self._http = HttpTransport(
            self._gateway,
            auth=self.auth,
            timeout=self._timeout,
            client_transport=self._client_transport,
        )
        return self._http

    def _legacy_gateway_url(self) -> str | None:
        override = os.environ.get("LENS_CONFIG_DIR")
        root = (
            Path(override).expanduser()
            if override
            else Path.home() / ".config" / "egregore-lens"
        )
        path = root / "nexus.json"
        if not path.is_file():
            return None
        try:
            payload = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            return None
        value = payload.get("gatewayUrl") if isinstance(payload, dict) else None
        return value if isinstance(value, str) else None

    async def status(self) -> Status:
        try:
            transport = await self._transport()
        except RuntimeError as error:
            return Status(
                configured=False,
                connected=False,
                error=str(error),
                writeAuthenticated=False,
            )
        write_authenticated = transport.write_authenticated
        try:
            await transport.get("/api/v1/health")
        except RuntimeError as error:
            # The Lens transport attaches its checked source. Standalone HTTP
            # retains the transport cause or the explicit upstream status code.
            offline = getattr(error, "offline_gateway_url", None) == transport.gateway
            if isinstance(error, NexusUpstreamError):
                offline = isinstance(error.__cause__, httpx.TransportError) or (
                    error.status_code is not None and 500 <= error.status_code < 600
                )
            return Status(
                offlineGatewayUrl=transport.gateway if offline else None,
                configured=True,
                connected=False,
                gatewayUrl=transport.gateway,
                error=str(error),
                writeAuthenticated=write_authenticated,
            )
        version = None
        send_now = False
        agent_avatar = False
        launch_model = False
        return_when_starting = False
        try:
            capabilities = await transport.get("/api/v1/capabilities")
            if isinstance(capabilities, dict):
                version = capabilities.get("version")
                features = capabilities.get("features")
                send_now = isinstance(features, dict) and features.get("sendNow") is True
                agent_avatar = (
                    isinstance(features, dict) and features.get("agentAvatar") is True
                )
                return_when_starting = (
                    isinstance(features, dict)
                    and features.get("returnWhenStarting") is True
                )
                protocol = capabilities.get("protocol")
                surfaces = protocol.get("surfaces") if isinstance(protocol, dict) else None
                models = surfaces.get("harnessModels") if isinstance(surfaces, dict) else None
                launch_model = (
                    isinstance(models, dict) and models.get("launchModelEffort") is True
                )
        except RuntimeError:
            pass
        return Status(
            configured=True,
            connected=True,
            gatewayUrl=transport.gateway,
            capabilitiesVersion=version if isinstance(version, int) else None,
            sendNowAvailable=send_now,
            agentAvatarAvailable=agent_avatar,
            launchModelAvailable=launch_model,
            returnWhenStartingAvailable=return_when_starting,
            writeAuthenticated=write_authenticated,
        )
