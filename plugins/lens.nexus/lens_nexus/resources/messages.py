from __future__ import annotations

from typing import Any
from urllib.parse import quote

from ..errors import NexusProtocolError
from ..models import HistoryEntry, HistoryPage, Message, MessageSent, Ok, SearchPage
from .base import Resource


class MessagesResource(Resource):
    async def read(self, message_id: str, *, me: str | None = None) -> Message:
        """One message by id; ``me`` reads it in that member's scope (a DM
        to an agent is readable as that agent)."""
        transport = await self._transport()
        payload = await transport.get(
            f"/api/v1/messages/{quote(message_id, safe='')}",
            params={"me": me} if me else None,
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

    async def post(self, thread: str, body: str, *, metadata: dict[str, Any] | None = None) -> Ok:
        transport = await self._transport()
        await transport.post(
            "/api/v1/messages",
            {"to": {"verb": "post", "thread": thread}, "body": body,
             **({"metadata": metadata} if metadata is not None else {})},
        )
        return Ok()

    async def post_with_receipt(
        self, thread: str, body: str, *, client_message_id: str,
        idempotency_key: str, expected_thread_id: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> MessageSent:
        """One correlated channel post; its durable ID still comes from Nexus."""
        transport = await self._transport()
        payload: dict[str, Any] = {
            "to": {"verb": "post", "thread": thread}, "body": body, "clientMessageId": client_message_id,
            "idempotencyKey": idempotency_key,
        }
        if expected_thread_id is not None:
            payload["expectedThreadId"] = expected_thread_id
        if metadata is not None:
            payload["metadata"] = metadata
        answer = await transport.post("/api/v1/messages", payload)
        message_id = answer.get("messageId") if isinstance(answer, dict) else None
        if not isinstance(message_id, str) or not message_id.strip():
            raise NexusProtocolError("the Gateway acknowledged the post without a message id")
        return MessageSent.model_validate(answer)

    async def dm(self, name: str, body: str, *, metadata: dict[str, Any] | None = None) -> Ok:
        transport = await self._transport()
        await transport.post(
            "/api/v1/messages",
            {"to": {"verb": "dm", "name": name}, "body": body,
             **({"metadata": metadata} if metadata is not None else {})},
        )
        return Ok()

    async def dm_agent(
        self,
        agent_id: str,
        body: str,
        *,
        name: str | None = None,
        idempotency_key: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> MessageSent:
        """DM one member by its stable ``agentId`` (``name`` is display
        metadata only) and return the Gateway's message id. With an
        idempotency key, a retry returns the original message instead of a
        second bus write."""
        transport = await self._transport()
        to: dict[str, str] = {"verb": "dm", "agentId": agent_id}
        if name:
            to["name"] = name
        payload: dict[str, Any] = {"to": to, "body": body}
        if metadata is not None:
            payload["metadata"] = metadata
        if idempotency_key:
            payload["idempotencyKey"] = idempotency_key
        answer = await transport.post("/api/v1/messages", payload)
        message_id = answer.get("messageId") if isinstance(answer, dict) else None
        if not isinstance(message_id, str) or not message_id.strip():
            raise NexusProtocolError("the Gateway acknowledged the DM without a message id")
        return MessageSent.model_validate(answer)

    async def notify_agent(
        self, agent_id: str, body: str, *, source: str, idempotency_key: str,
    ) -> MessageSent:
        transport = await self._transport()
        result = await transport.post("/api/v1/notifications", {
            "target": {"kind": "agent", "agentId": agent_id}, "body": body,
            "source": source, "idempotencyKey": idempotency_key,
        })
        message_id = result.get("messageId") if isinstance(result, dict) else None
        if not isinstance(message_id, str) or not message_id.strip():
            raise NexusProtocolError("the Gateway acknowledged the notification without a message id")
        return MessageSent.model_validate(result)

    async def scope_history(
        self, me: str, *, limit: int | None = None, before: int | None = None,
    ) -> HistoryPage:
        """The newest messages in one member's scope (channels, and the DMs
        to and from that member), oldest first: GET /api/v1/history?me=."""
        transport = await self._transport()
        params: dict[str, Any] = {"me": me}
        if limit is not None:
            params["limit"] = limit
        if before is not None:
            params["before"] = before
        payload = await transport.get("/api/v1/history", params=params)
        rows = payload.get("entries", payload) if isinstance(payload, dict) else payload
        return HistoryPage(entries=[HistoryEntry.model_validate(row) for row in rows])

    async def dm_recency_peers(self, me: str) -> list[dict[str, Any]]:
        """One receipt-free read returning the full T-1829 peer recency records:
        ``{name, agentId, when, messageId, fromMe}`` ordered descending by
        ``(when, messageId)``. Tolerates older Gateways omitting optional fields."""
        transport = await self._transport()
        payload = await transport.get("/api/v1/dms/recency", params={"me": me})
        rows = payload.get("peers") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise NexusProtocolError("missing DM peer list")
        peers: list[dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("name"), str):
                raise NexusProtocolError("invalid DM peer")
            name, when = row["name"], row.get("when")
            if type(when) is not int or when <= 0:
                raise NexusProtocolError("invalid DM timestamp")
            agent_id = row.get("agentId")
            message_id = row.get("messageId")
            from_me = row.get("fromMe")
            peers.append({
                "name": name,
                "agentId": agent_id if isinstance(agent_id, str) and agent_id else None,
                "when": when,
                "messageId": message_id if isinstance(message_id, str) and message_id else None,
                "fromMe": from_me if isinstance(from_me, bool) else None,
            })
        return peers

    async def dm_recency(self, me: str) -> dict[str, int]:
        """One receipt-free read. Do not fall back to N history requests."""
        times: dict[str, int] = {}
        for row in await self.dm_recency_peers(me):
            name, when = row["name"], row["when"]
            times[name] = max(times.get(name, 0), when)
        return times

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
