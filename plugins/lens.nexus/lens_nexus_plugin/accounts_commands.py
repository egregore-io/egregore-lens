"""Provider-agnostic Gateway accounts commands for Lens Nexus Manager (T-1310 §9.3).

Routes exclusively through the authenticated Nexus Gateway HTTP API:
  - GET    /api/v1/accounts
  - GET    /api/v1/accounts/:id
  - PATCH  /api/v1/accounts/:id/label
  - POST   /api/v1/accounts/:id/pause
  - POST   /api/v1/accounts/:id/resume
  - POST   /api/v1/accounts/:id/refresh-usage
  - POST   /api/v1/identities/:agentId/accounts/attach
  - DELETE /api/v1/identities/:agentId/accounts/:harness

Never opens any plugin SQLite DB or vendor config/login files, and never names
any third-party accounts plugin.
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from lens.plugin import PluginCommandError


class _AccountCmdModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class AccountIdArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)


class AccountRenameArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)
    label: str = Field(min_length=1, max_length=64)


class IdentityAttachAccountArgs(_AccountCmdModel):
    agent_id: str = Field(min_length=1, max_length=128, alias="agentId")
    account_id: str = Field(min_length=1, max_length=128, alias="accountId")
    replace: StrictBool = False

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class IdentityDetachAccountArgs(_AccountCmdModel):
    agent_id: str = Field(min_length=1, max_length=128, alias="agentId")
    harness: str = Field(min_length=1, max_length=32)

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class AccountsManagerCommands:
    """Neutral Gateway HTTP command handlers for Nexus Manager.

    Reads (``accounts_list``, ``accounts_get``) use the narrow control client
    (``accounts:read``, never ``admin:*``). Mutations require human local-operator
    ``admin:*`` on the Gateway and route through the dedicated admin client when provided.
    """

    def __init__(
        self,
        get_nexus: Callable[[], Awaitable[Any]],
        get_admin_nexus: Callable[[], Awaitable[Any]] | None = None,
    ) -> None:
        self._get_nexus = get_nexus
        self._get_admin_nexus = get_admin_nexus or get_nexus

    async def _transport(self):
        client = await self._get_nexus()
        return await client._transport()

    async def _admin_transport(self):
        client = await self._get_admin_nexus()
        return await client._transport()

    async def accounts_list(self) -> dict[str, Any]:
        transport = await self._transport()
        data = await transport.get("/api/v1/accounts")
        if not isinstance(data, dict):
            return {"accounts": [], "providerAvailable": False}
        return {
            "accounts": data.get("accounts") if isinstance(data.get("accounts"), list) else [],
            "providerAvailable": bool(data.get("providerAvailable", False)),
        }

    async def accounts_get(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.get(f"/api/v1/accounts/{enc}")
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway accounts endpoint", kind="user")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def accounts_rename(self, body: AccountRenameArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.patch(
            f"/api/v1/accounts/{enc}/label",
            {"label": body.label.strip()},
        )
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway rename endpoint", kind="user")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def accounts_pause(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/pause", {})
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_resume(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/resume", {})
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_refresh_usage(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/refresh-usage", {})
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def identity_attach_account(self, body: IdentityAttachAccountArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        data = await transport.post(
            f"/api/v1/identities/{enc_agent}/accounts/attach",
            {"accountId": body.account_id.strip(), "replace": bool(body.replace)},
        )
        return data if isinstance(data, dict) else {}

    async def identity_detach_account(self, body: IdentityDetachAccountArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        enc_harness = quote(body.harness.strip(), safe="")
        data = await transport.delete(
            f"/api/v1/identities/{enc_agent}/accounts/{enc_harness}"
        )
        return data if isinstance(data, dict) else {}
