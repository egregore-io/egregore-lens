"""Gateway owner devices & remote access resource (`/api/v1/devices`, `/api/v1/admin/settings/remote-access`)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from urllib.parse import quote

from ..models.devices import (
    ApproveEnrollmentResult,
    DeviceAuthKind,
    DeviceKind,
    DeviceScope,
    DevicesOverview,
    IssuedEnrollment,
    OwnerAuthState,
    OwnerDeviceRole,
    OwnerSignupChallengeResult,
    OwnerSignupRegisterResult,
    RefuseEnrollmentResult,
    RemoteAccessCarrierMode,
    RemoteAccessSettingsResult,
    OwnerPasskeyRevokeResult,
    RevokeDeviceResult,
    RevokeScope,
    UpdateDeviceGrantsResult,
)
from .base import Resource

_UNSET: Any = object()


class DevicesResource(Resource):
    async def overview(self) -> DevicesOverview:
        payload = await (await self._transport()).get("/api/v1/devices")
        return DevicesOverview.model_validate(payload)

    async def issue_enrollment(
        self, ttl_ms: int | None = None
    ) -> IssuedEnrollment:
        body: dict[str, Any] = {}
        if ttl_ms is not None:
            body["ttlMs"] = ttl_ms
        payload = await (await self._transport()).post(
            "/api/v1/devices/enrollments", body
        )
        return IssuedEnrollment.model_validate(payload)

    async def approve_enrollment(
        self,
        enrollment_id: str,
        confirmation_code: str,
        *,
        role: OwnerDeviceRole | None = None,
        owner_name: str | None = None,
    ) -> ApproveEnrollmentResult:
        body: dict[str, Any] = {"confirmationCode": confirmation_code}
        if role is not None:
            body["role"] = role
        if owner_name is not None:
            body["ownerName"] = owner_name
        payload = await (await self._transport()).post(
            f"/api/v1/devices/enrollments/{quote(enrollment_id, safe='')}/approve",
            body,
        )
        return ApproveEnrollmentResult.model_validate(payload)

    async def refuse_enrollment(
        self, enrollment_id: str, reason: str | None = None
    ) -> RefuseEnrollmentResult:
        body: dict[str, Any] = {}
        if reason is not None:
            body["reason"] = reason
        payload = await (await self._transport()).post(
            f"/api/v1/devices/enrollments/{quote(enrollment_id, safe='')}/refuse",
            body,
        )
        return RefuseEnrollmentResult.model_validate(payload)

    async def update_grants(
        self, device_id: str, scopes: Sequence[DeviceScope | str]
    ) -> UpdateDeviceGrantsResult:
        payload = await (await self._transport()).put(
            f"/api/v1/devices/{quote(device_id, safe='')}/grants",
            {"scopes": list(scopes)},
        )
        return UpdateDeviceGrantsResult.model_validate(payload)

    async def revoke_device(
        self,
        device_id: str,
        reason: str | None = None,
        *,
        scope: RevokeScope | None = None,
    ) -> RevokeDeviceResult:
        body: dict[str, Any] = {}
        if reason is not None:
            body["reason"] = reason
        if scope is not None:
            body["scope"] = scope
        payload = await (await self._transport()).post(
            f"/api/v1/devices/{quote(device_id, safe='')}/revoke",
            body,
        )
        return RevokeDeviceResult.model_validate(payload)

    async def get_remote_access(self) -> RemoteAccessSettingsResult:
        payload = await (await self._transport()).get(
            "/api/v1/admin/settings/remote-access"
        )
        return RemoteAccessSettingsResult.model_validate(payload)

    async def update_remote_access(
        self,
        enabled: bool,
        carrier_mode: RemoteAccessCarrierMode | None = None,
        public_url: str | None = _UNSET,
        relay_url: str | None = _UNSET,
        relay_consent_accepted: bool = _UNSET,
    ) -> RemoteAccessSettingsResult:
        body: dict[str, Any] = {"enabled": enabled}
        if carrier_mode is not None:
            body["carrierMode"] = carrier_mode
        if public_url is not _UNSET:
            body["publicUrl"] = public_url
        if relay_url is not _UNSET:
            body["relayUrl"] = relay_url
        if relay_consent_accepted is not _UNSET:
            body["relayConsentAccepted"] = relay_consent_accepted
        payload = await (await self._transport()).put(
            "/api/v1/admin/settings/remote-access", body
        )
        return RemoteAccessSettingsResult.model_validate(payload)

    async def owner_auth_state(self) -> OwnerAuthState:
        transport = await self._transport()
        info = await transport.get("/api/v1/device-auth/info")
        login = await transport.get("/api/login")
        owner_enrolled = bool(info.get("ownerEnrolled", login.get("ownerEnrolled", False)))
        owner_name = info.get("ownerName") or login.get("ownerName") or login.get("name")
        return OwnerAuthState.model_validate(
            {
                "ownerEnrolled": owner_enrolled,
                "ownerName": owner_name,
                "webAuthnRpId": info.get("webAuthnRpId"),
                "remoteAccessEnabled": bool(info.get("remoteAccessEnabled", False)),
                "directLoopback": bool(login.get("directLoopback", False)),
                "principalType": login.get("principalType"),
                "nodeId": info["nodeId"],
                "keyEpoch": info["keyEpoch"],
                "localOperatorName": login.get("name"),
            }
        )

    async def owner_signup_challenge(
        self, owner_name: str | None = None
    ) -> OwnerSignupChallengeResult:
        body: dict[str, Any] = {}
        if owner_name is not None:
            body["ownerName"] = owner_name
        payload = await (await self._transport()).post(
            "/api/v1/devices/owner/challenge", body
        )
        return OwnerSignupChallengeResult.model_validate(payload)

    async def owner_signup_register(
        self,
        *,
        challenge_id: str,
        owner_name: str,
        label: str,
        device_kind: DeviceKind | str,
        auth_kind: DeviceAuthKind | str,
        public_key_spki_b64: str,
        credential_id: str,
        proof_assertion: dict[str, Any],
    ) -> OwnerSignupRegisterResult:
        body: dict[str, Any] = {
            "challengeId": challenge_id,
            "ownerName": owner_name,
            "label": label,
            "deviceKind": device_kind,
            "authKind": auth_kind,
            "publicKeySpkiB64": public_key_spki_b64,
            "credentialId": credential_id,
            "proofAssertion": proof_assertion,
        }
        payload = await (await self._transport()).post(
            "/api/v1/devices/owner/register", body
        )
        return OwnerSignupRegisterResult.model_validate(payload)

    async def revoke_owner_passkey(
        self,
        device_id: str | None = None,
        *,
        scope: RevokeScope = "everywhere",
        reason: str | None = None,
    ) -> OwnerPasskeyRevokeResult:
        if device_id is not None:
            one = await self.revoke_device(device_id, reason=reason, scope=scope)
            return OwnerPasskeyRevokeResult.model_validate(
                {
                    "ok": one.ok,
                    "scope": scope,
                    "revokedDeviceIds": [one.device_id],
                    "revokedCount": 1,
                    "revokedSessions": one.revoked_sessions,
                    "policyRevision": one.policy_revision,
                }
            )
        body: dict[str, Any] = {"scope": scope}
        if reason is not None:
            body["reason"] = reason
        payload = await (await self._transport()).post(
            "/api/v1/devices/owner/revoke", body
        )
        return OwnerPasskeyRevokeResult.model_validate(payload)
