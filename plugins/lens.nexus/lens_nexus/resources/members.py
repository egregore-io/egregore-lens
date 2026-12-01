from __future__ import annotations

from ..errors import NexusProtocolError
from ..models import Member, MembersPage
from .base import Resource


class MembersResource(Resource):
    async def list(self) -> MembersPage:
        transport = await self._transport()
        # History and exact-session lookup must retain durable offline members.
        payload = await transport.get("/api/v1/members", params={"includeOffline": "true"})
        if isinstance(payload, list):
            rows = payload
        elif isinstance(payload, dict) and isinstance(payload.get("members"), list):
            rows = payload["members"]
        else:
            raise NexusProtocolError("Nexus Gateway returned an invalid members roster")
        return MembersPage(members=[Member.model_validate(row) for row in rows])
