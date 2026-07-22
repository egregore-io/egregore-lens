from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ..client import Nexus
    from ..transport.http import HttpTransport


class Resource:
    def __init__(self, client: "Nexus") -> None:
        self._client = client

    async def _transport(self) -> "HttpTransport":
        return await self._client._transport()
