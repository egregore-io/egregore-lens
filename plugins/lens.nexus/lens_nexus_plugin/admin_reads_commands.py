"""Admin reads for the memory, secrets and proxy pages (T-1526, T-1530, T-1529).

Routes through the authenticated Nexus Gateway HTTP API:
  - GET /api/v1/admin/memory?windowHours=24&agentId=
  - GET /api/v1/admin/secrets
  - GET /api/v1/admin/proxy/activity?windowHours=24&bucket=30m&agentId=
  - GET /api/v1/admin/proxy/policy

Both need admin authority; a paired device gets 403. A refusal, a Gateway
too old to have the route (404/405/501), or a reply in any other shape comes
back as ``{"available": False}`` so Lens keeps its "not available yet" state
and never draws invented readings. Secret values never cross this seam: the
Gateway lists references only, and only references are passed on.
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field

from lens_nexus.errors import NexusUpstreamError

from .activity_commands import UNAVAILABLE_STATUSES

class AdminMemoryArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    window_hours: int = Field(default=24, ge=1, le=24, alias="windowHours")
    agent_id: str | None = Field(default=None, max_length=128, alias="agentId")


class ProxyActivityArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    window_hours: int = Field(default=24, ge=1, le=24, alias="windowHours")
    bucket: Literal["5m", "30m", "1h"] = "30m"
    agent_id: str | None = Field(default=None, max_length=128, alias="agentId")


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _proxy_activity(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    total, errors = _count(data.get("requestsTotal")), _count(data.get("errorsTotal"))
    points_raw, routes_raw = data.get("points"), data.get("routes")
    if total is None or not isinstance(points_raw, list) or not isinstance(routes_raw, list):
        return None
    points = []
    for point in points_raw:
        if not isinstance(point, dict) or not _text(point.get("start")) or _count(point.get("count")) is None:
            return None
        points.append({"start": point["start"], "count": point["count"], "errors": _count(point.get("errors")) or 0})
    # The Gateway allows a route with no agent (T-1620): it keeps a null agentId and
    # the totals and points stay. A malformed route entry is dropped, never the totals.
    routes = []
    for route in routes_raw:
        if not isinstance(route, dict):
            continue
        agent_id = _text(route.get("agentId"))
        routes.append({
            "sessionId": _text(route.get("sessionId")),
            "agentId": agent_id,
            "agentName": (_text(route.get("agentName")) or agent_id) if agent_id else None,
            "harness": _text(route.get("harness")),
            "accountRef": _text(route.get("accountRef")),
            "active": route.get("active") is True,
            "witnessed": route.get("witnessed") is True,
            "startedAt": _text(route.get("startedAt")),
            "lastRequestAt": _text(route.get("lastRequestAt")),
            "requestCount": _count(route.get("requestCount")) or 0,
            "errorCount": _count(route.get("errorCount")) or 0,
        })
    status = _text(data.get("proxyStatus"))
    return {
        "available": True,
        "windowHours": _count(data.get("windowHours")),
        "bucket": _text(data.get("bucket")),
        "start": _text(data.get("start")),
        "end": _text(data.get("end")),
        "proxyStatus": status if status in ("active", "configured", "not_configured") else "not_configured",
        "requestsTotal": total,
        "errorsTotal": errors or 0,
        "points": points,
        "routes": routes,
    }


def _summary(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out = {"mode": _text(raw.get("mode")), "summary": _text(raw.get("summary"))}
    if "immutablePerSession" in raw:
        out["immutablePerSession"] = raw.get("immutablePerSession") is True
    return out


def _proxy_policy(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict) or not _text(data.get("mode")) or not isinstance(data.get("rules"), list):
        return None
    rules = []
    for rule in data["rules"]:
        if not isinstance(rule, dict) or not _text(rule.get("title")):
            return None
        rules.append({"id": _text(rule.get("id")) or rule["title"], "title": rule["title"].strip(),
                      "summary": _text(rule.get("summary")), "readOnly": rule.get("readOnly") is not False})
    redaction = data.get("secretRedaction") if isinstance(data.get("secretRedaction"), dict) else {}
    protocols = data.get("configuredProtocols")
    return {
        "available": True,
        "mode": data["mode"].strip(),
        "fallbackMode": _text(data.get("fallbackMode")),
        "proxyConfigured": data.get("proxyConfigured") is True,
        "configuredProtocols": [p for p in protocols if isinstance(p, str)] if isinstance(protocols, list) else [],
        "workspaceTools": _summary(data.get("workspaceTools")),
        "accountRouting": _summary(data.get("accountRouting")),
        "secretRedaction": {"enabled": redaction.get("enabled") is True,
                            "bodyFreeTelemetry": redaction.get("bodyFreeTelemetry") is True},
        "harnesses": [
            {"harness": h["harness"].strip(), "mode": _text(h.get("mode"))}
            for h in data.get("harnesses") or [] if isinstance(h, dict) and _text(h.get("harness"))
        ],
        "rules": rules,
    }


def _bytes(value: Any, *, nullable: bool = True) -> int | None | bool:
    """A byte count, None when allowed, or False for a bad value."""
    if value is None:
        return None if nullable else False
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return False
    return value


def _text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _memory(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    machine, agents, restarts = data.get("machine"), data.get("agents"), data.get("restarts")
    if not isinstance(machine, dict) or not isinstance(agents, list) or not isinstance(restarts, list):
        return None
    current = _bytes(machine.get("currentBytes"), nullable=False)
    peak = _bytes(machine.get("peakBytes"), nullable=False)
    limit = _bytes(machine.get("limitBytes"))
    history_raw = machine.get("history")
    if current is False or peak is False or limit is False or not isinstance(history_raw, list):
        return None
    history = []
    for point in history_raw:
        at = _text(point.get("at")) if isinstance(point, dict) else None
        size = _bytes(point.get("bytes"), nullable=False) if isinstance(point, dict) else False
        if not at or size is False:
            return None
        history.append({"at": at, "bytes": size})
    rows = []
    for agent in agents:
        if not isinstance(agent, dict) or not _text(agent.get("agentId")):
            return None
        values = [_bytes(agent.get(k)) for k in ("currentBytes", "peakBytes", "limitBytes")]
        if any(v is False for v in values):
            return None
        rows.append({
            "agentId": agent["agentId"].strip(),
            "name": _text(agent.get("name")) or agent["agentId"].strip(),
            "state": _text(agent.get("state")) or "stopped",
            "currentBytes": values[0],
            "peakBytes": values[1],
            "limitBytes": values[2],
        })
    log = []
    for entry in restarts:
        if not isinstance(entry, dict) or not _text(entry.get("agentId")) or not _text(entry.get("at")):
            return None
        log.append({
            "agentId": entry["agentId"].strip(),
            "at": entry["at"].strip(),
            "trigger": _text(entry.get("trigger")),
            "reason": _text(entry.get("reason")),
            "actor": _text(entry.get("actor")),
        })
    return {
        "available": True,
        "machine": {"currentBytes": current, "peakBytes": peak, "limitBytes": limit, "history": history},
        "agents": rows,
        "restarts": log,
    }


def _secrets(data: Any) -> dict[str, Any] | None:
    rows = data.get("secrets") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return None
    out = []
    for row in rows:
        if not isinstance(row, dict):
            return None
        ref = _text(row.get("ref"))
        if not ref or not ref.startswith("secret://"):
            return None
        used_by = [
            {"kind": _text(u.get("kind")) or "tool", "label": _text(u.get("label"))}
            for u in row.get("usedBy") or [] if isinstance(u, dict) and _text(u.get("label"))
        ]
        agents = [
            {"agentId": _text(a.get("agentId")), "name": _text(a.get("name")) or _text(a.get("agentId")),
             "project": _text(a.get("project"))}
            for a in row.get("agents") or [] if isinstance(a, dict) and _text(a.get("agentId"))
        ]
        out.append({
            "ref": ref,
            "label": _text(row.get("label")) or ref,
            "linked": row.get("linked") is True,
            "usedBy": used_by,
            "agents": agents,
        })
    return {"available": True, "secrets": out}


class AdminReadCommands:
    """Admin-only memory and secrets reads over the narrow control client."""

    def __init__(self, get_nexus: Callable[[], Awaitable[Any]]) -> None:
        self._get_nexus = get_nexus

    async def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        client = await self._get_nexus()
        transport = await client._transport()
        try:
            return await transport.get(path, params=params)
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return None
            raise

    async def admin_memory_usage(self, body: AdminMemoryArgs) -> dict[str, Any]:
        params: dict[str, Any] = {"windowHours": body.window_hours}
        if body.agent_id and body.agent_id.strip():
            params["agentId"] = body.agent_id.strip()
        return _memory(await self._get("/api/v1/admin/memory", params)) or {"available": False}

    async def admin_secrets_list(self) -> dict[str, Any]:
        return _secrets(await self._get("/api/v1/admin/secrets")) or {"available": False}

    async def admin_proxy_activity(self, body: ProxyActivityArgs) -> dict[str, Any]:
        params: dict[str, Any] = {"windowHours": body.window_hours, "bucket": body.bucket}
        if body.agent_id and body.agent_id.strip():
            params["agentId"] = body.agent_id.strip()
        return _proxy_activity(await self._get("/api/v1/admin/proxy/activity", params)) or {"available": False}

    async def admin_proxy_policy(self) -> dict[str, Any]:
        return _proxy_policy(await self._get("/api/v1/admin/proxy/policy")) or {"available": False}
