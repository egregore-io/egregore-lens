from __future__ import annotations

from ..models import Member, MembersPage
from .base import Resource


class MembersResource(Resource):
    async def list(self) -> MembersPage:
        transport = await self._transport()
        payload = await transport.get("/api/v1/members")
        rows = payload.get("members", payload) if isinstance(payload, dict) else payload
        return MembersPage(members=[Member.model_validate(row) for row in rows])
