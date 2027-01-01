"""Provider-agnostic Gateway accounts commands for Lens Nexus Manager (§9.3).

Routes exclusively through the authenticated Nexus Gateway HTTP API:
  - GET    /api/v1/accounts
  - GET    /api/v1/accounts/:id
  - PATCH  /api/v1/accounts/:id/label
  - POST   /api/v1/accounts/:id/pause
  - POST   /api/v1/accounts/:id/resume
  - POST   /api/v1/accounts/:id/refresh-usage
  - GET    /api/v1/accounts/:id/removal
  - DELETE /api/v1/accounts/:id
  - POST   /api/v1/identities/:agentId/accounts/attach
  - DELETE /api/v1/identities/:agentId/accounts/:harness

Never opens any plugin SQLite DB or vendor config/login files, and never names
any third-party accounts plugin.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import os
from pathlib import Path, PureWindowsPath
import re
import time
from typing import Any, Awaitable, Callable
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from lens.plugin import PluginCommandError
from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.daemon_ipc import DaemonIpcCommandRefused, DaemonIpcCommandUncertain

# The window waits half a minute for an answer.
_REMOVE_TIMEOUT_S = 25.0
_REFUSALS = ("agents_attached", "agents_running", "own_account", "only_copy_in_folder", "changed")

_SENSITIVE_KEY_SUBSTRINGS = (
    "envoverride",
    "envunset",
    "credential",
    "token",
    "apikey",
    "secret",
    "password",
    "passwd",
    "passphrase",
    "cookie",
    "authorization",
    "privatekey",
    "signingkey",
    "sessionkey",
    "oauth",
    "jwt",
    "bearer",
    "xapikey",
    "setcookie",
)
_SENSITIVE_EXACT_KEYS = frozenset({"env", "auth"})
_SECRET_VALUE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bBearer\s+[A-Za-z0-9._\-+/=]{8,}", re.IGNORECASE), "Bearer [hidden]"),
    (re.compile(r"\bBasic\s+[A-Za-z0-9._\-+/=]{8,}", re.IGNORECASE), "Basic [hidden]"),
    (
        re.compile(r"\bsk-(?:(?:ant|proj|live|test|svcacct|admin|or-v1)-)?[A-Za-z0-9_\-]{8,}", re.IGNORECASE),
        "[hidden]",
    ),
    (re.compile(r"\bAIza[0-9A-Za-z_\-]{20,}"), "[hidden]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"), "[hidden]"),
    (re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{6,}"), "[hidden]"),
    (re.compile(r"([a-z][a-z0-9+.\-]*://)[^\s/@:]+:[^\s/@]+@", re.IGNORECASE), r"\1[hidden]@"),
    (
        re.compile(
            r"([?&](?:access_token|refresh_token|id_token|api_key|apikey|client_secret|password|passwd|secret|token|code_verifier)=)[^&\s]+",
            re.IGNORECASE,
        ),
        r"\1[hidden]",
    ),
)


def _is_sensitive_key(key: str) -> bool:
    norm = re.sub(r"[^a-z0-9]", "", key.lower())
    if norm in _SENSITIVE_EXACT_KEYS:
        return True
    return any(needle in norm for needle in _SENSITIVE_KEY_SUBSTRINGS)


def _redact_secret_text(text: str) -> str:
    out = text
    for pattern, replacement in _SECRET_VALUE_PATTERNS:
        out = pattern.sub(replacement, out)
    return out


def scrub_account_secrets(value: Any) -> Any:
    """Defense-in-depth sanitizer removing credential keys and secret patterns before returning to UI."""
    if isinstance(value, str):
        return _redact_secret_text(value)
    if isinstance(value, list):
        return [scrub_account_secrets(item) for item in value]
    if isinstance(value, dict):
        return {
            k: scrub_account_secrets(v)
            for k, v in value.items()
            if not (isinstance(k, str) and _is_sensitive_key(k))
        }
    return value


def windows_terminal_command(program: str, args: list[str]) -> str:
    """One line that starts `program` from cmd and from PowerShell alike.

    A quoted path alone does nothing in PowerShell, and its `&` is an error in
    cmd; both start cmd. A path with one of cmd's own signs in it goes through
    PowerShell, since cmd would take the quotes off.
    """
    if not re.search(r"[&<>()@^|']", program):
        return " ".join(["cmd", "/c", f'"{program}"', *args])
    quoted = "'" + program.replace("'", "''") + "'"
    return 'powershell -NoProfile -Command "' + " ".join(["&", quoted, *args]) + '"'


def _runnable_here(login: dict[str, Any]) -> dict[str, Any]:
    """The sign-in's command as the person can run it in a terminal of their own.

    Nexus names itself "nexus". On Windows the one that came with Lens is not
    on the person's PATH, so the command names it by its full path.
    """
    argv = login.get("argv")
    bundle = os.environ.get("LENS_BUNDLED_NEXUS_DIR")
    if (
        os.name != "nt" or not bundle or not isinstance(argv, list) or argv[:1] != ["nexus"]
        or not all(isinstance(part, str) and re.fullmatch(r"[\w.:-]+", part) for part in argv)
    ):
        return login
    program = str(PureWindowsPath(bundle) / "bin" / "nexus.exe")
    return {**login, "commandDisplay": windows_terminal_command(program, argv[1:])}


class _AccountCmdModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class AccountIdArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)


class AccountRenameArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)
    label: str = Field(min_length=1, max_length=64)


class AccountRemoveArgs(_AccountCmdModel):
    id: str = Field(min_length=1, max_length=128)
    revision: str = Field(min_length=1, max_length=256)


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
        on_this_computer: Callable[[], bool] = lambda: False,
        local_bridge_only: Callable[[], bool] = lambda: False,
        local_bridge_read: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any] | None]] | None = None,
        local_bridge_write: Callable[[str, dict[str, Any], float | None], Awaitable[dict[str, Any] | None]] | None = None,
        cache_ttl_s: float = 30.0,
    ) -> None:
        self._get_nexus = get_nexus
        self._get_admin_nexus = get_admin_nexus or get_nexus
        self._scope_key_fn = scope_key_fn
        self._cache_ttl_s = max(0.0, float(cache_ttl_s))
        self._list_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._list_inflight: dict[str, asyncio.Task[dict[str, Any]]] = {}
        self._list_cache_gen: int = 0
        self._on_this_computer = on_this_computer
        self._local_bridge_only = local_bridge_only
        self._local_bridge_read = local_bridge_read
        self._local_bridge_write = local_bridge_write
        # Where Nexus kept what existed only with an account that is gone. Never sent to the window.
        self._kept: dict[str, Path] = {}

    async def _try_local_bridge_read(
        self, method: str, params: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        reader = self._local_bridge_read
        if reader is None:
            return None
        res = await reader(method, params or {})
        return scrub_account_secrets(res) if isinstance(res, dict) else None

    async def _try_local_bridge_write(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout_s: float | None = None,
    ) -> dict[str, Any] | None:
        writer = self._local_bridge_write
        if writer is None:
            return None
        res = await writer(method, params or {}, timeout_s)
        return scrub_account_secrets(res) if isinstance(res, dict) else None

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
            data = await self._try_local_bridge_read("accounts.list", {})
            if data is None:
                if self._local_bridge_only():
                    # This computer uses the local bridge; never fall back to a
                    # Gateway that is intentionally off or only another computer needs.
                    return {"accounts": [], "providerAvailable": False, "canRemove": False}
                transport = await self._transport()
                data = await transport.get("/api/v1/accounts")
            data = scrub_account_secrets(data)
            if not isinstance(data, dict):
                result: dict[str, Any] = {"accounts": [], "providerAvailable": False}
            else:
                result = {
                    "accounts": data.get("accounts") if isinstance(data.get("accounts"), list) else [],
                    "providerAvailable": bool(data.get("providerAvailable", False)),
                    "canRemove": data.get("canRemove") is True,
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
        account_id = body.id.strip()
        data = await self._try_local_bridge_read("accounts.get", {"id": account_id})
        if data is None:
            transport = await self._transport()
            enc = quote(account_id, safe="")
            data = await transport.get(f"/api/v1/accounts/{enc}")
        data = scrub_account_secrets(data)
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway accounts endpoint", kind="user")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def accounts_rename(self, body: AccountRenameArgs) -> dict[str, Any]:
        account_id = body.id.strip()
        label = body.label.strip()
        try:
            data = await self._try_local_bridge_write(
                "accounts.rename", {"id": account_id, "label": label}
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(account_id, safe="")
            data = scrub_account_secrets(
                await transport.patch(
                    f"/api/v1/accounts/{enc}/label",
                    {"label": label},
                )
            )
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway rename endpoint", kind="user")
        self.invalidate_cache("accounts_rename")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def accounts_pause(self, body: AccountIdArgs) -> dict[str, Any]:
        account_id = body.id.strip()
        try:
            data = await self._try_local_bridge_write("accounts.pause", {"id": account_id})
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(account_id, safe="")
            data = scrub_account_secrets(await transport.post(f"/api/v1/accounts/{enc}/pause", {}))
        self.invalidate_cache("accounts_pause")
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_resume(self, body: AccountIdArgs) -> dict[str, Any]:
        account_id = body.id.strip()
        try:
            data = await self._try_local_bridge_write("accounts.resume", {"id": account_id})
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(account_id, safe="")
            data = scrub_account_secrets(await transport.post(f"/api/v1/accounts/{enc}/resume", {}))
        self.invalidate_cache("accounts_resume")
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_refresh_usage(self, body: AccountIdArgs) -> dict[str, Any]:
        account_id = body.id.strip()
        try:
            data = await self._try_local_bridge_write(
                "accounts.usage.refresh", {"id": account_id}
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(account_id, safe="")
            data = scrub_account_secrets(await transport.post(f"/api/v1/accounts/{enc}/refresh-usage", {}))
        self.invalidate_cache("accounts_refresh_usage")
        if isinstance(data, dict) and isinstance(data.get("account"), dict):
            return data["account"]
        return data if isinstance(data, dict) else {}

    async def accounts_removal(self, body: AccountIdArgs) -> dict[str, Any]:
        """What removing an account would mean, as far as Nexus says. What it does not say is None."""
        account_id = body.id.strip()
        data = await self._try_local_bridge_read("accounts.removal", {"id": account_id})
        if data is None:
            transport = await self._transport()
            try:
                data = await transport.get(f"/api/v1/accounts/{quote(account_id, safe='')}/removal")
            except NexusUpstreamError as error:
                if error.status_code == 404:
                    raise PluginCommandError("Nexus does not have this account any more.", kind="user") from None
                # Never the answer itself: it may name a folder.
                raise PluginCommandError("Nexus can’t say right now which agents use this account.", kind="user") from None
        data = scrub_account_secrets(data)
        agents = data.get("agents") if isinstance(data, dict) else None
        revision = data.get("revision") if isinstance(data, dict) else None
        if not isinstance(agents, list) or not all(isinstance(one, dict) and isinstance(one.get("agentId"), str) for one in agents) or not isinstance(revision, str) or not revision:
            raise PluginCommandError("Nexus can’t say right now which agents use this account.", kind="user")
        size, only = data.get("folderBytes"), data.get("onlyCopyInFolder")
        return {
            "removable": data.get("removable") is True,
            "reason": data.get("reason") if data.get("reason") in ("own_account", "signing_in") else None,
            "revision": revision,
            "agents": [{
                "agentId": one["agentId"],
                "name": one["name"] if isinstance(one.get("name"), str) else None,
                "running": one["running"] if isinstance(one.get("running"), bool) else None,
            } for one in agents],
            "folderBytes": size if isinstance(size, int) and not isinstance(size, bool) and size >= 0 else None,
            "onlyCopyInFolder": only if isinstance(only, bool) else None,
            "onThisComputer": self._on_this_computer(),
        }

    async def accounts_remove(self, body: AccountRemoveArgs) -> dict[str, Any]:
        """Removes an account as it was when the person agreed, and says what became of it."""
        account_id = body.id.strip()
        data: dict[str, Any] | None = None
        bridge_attempted = False
        try:
            try:
                data = await self._try_local_bridge_write(
                    "accounts.remove",
                    {"id": account_id, "revision": body.revision},
                    timeout_s=_REMOVE_TIMEOUT_S,
                )
                bridge_attempted = data is not None
            except DaemonIpcCommandRefused as err:
                err_data = err.data if isinstance(err.data, dict) else {}
                err_code = err_data.get("errorCode")
                if isinstance(err_code, str) and err_code:
                    return self._refusal(
                        {
                            "error": {
                                "code": err_code,
                                "agents": err_data.get("agents"),
                            }
                        }
                    )
                raise PluginCommandError(
                    "Nexus refused to remove this account. Nothing was removed.", kind="user"
                ) from None
            except DaemonIpcCommandUncertain:
                return {"outcome": "unknown"}

            if not bridge_attempted:
                transport = await self._admin_transport()
                try:
                    data = await transport.delete(
                        f"/api/v1/accounts/{quote(account_id, safe='')}",
                        payload={"revision": body.revision},
                        timeout_s=_REMOVE_TIMEOUT_S,
                        # A refusal says why, and for whom.
                        accept_status=(409,),
                    )
                except NexusUpstreamError as error:
                    if error.status_code is not None and error.status_code < 500:
                        raise PluginCommandError("Nexus refused to remove this account. Nothing was removed.", kind="user") from None
                    # No answer, or a broken one: it may have happened all the same.
                    return {"outcome": "unknown"}
        finally:
            self.invalidate_cache("accounts_remove")
        if not isinstance(data, dict):
            return {"outcome": "unknown"}
        if data.get("error") is not None:
            return self._refusal(data)
        if data.get("removed") is not True:
            return {"outcome": "unknown"}
        kept = data.get("keptAt")
        folder = self._kept_folder(kept)
        if folder is not None:
            self._kept[account_id] = folder
        gone = data.get("folderRemoved")
        return {
            "outcome": "removed",
            "folderRemoved": gone if isinstance(gone, bool) else None,
            "kept": isinstance(kept, str) and bool(kept),
            "canShow": folder is not None,
            "onThisComputer": self._on_this_computer(),
        }

    @staticmethod
    def _refusal(data: dict[str, Any]) -> dict[str, Any]:
        error = data["error"] if isinstance(data["error"], dict) else {}
        code = error.get("code")
        if code not in _REFUSALS:
            # Refused all the same: the facts are to be read again.
            return {"outcome": "changed"}
        if code != "agents_running":
            return {"outcome": code}
        listed = error.get("agents") if isinstance(error.get("agents"), list) else data.get("agents")
        word = lambda one, key: one[key] if isinstance(one.get(key), str) and one[key] else None  # noqa: E731
        return {"outcome": code, "agents": [
            {"agentId": word(one, "agentId"), "name": word(one, "name")}
            for one in (listed if isinstance(listed, list) else []) if isinstance(one, dict)
        ]}

    def _kept_folder(self, said: Any) -> Path | None:
        """The place Nexus named, when it is a folder of this computer."""
        if not isinstance(said, str) or not said or not self._on_this_computer():
            return None
        try:
            folder = Path(said)
            return folder if folder.is_absolute() and not folder.is_symlink() and folder.is_dir() else None
        except (OSError, ValueError):
            return None

    async def accounts_show_kept(self, body: AccountIdArgs) -> dict[str, Any]:
        """Opens the folder Nexus named when it removed this account. The window never learns where it is."""
        folder = self._kept_folder(str(self._kept.get(body.id.strip(), "")))
        if folder is None:
            raise PluginCommandError("This folder is not there any more.", kind="user")
        from lens.domains.workspace.files import default_application_command, launch_external_editor

        try:
            await asyncio.to_thread(launch_external_editor, folder, default_application_command(folder))
        except (OSError, RuntimeError):
            raise PluginCommandError("Lens can’t open the folder on this computer.", kind="user") from None
        return {"shown": True}

    async def identity_attach_account(self, body: IdentityAttachAccountArgs) -> dict[str, Any]:
        agent_id = body.agent_id.strip()
        account_id = body.account_id.strip()
        replace = bool(body.replace)
        try:
            data = await self._try_local_bridge_write(
                "accounts.attach",
                {"agentId": agent_id, "accountId": account_id, "replace": replace},
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc_agent = quote(agent_id, safe="")
            data = scrub_account_secrets(
                await transport.post(
                    f"/api/v1/identities/{enc_agent}/accounts/attach",
                    {"accountId": account_id, "replace": replace},
                )
            )
        self.invalidate_cache("identity_attach_account")
        return data if isinstance(data, dict) else {}

    async def identity_detach_account(self, body: IdentityDetachAccountArgs) -> dict[str, Any]:
        agent_id = body.agent_id.strip()
        harness = body.harness.strip()
        try:
            data = await self._try_local_bridge_write(
                "accounts.detach",
                {"agentId": agent_id, "harness": harness},
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc_agent = quote(agent_id, safe="")
            enc_harness = quote(harness, safe="")
            data = scrub_account_secrets(
                await transport.delete(
                    f"/api/v1/identities/{enc_agent}/accounts/{enc_harness}"
                )
            )
        self.invalidate_cache("identity_detach_account")
        return data if isinstance(data, dict) else {}

    async def accounts_login_harnesses(self) -> dict[str, Any]:
        data = await self._try_local_bridge_read("accounts.login.harnesses", {})
        if data is None:
            transport = await self._transport()
            data = await transport.get("/api/v1/accounts/login/harnesses")
        data = scrub_account_secrets(data)
        if not isinstance(data, dict):
            return {"harnesses": []}
        return {
            "harnesses": data.get("harnesses") if isinstance(data.get("harnesses"), list) else [],
        }

    async def accounts_login_start(self, body: AccountLoginStartArgs) -> dict[str, Any]:
        payload: dict[str, Any] = {"harness": body.harness.strip()}
        if body.label is not None:
            payload["label"] = body.label.strip()
        if body.account_id is not None:
            payload["accountId"] = body.account_id.strip()
        if "proxy_url" in body.model_fields_set:
            payload["proxyUrl"] = body.proxy_url.strip() if isinstance(body.proxy_url, str) else None
        if body.prefer_device_code is not None:
            payload["preferDeviceCode"] = bool(body.prefer_device_code)
        try:
            data = await self._try_local_bridge_write("accounts.login.start", payload)
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            data = scrub_account_secrets(await transport.post("/api/v1/accounts/login/start", payload))
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login start endpoint", kind="user")
        return _runnable_here(data)

    async def accounts_login_status(self, body: AccountLoginIdArgs) -> dict[str, Any]:
        login_id = body.login_id.strip()
        data = await self._try_local_bridge_read("accounts.login.status", {"loginId": login_id})
        if data is None:
            transport = await self._admin_transport()
            enc = quote(login_id, safe="")
            data = await transport.get(f"/api/v1/accounts/login/{enc}")
        data = scrub_account_secrets(data)
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login status endpoint", kind="user")
        status_val = str(data.get("status") or data.get("state") or "").strip().lower()
        if status_val in ("completed", "succeeded", "success", "active", "done"):
            self.invalidate_cache("accounts_login_completed")
        return _runnable_here(data)

    async def accounts_login_cancel(self, body: AccountLoginIdArgs) -> dict[str, Any]:
        login_id = body.login_id.strip()
        try:
            data = await self._try_local_bridge_write(
                "accounts.login.cancel", {"loginId": login_id}
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(login_id, safe="")
            data = scrub_account_secrets(await transport.post(f"/api/v1/accounts/login/{enc}/cancel", {}))
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway login cancel endpoint", kind="user")
        self.invalidate_cache("accounts_login_cancel")
        return data

    async def accounts_set_proxy(self, body: AccountSetProxyArgs) -> dict[str, Any]:
        account_id = body.id.strip()
        proxy_val = body.proxy_url.strip() if isinstance(body.proxy_url, str) and body.proxy_url.strip() else None
        try:
            data = await self._try_local_bridge_write(
                "accounts.proxy.set", {"id": account_id, "proxyUrl": proxy_val}
            )
        except DaemonIpcCommandRefused as err:
            raise PluginCommandError(str(err), kind="user") from None
        except DaemonIpcCommandUncertain as err:
            raise PluginCommandError(str(err), kind="upstream") from None
        if data is None:
            transport = await self._admin_transport()
            enc = quote(account_id, safe="")
            data = scrub_account_secrets(await transport.patch(f"/api/v1/accounts/{enc}/proxy", {"proxyUrl": proxy_val}))
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway account proxy endpoint", kind="user")
        self.invalidate_cache("accounts_set_proxy")
        inner = data.get("account")
        return inner if isinstance(inner, dict) else data

    async def identity_get_proxy(self, body: IdentityProxyGetArgs) -> dict[str, Any]:
        agent_id = body.agent_id.strip()
        data = await self._try_local_bridge_read("accounts.proxy.get", {"agentId": agent_id})
        if data is None:
            transport = await self._transport()
            enc_agent = quote(agent_id, safe="")
            data = await transport.get(f"/api/v1/identities/{enc_agent}/proxy")
        data = scrub_account_secrets(data)
        if not isinstance(data, dict):
            return {
                "agentId": agent_id,
                "proxyUrl": None,
                "effectiveProxyUrl": None,
                "inheritedFromAccountId": None,
            }
        return data

    async def identity_set_proxy(self, body: IdentitySetProxyArgs) -> dict[str, Any]:
        transport = await self._admin_transport()
        enc_agent = quote(body.agent_id.strip(), safe="")
        proxy_val = body.proxy_url.strip() if isinstance(body.proxy_url, str) and body.proxy_url.strip() else None
        data = scrub_account_secrets(
            await transport.patch(
                f"/api/v1/identities/{enc_agent}/proxy",
                {"proxyUrl": proxy_val},
            )
        )
        if not isinstance(data, dict):
            raise PluginCommandError("Unexpected response from Gateway identity proxy endpoint", kind="user")
        return data
