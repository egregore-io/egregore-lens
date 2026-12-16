"""Agent activity reads for the agents list, agent brief sparklines (T-1525)
and the finished delegated tasks on Agent activity (T-1523).

Routes through the authenticated Nexus Gateway HTTP API:
  - GET /api/v1/agents/:agentId/activity?buckets=42&bucket=1h
  - GET /api/v1/sessions/:sessionId/subagents?state=finished&limit=20

The activity route answers { agentId, bucket, end, points: [{ start, count }] },
oldest first. A refusal (403), an unknown agent or a Gateway too old to have
the route (404/405/501), or a reply in any other shape comes back as
``{"available": False}`` so Lens keeps its "not available yet" state and
never draws invented data.
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable, Literal
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from lens_nexus.errors import NexusUpstreamError

UNAVAILABLE_STATUSES = frozenset({403, 404, 405, 501})


class AgentActivityHistoryArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    agent_id: str = Field(min_length=1, max_length=128, alias="agentId")
    buckets: int = Field(default=42, ge=1, le=168)
    bucket: Literal["5m", "1h", "4h"] = "1h"


def _points(raw: Any) -> list[dict[str, Any]] | None:
    if not isinstance(raw, list):
        return None
    out: list[dict[str, Any]] = []
    for point in raw:
        if not isinstance(point, dict):
            return None
        start, count = point.get("start"), point.get("count")
        if not isinstance(start, str) or isinstance(count, bool) or not isinstance(count, int) or count < 0:
            return None
        out.append({"start": start, "count": count})
    return out


class SessionSubagentsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    session_id: str = Field(min_length=1, max_length=256, alias="sessionId")
    limit: int = Field(default=20, ge=1, le=200)


def _text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _finished_subagent(raw: Any, session_id: str) -> dict[str, Any] | None:
    """One finished task, or None when the row is not a finished task."""
    if not isinstance(raw, dict):
        return None
    task_id = _text(raw.get("id"))
    label = _text(raw.get("label")) or _text(raw.get("title"))
    finished_at = _text(raw.get("finishedAt"))
    status = _text(raw.get("status")) or _text(raw.get("state"))
    if not task_id or not label or not finished_at or status in (None, "running"):
        return None
    duration = raw.get("durationMs")
    return {
        "id": task_id,
        "parentSessionId": _text(raw.get("parentSessionId")) or session_id,
        "parentAgentId": _text(raw.get("parentAgentId")) or _text(raw.get("agentId")),
        "parentRuntimeId": _text(raw.get("parentRuntimeId")) or _text(raw.get("runtimeId")),
        "label": label,
        "role": _text(raw.get("role")) or _text(raw.get("kind")),
        "status": status,
        "startedAt": _text(raw.get("startedAt")),
        "finishedAt": finished_at,
        "durationMs": duration if isinstance(duration, int) and not isinstance(duration, bool) and duration >= 0 else None,
        "summary": _text(raw.get("summary")),
    }


class AgentActivityCommands:
    """Read-only activity history over the narrow control client."""

    def __init__(self, get_nexus: Callable[[], Awaitable[Any]]) -> None:
        self._get_nexus = get_nexus

    async def agent_activity_history(self, body: AgentActivityHistoryArgs) -> dict[str, Any]:
        client = await self._get_nexus()
        transport = await client._transport()
        path = f"/api/v1/agents/{quote(body.agent_id.strip(), safe='')}/activity"
        try:
            data = await transport.get(path, params={"buckets": body.buckets, "bucket": body.bucket})
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return {"available": False}
            raise
        points = _points(data.get("points")) if isinstance(data, dict) else None
        if points is None or not isinstance(data.get("end"), str):
            return {"available": False}
        return {
            "available": True,
            "agentId": data.get("agentId") if isinstance(data.get("agentId"), str) else body.agent_id,
            "bucket": data.get("bucket") if isinstance(data.get("bucket"), str) else body.bucket,
            "end": data["end"],
            "points": points,
        }

    async def session_subagents(self, body: SessionSubagentsArgs) -> dict[str, Any]:
        """Recently finished delegated tasks of one session (T-1523)."""
        client = await self._get_nexus()
        transport = await client._transport()
        session_id = body.session_id.strip()
        path = f"/api/v1/sessions/{quote(session_id, safe='')}/subagents"
        try:
            data = await transport.get(path, params={"state": "finished", "limit": body.limit})
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return {"available": False}
            raise
        rows = data.get("subagents") if isinstance(data, dict) else None
        if not isinstance(rows, list):
            return {"available": False}
        subagents = [row for row in (_finished_subagent(raw, session_id) for raw in rows) if row]
        return {"available": True, "sessionId": session_id, "subagents": subagents, "count": len(subagents)}
