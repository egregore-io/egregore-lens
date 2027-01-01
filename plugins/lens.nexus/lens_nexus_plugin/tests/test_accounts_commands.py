"""Tests for provider-agnostic Nexus Manager Gateway commands."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from lens_nexus_plugin.accounts_commands import (
    AccountIdArgs,
    AccountLoginIdArgs,
    AccountLoginStartArgs,
    AccountRemoveArgs,
    AccountRenameArgs,
    AccountSetProxyArgs,
    AccountsManagerCommands,
    IdentityAttachAccountArgs,
    IdentityDetachAccountArgs,
    IdentityProxyGetArgs,
    IdentitySetProxyArgs,
)
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity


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
    """regression: reads use narrow accounts:read (no admin:*); mutations use dedicated admin client."""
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

    install_program_identity(
        monkeypatch,
        lambda *, force_refresh=False: _async_return(
            ProgramIdentity(
                token="op_secret_1",
                daemon_boot_id="boot_accounts",
                name="overseer",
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
    monkeypatch.setattr(backend_mod, "_gateway_discovery", lambda: {"url": gateway, "pid": backend_mod.os.getpid()})
    monkeypatch.setattr(be, "_resolve_gateway", lambda: _async_return((gateway, "env")))
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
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
        IdentitySetProxyArgs(agentId="agt_01A", proxyUrl="http://10.0.0.9:8080")
    )
    assert id_proxy["proxyUrl"] == "http://10.0.0.9:8080"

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
        ("PATCH", "/api/v1/identities/agt_01A/proxy", {"proxyUrl": "http://10.0.0.9:8080"}),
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


@pytest.mark.parametrize(("folder", "shown"), [
    (r"C:\Users\user\AppData\Local\Programs\Egregore Lens\resources\nexus",
     r'cmd /c "C:\Users\user\AppData\Local\Programs\Egregore Lens\resources\nexus\bin\nexus.exe" accounts signin acc_01'),
    (r"D:\Apps (new)\O'Neil\nexus",
     r"""powershell -NoProfile -Command "& 'D:\Apps (new)\O''Neil\nexus\bin\nexus.exe' accounts signin acc_01""" + '"'),
])
def test_on_windows_a_terminal_sign_in_names_the_nexus_that_came_with_lens(monkeypatch, folder, shown):
    from lens_nexus_plugin import accounts_commands

    login = {"argv": ["nexus", "accounts", "signin", "acc_01"], "commandDisplay": "nexus accounts signin acc_01"}
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", folder)
    assert accounts_commands._runnable_here(login) == login
    monkeypatch.setattr(accounts_commands, "os", SimpleNamespace(name="nt", environ={"LENS_BUNDLED_NEXUS_DIR": folder}))
    assert accounts_commands._runnable_here(login) == {**login, "commandDisplay": shown}
    # Nothing but Nexus's own plain words is put into a command.
    odd = {**login, "argv": ["nexus", "accounts", 'x" & calc']}
    assert accounts_commands._runnable_here(odd) == odd
    assert accounts_commands._runnable_here({"ok": True}) == {"ok": True}


class _RemovalTransport(_StubTransport):
    def __init__(self, answer) -> None:
        super().__init__()
        self.answer = answer

    async def get(self, path: str):
        self.calls.append(("GET", path, None))
        return self._said()

    async def delete(self, path: str, *, payload: dict, timeout_s: float, accept_status: tuple[int, ...]):
        self.calls.append(("DELETE", path, payload))
        assert timeout_s < 30 and accept_status == (409,)
        return self._said()

    def _said(self):
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


def _removal_commands(answer, *, here: bool = True):
    transport = _RemovalTransport(answer)
    commands = AccountsManagerCommands(lambda: _async_return(_StubNexus(transport)), on_this_computer=lambda: here)
    return commands, transport


def _refused(status: int | None, code: str | None = None):
    from lens_nexus.errors import NexusUpstreamError

    return NexusUpstreamError("nexus gateway said /home/person/.nexus/accounts/homes/acc_1", status_code=status, error_code=code)


@pytest.mark.asyncio
async def test_removal_facts_are_only_what_nexus_says():
    facts = {
        "removable": True, "reason": None, "revision": "r1", "folderBytes": 12, "onlyCopyInFolder": True, "folder": "/home/person/secret",
        "agents": [{"agentId": "a1", "name": "Reviewer", "running": True}, {"agentId": "a2"}],
    }
    commands, transport = _removal_commands(facts)
    found = await commands.accounts_removal(AccountIdArgs(id="acc_1"))
    assert found == {
        "removable": True, "reason": None, "revision": "r1", "folderBytes": 12, "onlyCopyInFolder": True, "onThisComputer": True,
        "agents": [{"agentId": "a1", "name": "Reviewer", "running": True}, {"agentId": "a2", "name": None, "running": None}],
    }
    assert transport.calls == [("GET", "/api/v1/accounts/acc_1/removal", None)]
    commands, _ = _removal_commands({"revision": "r1", "agents": []})
    found = await commands.accounts_removal(AccountIdArgs(id="acc_1"))
    assert (found["removable"], found["folderBytes"], found["onlyCopyInFolder"]) == (False, None, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("answer", [{"removable": True, "revision": "r1"}, {"revision": "r1", "agents": [{"name": "Reviewer"}]}, {"agents": []}, None, _refused(503)])
async def test_no_facts_without_the_list_of_agents(answer):
    from lens.plugin import PluginCommandError

    commands, _ = _removal_commands(answer)
    with pytest.raises(PluginCommandError, match="which agents") as said:
        await commands.accounts_removal(AccountIdArgs(id="acc_1"))
    assert "/home" not in str(said.value)


@pytest.mark.asyncio
async def test_a_removed_account_leaves_no_path_in_the_answer(tmp_path, monkeypatch):
    from lens.domains.workspace import files
    from lens.plugin import PluginCommandError

    kept = tmp_path / "kept"
    kept.mkdir()
    opened = []
    monkeypatch.setattr(files, "default_application_command", lambda target: ["open", str(target)])
    monkeypatch.setattr(files, "launch_external_editor", lambda target, _command: opened.append(target))
    commands, transport = _removal_commands({"removed": True, "folderRemoved": True, "keptAt": str(kept)})
    found = await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1"))
    assert found == {"outcome": "removed", "folderRemoved": True, "kept": True, "canShow": True, "onThisComputer": True}
    assert transport.calls == [("DELETE", "/api/v1/accounts/acc_1", {"revision": "r1"})]
    await commands.accounts_show_kept(AccountIdArgs(id="acc_1"))
    assert opened == [kept]
    kept.rmdir()
    for account in ("acc_1", "acc_2"):
        with pytest.raises(PluginCommandError, match="not there"):
            await commands.accounts_show_kept(AccountIdArgs(id=account))
    assert opened == [kept]


@pytest.mark.asyncio
async def test_only_a_folder_of_this_computer_can_be_shown(tmp_path):
    file = tmp_path / "run.sh"
    file.write_text("")
    link = tmp_path / "link"
    link.symlink_to(tmp_path)
    for said, here in ((str(file), True), (str(link), True), ("kept", True), (str(tmp_path / "gone"), True), (str(tmp_path), False)):
        commands, _ = _removal_commands({"removed": True, "folderRemoved": False, "keptAt": said}, here=here)
        found = await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1"))
        assert (found["kept"], found["canShow"], found["folderRemoved"]) == (True, False, False), said


@pytest.mark.asyncio
async def test_a_refusal_is_told_and_no_answer_is_not_taken_for_one():
    from lens.plugin import PluginCommandError

    def refusal(code):
        return {"error": {"code": code, "message": "in /home/person/.nexus"}}

    for answer, outcome in (
        *((refusal(code), code) for code in ("agents_attached", "own_account", "only_copy_in_folder", "changed")),
        (refusal("something new"), "changed"), ({"error": "no"}, "changed"),
        (_refused(None), "unknown"), (_refused(504), "unknown"), ({"removed": False}, "unknown"), (None, "unknown"),
    ):
        commands, _ = _removal_commands(answer)
        assert await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1")) == {"outcome": outcome}
    agents = [{"agentId": "a1", "name": "Reviewer", "cwd": "/home/person"}, {"agentId": "a2"}, "a3"]
    for answer in ({"error": {"code": "agents_running", "agents": agents}}, {"error": {"code": "agents_running"}, "agents": agents}):
        commands, _ = _removal_commands(answer)
        assert await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1")) == {
            "outcome": "agents_running", "agents": [{"agentId": "a1", "name": "Reviewer"}, {"agentId": "a2", "name": None}],
        }
    commands, _ = _removal_commands({"error": {"code": "agents_running"}})
    assert await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1")) == {"outcome": "agents_running", "agents": []}
    commands, _ = _removal_commands(_refused(403))
    with pytest.raises(PluginCommandError, match="Nothing was removed") as said:
        await commands.accounts_remove(AccountRemoveArgs(id="acc_1", revision="r1"))
    assert "/home" not in str(said.value)


@pytest.mark.asyncio
async def test_the_list_says_whether_nexus_can_remove():
    for said, can in ((True, True), (None, False), ("yes", False)):
        commands, _ = _removal_commands({"accounts": [], "providerAvailable": True, "canRemove": said})
        assert (await commands.accounts_list())["canRemove"] is can


def test_only_an_account_itself_can_be_removed_over_the_operators_way():
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.backend import _validate_link_admin_request

    _validate_link_admin_request("DELETE", "/api/v1/accounts/acc_1")
    for path in ("/api/v1/accounts", "/api/v1/accounts/login", "/api/v1/accounts/opencode", "/api/v1/accounts/acc_1/label"):
        with pytest.raises(PluginCommandError):
            _validate_link_admin_request("DELETE", path)


@pytest.mark.asyncio
async def test_local_bridge_accounts_reads_skip_gateway_and_scrub_secrets():
    from lens_nexus_plugin.accounts_commands import scrub_account_secrets

    transport = _StubTransport()
    nexus = _StubNexus(transport)

    async def get_nexus():
        return nexus

    bridge_calls: list[tuple[str, dict]] = []

    async def fake_local_bridge(method: str, params: dict):
        bridge_calls.append((method, params))
        if method == "accounts.list":
            return {
                "providerAvailable": True,
                "canRemove": True,
                "accounts": [
                    {
                        "id": "acc_local_1",
                        "harness": "claude",
                        "label": "Local Claude",
                        "signinHint": "diag sk-plainsecret99999999 http://user:pass@proxy.test:8080",
                        "accessToken": "secret-access-token-must-never-leak",
                        "envOverrides": {"API_KEY": "secret-override"},
                    }
                ],
            }
        if method == "accounts.login.harnesses":
            return {"harnesses": [{"harness": "claude", "label": "Claude", "modes": ["browser"], "defaultMode": "browser"}]}
        if method == "accounts.proxy.get":
            return {"agentId": params["agentId"], "proxyUrl": None, "effectiveProxyUrl": None, "inheritedFromAccountId": None}
        return None

    cmds = AccountsManagerCommands(get_nexus, local_bridge_read=fake_local_bridge)
    listed = await cmds.accounts_list()
    assert listed["providerAvailable"] is True
    assert listed["accounts"][0]["id"] == "acc_local_1"
    assert "accessToken" not in listed["accounts"][0]
    assert "envOverrides" not in listed["accounts"][0]
    assert "sk-plainsecret99999999" not in listed["accounts"][0]["signinHint"]
    assert "user:pass@proxy.test" not in listed["accounts"][0]["signinHint"]

    harnesses = await cmds.accounts_login_harnesses()
    assert harnesses["harnesses"][0]["harness"] == "claude"

    proxy = await cmds.identity_get_proxy(IdentityProxyGetArgs(agentId="agt_1"))
    assert proxy["agentId"] == "agt_1"

    # Zero Gateway HTTP calls occurred while local bridge served accounts reads.
    assert transport.calls == []
    assert [m for m, _ in bridge_calls] == ["accounts.list", "accounts.login.harnesses", "accounts.proxy.get"]

    scrubbed = scrub_account_secrets(
        {
            "ok": True,
            "oauthSecret": "drop-me",
            "note": "Bearer supersecrettoken12345 and https://example.test/cb?access_token=bad123",
        }
    )
    assert "oauthSecret" not in scrubbed
    assert "supersecrettoken12345" not in scrubbed["note"]
    assert "bad123" not in scrubbed["note"]


def test_bridge_advertises_capability_checks_manifest(tmp_path):
    import json
    import os
    from lens_nexus_plugin.daemon_ipc import bridge_advertises_capability

    assert bridge_advertises_capability("accounts", nexus_home=tmp_path) is False
    manifest = tmp_path / "lens-bridge-endpoint.json"
    manifest.write_text(
        json.dumps({"version": 1, "capabilities": ["agents", "accounts"], "pid": os.getpid()}),
        encoding="utf-8",
    )
    assert bridge_advertises_capability("accounts", nexus_home=tmp_path) is True
    assert bridge_advertises_capability("unknown_cap", nexus_home=tmp_path) is False


@pytest.mark.asyncio
async def test_resolve_member_account_metadata_bridge_only_never_calls_gateway():
    from lens_nexus_plugin.backend import NexusBackend

    backend = NexusBackend.__new__(NexusBackend)
    backend._configured_gateway = lambda: None
    called_source_client = False

    async def fail_source_client(*_args, **_kwargs):
        nonlocal called_source_client
        called_source_client = True
        raise AssertionError("bridge://local must never call _source_client")

    backend._source_client = fail_source_client
    backend._nexus = fail_source_client

    async def fake_bridge(method: str, _params: dict):
        assert method == "accounts.list"
        return {
            "providerAvailable": True,
            "accounts": [
                {
                    "id": "acc_1",
                    "harness": "claude",
                    "label": "Work Claude",
                    "expectedHandle": "operator@example.test",
                    "status": "active",
                    "profileMode": "isolated",
                    "attachedIdentities": [{"agentId": "agt_worker"}],
                }
            ],
        }

    backend._accounts_mgr = AccountsManagerCommands(fail_source_client, local_bridge_read=fake_bridge)
    meta = await backend._resolve_member_account_metadata(
        agent_id="agt_worker",
        harness="claude",
        expected_gateway_url="bridge://local",
    )
    assert called_source_client is False
    assert meta is not None
    assert meta["label"] == "Work Claude"


@pytest.mark.asyncio
async def test_accounts_list_local_bridge_only_never_calls_gateway_when_bridge_read_is_unavailable():
    gateway_called = False

    async def fail_nexus():
        nonlocal gateway_called
        gateway_called = True
        raise AssertionError("an off Gateway must not be asked for this computer's accounts")

    async def bridge_unavailable(_method: str, _params: dict):
        return None

    cmds = AccountsManagerCommands(
        fail_nexus,
        local_bridge_only=lambda: True,
        local_bridge_read=bridge_unavailable,
    )
    listed = await cmds.accounts_list()
    assert listed == {"accounts": [], "providerAvailable": False, "canRemove": False}
    assert gateway_called is False
