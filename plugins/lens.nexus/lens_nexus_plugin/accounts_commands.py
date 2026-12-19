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

import asyncio
from copy import deepcopy
import time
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


class AccountLoginStartArgs(_AccountCmdModel):
    harness: str = Field(min_length=1, max_length=32)
    label: str | None = Field(default=None, min_length=1, max_length=64)
    account_id: str | None = Field(default=None, min_length=1, max_length=128, alias="accountId")
    proxy_url: str | None = Field(default=None, max_length=512, alias="proxyUrl")
    prefer_device_code: StrictBool | None = Field(default=None, alias="preferDeviceCode")

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class AccountLoginIdArgs(_AccountCmdModel):
    login_id: str = Field(min_length=1, max_length=128, alias="loginId")

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class AccountSetProxyArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)
    proxy_url: str | None = Field(default=None, max_length=512, alias="proxyUrl")

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class IdentityProxyGetArgs(_AccountCmdModel):
    agent_id: str = Field(min_length=1, max_length=128, alias="agentId")

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        hide_input_in_errors=True,
    )


class IdentitySetProxyArgs(_AccountCmdModel):
    agent_id: str = Field(min_length=1, max_length=128, alias="agentId")
    proxy_url: str | None = Field(default=None, max_length=512, alias="proxyUrl")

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
        *,
        scope_key_fn: Callable[[], str] | None = None,
        cache_ttl_s: float = 30.0,
    ) -> None:
        self._get_nexus = get_nexus
        self._get_admin_nexus = get_admin_nexus or get_nexus
        self._scope_key_fn = scope_key_fn
        self._cache_ttl_s = max(0.0, float(cache_ttl_s))
        self._list_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._list_inflight: dict[str, asyncio.Task[dict[str, Any]]] = {}
        self._list_cache_gen: int = 0

    def invalidate_cache(self, reason: str = "mutation") -> None:
        self._list_cache_gen += 1
        removed = len(self._list_cache)
        detached = len(self._list_inflight)
        self._list_cache.clear()
        self._list_inflight.clear()
        if removed == 0 and detached == 0:
            return
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                component="lens.nexus.accounts",
                event="nexus.accounts.list_cache_invalidated",
                level="debug",
                outcome="ok",
                summary=f"Invalidated accounts_list cache ({reason})",
                data={
                    "removed": removed,
                    "detached_inflight": detached,
                    "generation": self._list_cache_gen,
                    "reason": reason,
                },
            )
        except Exception:
            pass

    def _current_scope_key(self) -> str:
        if self._scope_key_fn is not None:
            try:
                return str(self._scope_key_fn() or "")
            except Exception:
                return ""
        return "default"

    async def _transport(self):
        client = await self._get_nexus()
        return await client._transport()

    async def _admin_transport(self):
        client = await self._get_admin_nexus()
        return await client._transport()

    async def accounts_list(self) -> dict[str, Any]:
        scope_key = self._current_scope_key()
        if self._cache_ttl_s > 0:
            cached = self._list_cache.get(scope_key)
            if cached is not None:
                cached_at, payload = cached
                if (time.monotonic() - cached_at) < self._cache_ttl_s:
                    try:
                        from lens.trace_context import emit_lens_nexus_event

                        emit_lens_nexus_event(
                            component="lens.nexus.accounts",
                            event="nexus.accounts.list_cache",
                            level="debug",
                            outcome="hit",
                            summary="accounts_list served from cache",
                            data={"hit": True, "count": len(payload.get("accounts") or [])},
                        )
                    except Exception:
                        pass
                    return deepcopy(payload)
                self._list_cache.pop(scope_key, None)

        existing = self._list_inflight.get(scope_key)
        if existing is not None and not existing.done():
            return deepcopy(await existing)

        load_gen = self._list_cache_gen

        async def _load() -> dict[str, Any]:
            transport = await self._transport()
            data = await transport.get("/api/v1/accounts")
            if not isinstance(data, dict):
                result: dict[str, Any] = {"accounts": [], "providerAvailable": False}
            else:
                result = {
                    "accounts": data.get("accounts") if isinstance(data.get("accounts"), list) else [],
                    "providerAvailable": bool(data.get("providerAvailable", False)),
                }
            if self._cache_ttl_s > 0 and self._list_cache_gen == load_gen:
                if len(self._list_cache) >= 32:
                    self._list_cache.clear()
                self._list_cache[scope_key] = (time.monotonic(), deepcopy(result))
            elif self._cache_ttl_s > 0:
                try:
                    from lens.trace_context import emit_lens_nexus_event

                    emit_lens_nexus_event(
                        component="lens.nexus.accounts",
                        event="nexus.accounts.list_cache_stale_drop",
                        level="debug",
                        outcome="skip",
                        summary="Dropped stale in-flight accounts_list result after invalidation",
                        data={"load_gen": load_gen, "current_gen": self._list_cache_gen},
                    )
                except Exception:
                    pass
            try:
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    component="lens.nexus.accounts",
                    event="nexus.accounts.list_cache",
                    level="debug",
                    outcome="miss",
                    summary="accounts_list fetched from Gateway",
                    data={"hit": False, "count": len(result["accounts"])},
                )
            except Exception:
                pass
            return result

        task = asyncio.create_task(_load())
        self._list_inflight[scope_key] = task
        try:
            return deepcopy(await task)
        finally:
            if self._list_inflight.get(scope_key) is task:
                self._list_inflight.pop(scope_key, None)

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
        self.invalidate_cache("accounts_rename")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def accounts_pause(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/pause", {})
        self.invalidate_cache("accounts_pause")
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_resume(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/resume", {})
        self.invalidate_cache("accounts_resume")
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_refresh_usage(self, body: AccountIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/{enc}/refresh-usage", {})
        self.invalidate_cache("accounts_refresh_usage")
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
        self.invalidate_cache("identity_attach_account")
        return data if isinstance(data, dict) else {}

    async def identity_detach_account(self, body: IdentityDetachAccountArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        enc_harness = quote(body.harness.strip(), safe="")
        data = await transport.delete(
            f"/api/v1/identities/{enc_agent}/accounts/{enc_harness}"
        )
        self.invalidate_cache("identity_detach_account")
        return data if isinstance(data, dict) else {}

    async def accounts_login_harnesses(self) -> dict[str, Any]:
        transport = await self._transport()
        data = await transport.get("/api/v1/accounts/login/harnesses")
        if not isinstance(data, dict):
            return {"harnesses": []}
        return {
            "harnesses": data.get("harnesses") if isinstance(data.get("harnesses"), list) else [],
        }

    async def accounts_login_start(self, body: AccountLoginStartArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        payload: dict[str, Any] = {"harness": body.harness.strip()}
        if body.label is not None:
            payload["label"] = body.label.strip()
        if body.account_id is not None:
            payload["accountId"] = body.account_id.strip()
        if "proxy_url" in body.model_fields_set:
            payload["proxyUrl"] = body.proxy_url.strip() if isinstance(body.proxy_url, str) else None
        if body.prefer_device_code is not None:
            payload["preferDeviceCode"] = bool(body.prefer_device_code)
        data = await transport.post("/api/v1/accounts/login/start", payload)
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login start endpoint", kind="user")
        return data

    async def accounts_login_status(self, body: AccountLoginIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.login_id.strip(), safe="")
        data = await transport.get(f"/api/v1/accounts/login/{enc}")
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login status endpoint", kind="user")
        status_val = str(data.get("status") or "").strip().lower()
        if status_val in ("completed", "succeeded", "success", "active", "done"):
            self.invalidate_cache("accounts_login_completed")
        return data

    async def accounts_login_cancel(self, body: AccountLoginIdArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.login_id.strip(), safe="")
        data = await transport.post(f"/api/v1/accounts/login/{enc}/cancel", {})
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login cancel endpoint", kind="user")
        self.invalidate_cache("accounts_login_cancel")
        return data

    async def accounts_set_proxy(self, body: AccountSetProxyArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc = quote(body.id.strip(), safe="")
        proxy_val = body.proxy_url.strip() if isinstance(body.proxy_url, str) and body.proxy_url.strip() else None
        data = await transport.patch(f"/api/v1/accounts/{enc}/proxy", {"proxyUrl": proxy_val})
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway account proxy endpoint", kind="user")
        self.invalidate_cache("accounts_set_proxy")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def identity_get_proxy(self, body: IdentityProxyGetArgs) -> dict[str, Any]:
        transport = await self._transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        data = await transport.get(f"/api/v1/identities/{enc_agent}/proxy")
        if not isinstance(data, dict):
            return {
                "agentId": body.agent_id.strip(),
                "proxyUrl": None,
                "effectiveProxyUrl": None,
                "inheritedFromAccountId": None,
            }
        return data

    async def identity_set_proxy(self, body: IdentitySetProxyArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        proxy_val = body.proxy_url.strip() if isinstance(body.proxy_url, str) and body.proxy_url.strip() else None
        data = await transport.patch(
            f"/api/v1/identities/{enc_agent}/proxy",
            {"proxyUrl": proxy_val},
        )
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway identity proxy endpoint", kind="user")
        return data
