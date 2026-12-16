"""Script system identities for Nexus > Jobs (T-1661).

Thin reads and the two controls over the Gateway routes that already proxy the
daemon's ``local.system.*`` queries (the same methods ``nexus admin scripts``
calls):
  - GET  /api/v1/system-identities                 -> local.system.list
  - GET  /api/v1/system-identities/:name           -> local.system.show
  - POST /api/v1/system-identities/:name/revoke    -> local.system.revoke
  - POST /api/v1/system-identities/:name/restore   -> local.system.restore

Reads that are refused or that a Gateway is too old to serve (403/404/405/501)
come back as ``{"available": False}`` so Jobs keeps its "Not available yet"
state. Revoke and restore raise, so the page can say they failed.
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from lens_nexus.errors import NexusUpstreamError

from .activity_commands import UNAVAILABLE_STATUSES


class SystemIdentityArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    # Names are up to 128 characters, or an absolute script path of up to 4096 bytes.
    name: str = Field(min_length=1, max_length=4096)


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _stamp(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _fingerprint(value: Any) -> dict[str, str] | None:
    if not isinstance(value, dict):
        return None
    path, sha = _text(value.get("path")), _text(value.get("sha256"))
    return {"path": path, "sha256": sha} if path and sha else None


def _activity(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    out: list[dict[str, Any]] = []
    for entry in value:
        if not isinstance(entry, dict) or not _text(entry.get("event")) or _stamp(entry.get("at")) is None:
            continue
        row: dict[str, Any] = {"event": entry["event"], "at": entry["at"]}
        previous = _fingerprint(entry.get("from"))
        if entry["event"] == "fingerprint_changed" and previous:
            row["from"] = previous
        out.append(row)
    return out


def _identity(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    name, state = _text(raw.get("name")), raw.get("state")
    if not name or state not in ("active", "revoked"):
        return None
    out: dict[str, Any] = {
        "agentId": _text(raw.get("agentId")),
        "name": name,
        "owner": _text(raw.get("owner")),
        "state": state,
        "fingerprint": _fingerprint(raw.get("fingerprint")),
        "lastSeenAt": _stamp(raw.get("lastSeenAt")),
        "createdAt": _stamp(raw.get("createdAt")),
    }
    if "activity" in raw:
        out["activity"] = _activity(raw.get("activity"))
    return out


class SystemIdentityCommands:
    """List, show, revoke and restore script system identities through the Gateway."""

    def __init__(self, get_nexus: Callable[[], Awaitable[Any]]) -> None:
        self._get_nexus = get_nexus

    async def _transport(self) -> Any:
        client = await self._get_nexus()
        return await client._transport()

    async def _read(self, path: str) -> Any:
        transport = await self._transport()
        try:
            return await transport.get(path)
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return None
            raise

    @staticmethod
    def _path(name: str, action: str = "") -> str:
        return f"/api/v1/system-identities/{quote(name, safe='')}{'/' + action if action else ''}"

    async def system_identities_list(self) -> dict[str, Any]:
        raw = await self._read("/api/v1/system-identities")
        if not isinstance(raw, list):
            return {"available": False}
        return {"available": True, "identities": [row for row in map(_identity, raw) if row]}

    async def system_identity_show(self, body: SystemIdentityArgs) -> dict[str, Any]:
        identity = _identity(await self._read(self._path(body.name)))
        return {"available": True, "identity": identity} if identity else {"available": False}

    async def _control(self, name: str, action: str) -> dict[str, Any]:
        transport = await self._transport()
        raw = await transport.post(self._path(name, action), {})
        state = raw.get("state") if isinstance(raw, dict) else None
        if state not in ("active", "revoked"):
            raise NexusUpstreamError(f"Nexus did not confirm the {action}.", path=self._path(name, action))
        return {"name": name, "state": state}

    async def system_identity_revoke(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body.name, "revoke")

    async def system_identity_restore(self, body: SystemIdentityArgs) -> dict[str, Any]:
        return await self._control(body.name, "restore")
