from __future__ import annotations

from typing import Any
from urllib.parse import quote

from ..errors import NexusProtocolError
from ..models import HistoryEntry, HistoryPage, Message, Ok, SearchPage
from .base import Resource


class MessagesResource(Resource):
    async def read(self, message_id: str) -> Message:
        transport = await self._transport()
        payload = await transport.get(
            f"/api/v1/messages/{quote(message_id, safe='')}"
        )
        if not isinstance(payload, dict):
            raise NexusProtocolError(
                f"unexpected message payload for {message_id}"
            )
        return Message.model_validate({"id": message_id, **payload})

    async def search(self, query: str, *, limit: int | None = None) -> SearchPage:
        transport = await self._transport()
        params: dict[str, Any] = {"q": query}
        if limit is not None:
            params["limit"] = limit
        payload = await transport.get("/api/v1/search", params=params)
        rows = payload.get("hits", payload) if isinstance(payload, dict) else payload
        return SearchPage(hits=list(rows))

    async def post(self, thread: str, body: str) -> Ok:
        transport = await self._transport()
        await transport.post(
            "/api/v1/messages",
            {"to": {"verb": "post", "thread": thread}, "body": body},
        )
        return Ok()

    async def dm(self, name: str, body: str) -> Ok:
        transport = await self._transport()
        await transport.post(
            "/api/v1/messages",
            {"to": {"verb": "dm", "name": name}, "body": body},
        )
        return Ok()

    async def dm_history(
        self,
        name: str,
        *,
        me: str | None = None,
        limit: int | None = None,
    ) -> HistoryPage:
        transport = await self._transport()
        params: dict[str, Any] = {}
        if me:
            params["me"] = me
        if limit is not None:
            params["limit"] = limit
        payload = await transport.get(
            f"/api/v1/dms/{quote(name, safe='')}/history",
            params=params,
            anonymous=bool(me),
        )
        rows = payload.get("entries", payload) if isinstance(payload, dict) else payload
        return HistoryPage(
            entries=[HistoryEntry.model_validate(row) for row in rows]
        )
