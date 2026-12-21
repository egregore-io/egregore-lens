from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote

from ..errors import NexusError, NexusUpstreamError
from .base import Resource

#: Dead-letter ids Lens may act on: a command-intent DLQ entry is ``dlq_<commandId>``.
DLQ_IN_FLIGHT_ID = re.compile(r"^dlq_[A-Za-z0-9_.:-]{1,240}$")


def _route_missing(error: NexusUpstreamError) -> bool:
    """A Gateway without the DLQ routes (Nexus before 8.3.73) answers its
    router's own ``no route`` 404 (or 405 when only the method differs). A 404
    for a DLQ entry that is gone carries the daemon's message instead."""
    message = (error.error_message or "").strip().lower()
    return (error.status_code == 404 and message.startswith("no route")) or (
        error.status_code == 405 and message.startswith("method ")
    )


#: The Gateway has no DLQ routes; callers keep their pre-DLQ behaviour.
UNSUPPORTED: dict[str, Any] = {"count": 0, "inFlightIds": [], "unsupported": True}


def _mutation(payload: Any) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    count = body.get("count")
    ids = body.get("inFlightIds")
    if not isinstance(count, int) or isinstance(count, bool) or count < 0 or not isinstance(ids, list):
        raise NexusError("Nexus returned an invalid dead-letter acknowledgement", kind="upstream")
    return {"count": count, "inFlightIds": [str(item) for item in ids if isinstance(item, str)]}


class DlqResource(Resource):
    """Gateway dead-letter queue: ``/api/v1/dlq`` (retry, discard)."""

    @staticmethod
    def _path(in_flight_id: str) -> str:
        if not isinstance(in_flight_id, str) or not DLQ_IN_FLIGHT_ID.fullmatch(in_flight_id):
            raise NexusError("invalid dead-letter id", kind="user")
        return f"/api/v1/dlq/{quote(in_flight_id, safe='')}"

    async def retry(self, in_flight_id: str) -> dict[str, Any]:
        path = self._path(in_flight_id)
        transport = await self._transport()
        try:
            payload = await transport.post(f"{path}/retry", {})
        except NexusUpstreamError as error:
            if _route_missing(error):
                return dict(UNSUPPORTED)
            raise
        return _mutation(payload)

    async def discard(self, in_flight_id: str) -> dict[str, Any]:
        path = self._path(in_flight_id)
        transport = await self._transport()
        try:
            payload = await transport.delete(path)
        except NexusUpstreamError as error:
            if _route_missing(error):
                return dict(UNSUPPORTED)
            raise
        return _mutation(payload)
