from __future__ import annotations

from ..models import Identity, Ok
from .base import Resource


class IdentityResource(Resource):
    async def whoami(self) -> Identity:
        transport = await self._transport()
        return Identity.model_validate(await transport.get("/api/v1/whoami"))

    async def register(self, name: str) -> Ok:
        transport = await self._transport()
        await transport.post("/api/v1/register", {"name": name})
        return Ok()
