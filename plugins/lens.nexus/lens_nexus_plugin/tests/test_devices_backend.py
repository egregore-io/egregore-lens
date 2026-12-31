"""Unit tests for owner devices & remote access SDK + backend bridge commands."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus import Nexus, NexusAuth
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import (
    NexusBackend,
    _validate_link_admin_request,
    register,
)
from lens_nexus_plugin.bridge_models import (
    NexusDeviceApproveEnrollmentArgs,
    NexusDeviceIssueEnrollmentArgs,
    NexusDeviceRefuseEnrollmentArgs,
    NexusDeviceRevokeArgs,
    NexusDevicesOverviewArgs,
    NexusDeviceUpdateGrantsArgs,
    NexusRemoteAccessGetArgs,
    NexusRemoteAccessUpdateArgs,
)


class _RecordingHost:
    def __init__(self) -> None:
        self.commands: dict[str, object] = {}

    def command(self, fn) -> None:
        self.commands[fn.__name__] = fn


def test_register_exposes_all_eight_device_and_remote_access_commands():
    host = _RecordingHost()
    register(host)
    expected = {
        "devices_overview",
        "device_issue_enrollment",
        "device_approve_enrollment",
        "device_refuse_enrollment",
        "device_update_grants",
        "device_revoke",
        "remote_access_get",
        "remote_access_update",
    }
    assert expected <= set(host.commands)


def test_link_admin_transport_allows_devices_and_remote_access_and_blocks_traversal():
    _validate_link_admin_request("GET", "/api/v1/devices")
    _validate_link_admin_request("POST", "/api/v1/devices/enrollments")
    _validate_link_admin_request("POST", "/api/v1/devices/enrollments/denr_1/approve")
    _validate_link_admin_request("PUT", "/api/v1/devices/dev_1/grants")
    _validate_link_admin_request("GET", "/api/v1/admin/settings/remote-access")
    _validate_link_admin_request("PUT", "/api/v1/admin/settings/remote-access")
    # Agent memory settings are admin:* on the Gateway, so they ride this admin transport too.
    _validate_link_admin_request("GET", "/api/v1/admin/settings/agent-memory")
    _validate_link_admin_request("PUT", "/api/v1/admin/settings/agent-memory")

    for bad_path in (
        "/api/v1/devices-evil",
        "/api/v1/devices/../messages",
        "/api/v1/devices/%2e%2e/messages",
        "/api/v1/admin/settings/remote-access/extra",
        "/api/v1/admin/settings/agent-memory/extra",
        "/api/v1/admin/settings/other",
        "/api/v1/admin/settings",
    ):
        with pytest.raises(PluginCommandError):
            _validate_link_admin_request("GET", bad_path)


@pytest.mark.asyncio
async def test_devices_backend_commands_cover_all_eight_endpoints_and_encoding():
    gateway = "http://127.0.0.1:8795"
    seen: list[tuple[str, str, dict | None]] = []

    sample_policy = {
        "enabled": True,
        "carrierMode": "proxy",
        "publicUrl": "https://nexus.example.ts.net",
        "relayUrl": None,
        "policyRevision": 4,
        "updatedAt": 1700000000000,
    }
    sample_device = {
        "deviceId": "dev/special id",
        "label": "Director's iPhone",
        "deviceKind": "phone",
        "authKind": "webauthn_es256",
        "publicKeySpkiB64": "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE",
        "publicKeyFingerprint": "sha256:abcd1234",
        "credentialId": "cred_1",
        "keyEpoch": 2,
        "status": "active",
        "scopes": ["read"],
        "createdAt": 1700000000000,
        "approvedAt": 1700000005000,
        "lastSeenAt": 1700000010000,
        "revokedAt": None,
        "revokedReason": None,
    }
    sample_enrollment = {
        "enrollmentId": "denr/special id",
        "confirmationCode": "K7M-492",
        "label": "Director's iPhone",
        "deviceKind": "phone",
        "authKind": "webauthn_es256",
        "publicKeyFingerprint": "sha256:abcd1234",
        "credentialId": "cred_1",
        "status": "claimed",
        "expiresAt": 1700000300000,
        "createdAt": 1700000000000,
        "claimedAt": 1700000002000,
        "resolvedAt": None,
        "approvedDeviceId": None,
    }

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        raw_path = request.url.raw_path.decode("ascii")
        seen.append((request.method, raw_path, body))

        if request.method == "GET" and raw_path == "/api/v1/devices":
            return httpx.Response(
                200,
                json={
                    "nodeId": "other-computer",
                    "keyEpoch": 2,
                    "signingFingerprint": "ED25519:9A4E",
                    "publicKeySpkiB64": "MCowBQYDK2VwAyEA",
                    "remoteAccess": sample_policy,
                    "devices": [sample_device],
                    "enrollments": [sample_enrollment],
                },
            )
        if request.method == "POST" and raw_path == "/api/v1/devices/enrollments":
            return httpx.Response(
                201,
                json={
                    "enrollmentId": "denr_1",
                    "pairingCode": "nx_pair_secret",
                    "confirmationCode": "K7M-492",
                    "expiresAt": 1700000300000,
                    "createdAt": 1700000000000,
                    "qrPayload": {
                        "version": 1,
                        "nodeId": "other-computer",
                        "keyEpoch": 2,
                        "signingFingerprint": "ED25519:9A4E",
                        "publicKeySpkiB64": "MCowBQYDK2VwAyEA",
                        "enrollmentId": "denr_1",
                        "pairingCode": "nx_pair_secret",
                        "expiresAt": 1700000300000,
                        "publicUrl": "https://nexus.example.ts.net",
                        "nodeSignature": "sig_b64",
                    },
                },
            )
        if (
            request.method == "POST"
            and raw_path == "/api/v1/devices/enrollments/denr%2Fspecial%20id/approve"
        ):
            return httpx.Response(
                200,
                json={"ok": True, "device": sample_device, "grants": ["read"]},
            )
        if (
            request.method == "POST"
            and raw_path == "/api/v1/devices/enrollments/denr%2Fspecial%20id/refuse"
        ):
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "enrollmentId": "denr/special id",
                    "status": "refused",
                },
            )
        if (
            request.method == "PUT"
            and raw_path == "/api/v1/devices/dev%2Fspecial%20id/grants"
        ):
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "deviceId": "dev/special id",
                    "scopes": body["scopes"],
                },
            )
        if (
            request.method == "POST"
            and raw_path == "/api/v1/devices/dev%2Fspecial%20id/revoke"
        ):
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "deviceId": "dev/special id",
                    "status": "revoked",
                    "revokedSessions": 2,
                    "policyRevision": 5,
                },
            )
        if (
            request.method == "GET"
            and raw_path == "/api/v1/admin/settings/remote-access"
        ):
            return httpx.Response(
                200,
                json={
                    **sample_policy,
                    "nodeId": "other-computer",
                    "keyEpoch": 2,
                    "signingFingerprint": "ED25519:9A4E",
                },
            )
        if (
            request.method == "PUT"
            and raw_path == "/api/v1/admin/settings/remote-access"
        ):
            return httpx.Response(
                200,
                json={
                    "enabled": body["enabled"],
                    "carrierMode": body.get("carrierMode", "proxy"),
                    "publicUrl": body.get("publicUrl"),
                    "relayUrl": body.get("relayUrl"),
                    "policyRevision": 5,
                    "updatedAt": 1700000020000,
                    "nodeId": "other-computer",
                    "keyEpoch": 2,
                    "signingFingerprint": "ED25519:9A4E",
                },
            )
        return httpx.Response(
            404, json={"error": {"code": "not_found", "message": raw_path}}
        )

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    overview = await backend.devices_overview(
        NexusDevicesOverviewArgs(expectedGatewayUrl=gateway), handle
    )
    assert overview.node_id == "other-computer"
    assert overview.remote_access.carrier_mode == "proxy"
    assert overview.devices[0].device_id == "dev/special id"
    assert overview.enrollments[0].confirmation_code == "K7M-492"

    issued = await backend.device_issue_enrollment(
        NexusDeviceIssueEnrollmentArgs(expectedGatewayUrl=gateway, ttlMs=300000),
        handle,
    )
    assert issued.enrollment_id == "denr_1"
    assert issued.qr_payload.pairing_code == "nx_pair_secret"
    assert issued.confirmation_code == "K7M-492"
    assert "confirmationCode" not in issued.model_dump(by_alias=True)["qrPayload"]

    approved = await backend.device_approve_enrollment(
        NexusDeviceApproveEnrollmentArgs(
            expectedGatewayUrl=gateway,
            enrollmentId="denr/special id",
            confirmationCode="K7M-492",
        ),
        handle,
    )
    assert approved.ok is True
    assert approved.grants == ["read"]

    refused = await backend.device_refuse_enrollment(
        NexusDeviceRefuseEnrollmentArgs(
            expectedGatewayUrl=gateway,
            enrollmentId="denr/special id",
            reason="wrong device",
        ),
        handle,
    )
    assert refused.status == "refused"

    grants = await backend.device_update_grants(
        NexusDeviceUpdateGrantsArgs(
            expectedGatewayUrl=gateway,
            deviceId="dev/special id",
            scopes=["read", "message"],
        ),
        handle,
    )
    assert grants.scopes == ["read", "message"]

    revoked = await backend.device_revoke(
        NexusDeviceRevokeArgs(
            expectedGatewayUrl=gateway,
            deviceId="dev/special id",
            reason="lost phone",
        ),
        handle,
    )
    assert revoked.status == "revoked"
    assert revoked.revoked_sessions == 2
    assert revoked.policy_revision == 5

    ra_get = await backend.remote_access_get(
        NexusRemoteAccessGetArgs(expectedGatewayUrl=gateway), handle
    )
    assert ra_get.node_id == "other-computer"
    assert ra_get.enabled is True

    # Toggling enabled=False without publicUrl/relayUrl must NOT send null fields that would clear URLs.
    ra_off = await backend.remote_access_update(
        NexusRemoteAccessUpdateArgs(expectedGatewayUrl=gateway, enabled=False),
        handle,
    )
    assert ra_off.enabled is False

    # Explicitly passing publicUrl=None and relayUrl="wss://relay.example" MUST forward both keys.
    ra_clear = await backend.remote_access_update(
        NexusRemoteAccessUpdateArgs.model_validate(
            {
                "expectedGatewayUrl": gateway,
                "enabled": True,
                "carrierMode": "relay",
                "publicUrl": None,
                "relayUrl": "wss://relay.example",
            }
        ),
        handle,
    )
    assert ra_clear.carrier_mode == "relay"
    assert ra_clear.public_url is None
    assert ra_clear.relay_url == "wss://relay.example"

    assert seen == [
        ("GET", "/api/v1/devices", None),
        ("POST", "/api/v1/devices/enrollments", {"ttlMs": 300000}),
        (
            "POST",
            "/api/v1/devices/enrollments/denr%2Fspecial%20id/approve",
            {"confirmationCode": "K7M-492"},
        ),
        (
            "POST",
            "/api/v1/devices/enrollments/denr%2Fspecial%20id/refuse",
            {"reason": "wrong device"},
        ),
        (
            "PUT",
            "/api/v1/devices/dev%2Fspecial%20id/grants",
            {"scopes": ["read", "message"]},
        ),
        (
            "POST",
            "/api/v1/devices/dev%2Fspecial%20id/revoke",
            {"reason": "lost phone"},
        ),
        ("GET", "/api/v1/admin/settings/remote-access", None),
        ("PUT", "/api/v1/admin/settings/remote-access", {"enabled": False}),
        (
            "PUT",
            "/api/v1/admin/settings/remote-access",
            {
                "enabled": True,
                "carrierMode": "relay",
                "publicUrl": None,
                "relayUrl": "wss://relay.example",
            },
        ),
    ]


@pytest.mark.asyncio
async def test_devices_backend_propagates_http_errors_via_raise_link_error():
    gateway = "http://127.0.0.1:8795"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/devices":
            return httpx.Response(
                403,
                json={
                    "error": {
                        "code": "forbidden",
                        "message": "owner device management requires a local human admin",
                    }
                },
            )
        if request.url.path.endswith("/approve"):
            return httpx.Response(
                409,
                json={
                    "error": {
                        "code": "enrollment_not_claimed",
                        "message": "enrollment cannot be approved in status issued",
                    }
                },
            )
        return httpx.Response(
            404,
            json={"error": {"code": "device_not_found", "message": "device not found"}},
        )

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    with pytest.raises(PluginCommandError) as exc_forbidden:
        await backend.devices_overview(
            NexusDevicesOverviewArgs(expectedGatewayUrl=gateway), handle
        )
    assert exc_forbidden.value.kind == "auth"
    assert "forbidden" in str(exc_forbidden.value)

    with pytest.raises(PluginCommandError) as exc_conflict:
        await backend.device_approve_enrollment(
            NexusDeviceApproveEnrollmentArgs(
                expectedGatewayUrl=gateway,
                enrollmentId="denr_1",
                confirmationCode="K7M-492",
            ),
            handle,
        )
    assert exc_conflict.value.kind == "user"
    assert "enrollment_not_claimed" in str(exc_conflict.value)

    with pytest.raises(PluginCommandError) as exc_missing:
        await backend.device_revoke(
            NexusDeviceRevokeArgs(expectedGatewayUrl=gateway, deviceId="dev_missing"),
            handle,
        )
    assert exc_missing.value.kind == "not_found"
    assert "device_not_found" in str(exc_missing.value)


@pytest.mark.asyncio
async def test_remote_access_reachability_fields_pass_through_overview_and_settings():
    """defaultRelayUrl, effectivePublicUrl and tunnelStatus survive the typed bridge."""
    gateway = "http://127.0.0.1:8795"
    reach = {
        "defaultRelayUrl": "https://node.egregorelabs.io",
        "effectivePublicUrl": "https://node.egregorelabs.io",
        "tunnelStatus": {
            "state": "error",
            "publicUrl": None,
            "relayUrl": "https://node.egregorelabs.io",
            "lastError": "getaddrinfo ENOTFOUND node.egregorelabs.io",
            "connectedAt": None,
        },
    }
    policy = {
        "enabled": True,
        "carrierMode": "relay",
        "publicUrl": None,
        "relayUrl": "https://node.egregorelabs.io",
        "policyRevision": 3,
        "updatedAt": 1700000000000,
        **reach,
    }
    identity = {
        "nodeId": "7c45f2b5-aafc-52cd-a731-83d661ea3806",
        "keyEpoch": 1,
        "signingFingerprint": "d4b8",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/api/v1/devices":
            return httpx.Response(
                200,
                json={
                    **identity,
                    "publicKeySpkiB64": "MCow",
                    "remoteAccess": policy,
                    "devices": [],
                    "enrollments": [],
                },
            )
        if request.url.path == "/api/v1/admin/settings/remote-access":
            return httpx.Response(200, json={**policy, **identity})
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "x"}})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    overview = await backend.devices_overview(
        NexusDevicesOverviewArgs(expectedGatewayUrl=gateway), handle
    )
    wire = overview.model_dump(by_alias=True)["remoteAccess"]
    assert wire["defaultRelayUrl"] == "https://node.egregorelabs.io"
    assert wire["effectivePublicUrl"] == "https://node.egregorelabs.io"
    assert wire["tunnelStatus"] == reach["tunnelStatus"]

    for result in (
        await backend.remote_access_get(
            NexusRemoteAccessGetArgs(expectedGatewayUrl=gateway), handle
        ),
        await backend.remote_access_update(
            NexusRemoteAccessUpdateArgs(expectedGatewayUrl=gateway, enabled=True),
            handle,
        ),
    ):
        dumped = result.model_dump(by_alias=True)
        assert dumped["defaultRelayUrl"] == "https://node.egregorelabs.io"
        assert dumped["effectivePublicUrl"] == "https://node.egregorelabs.io"
        assert dumped["tunnelStatus"]["state"] == "error"
        assert dumped["tunnelStatus"]["lastError"] == "getaddrinfo ENOTFOUND node.egregorelabs.io"

    # Older Gateways without the fields still parse, with the fields absent (None).
    from lens_nexus.models.devices import RemoteAccessPolicy

    legacy = RemoteAccessPolicy.model_validate(
        {
            "enabled": False,
            "carrierMode": "none",
            "publicUrl": None,
            "relayUrl": None,
            "policyRevision": 0,
            "updatedAt": 0,
        }
    )
    assert legacy.default_relay_url is None
    assert legacy.effective_public_url is None
    assert legacy.tunnel_status is None


@pytest.mark.asyncio
async def test_pairing_capability_passes_through_the_typed_bridge():
    """remoteAccess.pairing (batch6 capability) must survive WireModel(extra=ignore)."""
    gateway = "http://127.0.0.1:8795"
    pairing = {"sharedPasskeyDomain": "node.egregorelabs.io", "relayBlind": True, "ready": False}
    policy = {
        "enabled": True,
        "carrierMode": "relay",
        "publicUrl": None,
        "relayUrl": "https://node.egregorelabs.io",
        "policyRevision": 3,
        "updatedAt": 1700000000000,
        "pairing": pairing,
    }
    identity = {"nodeId": "n1", "keyEpoch": 1, "signingFingerprint": "d4b8"}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/devices":
            return httpx.Response(
                200,
                json={**identity, "publicKeySpkiB64": "MCow", "remoteAccess": policy, "devices": [], "enrollments": []},
            )
        if request.url.path == "/api/v1/admin/settings/remote-access":
            return httpx.Response(200, json={**policy, **identity})
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "x"}})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    overview = await backend.devices_overview(NexusDevicesOverviewArgs(expectedGatewayUrl=gateway), handle)
    assert overview.model_dump(by_alias=True)["remoteAccess"]["pairing"] == pairing
    settings = await backend.remote_access_get(NexusRemoteAccessGetArgs(expectedGatewayUrl=gateway), handle)
    assert settings.model_dump(by_alias=True)["pairing"] == pairing

    from lens_nexus.models.devices import RemoteAccessPolicy

    legacy = RemoteAccessPolicy.model_validate(
        {"enabled": True, "carrierMode": "relay", "policyRevision": 0, "updatedAt": 0}
    )
    assert legacy.pairing is None

    from lens_nexus.models.devices import RemoteAccessPairing

    parsed = RemoteAccessPairing.model_validate(pairing)
    assert parsed.shared_passkey_domain == "node.egregorelabs.io"
    assert parsed.relay_blind is True
    assert parsed.ready is False


@pytest.mark.asyncio
async def test_desktop_owner_actions_use_one_signed_exchange_per_request(monkeypatch, tmp_path):
    import base64
    from lens_nexus_plugin import daemon_ipc as ipc
    from lens_nexus_plugin.bridge_models import NexusLinksListArgs

    origin = "http://127.0.0.1:8795"
    backend = NexusBackend(SimpleNamespace(
        storage=SimpleNamespace(get=lambda *_: None), storage_dir=tmp_path,
    ))
    monkeypatch.setattr(backend, "_resolve_gateway", AsyncMock(return_value=(origin, "discovery")))
    monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: {"url": origin, "pid": 1})
    monkeypatch.setattr(backend_module, "_pid_alive", lambda _: True)
    monkeypatch.setattr(backend_module.desktop_proof, "is_desktop_backend", lambda: True)
    monkeypatch.setattr(ipc, "_desktop_backend", lambda: True)
    monkeypatch.setattr(ipc, "read_daemon_ipc_endpoint", lambda _: ipc.DaemonIpcEndpoint("local", "test", "boot"))
    monkeypatch.setattr(ipc, "_ensure_live_command_key", AsyncMock(return_value=(None, {})))
    monkeypatch.setattr(ipc, "_sign_target", lambda key, att, action, target: {"action": action, "target": target})
    monkeypatch.setattr(backend_module, "open_httpx_client", lambda **_: pytest.fail("unexpected HTTP fallback"))
    frames = []
    writer = SimpleNamespace(write=lambda frame: frames.append(json.loads(frame[4:])),
                             drain=AsyncMock(), close=Mock(), wait_closed=AsyncMock())
    monkeypatch.setattr(ipc.asyncio, "open_unix_connection", AsyncMock(return_value=(None, writer)))
    policy = {"enabled": False, "carrierMode": "proxy", "policyRevision": 1, "updatedAt": 10}
    identity = {"nodeId": "local", "keyEpoch": 1, "signingFingerprint": "sample"}
    replies = iter([
        (200, {**identity, "publicKeySpkiB64": "MCowBQYDK2VwAyEA", "remoteAccess": policy, "devices": [], "enrollments": []}),
        (200, {"links": []}), (200, {**identity, **policy}), (403, {"error": "refused"}),
    ])

    async def reply(_reader):
        frame = frames[-1]
        response = {"version": 1, "requestId": frame["requestId"]}
        if len(frames) == 5:
            return {**response, "error": {"code": -32015}}
        status, data = next(replies)
        return {**response, "result": {"status": status, "bodyBase64": base64.b64encode(json.dumps(data).encode()).decode()}}

    monkeypatch.setattr(ipc, "_read_ipc_frame", reply)
    handle = SimpleNamespace(emit=Mock())
    assert (await backend.devices_overview(NexusDevicesOverviewArgs(expectedGatewayUrl=origin), handle)).node_id == "local"
    assert (await backend.links_list(NexusLinksListArgs(expectedGatewayUrl=origin), handle)).links == []
    update = NexusRemoteAccessUpdateArgs(expectedGatewayUrl=origin, enabled=False)
    assert not (await backend.remote_access_update(update, handle)).enabled
    for kind in ("auth", "unavailable"):
        with pytest.raises(PluginCommandError) as exc:
            await backend.remote_access_update(update, handle)
        assert exc.value.kind == kind
    assert len(frames) == 5
    for frame, (method, path, body) in zip(frames, [
        ("GET", "/api/v1/devices", b""), ("GET", "/api/v1/links", b""),
        *[("PUT", "/api/v1/admin/settings/remote-access", b'{"enabled":false}')] * 3,
    ], strict=True):
        assert frame["call"] == {"mode": "query", "method": "local.gateway.ownerRequest", "params": {
            "method": method, "origin": origin, "pathAndQuery": path,
            "bodyBase64": base64.b64encode(body).decode(),
        }}
        assert frame["operatorProof"] == {"action": "daemon.ipc", "target": frame["call"]}
