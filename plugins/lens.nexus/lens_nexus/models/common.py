from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class WireModel(BaseModel):
    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="ignore",
    )


class Status(WireModel):
    configured: bool
    connected: bool
    gateway_url: str | None = Field(default=None, alias="gatewayUrl")
    offline_gateway_url: str | None = Field(
        default=None, alias="offlineGatewayUrl", exclude_if=lambda value: value is None
    )
    send_now_available: bool = Field(
        default=False, alias="sendNowAvailable", exclude_if=lambda value: not value
    )
    agent_avatar_available: bool = Field(
        default=False, alias="agentAvatarAvailable", exclude_if=lambda value: not value
    )
    capabilities_version: int | None = Field(
        default=None, alias="capabilitiesVersion"
    )
    error: str | None = None
    write_authenticated: bool = Field(default=False, alias="writeAuthenticated")


class Ok(WireModel):
    ok: bool = True
