"""Gateway-wide ACP snapshot. Keep only a digest and routing evidence between reads."""
from __future__ import annotations

import hashlib
import json
import logging
import uuid
from dataclasses import dataclass
from typing import Any

import httpx

from lens.plugin import PluginCommandError
from lens_nexus.errors import NexusProtocolError
from lens_nexus.models.hook_requests import HookArgs, HookWire, parse_snapshot


class GlobalPermissionScope(HookArgs):
    gateway_url: str


class GlobalPermissions(HookWire):
    items: list[dict[str, Any]]


def permission_denied() -> PluginCommandError:
    # Plugin IPC propagates message and kind, not arbitrary exception fields.
    logging.getLogger(__name__).warning("permissions_forbidden: Gateway denied permissions (403)")
    error = PluginCommandError("permissions_forbidden: Gateway denied permissions (403)", kind="user")
    error.status_code = 403
    error.error_code = "permissions_forbidden"
    return error


async def read_permissions(client: httpx.AsyncClient) -> list[dict]:
    """Validate each lane through the same ACP schema as an individual watch."""
    try:
        async with client.stream("GET", "/api/v1/permissions", follow_redirects=False) as response:
            if response.status_code == 403:
                raise permission_denied()
            if response.status_code != 200:
                raise NexusProtocolError(f"Gateway refused permissions ({response.status_code})")
            raw = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=65536):
                if len(raw) + len(chunk) > 2**21:
                    raise ValueError
                raw.extend(chunk)
        value = json.loads(raw)
        rows = value["items"]
        # An empty list next to such a word is not the answer that nothing is waiting.
        if value.get("available") is False or value.get("unavailable") or value.get("error"):
            raise ValueError
        if value.get("ok") is not True or not isinstance(rows, list) or len(rows) > 512:
            raise ValueError
        items, seen = [], set()
        for row in rows:
            lane = {k: row[k] for k in ("agentId", "sessionId", "runtimeId")}
            item, = parse_snapshot({**lane, "items": [row]}, agent_id=lane["agentId"],
                                   session_id=lane["sessionId"])["items"]
            key = (item["sessionId"], item["requestId"])
            if key in seen:
                raise ValueError
            seen.add(key)
            items.append(item)
        return items
    except (httpx.HTTPError, ValueError, KeyError, TypeError, RecursionError):
        raise NexusProtocolError("Invalid Gateway permissions snapshot") from None


def fingerprint(item):
    return hashlib.sha256(json.dumps(item, sort_keys=True, allow_nan=False).encode()).digest()


@dataclass(frozen=True)
class GlobalWitness:
    digest: bytes
    agent: str
    session: str
    request: str
    offer: Any


class SnapshotWitnesses:
    """Access under HookWatchRegistry's lock. No sockets or per-agent watches."""

    def __init__(self):
        self.scope = None
        self.offers: dict[str, GlobalWitness] = {}
        self.issued = self.applied = 0

    def begin(self):
        self.issued += 1
        return self.issued

    def invalidate(self):
        self.scope = None
        self.offers.clear()
        self.applied = self.begin()

    def retire(self, token):
        witness = self.offers.pop(token, None)
        if witness:
            # A snapshot already in flight can still contain this offer.
            self.applied = self.begin()
        return witness

    def project(self, seq, scope, items, offer_type):
        if seq <= self.applied:
            raise ValueError("superseded Gateway permissions read")
        previous = {w.digest: token for token, w in self.offers.items()} if self.scope == scope else {}
        rows, offers = [], {}
        for item in items:
            digest = fingerprint(item)
            token = previous.get(digest) or "global." + uuid.uuid4().hex
            options = {o["optionId"]: o["kind"] for o in item["params"].get("options", ())}
            offer = offer_type(item["method"], options, None, item["runtimeId"], token, 0)
            offers[token] = GlobalWitness(digest, item["agentId"], item["sessionId"], item["requestId"], offer)
            rows.append({**item, "watchId": token, "streamIncarnation": token, "offerSeq": 0})
        self.scope, self.applied, self.offers = scope, seq, offers
        return GlobalPermissions(items=rows)

    def require(self, body, scope, fresh=None):
        witness = self.offers.get(body.watch_id)
        if (not witness or self.scope != scope or body.node is not None
                or (body.agent_id, body.session_id, body.request_id)
                != (witness.agent, witness.session, witness.request)):
            raise ValueError("global permission binding is no longer current")
        if fresh is not None and not any(fingerprint(row) == witness.digest for row in fresh):
            self.retire(body.watch_id)
            raise ValueError("global permission offer changed")
        return witness.offer
