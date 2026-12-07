"""Gateway owner devices & remote access resource (`/api/v1/devices`, `/api/v1/admin/settings/remote-access`)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from urllib.parse import quote

from ..models.devices import (
    ApproveEnrollmentResult,
    DeviceScope,
    DevicesOverview,
    IssuedEnrollment,
    RefuseEnrollmentResult,
    RemoteAccessCarrierMode,
    RemoteAccessSettingsResult,
    RevokeDeviceResult,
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
        self, enrollment_id: str, confirmation_code: str
    ) -> ApproveEnrollmentResult:
        payload = await (await self._transport()).post(
            f"/api/v1/devices/enrollments/{quote(enrollment_id, safe='')}/approve",
            {"confirmationCode": confirmation_code},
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
        self, device_id: str, reason: str | None = None
    ) -> RevokeDeviceResult:
        body: dict[str, Any] = {}
        if reason is not None:
            body["reason"] = reason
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
    ) -> RemoteAccessSettingsResult:
        body: dict[str, Any] = {"enabled": enabled}
        if carrier_mode is not None:
            body["carrierMode"] = carrier_mode
        if public_url is not _UNSET:
            body["publicUrl"] = public_url
        if relay_url is not _UNSET:
            body["relayUrl"] = relay_url
        payload = await (await self._transport()).put(
            "/api/v1/admin/settings/remote-access", body
        )
        return RemoteAccessSettingsResult.model_validate(payload)
