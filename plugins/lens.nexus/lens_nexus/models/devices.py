"""Typed wire models for owner devices and per-node remote access (`/api/v1/devices`, `/api/v1/admin/settings/remote-access`)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from .common import WireModel

RemoteAccessCarrierMode = Literal["none", "direct", "proxy", "relay"]
DeviceKind = Literal["phone", "browser", "desktop"]
DeviceAuthKind = Literal["ed25519", "webauthn_es256"]
DeviceScope = Literal["read", "message", "operate"]
OwnerDeviceStatus = Literal["active", "revoked"]
OwnerDeviceRole = Literal["owner", "device"]
RevokeScope = Literal["everywhere", "local"]
DeviceEnrollmentStatus = Literal["issued", "claimed", "approved", "refused", "expired"]
TunnelConnectionState = Literal["disabled", "connecting", "connected", "error"]


class TunnelStatus(WireModel):
    state: TunnelConnectionState
    public_url: str | None = Field(default=None, alias="publicUrl")
    relay_url: str | None = Field(default=None, alias="relayUrl")
    last_error: str | None = Field(default=None, alias="lastError")
    connected_at: str | None = Field(default=None, alias="connectedAt")


class RemoteAccessPairing(WireModel):
    """Phone pairing capability (batch6). Absent on older Gateways."""

    shared_passkey_domain: str | None = Field(default=None, alias="sharedPasskeyDomain")
    relay_blind: bool = Field(default=False, alias="relayBlind")
    ready: bool = False


class RemoteAccessPolicy(WireModel):
    enabled: bool
    carrier_mode: RemoteAccessCarrierMode = Field(alias="carrierMode")
    public_url: str | None = Field(default=None, alias="publicUrl")
    relay_url: str | None = Field(default=None, alias="relayUrl")
    policy_revision: int = Field(alias="policyRevision")
    updated_at: int = Field(alias="updatedAt")
    # Reachability, filled by Gateways that run the relay tunnel; absent on older ones.
    default_relay_url: str | None = Field(default=None, alias="defaultRelayUrl")
    effective_public_url: str | None = Field(default=None, alias="effectivePublicUrl")
    tunnel_status: TunnelStatus | None = Field(default=None, alias="tunnelStatus")
    pairing: RemoteAccessPairing | None = None
    relay_consent_at: int | None = Field(default=None, alias="relayConsentAt")
    relay_consent_host: str | None = Field(default=None, alias="relayConsentHost")


class OwnerDevice(WireModel):
    device_id: str = Field(alias="deviceId")
    label: str
    device_kind: DeviceKind = Field(alias="deviceKind")
    auth_kind: DeviceAuthKind = Field(alias="authKind")
    public_key_spki_b64: str = Field(alias="publicKeySpkiB64")
    public_key_fingerprint: str = Field(alias="publicKeyFingerprint")
    credential_id: str | None = Field(default=None, alias="credentialId")
    key_epoch: int = Field(alias="keyEpoch")
    role: OwnerDeviceRole | None = None
    owner_name: str | None = Field(default=None, alias="ownerName")
    status: OwnerDeviceStatus
    scopes: list[DeviceScope] = Field(default_factory=list)
    created_at: int = Field(alias="createdAt")
    approved_at: int = Field(alias="approvedAt")
    last_seen_at: int | None = Field(default=None, alias="lastSeenAt")
    revoked_at: int | None = Field(default=None, alias="revokedAt")
    revoked_reason: str | None = Field(default=None, alias="revokedReason")


class DeviceEnrollment(WireModel):
    enrollment_id: str = Field(alias="enrollmentId")
    confirmation_code: str = Field(alias="confirmationCode")
    label: str | None = None
    device_kind: DeviceKind | None = Field(default=None, alias="deviceKind")
    auth_kind: DeviceAuthKind | None = Field(default=None, alias="authKind")
    public_key_fingerprint: str | None = Field(default=None, alias="publicKeyFingerprint")
    credential_id: str | None = Field(default=None, alias="credentialId")
    status: DeviceEnrollmentStatus
    expires_at: int = Field(alias="expiresAt")
    created_at: int = Field(alias="createdAt")
    claimed_at: int | None = Field(default=None, alias="claimedAt")
    resolved_at: int | None = Field(default=None, alias="resolvedAt")
    approved_device_id: str | None = Field(default=None, alias="approvedDeviceId")


class EnrollmentQrPayload(WireModel):
    version: int
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")
    signing_fingerprint: str = Field(alias="signingFingerprint")
    public_key_spki_b64: str = Field(alias="publicKeySpkiB64")
    enrollment_id: str = Field(alias="enrollmentId")
    pairing_code: str = Field(alias="pairingCode")
    confirmation_code: str = Field(alias="confirmationCode")
    expires_at: int = Field(alias="expiresAt")
    public_url: str | None = Field(default=None, alias="publicUrl")
    node_signature: str = Field(alias="nodeSignature")


class DevicesOverview(WireModel):
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")
    signing_fingerprint: str = Field(alias="signingFingerprint")
    public_key_spki_b64: str = Field(alias="publicKeySpkiB64")
    remote_access: RemoteAccessPolicy = Field(alias="remoteAccess")
    devices: list[OwnerDevice] = Field(default_factory=list)
    enrollments: list[DeviceEnrollment] = Field(default_factory=list)


class IssuedEnrollment(WireModel):
    enrollment_id: str = Field(alias="enrollmentId")
    pairing_code: str = Field(alias="pairingCode")
    confirmation_code: str = Field(alias="confirmationCode")
    expires_at: int = Field(alias="expiresAt")
    created_at: int = Field(alias="createdAt")
    qr_payload: EnrollmentQrPayload = Field(alias="qrPayload")


class ApproveEnrollmentResult(WireModel):
    ok: bool = True
    device: OwnerDevice
    grants: list[DeviceScope] = Field(default_factory=list)


class RefuseEnrollmentResult(WireModel):
    ok: bool = True
    enrollment_id: str = Field(alias="enrollmentId")
    status: Literal["refused"] = "refused"


class UpdateDeviceGrantsResult(WireModel):
    ok: bool = True
    device_id: str = Field(alias="deviceId")
    scopes: list[DeviceScope] = Field(default_factory=list)


class RevokeDeviceResult(WireModel):
    ok: bool = True
    device_id: str = Field(alias="deviceId")
    status: Literal["revoked"] = "revoked"
    revoked_sessions: int = Field(default=0, alias="revokedSessions")
    policy_revision: int = Field(alias="policyRevision")


class OwnerPasskeyRevokeResult(WireModel):
    """What revoking owner passkeys did. The Gateway's ``POST /api/v1/devices/owner/revoke``
    ("Revoke everywhere") revokes every owner passkey and answers with the set it revoked; one
    passkey is revoked through ``/api/v1/devices/{id}/revoke`` and is reported the same way."""

    ok: bool = True
    status: Literal["revoked"] = "revoked"
    scope: RevokeScope
    revoked_device_ids: list[str] = Field(alias="revokedDeviceIds")
    revoked_count: int = Field(alias="revokedCount")
    revoked_sessions: int = Field(default=0, alias="revokedSessions")
    policy_revision: int = Field(alias="policyRevision")


class RemoteAccessSettingsResult(RemoteAccessPolicy):
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")
    signing_fingerprint: str = Field(alias="signingFingerprint")


class OwnerAuthState(WireModel):
    owner_enrolled: bool = Field(default=False, alias="ownerEnrolled")
    owner_name: str | None = Field(default=None, alias="ownerName")
    webauthn_rp_id: str | None = Field(default=None, alias="webAuthnRpId")
    remote_access_enabled: bool = Field(default=False, alias="remoteAccessEnabled")
    direct_loopback: bool = Field(default=False, alias="directLoopback")
    principal_type: str | None = Field(default=None, alias="principalType")
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")
    local_operator_name: str | None = Field(default=None, alias="localOperatorName")


class OwnerSignupChallengeResult(WireModel):
    challenge_id: str = Field(alias="challengeId")
    challenge_b64: str = Field(alias="challengeB64")
    rp_id: str = Field(alias="rpId")
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")


class OwnerSignupRegisterResult(WireModel):
    ok: bool = True
    owner_enrolled: bool = Field(default=True, alias="ownerEnrolled")
    owner_name: str | None = Field(default=None, alias="ownerName")
    device: OwnerDevice
