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
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    # Names are up to 128 characters, or an absolute script path of up to 4096 bytes.
    name: str = Field(min_length=1, max_length=4096)


class SystemIdentityCommands:
    """Revoke and restore script system identities through the Gateway."""

    def __init__(self, get_nexus: Callable[[], Awaitable[Any]]) -> None:
        self._get_nexus = get_nexus

    async def _transport(self) -> Any:
        client = await self._get_nexus()
        return await client._transport()

    @staticmethod
    def _path(name: str, action: str = "") -> str:
        return f"/api/v1/system-identities/{quote(name, safe='')}{'/' + action if action else ''}"

    async def _control(self, name: str, action: str) -> dict[str, Any]:
        transport = await self._transport()
        raw = await transport.post(self._path(name, action), {})
        state = raw.get("state") if isinstance(raw, dict) else None
        if state not in ("active", "revoked"):
            raise NexusUpstreamError(f"Nexus did not confirm the {action}.", path=self._path(name, action))
        return {"name": name, "state": state}

    async def system_identity_revoke(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body.name, "revoke")

    async def system_identity_restore(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body.name, "restore")
