"""Script system identity controls for Nexus > Jobs.

Reads now go straight through the TypeScript SDK ``ScriptIdentity`` object over
the local Nexus daemon socket. Only the two Gateway mutation controls remain
here until migrated:
  - POST /api/v1/system-identities/:name/revoke    -> local.system.revoke
  - POST /api/v1/system-identities/:name/restore   -> local.system.restore
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from lens_nexus.errors import NexusUpstreamError


class SystemIdentityArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    # Names are up to 128 characters, or an absolute script path of up to 4096 bytes.
    name: str = Field(min_length=1, max_length=4096)
    expected_gateway_url: str | None = Field(default=None, alias="expectedGatewayUrl")
    expected_source_generation: str | None = Field(default=None, alias="expectedSourceGeneration")


class SystemIdentityCommands:
    """Revoke and restore script system identities through the Gateway."""

    def __init__(
        self,
        get_nexus: Callable[[], Awaitable[Any]],
        *,
        get_source_client: Callable[..., Awaitable[Any]] | None = None,
    ) -> None:
        self._get_nexus = get_nexus
        self._get_source_client = get_source_client

    async def _transport(
        self,
        expected_gateway_url: str | None = None,
        expected_source_generation: str | None = None,
    ) -> Any:
        if self._get_source_client is not None and (
            expected_gateway_url is not None or expected_source_generation is not None
        ):
            client = await self._get_source_client(
                expected_gateway_url,
                expected_source_generation=expected_source_generation,
            )
        else:
            client = await self._get_nexus()
        return await client._transport()

    @staticmethod
    def _path(name: str, action: str = "") -> str:
        return f"/api/v1/system-identities/{quote(name, safe='')}{'/' + action if action else ''}"

    async def _control(self, body: SystemIdentityArgs, action: str) -> dict[str, Any]:
        transport = await self._transport(
            body.expected_gateway_url,
            body.expected_source_generation,
        )
        raw = await transport.post(self._path(body.name, action), {})
        state = raw.get("state") if isinstance(raw, dict) else None
        if state not in ("active", "revoked"):
            raise NexusUpstreamError(f"Nexus did not confirm the {action}.", path=self._path(body.name, action))
        return {"name": body.name, "state": state}

    async def system_identity_revoke(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body, "revoke")

    async def system_identity_restore(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body, "restore")
