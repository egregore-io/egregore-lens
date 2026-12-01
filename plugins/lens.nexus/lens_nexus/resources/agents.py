from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote

from ..errors import NexusError, NexusProtocolError, NexusUpstreamError, parse_gateway_error
from ..models import Agent, AgentEnvelope, Ok, Runtime, RuntimesPage
from .base import Resource


AGENT_NOT_FOUND_MESSAGE = "That agent no longer exists"
_LIFECYCLE_SUCCESS = {"kill": "removed", "evict": "evicted", "delete": "deleted"}
_ROUTE_OR_METHOD_MISS_RE = re.compile(
    r"\bno\s+route\b|\broute\s+not\s+found\b|\bmethod\s+not\s+found\b|\bunknown\s+(?:route|endpoint)\b|-32601\b",
    re.IGNORECASE,
)
_AGENT_ABSENCE_RE = re.compile(
    r"\b(?:agent|session|identity|member)\b(?:\s+[^\s]+)?\s+"
    r"(?:not\s+found|absent|missing|unknown|no\s+longer\s+exists|does\s+not\s+exist)\b"
    r"|\bnot\s+found\s*:\s*(?:agent|session|identity|member)\b"
    r"|\bno\s+such\s+(?:agent|session|identity|member)\b"
    r"|\bthat\s+agent\s+no\s+longer\s+exists\b",
    re.IGNORECASE,
)


def is_agent_not_found_error(
    body_text: str | None = None,
    *,
    error_code: str | None = None,
    error_message: str | None = None,
) -> bool:
    """True only when a 404 body/detail positively identifies an absent agent/session."""
    detail = parse_gateway_error(body_text)
    code = (error_code or detail.code or "").strip().lower()
    message = (error_message or detail.message or "").strip()
    if code in ("method_not_found", "route_not_found"):
        return False
    if code in ("agent_not_found", "session_not_found"):
        return True
    if body_text:
        try:
            import json

            parsed = json.loads(body_text)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            if parsed.get("status") == "not_found":
                return True
    candidate_text = message or (body_text or "").strip()
    if not candidate_text:
        return False
    if _ROUTE_OR_METHOD_MISS_RE.search(candidate_text):
        return False
    return bool(_AGENT_ABSENCE_RE.search(candidate_text))


def require_lifecycle_result(payload: object, action: str) -> None:
    status = payload.get("status") if isinstance(payload, dict) else None
    if status == "not_found":
        raise NexusError(AGENT_NOT_FOUND_MESSAGE, kind="user")
    if status != _LIFECYCLE_SUCCESS[action]:
        raise NexusProtocolError("Nexus Gateway returned an invalid agent lifecycle result")


class AgentsResource(Resource):
    async def list(self) -> list[Agent]:
        transport = await self._transport()
        payload = await transport.get("/api/v1/agents")
        rows = payload.get("agents", payload) if isinstance(payload, dict) else payload
        return [Agent.model_validate(row) for row in rows]

    async def show(self, agent_id: str) -> AgentEnvelope:
        transport = await self._transport()
        payload = await transport.get(
            f"/api/v1/agents/{quote(agent_id, safe='')}"
        )
        try:
            return AgentEnvelope.model_validate(payload)
        except Exception as error:
            raise NexusProtocolError(
                "Nexus Gateway returned an invalid agent envelope"
            ) from error

    async def runtimes(self, agent: str | None = None) -> RuntimesPage:
        transport = await self._transport()
        params = {"name": agent} if agent else None
        payload = await transport.get("/api/v1/runtimes", params=params)
        rows = payload.get("runtimes", payload) if isinstance(payload, dict) else payload
        return RuntimesPage(
            runtimes=[Runtime.model_validate(row) for row in rows]
        )

    async def metadata(self, agent_id: str) -> dict[str, Any]:
        transport = await self._transport()
        payload = await transport.get(
            f"/api/v1/agents/{quote(agent_id, safe='')}/metadata"
        )
        metadata = payload.get("metadata", {}) if isinstance(payload, dict) else {}
        return metadata if isinstance(metadata, dict) else {}

    async def set_metadata(self, agent_id: str, metadata: dict[str, Any]) -> Ok:
        transport = await self._transport()
        await transport.patch(
            f"/api/v1/agents/{quote(agent_id, safe='')}/metadata",
            {"metadata": metadata},
        )
        return Ok()

    async def launch(self, request: dict[str, Any]) -> dict[str, Any]:
        transport = await self._transport()
        payload = await transport.post("/api/v1/agents", request)
        if not isinstance(payload, dict):
            raise NexusProtocolError(
                "Nexus Gateway returned an invalid agent launch response"
            )
        return payload

    async def kill(self, agent: str) -> Ok:
        return await self._lifecycle(agent, "kill")

    async def evict(self, agent: str) -> Ok:
        return await self._lifecycle(agent, "evict")

    async def delete(self, agent: str) -> Ok:
        return await self._lifecycle(agent, "delete")

    async def _lifecycle(self, agent: str, action: str) -> Ok:
        transport = await self._transport()
        try:
            payload = await transport.delete(
                f"/api/v1/agents/{quote(agent, safe='')}", params={action: "1"}
            )
        except NexusUpstreamError as error:
            if error.status_code == 404 and is_agent_not_found_error(
                str(error),
                error_code=error.error_code,
                error_message=error.error_message,
            ):
                raise NexusError(AGENT_NOT_FOUND_MESSAGE, kind="user") from None
            raise
        require_lifecycle_result(payload, action)
        return Ok()
