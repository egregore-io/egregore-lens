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

from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity


@pytest.mark.asyncio
async def test_scoped_auth_uses_the_program_token_and_posts_auth_tokens_with_refresh_on_401(monkeypatch):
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
            ProgramIdentity(token="nx_sys_stale", daemon_boot_id="b1", name="Overseer One", project="default"),
            ProgramIdentity(token="nx_sys_fresh", daemon_boot_id="b2", name="Overseer One", project="default"),
        ]
    )
    fetch_calls: list[bool] = []

    async def fake_fetch(*, force_refresh: bool = False, **_kwargs):
        fetch_calls.append(force_refresh)
        return next(tokens)

    install_program_identity(monkeypatch, fake_fetch)

    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert request.url.path == "/api/v1/auth/tokens"
        op_hdr = request.headers.get("x-nexus-program-token")
        if op_hdr == "nx_sys_stale":
            return httpx.Response(401, json={"error": "stale_operator_token"})
        assert op_hdr == "nx_sys_fresh"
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
    install_program_identity(
        monkeypatch,
        AsyncMock(
            return_value=ProgramIdentity(
                token="nx_sys_fresh", daemon_boot_id="b2", name="Overseer One", project="default"
            )
        ),
    )
    ctrl_cred = await ctrl_auth.acquire(scope, current)
    link_cred = await link_auth.acquire(scope, current)
    assert ctrl_cred.access_token != rec_cred.access_token
    assert link_cred.access_token == f"acc_{LINK_ADMIN_SCOPES[-1]}"
    assert all(r.url.path != "/api/v1/auth/operator-token" for r in requests)

    # Daemon IPC unavailable surfaces cleanly as LocalOperatorUnavailable.
    install_program_identity(
        monkeypatch,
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

