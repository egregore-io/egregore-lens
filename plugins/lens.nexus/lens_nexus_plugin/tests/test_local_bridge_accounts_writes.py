from __future__ import annotations

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin import daemon_ipc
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
    _REMOVE_TIMEOUT_S,
)


class _FailIfCalledTransport:
    async def get(self, *args, **kwargs):
        raise AssertionError(f"Gateway GET must not be called: {args}")

    async def post(self, *args, **kwargs):
        raise AssertionError(f"Gateway POST must not be called: {args}")

    async def patch(self, *args, **kwargs):
        raise AssertionError(f"Gateway PATCH must not be called: {args}")

    async def delete(self, *args, **kwargs):
        raise AssertionError(f"Gateway DELETE must not be called: {args}")


class _RecordingTransport:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, object]] = []

    async def patch(self, path: str, payload=None, **kwargs):
        self.calls.append(("PATCH", path, payload))
        return {"account": {"id": "acc_1", "label": "from-gw"}}


class _StubNexus:
    def __init__(self, transport) -> None:
        self._transport_obj = transport

    async def _transport(self):
        return self._transport_obj


@pytest.mark.asyncio
async def test_all_supported_accounts_writes_route_over_local_bridge():
    recorded: list[tuple[str, dict, float | None]] = []

    async def writer(method: str, params: dict, timeout_s: float | None):
        recorded.append((method, params, timeout_s))
        if method == "accounts.remove":
            return {"removed": True, "folderRemoved": True, "keptAt": None}
        if method == "accounts.login.start":
            return {"ok": True, "loginId": "log_1", "status": "pending"}
        if method == "accounts.login.cancel":
            return {"loginId": "log_1", "status": "cancelled"}
        if method in ("accounts.attach", "accounts.detach"):
            return {"attachments": {"byHarness": {}}}
        return {"account": {"id": "acc_1", "token": "secret-should-be-scrubbed"}}

    async def get_nexus():
        return _StubNexus(_FailIfCalledTransport())

    cmds = AccountsManagerCommands(get_nexus, local_bridge_write=writer)

    renamed = await cmds.accounts_rename(AccountRenameArgs(id="acc_1", label="Primary"))
    assert renamed["id"] == "acc_1"
    assert "token" not in renamed

    await cmds.accounts_pause(AccountIdArgs(id="acc_1"))
    await cmds.accounts_resume(AccountIdArgs(id="acc_1"))
    await cmds.accounts_refresh_usage(AccountIdArgs(id="acc_1"))
    removed = await cmds.accounts_remove(AccountRemoveArgs(id="acc_1", revision="rev_1"))
    assert removed["outcome"] == "removed"
    await cmds.accounts_set_proxy(AccountSetProxyArgs(id="acc_1", proxyUrl="http://127.0.0.1:8080"))
    await cmds.identity_attach_account(
        IdentityAttachAccountArgs(agentId="a_1", accountId="acc_1", replace=True)
    )
    await cmds.identity_detach_account(
        IdentityDetachAccountArgs(agentId="a_1", harness="claude")
    )
    await cmds.accounts_login_start(
        AccountLoginStartArgs(
            harness="claude",
            label="Work",
            accountId="acc_1",
            proxyUrl="http://127.0.0.1:8080",
            preferDeviceCode=True,
        )
    )
    await cmds.accounts_login_cancel(AccountLoginIdArgs(loginId="log_1"))

    assert recorded == [
        ("accounts.rename", {"id": "acc_1", "label": "Primary"}, None),
        ("accounts.pause", {"id": "acc_1"}, None),
        ("accounts.resume", {"id": "acc_1"}, None),
        ("accounts.usage.refresh", {"id": "acc_1"}, None),
        ("accounts.remove", {"id": "acc_1", "revision": "rev_1"}, _REMOVE_TIMEOUT_S),
        ("accounts.proxy.set", {"id": "acc_1", "proxyUrl": "http://127.0.0.1:8080"}, None),
        ("accounts.attach", {"agentId": "a_1", "accountId": "acc_1", "replace": True}, None),
        ("accounts.detach", {"agentId": "a_1", "harness": "claude"}, None),
        (
            "accounts.login.start",
            {
                "harness": "claude",
                "label": "Work",
                "accountId": "acc_1",
                "proxyUrl": "http://127.0.0.1:8080",
                "preferDeviceCode": True,
            },
            None,
        ),
        ("accounts.login.cancel", {"loginId": "log_1"}, None),
    ]


@pytest.mark.asyncio
async def test_accounts_remove_maps_conflict_refusal_and_uncertain_without_gateway_fallback():
    async def get_nexus():
        return _StubNexus(_FailIfCalledTransport())

    async def conflict_writer(method: str, params: dict, timeout_s: float | None):
        raise daemon_ipc.DaemonIpcCommandRefused(
            "agents still running",
            code=-32012,
            data={
                "errorCode": "agents_running",
                "agents": [{"agentId": "a_9", "name": "worker"}],
            },
        )

    cmds_conflict = AccountsManagerCommands(get_nexus, local_bridge_write=conflict_writer)
    assert await cmds_conflict.accounts_remove(AccountRemoveArgs(id="acc_1", revision="rev_1")) == {
        "outcome": "agents_running",
        "agents": [{"agentId": "a_9", "name": "worker"}],
    }

    async def hard_refusal_writer(method: str, params: dict, timeout_s: float | None):
        raise daemon_ipc.DaemonIpcCommandRefused("disabled", code=-32001)

    cmds_refused = AccountsManagerCommands(get_nexus, local_bridge_write=hard_refusal_writer)
    with pytest.raises(PluginCommandError):
        await cmds_refused.accounts_remove(AccountRemoveArgs(id="acc_1", revision="rev_1"))

    async def uncertain_writer(method: str, params: dict, timeout_s: float | None):
        raise daemon_ipc.DaemonIpcCommandUncertain("connection dropped after write")

    cmds_uncertain = AccountsManagerCommands(get_nexus, local_bridge_write=uncertain_writer)
    assert await cmds_uncertain.accounts_remove(AccountRemoveArgs(id="acc_1", revision="rev_1")) == {
        "outcome": "unknown"
    }


@pytest.mark.asyncio
async def test_unavailable_pre_write_falls_back_while_refusal_does_not():
    gw = _RecordingTransport()

    async def get_nexus():
        return _StubNexus(gw)

    async def unavailable_writer(method: str, params: dict, timeout_s: float | None):
        return None

    cmds_gw = AccountsManagerCommands(get_nexus, local_bridge_write=unavailable_writer)
    res = await cmds_gw.accounts_rename(AccountRenameArgs(id="acc_1", label="Next"))
    assert res["label"] == "from-gw"
    assert gw.calls == [("PATCH", "/api/v1/accounts/acc_1/label", {"label": "Next"})]

    gw2 = _RecordingTransport()

    async def get_nexus_2():
        return _StubNexus(gw2)

    async def refused_writer(method: str, params: dict, timeout_s: float | None):
        raise daemon_ipc.DaemonIpcCommandRefused("invalid label", code=-32602)

    cmds_refused = AccountsManagerCommands(get_nexus_2, local_bridge_write=refused_writer)
    with pytest.raises(PluginCommandError):
        await cmds_refused.accounts_rename(AccountRenameArgs(id="acc_1", label="Bad"))
    assert gw2.calls == []


@pytest.mark.asyncio
async def test_send_live_operator_command_preserves_conflict_data_and_keeps_32011_uncertain(
    monkeypatch: pytest.MonkeyPatch,
):
    endpoint = daemon_ipc.DaemonIpcEndpoint(
        path="/tmp/fake-ipc.sock",
        token="tok",
        daemon_boot_id="boot_1",
    )

    async def fake_key(*args, **kwargs):
        return (object(), {"bootId": "boot_1"})

    monkeypatch.setattr(daemon_ipc, "_ensure_live_command_key", fake_key)
    monkeypatch.setattr(daemon_ipc, "_sign_live_command_proof", lambda *args, **kwargs: {"sig": "ok"})

    async def fake_conflict(ep, payload, **kwargs):
        return {
            "version": 1,
            "requestId": payload["requestId"],
            "error": {
                "code": -32012,
                "message": "Account has running agents",
                "data": {"errorCode": "agents_running", "agents": [{"agentId": "a_1", "name": "bot"}]},
            },
        }

    monkeypatch.setattr(daemon_ipc, "_raw_ipc_round_trip", fake_conflict)
    with pytest.raises(daemon_ipc.DaemonIpcCommandRefused) as exc_info:
        await daemon_ipc.send_live_operator_command(
            endpoint,
            method="accounts.remove",
            params={"id": "acc_1", "revision": "r1"},
            call_id="c1",
        )
    assert exc_info.value.code == -32012
    assert exc_info.value.data == {
        "errorCode": "agents_running",
        "agents": [{"agentId": "a_1", "name": "bot"}],
    }

    async def fake_uncertain(ep, payload, **kwargs):
        return {
            "version": 1,
            "requestId": payload["requestId"],
            "result": {"ok": False, "code": -32011, "message": "Delivery uncertain"},
        }

    monkeypatch.setattr(daemon_ipc, "_raw_ipc_round_trip", fake_uncertain)
    with pytest.raises(daemon_ipc.DaemonIpcCommandUncertain):
        await daemon_ipc.send_live_operator_command(
            endpoint,
            method="accounts.remove",
            params={"id": "acc_1", "revision": "r1"},
            call_id="c2",
        )


@pytest.mark.asyncio
async def test_send_accounts_ipc_aborts_before_write_when_guard_refuses(
    monkeypatch: pytest.MonkeyPatch,
):
    endpoint = daemon_ipc.DaemonIpcEndpoint(
        path="/tmp/fake-ipc.sock",
        token="tok",
        daemon_boot_id="boot_1",
    )
    monkeypatch.setattr(daemon_ipc, "read_daemon_ipc_endpoint", lambda _home=None: endpoint)
    called_round_trip = False

    async def fake_key(*args, **kwargs):
        return (object(), {"bootId": "boot_1"})

    async def fake_round_trip(*args, **kwargs):
        nonlocal called_round_trip
        called_round_trip = True
        return {}

    monkeypatch.setattr(daemon_ipc, "_ensure_live_command_key", fake_key)
    monkeypatch.setattr(daemon_ipc, "_sign_live_command_proof", lambda *args, **kwargs: {"sig": "ok"})
    monkeypatch.setattr(daemon_ipc, "_raw_ipc_round_trip", fake_round_trip)

    def abort_guard() -> None:
        raise daemon_ipc.DaemonIpcCommandRefused("source switched")

    with pytest.raises(daemon_ipc.DaemonIpcCommandRefused, match="source switched"):
        await daemon_ipc.send_accounts_ipc(
            "accounts.rename",
            {"id": "acc_1", "label": "Next"},
            before_write=abort_guard,
        )
    assert called_round_trip is False

    with pytest.raises(daemon_ipc.DaemonIpcCommandRefused, match="Unsupported"):
        await daemon_ipc.send_accounts_ipc("accounts.unknown", {})


def _register_accounts_backend(monkeypatch: pytest.MonkeyPatch, *, send_fn=None):
    from lens_nexus_plugin import backend as backend_mod

    captured: dict[str, object] = {}
    commands: dict[str, object] = {}
    state: dict[str, object] = {"send_fn": send_fn}
    original_backend = backend_mod.NexusBackend

    def capture_backend(*args, **kwargs):
        inst = original_backend(*args, **kwargs)
        captured["backend"] = inst
        return inst

    async def dispatch_send(*args, **kwargs):
        fn = state["send_fn"]
        assert fn is not None, "send_accounts_ipc should not be called"
        return await fn(*args, **kwargs)

    class _Host:
        def command(self, fn) -> None:
            commands[fn.__name__] = fn

    monkeypatch.setattr(backend_mod, "NexusBackend", capture_backend)
    monkeypatch.setattr(daemon_ipc, "bridge_advertises_capability", lambda cap: cap == "accounts")
    monkeypatch.setattr(daemon_ipc, "send_accounts_ipc", dispatch_send)
    backend_mod.register(_Host())
    backend = captured["backend"]
    monkeypatch.setattr(backend, "_is_remote_gateway_override", lambda: False)
    monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://127.0.0.1:4100")
    return backend, commands, state


@pytest.mark.asyncio
async def test_backend_accounts_write_blocks_active_login_without_ipc_or_gateway(
    monkeypatch: pytest.MonkeyPatch,
):
    ipc_called = False
    gw_called = False

    async def fake_send(*args, **kwargs):
        nonlocal ipc_called
        ipc_called = True
        return {"account": {"id": "acc_1", "label": "should-not-happen"}}

    backend, commands, _state = _register_accounts_backend(monkeypatch, send_fn=fake_send)

    async def fake_link_client(_expected):
        nonlocal gw_called
        gw_called = True
        return _StubNexus(_FailIfCalledTransport())

    monkeypatch.setattr(backend, "_link_client", fake_link_client)
    backend._login_in_progress = 1

    with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
        await commands["accounts_rename"](AccountRenameArgs(id="acc_1", label="Next"))
    assert ipc_called is False
    assert gw_called is False


@pytest.mark.asyncio
async def test_backend_accounts_write_refuses_unavailable_fallback_after_source_or_login_change(
    monkeypatch: pytest.MonkeyPatch,
):
    backend, commands, state = _register_accounts_backend(monkeypatch)
    gw = _RecordingTransport()

    async def fake_link_client(_expected):
        return _StubNexus(gw)

    monkeypatch.setattr(backend, "_link_client", fake_link_client)

    async def rotate_then_unavailable(*args, **kwargs):
        backend._session_source_generation = "rotated-gen"
        raise daemon_ipc.DaemonIpcUnavailable("ipc unavailable during key setup")

    state["send_fn"] = rotate_then_unavailable
    with pytest.raises(PluginCommandError, match="source changed"):
        await commands["accounts_rename"](AccountRenameArgs(id="acc_1", label="Next"))
    assert gw.calls == []

    async def login_then_unavailable(*args, **kwargs):
        backend._login_in_progress = 1
        raise daemon_ipc.DaemonIpcUnavailable("ipc unavailable during key setup")

    backend._login_in_progress = 0
    state["send_fn"] = login_then_unavailable
    with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
        await commands["accounts_rename"](AccountRenameArgs(id="acc_1", label="Next"))
    assert gw.calls == []

    async def login_in_before_write(*args, **kwargs):
        before_write = kwargs.get("before_write")
        assert before_write is not None
        backend._login_in_progress = 1
        before_write()
        raise AssertionError("before_write should have raised")

    backend._login_in_progress = 0
    state["send_fn"] = login_in_before_write
    with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
        await commands["accounts_rename"](AccountRenameArgs(id="acc_1", label="Next"))
    assert gw.calls == []

    async def same_source_unavailable(*args, **kwargs):
        raise daemon_ipc.DaemonIpcUnavailable("ipc not running")

    backend._login_in_progress = 0
    state["send_fn"] = same_source_unavailable
    res = await commands["accounts_rename"](AccountRenameArgs(id="acc_1", label="Next"))
    assert res["label"] == "from-gw"
    assert gw.calls == [("PATCH", "/api/v1/accounts/acc_1/label", {"label": "Next"})]
