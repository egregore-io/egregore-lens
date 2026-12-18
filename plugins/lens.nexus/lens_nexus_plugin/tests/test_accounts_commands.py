"""Tests for provider-agnostic Nexus Manager Gateway commands (T-1310)."""
from __future__ import annotations

import pytest

from lens_nexus_plugin.accounts_commands import (
    AccountIdArgs,
    AccountLoginIdArgs,
    AccountLoginStartArgs,
    AccountRenameArgs,
    AccountSetProxyArgs,
    AccountsManagerCommands,
    IdentityAttachAccountArgs,
    IdentityDetachAccountArgs,
    IdentityProxyGetArgs,
    IdentitySetProxyArgs,
)


class _StubTransport:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict | None]] = []

    async def get(self, path: str):
        self.calls.append(("GET", path, None))
        if path == "/api/v1/accounts":
            return {
                "providerAvailable": True,
                "accounts": [{"id": "acc_01TEST", "harness": "claude", "label": "Work"}],
            }
        return {"id": "acc_01TEST", "harness": "claude", "label": "Work"}

    async def patch(self, path: str, payload: dict):
        self.calls.append(("PATCH", path, payload))
        if "label" in payload:
            return {"id": "acc_01TEST", "label": payload["label"], "authRevision": 1}
        if path.startswith("/api/v1/accounts/"):
            return {"account": {"id": "acc_01TEST", "proxyUrl": payload.get("proxyUrl")}}
        return {
            "agentId": "agt_01A",
            "proxyUrl": payload.get("proxyUrl"),
            "effectiveProxyUrl": payload.get("proxyUrl"),
            "inheritedFromAccountId": None,
        }

    async def post(self, path: str, payload: dict):
        self.calls.append(("POST", path, payload))
        return {"ok": True, "path": path}

    async def delete(self, path: str):
        self.calls.append(("DELETE", path, None))
        return {"ok": True, "path": path}


class _StubNexus:
    def __init__(self, transport: _StubTransport) -> None:
        self._t = transport

    async def _transport(self):
        return self._t


@pytest.mark.asyncio
async def test_accounts_commands_route_neutrally_to_gateway_api():
    transport = _StubTransport()
    nexus = _StubNexus(transport)

    async def get_nexus():
        return nexus

    cmds = AccountsManagerCommands(get_nexus)

    listed = await cmds.accounts_list()
    assert listed["providerAvailable"] is True
    assert listed["accounts"][0]["id"] == "acc_01TEST"

    renamed = await cmds.accounts_rename(AccountRenameArgs(id="acc_01TEST", label="Work Main"))
    assert renamed["label"] == "Work Main"
    assert renamed["authRevision"] == 1

    await cmds.accounts_pause(AccountIdArgs(id="acc_01TEST"))
    await cmds.accounts_resume(AccountIdArgs(id="acc_01TEST"))
    await cmds.accounts_refresh_usage(AccountIdArgs(id="acc_01TEST"))
    await cmds.identity_attach_account(
        IdentityAttachAccountArgs(agentId="agt_01A", accountId="acc_01TEST", replace=True)
    )
    await cmds.identity_detach_account(
        IdentityDetachAccountArgs(agentId="agt_01A", harness="claude")
    )

    assert transport.calls == [
        ("GET", "/api/v1/accounts", None),
        ("PATCH", "/api/v1/accounts/acc_01TEST/label", {"label": "Work Main"}),
        ("POST", "/api/v1/accounts/acc_01TEST/pause", {}),
        ("POST", "/api/v1/accounts/acc_01TEST/resume", {}),
        ("POST", "/api/v1/accounts/acc_01TEST/refresh-usage", {}),
        (
            "POST",
            "/api/v1/identities/agt_01A/accounts/attach",
            {"accountId": "acc_01TEST", "replace": True},
        ),
        ("DELETE", "/api/v1/identities/agt_01A/accounts/claude", None),
    ]


@pytest.mark.asyncio
async def test_reads_use_narrow_accounts_read_control_scope_and_mutations_use_admin_client():
    """T-1462 regression: reads use narrow accounts:read (no admin:*); mutations use dedicated admin client."""
    from lens_nexus_plugin import local_operator_auth
    from lens_nexus_plugin.backend import _validate_link_admin_request
    from lens.plugin import PluginCommandError

    # 1. CONTROL_SCOPES includes narrow accounts:read and keeps admin:* strictly out
    assert "accounts:read" in local_operator_auth.CONTROL_SCOPES
    assert "admin:*" not in local_operator_auth.CONTROL_SCOPES

    # 2. Separate read (control) vs admin transports verify Gateway scope split:
    #    - GET /api/v1/accounts & GET /api/v1/accounts/:id -> read transport (CONTROL_SCOPES)
    #    - PATCH/POST/DELETE mutations -> admin transport (LinkAdminAuth admin:*)
    read_transport = _StubTransport()
    admin_transport = _StubTransport()
    cmds = AccountsManagerCommands(
        lambda: _async_return(_StubNexus(read_transport)),
        lambda: _async_return(_StubNexus(admin_transport)),
    )

    listed = await cmds.accounts_list()
    assert listed["providerAvailable"] is True
    detail = await cmds.accounts_get(AccountIdArgs(id="acc_01TEST"))
    assert detail["id"] == "acc_01TEST"

    await cmds.accounts_rename(AccountRenameArgs(id="acc_01TEST", label="Renamed"))
    await cmds.accounts_pause(AccountIdArgs(id="acc_01TEST"))
    await cmds.accounts_resume(AccountIdArgs(id="acc_01TEST"))
    await cmds.accounts_refresh_usage(AccountIdArgs(id="acc_01TEST"))
    await cmds.identity_attach_account(
        IdentityAttachAccountArgs(agentId="agt_01A", accountId="acc_01TEST", replace=False)
    )
    await cmds.identity_detach_account(
        IdentityDetachAccountArgs(agentId="agt_01A", harness="claude")
    )

    assert [c[:2] for c in read_transport.calls] == [
        ("GET", "/api/v1/accounts"),
        ("GET", "/api/v1/accounts/acc_01TEST"),
    ]
    assert [c[:2] for c in admin_transport.calls] == [
        ("PATCH", "/api/v1/accounts/acc_01TEST/label"),
        ("POST", "/api/v1/accounts/acc_01TEST/pause"),
        ("POST", "/api/v1/accounts/acc_01TEST/resume"),
        ("POST", "/api/v1/accounts/acc_01TEST/refresh-usage"),
        ("POST", "/api/v1/identities/agt_01A/accounts/attach"),
        ("DELETE", "/api/v1/identities/agt_01A/accounts/claude"),
    ]

    # 3. _LinkAdminTransport allows only exact account mutation method+path pairs, never reads or traversal
    _validate_link_admin_request("PATCH", "/api/v1/accounts/acc_01TEST/label")
    _validate_link_admin_request("POST", "/api/v1/accounts/acc_01TEST/pause")
    _validate_link_admin_request("POST", "/api/v1/accounts/acc_01TEST/resume")
    _validate_link_admin_request("POST", "/api/v1/accounts/acc_01TEST/refresh-usage")
    _validate_link_admin_request("POST", "/api/v1/identities/agt_01A/accounts/attach")
    _validate_link_admin_request("DELETE", "/api/v1/identities/agt_01A/accounts/claude")

    for method, bad_path in (
        ("GET", "/api/v1/accounts"),
        ("GET", "/api/v1/accounts/acc_01TEST"),
        ("GET", "/api/v1/accounts/acc_01TEST/label"),
        ("POST", "/api/v1/accounts/acc_01TEST/label"),
        ("DELETE", "/api/v1/accounts/acc_01TEST/pause"),
        ("POST", "/api/v1/accounts/../messages"),
        ("DELETE", "/api/v1/identities/agt_01A/accounts/claude/extra"),
    ):
        with pytest.raises(PluginCommandError):
            _validate_link_admin_request(method, bad_path)


async def _async_return(value):
    return value


@pytest.mark.asyncio
async def test_end_to_end_backend_accounts_list_uses_narrow_control_token_without_admin(
    monkeypatch: pytest.MonkeyPatch,
):
    """Proof against a simulated Gateway enforcing accountsHandlers.ts requireAccountsRead:
    backend.accounts_list mints CONTROL_SCOPES (with accounts:read, without admin:*) and gets 200 OK."""
    import json
    import httpx
    from lens_nexus_plugin import backend as backend_mod
    from lens_nexus_plugin import daemon_ipc, local_operator_auth, recording_auth

    gateway = "http://127.0.0.1:18462"
    minted_scopes: list[list[str]] = []
    tokens_by_bearer: dict[str, set[str]] = {}
    calls: list[tuple[str, str, int]] = []

    monkeypatch.setattr(
        daemon_ipc,
        "fetch_operator_token",
        lambda *, force_refresh=False: _async_return(
            daemon_ipc.DaemonOperatorToken(
                token="op_secret_1",
                daemon_boot_id="boot_t1462",
                name="owner",
                project="default",
            )
        ),
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/v1/auth/tokens":
            body = json.loads(request.content.decode("utf-8"))
            scopes = list(body["scopes"])
            minted_scopes.append(scopes)
            tok = f"nx_at_{len(minted_scopes)}"
            tokens_by_bearer[tok] = set(scopes)
            now_ms = int(recording_auth.time.time() * 1000)
            return httpx.Response(
                201,
                json={
                    "tokenId": f"bt_{len(minted_scopes)}",
                    "familyId": f"bf_{len(minted_scopes)}",
                    "accessToken": tok,
                    "refreshToken": f"nx_rt_{len(minted_scopes)}",
                    "expiresAt": now_ms + recording_auth.ACCESS_TTL_MS,
                    "refreshExpiresAt": now_ms + recording_auth.REFRESH_TTL_MS,
                    "scopes": scopes,
                },
            )
        auth = request.headers.get("authorization", "")
        bearer = auth.removeprefix("Bearer ").strip()
        scopes = tokens_by_bearer.get(bearer, set())
        if request.method == "GET" and request.url.path == "/api/v1/accounts":
            if "admin:*" in scopes or "accounts:read" in scopes:
                calls.append(("GET", request.url.path, 200))
                return httpx.Response(
                    200,
                    json={
                        "providerAvailable": True,
                        "accounts": [{"id": "acc_01REAL", "harness": "claude", "label": "Work"}],
                    },
                )
            calls.append(("GET", request.url.path, 403))
            return httpx.Response(
                403,
                json={"error": {"code": "forbidden", "message": "missing required scope: admin:*"}},
            )
        if request.method == "POST" and request.url.path == "/api/v1/accounts/acc_01REAL/pause":
            if "admin:*" in scopes:
                calls.append(("POST", request.url.path, 200))
                return httpx.Response(200, json={"account": {"id": "acc_01REAL", "status": "paused"}})
            calls.append(("POST", request.url.path, 403))
            return httpx.Response(
                403,
                json={"error": {"code": "forbidden", "message": "missing required scope: admin:*"}},
            )
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "not found"}})

    transport = httpx.MockTransport(_handler)

    class _Host:
        def __init__(self) -> None:
            self.commands: dict[str, object] = {}
            self.storage: dict[str, object] = {}

        def command(self, fn):
            self.commands[fn.__name__] = fn
            return fn

        def emit(self, *_a, **_kw):
            pass

    host = _Host()
    be = backend_mod.NexusBackend(host)
    monkeypatch.setattr(be, "_resolve_gateway", lambda: _async_return((gateway, "env")))
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda: False)
    be._control_auth = local_operator_auth.LocalOperatorAuth(
        client_factory=lambda: httpx.AsyncClient(transport=transport)
    )
    be._link_auth = local_operator_auth.LinkAdminAuth(
        client_factory=lambda: httpx.AsyncClient(transport=transport)
    )
    monkeypatch.setattr(
        backend_mod,
        "httpx",
        type(
            "_MockHttpx",
            (),
            {
                "URL": httpx.URL,
                "Headers": httpx.Headers,
                "Request": httpx.Request,
                "HTTPError": httpx.HTTPError,
                "AsyncClient": lambda *a, **kw: httpx.AsyncClient(transport=transport, **{k: v for k, v in kw.items() if k != "transport"}),
            },
        ),
    )

    # 0. Pre-fix reproduction: a control token without accounts:read / admin:* fails HTTP 403
    legacy_scopes = [s for s in local_operator_auth.CONTROL_SCOPES if s != "accounts:read"]
    async with httpx.AsyncClient(transport=transport) as raw_client:
        mint_res = await raw_client.post(
            f"{gateway}/api/v1/auth/tokens",
            json={"scopes": legacy_scopes},
        )
        assert mint_res.status_code == 201
        legacy_bearer = mint_res.json()["accessToken"]
        denied_res = await raw_client.get(
            f"{gateway}/api/v1/accounts",
            headers={"authorization": f"Bearer {legacy_bearer}"},
        )
        assert denied_res.status_code == 403
        assert "missing required scope: admin:*" in denied_res.json()["error"]["message"]
    minted_scopes.clear()
    calls.clear()

    cmds = AccountsManagerCommands(be._nexus, lambda: be._link_client(None))

    # 1. accounts_list succeeds using narrow CONTROL_SCOPES (accounts:read, NO admin:*)
    res = await cmds.accounts_list()
    assert res["providerAvailable"] is True
    assert res["accounts"][0]["id"] == "acc_01REAL"
    assert len(minted_scopes) == 1
    assert "accounts:read" in minted_scopes[0]
    assert "admin:*" not in minted_scopes[0]

    # 2. accounts_pause succeeds via separate LinkAdminAuth (admin:*) without elevating _control_auth
    paused = await cmds.accounts_pause(AccountIdArgs(id="acc_01REAL"))
    assert paused["status"] == "paused"
    assert len(minted_scopes) == 2
    assert minted_scopes[1] == ["admin:*"]
    assert calls == [
        ("GET", "/api/v1/accounts", 200),
        ("POST", "/api/v1/accounts/acc_01REAL/pause", 200),
    ]


@pytest.mark.asyncio
async def test_login_and_proxy_commands_routing_and_registration():
    from lens_nexus_plugin import backend as backend_mod

    read_transport = _StubTransport()
    admin_transport = _StubTransport()
    cmds = AccountsManagerCommands(
        lambda: _async_return(_StubNexus(read_transport)),
        lambda: _async_return(_StubNexus(admin_transport)),
    )

    harnesses = await cmds.accounts_login_harnesses()
    assert harnesses == {"harnesses": []}

    started = await cmds.accounts_login_start(
        AccountLoginStartArgs(
            harness="claude",
            label="Work",
            proxyUrl="http://10.0.0.5:8080",
            preferDeviceCode=False,
        )
    )
    assert started["ok"] is True

    await cmds.accounts_login_status(AccountLoginIdArgs(loginId="login_12345678"))
    await cmds.accounts_login_cancel(AccountLoginIdArgs(loginId="login_12345678"))

    acc_proxy = await cmds.accounts_set_proxy(
        AccountSetProxyArgs(id="acc_01TEST", proxyUrl="socks5://127.0.0.1:1080")
    )
    assert acc_proxy["proxyUrl"] == "socks5://127.0.0.1:1080"

    await cmds.identity_get_proxy(IdentityProxyGetArgs(agentId="agt_01A"))
    id_proxy = await cmds.identity_set_proxy(
        IdentitySetProxyArgs(agentId="agt_01A", proxyUrl="http://10.0.0.1:8080")
    )
    assert id_proxy["proxyUrl"] == "http://10.0.0.1:8080"

    assert [c[:2] for c in read_transport.calls] == [
        ("GET", "/api/v1/accounts/login/harnesses"),
        ("GET", "/api/v1/identities/agt_01A/proxy"),
    ]
    assert admin_transport.calls == [
        (
            "POST",
            "/api/v1/accounts/login/start",
            {
                "harness": "claude",
                "label": "Work",
                "proxyUrl": "http://10.0.0.5:8080",
                "preferDeviceCode": False,
            },
        ),
        ("GET", "/api/v1/accounts/login/login_12345678", None),
        ("POST", "/api/v1/accounts/login/login_12345678/cancel", {}),
        ("PATCH", "/api/v1/accounts/acc_01TEST/proxy", {"proxyUrl": "socks5://127.0.0.1:1080"}),
        ("PATCH", "/api/v1/identities/agt_01A/proxy", {"proxyUrl": "http://10.0.0.1:8080"}),
    ]

    class _Host:
        def __init__(self) -> None:
            self.commands: list[str] = []

        def command(self, fn) -> None:
            self.commands.append(fn.__name__)

    host = _Host()
    backend_mod.register(host)
    for expected in [
        "accounts_login_harnesses",
        "accounts_login_start",
        "accounts_login_status",
        "accounts_login_cancel",
        "accounts_set_proxy",
        "identity_get_proxy",
        "identity_set_proxy",
    ]:
        assert expected in host.commands
