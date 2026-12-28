"""Part B Wave 3 RED tests for Lens daemon-IPC operator auth and owner signup/relay bridge."""

from __future__ import annotations

import asyncio
from collections import deque
import json
from pathlib import Path
import struct
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest


def _encode_frame(payload: dict) -> bytes:
    raw = json.dumps(payload).encode("utf-8")
    return struct.pack(">I", len(raw)) + raw


async def _read_frame(reader: asyncio.StreamReader) -> dict:
    header = await reader.readexactly(4)
    (length,) = struct.unpack(">I", header)
    raw = await reader.readexactly(length)
    return json.loads(raw.decode("utf-8"))


@pytest.mark.asyncio
async def test_daemon_ipc_fetch_operator_token_protocol_cache_and_errors(monkeypatch, tmp_path):
    from lens_nexus_plugin import daemon_ipc

    daemon_ipc.invalidate_operator_token()
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    # Missing endpoint manifest fails cleanly.
    with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
        await daemon_ipc.fetch_operator_token()

    sock_path = tmp_path / "daemon-ipc.sock"
    boot_state = {"boot": "boot-1", "token": "nx_op_secret_1", "calls": 0, "deny": False}

    def write_manifest(boot_id: str) -> None:
        (tmp_path / "daemon-ipc-endpoint.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "path": str(sock_path),
                    "token": "ipc-boot-token",
                    "daemonBootId": boot_id,
                    "createdAt": 1700000000000,
                }
            )
        )

    async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            boot_state["calls"] += 1
            req = await _read_frame(reader)
            assert req["version"] == 1
            assert req["token"] == "ipc-boot-token"
            assert req["caller"]["sessionId"] == "local-operator"
            assert req["call"] == {"mode": "query", "method": "local.operator.token", "params": None}
            if boot_state["deny"]:
                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "error": {"code": "UNAUTHORIZED", "message": "denied"},
                }
            else:
                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "result": {
                        "token": boot_state["token"],
                        "daemonBootId": boot_state["boot"],
                        "name": "Overseer One",
                        "project": "default",
                    },
                }
            writer.write(_encode_frame(resp))
            await writer.drain()
        finally:
            writer.close()

    server = await asyncio.start_unix_server(handle_client, path=str(sock_path))
    try:
        write_manifest("boot-1")
        first = await daemon_ipc.fetch_operator_token()
        assert first.token == "nx_op_secret_1"
        assert first.daemon_boot_id == "boot-1"
        assert first.name == "Overseer One"
        assert first.project == "default"
        assert "nx_op_secret_1" not in repr(first)
        assert boot_state["calls"] == 1

        # Cached per daemonBootId.
        second = await daemon_ipc.fetch_operator_token()
        assert second == first
        assert boot_state["calls"] == 1

        # force_refresh hits socket again.
        boot_state["token"] = "nx_op_secret_1b"
        refreshed = await daemon_ipc.fetch_operator_token(force_refresh=True)
        assert refreshed.token == "nx_op_secret_1b"
        assert boot_state["calls"] == 2

        # daemonBootId change invalidates cache automatically.
        boot_state["boot"] = "boot-2"
        boot_state["token"] = "nx_op_secret_2"
        write_manifest("boot-2")
        rotated = await daemon_ipc.fetch_operator_token()
        assert rotated.token == "nx_op_secret_2"
        assert rotated.daemon_boot_id == "boot-2"
        assert boot_state["calls"] == 3

        # Daemon error surfaces cleanly without leaking secrets.
        boot_state["deny"] = True
        with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
            await daemon_ipc.fetch_operator_token(force_refresh=True)
    finally:
        server.close()
        await server.wait_closed()
        daemon_ipc.invalidate_operator_token()


@pytest.mark.asyncio
async def test_scoped_auth_uses_daemon_ipc_and_posts_auth_tokens_with_refresh_on_401(monkeypatch):
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.local_operator_auth import LINK_ADMIN_SCOPES, LinkAdminAuth, LocalOperatorAuth
    from lens_nexus_plugin.recording_auth import READ_SCOPES, LocalOperatorUnavailable, RecordingAuth, RecordingAuthScope

    gateway = "http://127.0.0.1:19999"
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": gateway, "pid": backend_module.os.getpid()},
    )
    tokens = iter(
        [
            daemon_ipc.DaemonOperatorToken(token="nx_op_stale", daemon_boot_id="b1", name="Overseer One", project="default"),
            daemon_ipc.DaemonOperatorToken(token="nx_op_fresh", daemon_boot_id="b2", name="Overseer One", project="default"),
        ]
    )
    fetch_calls: list[bool] = []

    async def fake_fetch(*, force_refresh: bool = False, **_kwargs):
        fetch_calls.append(force_refresh)
        return next(tokens)

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch)

    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert request.url.path == "/api/v1/auth/tokens"
        op_hdr = request.headers.get("x-nexus-operator-token")
        if op_hdr == "nx_op_stale":
            return httpx.Response(401, json={"error": "stale_operator_token"})
        assert op_hdr == "nx_op_fresh"
        scopes = json.loads(request.content)["scopes"]
        return httpx.Response(
            201,
            json={
                "tokenId": f"tid_{len(requests)}",
                "familyId": f"fam_{len(requests)}",
                "accessToken": f"acc_{scopes[-1]}",
                "refreshToken": f"ref_{scopes[-1]}",
                "expiresAt": 1_900_000,
                "refreshExpiresAt": 4_600_000,
                "scopes": scopes,
            },
        )

    def make_client():
        return httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)

    async def current():
        return True

    scope = RecordingAuthScope(gateway=gateway, source="storage", generation="g1")
    rec_auth = RecordingAuth(
        client_factory=make_client, now_ms=lambda: 1_000_000, monotonic=lambda: 100.0, mint_attempts=deque()
    )
    ctrl_auth = LocalOperatorAuth(
        client_factory=make_client, now_ms=lambda: 1_000_000, monotonic=lambda: 100.0, mint_attempts=deque()
    )
    link_auth = LinkAdminAuth(
        client_factory=make_client, now_ms=lambda: 1_000_000, monotonic=lambda: 100.0, mint_attempts=deque()
    )

    rec_cred = await rec_auth.acquire(scope, current)
    assert rec_cred.access_token == f"acc_{READ_SCOPES[-1]}"
    assert rec_cred.local_identity == ("Overseer One", "default")
    assert fetch_calls == [False, True]

    # Separate scope isolation for LocalOperatorAuth and LinkAdminAuth.
    monkeypatch.setattr(
        daemon_ipc,
        "fetch_operator_token",
        AsyncMock(
            return_value=daemon_ipc.DaemonOperatorToken(
                token="nx_op_fresh", daemon_boot_id="b2", name="Overseer One", project="default"
            )
        ),
    )
    ctrl_cred = await ctrl_auth.acquire(scope, current)
    link_cred = await link_auth.acquire(scope, current)
    assert ctrl_cred.access_token != rec_cred.access_token
    assert link_cred.access_token == f"acc_{LINK_ADMIN_SCOPES[-1]}"
    assert all(r.url.path != "/api/v1/auth/operator-token" for r in requests)

    # Daemon IPC unavailable surfaces cleanly as LocalOperatorUnavailable.
    monkeypatch.setattr(
        daemon_ipc,
        "fetch_operator_token",
        AsyncMock(side_effect=daemon_ipc.DaemonIpcUnavailable("no daemon")),
    )
    fresh_rec = RecordingAuth(
        client_factory=make_client, now_ms=lambda: 1_000_000, monotonic=lambda: 100.0, mint_attempts=deque()
    )
    with pytest.raises(LocalOperatorUnavailable):
        await fresh_rec.acquire(scope, current)


def test_zero_operator_token_endpoint_references_in_lens_production_code():
    plugin_root = Path(__file__).resolve().parents[1]
    offenders: list[str] = []
    for path in sorted(plugin_root.rglob("*.py")):
        if "tests" in path.parts:
            continue
        text = path.read_text(encoding="utf-8")
        if "/api/v1/auth/operator-token" in text:
            offenders.append(str(path))
    assert offenders == []


@pytest.mark.asyncio
async def test_owner_auth_signup_revoke_and_relay_consent_bridge_commands():
    from lens_nexus import Nexus, NexusAuth
    from lens_nexus_plugin.backend import NexusBackend, register
    from lens_nexus_plugin import bridge_models as bm

    class _Host:
        def __init__(self) -> None:
            self.commands: dict[str, object] = {}

        def command(self, fn) -> None:
            self.commands[fn.__name__] = fn

    host = _Host()
    register(host)
    for required in (
        "owner_auth_state",
        "owner_signup_challenge",
        "owner_signup_register",
        "owner_passkey_revoke",
    ):
        assert required in host.commands

    gateway = "http://127.0.0.1:8795"
    seen: list[tuple[str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append((request.method, request.url.path, body))
        if request.url.path == "/api/v1/device-auth/info":
            return httpx.Response(
                200,
                json={
                    "nodeId": "node-1",
                    "keyEpoch": 2,
                    "remoteAccessEnabled": False,
                    "webAuthnRpId": None,
                    "ownerEnrolled": False,
                    "ownerName": None,
                },
            )
        if request.url.path == "/api/login":
            return httpx.Response(
                200,
                json={
                    "name": "Overseer One",
                    "project": "default",
                    "ownerEnrolled": False,
                    "ownerName": "Overseer One",
                    "directLoopback": True,
                    "principalType": "human",
                },
            )
        if request.url.path == "/api/v1/devices/owner/challenge":
            return httpx.Response(
                201,
                json={
                    "challengeId": "och_1",
                    "challengeB64": "Y2hhbGxlbmdl",
                    "rpId": "localhost",
                    "nodeId": "node-1",
                    "keyEpoch": 2,
                },
            )
        if request.url.path == "/api/v1/devices/owner/register":
            return httpx.Response(
                201,
                json={
                    "ok": True,
                    "ownerEnrolled": True,
                    "ownerName": "Overseer One",
                    "device": {
                        "deviceId": "dev_owner_1",
                        "label": "Security key",
                        "deviceKind": "browser",
                        "authKind": "webauthn_es256",
                        "publicKeySpkiB64": "MFkw",
                        "publicKeyFingerprint": "fp_owner",
                        "credentialId": "cred_owner",
                        "keyEpoch": 2,
                        "role": "owner",
                        "ownerName": "Overseer One",
                        "status": "active",
                        "scopes": ["read", "message", "operate"],
                        "createdAt": 1000,
                        "approvedAt": 1000,
                    },
                },
            )
        if request.url.path == "/api/v1/devices/owner/revoke":
            return httpx.Response(
                200,
                # The Gateway's real reply (routes.ts owner/revoke), not a single device.
                json={
                    "ok": True,
                    "scope": "everywhere",
                    "revokedDeviceIds": ["dev_owner_1"],
                    "revokedCount": 1,
                    "revokedSessions": 2,
                    "policyRevision": 6,
                },
            )
        if request.url.path == "/api/v1/devices/dev_owner_1/revoke":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "deviceId": "dev_owner_1",
                    "status": "revoked",
                    "revokedSessions": 1,
                    "policyRevision": 6,
                },
            )
        if request.url.path == "/api/v1/devices/enrollments/denr_1/approve":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "device": {
                        "deviceId": "dev_phone_owner",
                        "label": "iPhone 15",
                        "deviceKind": "phone",
                        "authKind": "webauthn_es256",
                        "publicKeySpkiB64": "MFkw",
                        "publicKeyFingerprint": "fp_phone",
                        "credentialId": "cred_phone",
                        "keyEpoch": 2,
                        "role": "owner",
                        "ownerName": "Overseer One",
                        "status": "active",
                        "scopes": ["read", "message", "operate"],
                        "createdAt": 1000,
                        "approvedAt": 1000,
                    },
                    "grants": ["read", "message", "operate"],
                },
            )
        if request.url.path == "/api/v1/admin/settings/remote-access":
            return httpx.Response(
                200,
                json={
                    "nodeId": "node-1",
                    "keyEpoch": 2,
                    "signingFingerprint": "fp",
                    "enabled": True,
                    "carrierMode": "relay",
                    "publicUrl": None,
                    "relayUrl": "https://node.egregorelabs.io",
                    "policyRevision": 7,
                    "updatedAt": 2000,
                    "relayConsentAt": 2000,
                    "relayConsentHost": "node.egregorelabs.io",
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "x"}})

    client = Nexus(
        gateway=gateway,
        auth=NexusAuth(bearer="admin_token", gateway=gateway),
        client_transport=httpx.MockTransport(handler),
    )
    backend = NexusBackend.__new__(NexusBackend)
    backend._link_client = AsyncMock(return_value=client)
    backend._source_client = AsyncMock(return_value=client)
    handle = SimpleNamespace(emit=Mock())

    auth_state = await backend.owner_auth_state(bm.NexusOwnerAuthStateArgs(expectedGatewayUrl=gateway), handle)
    assert auth_state.owner_enrolled is False
    assert auth_state.owner_name == "Overseer One"
    assert auth_state.direct_loopback is True

    ch = await backend.owner_signup_challenge(
        bm.NexusOwnerSignupChallengeArgs(expectedGatewayUrl=gateway, ownerName="Overseer One"), handle
    )
    assert ch.challenge_id == "och_1"

    reg = await backend.owner_signup_register(
        bm.NexusOwnerSignupRegisterArgs(
            expectedGatewayUrl=gateway,
            challengeId="och_1",
            ownerName="Overseer One",
            label="Security key",
            deviceKind="browser",
            authKind="webauthn_es256",
            publicKeySpkiB64="MFkw",
            credentialId="cred_owner",
            proofAssertion={
                "authenticatorDataB64": "AQID",
                "clientDataJSONB64": "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
                "signatureB64": "c2ln",
                "type": "webauthn.get",
            },
        ),
        handle,
    )
    assert reg.ok is True
    assert reg.device.role == "owner"
    reg_method, reg_path, reg_body = seen[-1]
    assert (reg_method, reg_path) == ("POST", "/api/v1/devices/owner/register")
    assert reg_body == {
        "challengeId": "och_1",
        "ownerName": "Overseer One",
        "label": "Security key",
        "deviceKind": "browser",
        "authKind": "webauthn_es256",
        "publicKeySpkiB64": "MFkw",
        "credentialId": "cred_owner",
        "proofAssertion": {
            "authenticatorDataB64": "AQID",
            "clientDataJSONB64": "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
            "signatureB64": "c2ln",
            "type": "webauthn.get",
        },
    }

    revoked_local = await backend.owner_passkey_revoke(
        bm.NexusOwnerPasskeyRevokeArgs(
            expectedGatewayUrl=gateway,
            deviceId="dev_owner_1",
            scope="local",
        ),
        handle,
    )
    assert revoked_local.status == "revoked"
    assert seen[-1] == ("POST", "/api/v1/devices/dev_owner_1/revoke", {"scope": "local"})

    revoked_all = await backend.owner_passkey_revoke(
        bm.NexusOwnerPasskeyRevokeArgs(
            expectedGatewayUrl=gateway,
            scope="everywhere",
        ),
        handle,
    )
    assert revoked_all.status == "revoked"
    assert seen[-1] == ("POST", "/api/v1/devices/owner/revoke", {"scope": "everywhere"})

    revoked = await backend.owner_passkey_revoke(
        bm.NexusOwnerPasskeyRevokeArgs(expectedGatewayUrl=gateway, deviceId="dev_owner_1"), handle
    )
    assert revoked.status == "revoked"
    assert seen[-1] == ("POST", "/api/v1/devices/dev_owner_1/revoke", {"scope": "everywhere"})

    await backend.device_approve_enrollment(
        bm.NexusDeviceApproveEnrollmentArgs(
            expectedGatewayUrl=gateway,
            enrollmentId="denr_1",
            confirmationCode="482 913",
            role="owner",
            ownerName="Overseer One",
        ),
        handle,
    )
    assert seen[-1] == (
        "POST",
        "/api/v1/devices/enrollments/denr_1/approve",
        {"confirmationCode": "482 913", "role": "owner", "ownerName": "Overseer One"},
    )

    ra = await backend.remote_access_update(
        bm.NexusRemoteAccessUpdateArgs(
            expectedGatewayUrl=gateway,
            enabled=True,
            carrierMode="relay",
            relayUrl="https://node.egregorelabs.io",
            relayConsentAccepted=True,
        ),
        handle,
    )
    assert ra.relay_consent_host == "node.egregorelabs.io"
    assert seen[-1] == (
        "PUT",
        "/api/v1/admin/settings/remote-access",
        {
            "enabled": True,
            "carrierMode": "relay",
            "relayUrl": "https://node.egregorelabs.io",
            "relayConsentAccepted": True,
        },
    )


def test_revoke_scope_rejects_this_machine():
    from pydantic import ValidationError
    from lens_nexus_plugin import bridge_models as bm

    with pytest.raises(ValidationError):
        bm.NexusOwnerPasskeyRevokeArgs(scope="this_machine")

