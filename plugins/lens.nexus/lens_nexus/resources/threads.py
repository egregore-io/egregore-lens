from __future__ import annotations

from typing import Any
from urllib.parse import quote

from ..models import HistoryEntry, HistoryPage, Ok, Thread, ThreadsPage
from .base import Resource


class ThreadsResource(Resource):
    async def list(self) -> ThreadsPage:
        transport = await self._transport()
        payload = await transport.get("/api/v1/threads")
        rows = payload.get("threads", payload) if isinstance(payload, dict) else payload
        return ThreadsPage(threads=[Thread.model_validate(row) for row in rows])

    async def history(
        self,
        name: str,
        *,
        limit: int | None = None,
        after: str | None = None,
        before: str | None = None,
    ) -> HistoryPage:
        """``after`` / ``before``: the Gateway's opaque message cursor (rows
        strictly newer / older than that message)."""
        transport = await self._transport()
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if after is not None:
            params["after"] = after
        if before is not None:
            params["before"] = before
        payload = await transport.get(
            f"/api/v1/threads/{quote(name, safe='')}/history",
            params=params or None,
        )
        rows = payload.get("entries", payload) if isinstance(payload, dict) else payload
        return HistoryPage(
            entries=[HistoryEntry.model_validate(row) for row in rows]
        )

    async def create(self, name: str, *, members: list[str] | None = None) -> Ok:
        transport = await self._transport()
        payload: dict[str, Any] = {"name": name}
        if members:
            payload["members"] = members
        await transport.post("/api/v1/threads", payload)
        return Ok()

    async def rename(self, name: str, new_name: str) -> Ok:
        transport = await self._transport()
        await transport.patch(
            f"/api/v1/threads/{quote(name, safe='')}", {"name": new_name}
        )
        return Ok()

    async def delete(self, name: str, *, expected_thread_id: str | None = None) -> Ok:
        transport = await self._transport()
        params = {"expectedThreadId": expected_thread_id} if expected_thread_id else None
        await transport.delete(f"/api/v1/threads/{quote(name, safe='')}", params=params)
        return Ok()

    async def add_member(self, name: str, member: str) -> Ok:
        transport = await self._transport()
        await transport.post(
            f"/api/v1/threads/{quote(name, safe='')}/members",
            {"member": member},
        )
        return Ok()

    async def remove_member(self, name: str, member: str) -> Ok:
        transport = await self._transport()
        await transport.delete(
            f"/api/v1/threads/{quote(name, safe='')}/members/"
            f"{quote(member, safe='')}"
        )
        return Ok()

    async def metadata(self, name: str) -> dict[str, Any]:
        transport = await self._transport()
        payload = await transport.get(
            f"/api/v1/threads/{quote(name, safe='')}/metadata"
        )
        metadata = payload.get("metadata", {}) if isinstance(payload, dict) else {}
        return metadata if isinstance(metadata, dict) else {}

    async def set_metadata(self, name: str, metadata: dict[str, Any]) -> Ok:
        transport = await self._transport()
        await transport.patch(
            f"/api/v1/threads/{quote(name, safe='')}/metadata",
            {"metadata": metadata},
        )
        return Ok()
