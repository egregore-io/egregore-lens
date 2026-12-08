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
DeviceEnrollmentStatus = Literal["issued", "claimed", "approved", "refused", "expired"]


class RemoteAccessPolicy(WireModel):
    enabled: bool
    carrier_mode: RemoteAccessCarrierMode = Field(alias="carrierMode")
    public_url: str | None = Field(default=None, alias="publicUrl")
    relay_url: str | None = Field(default=None, alias="relayUrl")
    policy_revision: int = Field(alias="policyRevision")
    updated_at: int = Field(alias="updatedAt")


class OwnerDevice(WireModel):
    device_id: str = Field(alias="deviceId")
    label: str
    device_kind: DeviceKind = Field(alias="deviceKind")
    auth_kind: DeviceAuthKind = Field(alias="authKind")
    public_key_spki_b64: str = Field(alias="publicKeySpkiB64")
    public_key_fingerprint: str = Field(alias="publicKeyFingerprint")
    credential_id: str | None = Field(default=None, alias="credentialId")
    key_epoch: int = Field(alias="keyEpoch")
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


class RemoteAccessSettingsResult(RemoteAccessPolicy):
    node_id: str = Field(alias="nodeId")
    key_epoch: int = Field(alias="keyEpoch")
    signing_fingerprint: str = Field(alias="signingFingerprint")
