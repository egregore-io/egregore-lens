from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote

from ..errors import NexusError, NexusProtocolError, NexusUpstreamError, parse_gateway_error
from ..models import (
    Agent,
    AgentEnvelope,
    Ok,
    Runtime,
    RuntimeLifecycleAction,
    RuntimeLifecycleReceipt,
    RuntimeLifecycleStatus,
    RuntimesPage,
)
from .base import Resource

_VALID_OPERATOR_LIFECYCLE_ACTIONS = frozenset({"restart", "stop", "resume"})


def _validate_exact_token(value: str, field: str) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 256
        or value != value.strip()
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise NexusError(f"Invalid {field}", kind="user")
    return value


def _normalize_optional_node(node: str | None) -> str | None:
    if node is None:
        return None
    if not isinstance(node, str):
        raise NexusError("Invalid node", kind="user")
    clean = _validate_exact_token(node.strip().lower(), "node")
    if len(clean) > 64:
        raise NexusError("Invalid node", kind="user")
    return clean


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

    async def runtimes(
        self, agent: str | None = None, *, include_stopped: bool = False
    ) -> RuntimesPage:
        """Running sessions; with `include_stopped`, the ended ones Nexus keeps too."""
        transport = await self._transport()
        params = {"name": agent} if agent else {}
        if include_stopped:
            params["includeStopped"] = "true"
        payload = await transport.get("/api/v1/runtimes", params=params or None)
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

    async def kill(self, agent: str, *, node: str | None = None) -> Ok:
        return await self._lifecycle(agent, "kill", node=node)

    async def evict(self, agent: str, *, node: str | None = None) -> Ok:
        return await self._lifecycle(agent, "evict", node=node)

    async def delete(self, agent: str, *, node: str | None = None) -> Ok:
        return await self._lifecycle(agent, "delete", node=node)

    async def submit_lifecycle(
        self,
        agent_id: str,
        session_id: str,
        action: RuntimeLifecycleAction,
        *,
        idempotency_key: str | None = None,
        node: str | None = None,
        launch_config: dict[str, Any] | None = None,
    ) -> RuntimeLifecycleReceipt:
        exact_agent_id = _validate_exact_token(agent_id, "agentId")
        exact_session_id = _validate_exact_token(session_id, "sessionId")
        clean_node = _normalize_optional_node(node)
        if action not in _VALID_OPERATOR_LIFECYCLE_ACTIONS:
            raise NexusError(f"Unsupported lifecycle action: {action}", kind="user")
        headers: dict[str, str] | None = None
        if idempotency_key is not None:
            exact_key = _validate_exact_token(idempotency_key, "Idempotency-Key")
            headers = {"Idempotency-Key": exact_key}
        request_body: dict[str, Any] = {
            "sessionId": exact_session_id,
            "action": action,
        }
        if clean_node is not None:
            request_body["node"] = clean_node
        # Only next-boot lifecycle actions (resume/restart) may carry launchConfig
        # (never stop or recover). If an older Nexus Gateway rejects launchConfig
        # with 400 Unrecognized key, fall back cleanly without launchConfig.
        sent_launch_config = action in ("resume", "restart") and launch_config is not None
        if sent_launch_config:
            request_body["launchConfig"] = launch_config
        transport = await self._transport()
        path = f"/api/v1/agents/{quote(exact_agent_id, safe='')}/lifecycle"
        try:
            payload = await transport.post(
                path,
                request_body,
                headers=headers,
                expected_status=202,
            )
        except NexusUpstreamError as error:
            detail = (error.error_message or str(error)).lower()
            if (
                sent_launch_config
                and error.status_code == 400
                and "unrecognized key" in detail
                and "launchconfig" in detail
            ):
                fallback_body = {
                    key: value
                    for key, value in request_body.items()
                    if key != "launchConfig"
                }
                payload = await transport.post(
                    path,
                    fallback_body,
                    headers=headers,
                    expected_status=202,
                )
            else:
                raise
        try:
            return RuntimeLifecycleReceipt.model_validate(payload)
        except Exception as error:
            raise NexusProtocolError(
                "Nexus Gateway returned an invalid lifecycle acceptance receipt"
            ) from error

    async def lifecycle_status(
        self,
        agent_id: str,
        command_id: str,
        session_id: str,
        *,
        expected_action: RuntimeLifecycleAction | None = None,
        node: str | None = None,
    ) -> RuntimeLifecycleStatus:
        exact_agent_id = _validate_exact_token(agent_id, "agentId")
        exact_command_id = _validate_exact_token(command_id, "commandId")
        exact_session_id = _validate_exact_token(session_id, "sessionId")
        clean_node = _normalize_optional_node(node)
        if (
            expected_action is not None
            and expected_action not in _VALID_OPERATOR_LIFECYCLE_ACTIONS
        ):
            raise NexusError(
                f"Unsupported lifecycle action: {expected_action}", kind="user"
            )
        transport = await self._transport()
        params: dict[str, str] = {"sessionId": exact_session_id}
        if clean_node is not None:
            params["node"] = clean_node
        payload = await transport.get(
            f"/api/v1/agents/{quote(exact_agent_id, safe='')}/lifecycle/{quote(exact_command_id, safe='')}",
            params=params,
        )
        try:
            parsed = RuntimeLifecycleStatus.model_validate(payload)
        except Exception as error:
            raise NexusProtocolError(
                "Nexus Gateway returned an invalid lifecycle status response"
            ) from error
        if (
            parsed.command_id != exact_command_id
            or parsed.agent_id != exact_agent_id
            or parsed.session_id != exact_session_id
            or (expected_action is not None and parsed.action != expected_action)
        ):
            raise NexusProtocolError(
                "Nexus Gateway lifecycle status target mismatch"
            )
        return parsed

    async def _lifecycle(
        self, agent: str, action: str, *, node: str | None = None
    ) -> Ok:
        clean_node = _normalize_optional_node(node)
        transport = await self._transport()
        params: dict[str, str] = {action: "1"}
        if clean_node is not None:
            params["node"] = clean_node
        try:
            payload = await transport.delete(
                f"/api/v1/agents/{quote(agent, safe='')}", params=params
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
