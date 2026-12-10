"""T-1108 Part B r3 H2: the owner-passkey revoke contract with the Gateway.

"Revoke everywhere" posts to the Gateway's POST /api/v1/devices/owner/revoke, which revokes every
owner passkey and replies with the set it revoked (Nexus gateway/src/server/devices/routes.ts,
``json({ ok: true, scope, ...revokeAllOwnerPasskeys() })``), not one device. Lens read that reply
as a single-device result and failed after the Gateway had already revoked, so the operator saw a
failure for a revocation that happened. The replies below are the Gateway's exact shapes.
"""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

GATEWAY = "http://127.0.0.1:8795"

# routes.ts: POST /api/v1/devices/owner/revoke -> { ok, scope, ...RevokeOwnerPasskeysResult }
GATEWAY_REVOKE_ALL_REPLY = {
    "ok": True,
    "scope": "everywhere",
    "revokedDeviceIds": ["dev_owner_1", "dev_owner_2"],
    "revokedCount": 2,
    "revokedSessions": 3,
    "policyRevision": 7,
}

# routes.ts: POST /api/v1/devices/:id/revoke -> { ok, scope, ...RevokeDeviceResult }
GATEWAY_REVOKE_ONE_REPLY = {
    "ok": True,
    "scope": "local",
    "deviceId": "dev_owner_1",
    "status": "revoked",
    "revokedSessions": 1,
    "policyRevision": 8,
    "grantRevision": 2,
    "synced": True,
}


def _backend(seen: list[tuple[str, str, dict | None]]):
    import json

    from lens_nexus import Nexus, NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append((request.method, request.url.path, body))
        if request.url.path == "/api/v1/devices/owner/revoke":
            return httpx.Response(200, json=GATEWAY_REVOKE_ALL_REPLY)
        if request.url.path == "/api/v1/devices/dev_owner_1/revoke":
            return httpx.Response(200, json=GATEWAY_REVOKE_ONE_REPLY)
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "x"}})

    client = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="admin_token", gateway=GATEWAY),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._link_client = AsyncMock(return_value=client)
    backend._source_client = AsyncMock(return_value=client)
    return backend


@pytest.mark.asyncio
async def test_revoke_everywhere_succeeds_on_the_gateways_reply():
    from lens_nexus_plugin import bridge_models as bm

    seen: list[tuple[str, str, dict | None]] = []
    backend = _backend(seen)
    result = await backend.owner_passkey_revoke(
        bm.NexusOwnerPasskeyRevokeArgs(expectedGatewayUrl=GATEWAY, scope="everywhere"),
        SimpleNamespace(emit=Mock()),
    )
    assert seen[-1] == ("POST", "/api/v1/devices/owner/revoke", {"scope": "everywhere"})
    wire = result.model_dump(by_alias=True)
    assert wire["ok"] is True
    assert wire["status"] == "revoked"
    assert wire["scope"] == "everywhere"
    assert wire["revokedDeviceIds"] == ["dev_owner_1", "dev_owner_2"]
    assert wire["revokedCount"] == 2
    assert wire["revokedSessions"] == 3
    assert wire["policyRevision"] == 7


@pytest.mark.asyncio
async def test_revoking_one_owner_passkey_answers_in_the_same_shape():
    from lens_nexus_plugin import bridge_models as bm

    seen: list[tuple[str, str, dict | None]] = []
    backend = _backend(seen)
    result = await backend.owner_passkey_revoke(
        bm.NexusOwnerPasskeyRevokeArgs(expectedGatewayUrl=GATEWAY, deviceId="dev_owner_1", scope="local"),
        SimpleNamespace(emit=Mock()),
    )
    assert seen[-1] == ("POST", "/api/v1/devices/dev_owner_1/revoke", {"scope": "local"})
    wire = result.model_dump(by_alias=True)
    assert wire["status"] == "revoked"
    assert wire["scope"] == "local"
    assert wire["revokedDeviceIds"] == ["dev_owner_1"]
    assert wire["revokedCount"] == 1
    assert wire["revokedSessions"] == 1
    assert wire["policyRevision"] == 8


def test_the_sdk_reads_the_gateways_revoke_all_reply():
    from lens_nexus.models.devices import OwnerPasskeyRevokeResult

    parsed = OwnerPasskeyRevokeResult.model_validate(GATEWAY_REVOKE_ALL_REPLY)
    assert parsed.revoked_count == 2
    assert parsed.revoked_device_ids == ["dev_owner_1", "dev_owner_2"]
