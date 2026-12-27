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
    #: Lists a program's models before an agent exists, and takes one at launch.
    launch_model_available: bool = Field(
        default=False, alias="launchModelAvailable", exclude_if=lambda value: not value
    )
    return_when_starting_available: bool = Field(
        default=False,
        alias="returnWhenStartingAvailable",
        exclude_if=lambda value: not value,
    )
    capabilities_version: int | None = Field(
        default=None, alias="capabilitiesVersion"
    )
    error: str | None = None
    write_authenticated: bool = Field(default=False, alias="writeAuthenticated")


class Ok(WireModel):
    ok: bool = True
