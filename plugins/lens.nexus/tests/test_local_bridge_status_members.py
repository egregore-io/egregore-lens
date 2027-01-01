from __future__ import annotations

import asyncio
import json
from pathlib import Path
import struct
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusEmptyArgs,
    NexusLocalBridgeModeArgs,
    NexusMembersArgs,
)


class _DummyStorage:
    def __init__(self, initial: dict | None = None) -> None:
        self._data = dict(initial or {})

    def get(self, key: str, default=None):
        return self._data.get(key, default)

    def set(self, key: str, value) -> None:
        self._data[key] = value


class _DummyHost:
    def __init__(self, storage: dict | None = None) -> None:
        self.storage = _DummyStorage(storage)
        self.lanes = None
        self.storage_dir = None
        self.data = None


def test_switches_off_never_uses_local_daemon_ipc_for_status() -> None:
    backend = NexusBackend(_DummyHost())

    async def _run() -> None:
        with (
            patch.object(daemon_ipc, "query_whoami", new_callable=AsyncMock) as mock_whoami,
            patch.object(
                backend,
                "_resolve_gateway",
                new_callable=AsyncMock,
                side_effect=RuntimeError("no gateway"),
            ),
        ):
            with pytest.raises(RuntimeError, match="no gateway"):
                await backend.status(NexusEmptyArgs(), None)  # type: ignore[arg-type]
            mock_whoami.assert_not_called()

    asyncio.run(_run())


def test_local_bridge_mode_serves_status_and_members_over_daemon_ipc() -> None:
    backend = NexusBackend(_DummyHost())
    app = SimpleNamespace(agent_list=None)

    async def _run() -> None:
        res_toggle = await backend.set_local_bridge_mode(
            NexusLocalBridgeModeArgs(enabled=True), None  # type: ignore[arg-type]
        )
        assert res_toggle.ok is True

        with (
            patch.object(
                daemon_ipc,
                "query_whoami",
                new_callable=AsyncMock,
                return_value={"name": "operator", "project": "default"},
            ) as mock_whoami,
            patch.object(
                app,
                "agent_list",
                new_callable=AsyncMock,
                return_value={
                    "agents": [
                        {
                            "agentId": "agt_worker",
                            "sessionId": "s_worker",
                            "name": "worker",
                            "identity": "worker",
                            "kind": "agent",
                            "harness": "claude",
                            "presence": "online",
                            "project": "default",
                            "role": "builder",
                            "computer": "local",
                            "turnActive": True,
                            "backgroundTasks": 1,
                            "subagents": [
                                {
                                    "id": "sub_1",
                                    "who": "researcher",
                                    "startedAt": 1700000000000,
                                    "live": True,
                                }
                            ],
                        }
                    ]
                },
            ) as mock_roster,
        ):
            status = await backend.status(NexusEmptyArgs(), None)  # type: ignore[arg-type]
            assert status.configured is True
            assert status.connected is True
            assert status.gateway_url == "bridge://local"
            assert status.recording_mode == "bridge"
            assert status.write_authenticated is True
            assert status.agent_lifecycle_authorized is True
            assert status.local_operator_name == "operator"
            assert status.local_operator_project == "default"
            mock_whoami.assert_awaited_once()

            members = await backend.members(NexusMembersArgs(), app)  # type: ignore[arg-type]
            assert len(members.members) == 1
            row = members.members[0]
            assert row.agent_id == "agt_worker"
            assert row.session_id == "s_worker"
            assert row.name == "worker"
            assert row.agent == "claude"
            assert row.presence == "online"
            assert row.turn_active is True
            assert row.background_tasks == 1
            assert row.subagents is not None and len(row.subagents) == 1
            mock_roster.assert_awaited_once()

    asyncio.run(_run())


def test_explicit_bridge_authority_selector_reads_roster_even_when_mode_flag_off() -> None:
    backend = NexusBackend(_DummyHost())
    app = SimpleNamespace(agent_list=None)

    async def _run() -> None:
        with patch.object(
            app,
            "agent_list",
            new_callable=AsyncMock,
            return_value={
                "agents": [
                    {
                        "agentId": "agt_scout",
                        "sessionId": "s_scout",
                        "name": "scout",
                        "harness": "codex",
                        "presence": "busy",
                    }
                ]
            },
        ) as mock_roster:
            with patch("lens_nexus_plugin.backend._gateway_discovery",
                       return_value={"url": "http://127.0.0.1:4200", "pid": 123}), patch(
                "lens_nexus_plugin.backend._pid_alive", return_value=True
            ):
                members = await backend.members(
                    NexusMembersArgs(expectedGatewayUrl="bridge://local"), app  # type: ignore[arg-type]
                )
            assert members.local_gateway_origin == "http://127.0.0.1:4200"
            assert [m.agent_id for m in members.members] == ["agt_scout"]
            mock_roster.assert_awaited_once()

    asyncio.run(_run())


def test_manual_remote_gateway_override_is_not_hijacked_by_local_bridge_mode() -> None:
    backend = NexusBackend(
        _DummyHost({"gatewayChoice": "manual", "gatewayUrl": "https://remote.example:4100"})
    )

    async def _run() -> None:
        await backend.set_local_bridge_mode(
            NexusLocalBridgeModeArgs(enabled=True), None  # type: ignore[arg-type]
        )
        with (
            patch.object(daemon_ipc, "query_whoami", new_callable=AsyncMock) as mock_whoami,
            patch.object(
                backend,
                "_resolve_gateway",
                new_callable=AsyncMock,
                side_effect=RuntimeError("remote gateway probed"),
            ),
        ):
            with pytest.raises(RuntimeError, match="remote gateway probed"):
                await backend.status(NexusEmptyArgs(), None)  # type: ignore[arg-type]
            mock_whoami.assert_not_called()

    asyncio.run(_run())


def test_daemon_ipc_query_whoami_round_trip(tmp_path: Path) -> None:
    async def _run() -> None:
        sock_path = tmp_path / "daemon-ipc.sock"
        seen_methods: list[str] = []

        async def handle_client(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            try:
                header = await reader.readexactly(4)
                (length,) = struct.unpack(">I", header)
                payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
                method = payload["call"]["method"]
                seen_methods.append(method)
                result = (
                    {"name": "operator", "project": "default"}
                    if method == "whoami"
                    else {"agents": [{"agentId": "agt_1", "name": "worker", "presence": "online"}]}
                )
                reply = {
                    "version": 1,
                    "requestId": payload["requestId"],
                    "result": result,
                    "error": None,
                }
                encoded = json.dumps(reply).encode("utf-8")
                writer.write(struct.pack(">I", len(encoded)) + encoded)
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_unix_server(handle_client, path=str(sock_path))
        manifest = tmp_path / "daemon-ipc-endpoint.json"
        manifest.write_text(
            json.dumps(
                {
                    "version": 1,
                    "path": str(sock_path),
                    "token": "ipc-secret-token",
                    "daemonBootId": "boot-local-1",
                }
            ),
            encoding="utf-8",
        )
        try:
            whoami = await daemon_ipc.query_whoami(nexus_home=tmp_path)
            assert whoami == {"name": "operator", "project": "default"}
            assert seen_methods == ["whoami"]
        finally:
            server.close()
            await server.wait_closed()

    asyncio.run(_run())

def test_local_roster_discards_late_replies_and_refusals_without_gateway(monkeypatch):
    from lens import electron_bridge
    from lens_nexus_plugin.backend import PluginCommandError

    async def run():
        backend = NexusBackend(_DummyHost())
        app = electron_bridge.ElectronAppHandle()
        loop = asyncio.get_running_loop()
        requests = asyncio.Queue()
        monkeypatch.setattr(electron_bridge, "_dispatch_write_line",
                            lambda msg: loop.call_soon_threadsafe(requests.put_nowait, msg))
        monkeypatch.setattr(backend, "_nexus", lambda: pytest.fail("unexpected Gateway read"))
        body = NexusMembersArgs(expectedGatewayUrl="bridge://local")
        first = asyncio.create_task(backend.members(body, app))
        request = await asyncio.wait_for(requests.get(), 2)
        second = asyncio.create_task(backend.members(body, app))
        other = await asyncio.wait_for(requests.get(), 2)
        app.agent_list_result({"id": other["id"], "ok": False})
        with pytest.raises(PluginCommandError, match="unavailable"):
            await second
        backend._session_source_generation = "new-source"
        app.agent_list_result({"id": request["id"], "ok": True, "result": {"agents": []}})
        with pytest.raises(PluginCommandError, match="source changed"):
            await first

    asyncio.run(run())


def test_loopback_tunnel_keeps_its_own_roster_and_member_stream():
    url = "http://127.0.0.1:4200"
    backend = NexusBackend(_DummyHost({"gatewayChoice": "manual", "gatewayUrl": url}))
    app = SimpleNamespace(agent_list=AsyncMock())
    backend._local_bridge_mode = True
    with patch("lens_nexus_plugin.backend._local_gateway_address", return_value="http://127.0.0.1:4100"):
        assert not backend._sdk_roster(app)
        assert not backend._sdk_roster(app, url)
        assert not backend._covers_member_events(url)
    with patch("lens_nexus_plugin.backend._local_gateway_address", return_value=url):
        assert backend._sdk_roster(app)
        assert not backend._covers_member_events(url)
        asyncio.run(backend.set_local_bridge_mode(NexusLocalBridgeModeArgs(enabled=True, agentsSubscribed=True), app))
        assert backend._covers_member_events(url)
        asyncio.run(backend.set_local_bridge_mode(NexusLocalBridgeModeArgs(enabled=False), app))
        assert not backend._covers_member_events(url)


def test_phone_and_desktop_keep_their_own_status_and_roster(monkeypatch) -> None:
    from lens.electron_bridge import _invoke_response

    from lens_nexus_plugin.backend import PluginCommandError
    from lens.runtime.command import mobile_caller

    remote = "https://remote.example:4100"
    backend = NexusBackend(_DummyHost({"gatewayChoice": "manual", "gatewayUrl": remote}))
    app = SimpleNamespace(agent_list=AsyncMock())
    gateway_started = asyncio.Event()
    release_gateway = asyncio.Event()

    async def gateway():
        gateway_started.set()
        await release_gateway.wait()
        from lens.plugin import PluginCommandError
        raise PluginCommandError("Gateway offline", kind="unavailable")

    async def dispatch(command, args, handle):
        if command == "nexus.set_local_bridge_mode":
            await backend.set_local_bridge_mode(NexusLocalBridgeModeArgs(**args), handle)
            return True
        if mobile_caller.get():
            with pytest.raises(PluginCommandError, match="local chats"):
                backend._sdk_roster(handle, remote)
        status = await backend.status(NexusEmptyArgs(), handle)
        return [getattr(status, "error", status), backend._sdk_roster(handle), backend._uses_bridge("bridge://local")]

    monkeypatch.setattr("lens.runtime.command.dispatch", dispatch)
    monkeypatch.setattr(backend, "_status_from_local_bridge", AsyncMock(return_value="bridge"))
    monkeypatch.setattr(backend, "_resolve_gateway", gateway)
    monkeypatch.setattr(backend, "_is_warm_local_restart_awaiting_proof", lambda url: False)

    async def run():
        async def invoke(mobile, enabled=None):
            message = {"id": 1, "mobile": mobile, "command": "nexus.status", "args": {"mobile": not mobile}}
            if enabled is not None:
                message.update(command="nexus.set_local_bridge_mode", args={"enabled": enabled, "agentsSubscribed": True})
            reply = await _invoke_response(message, app)
            assert reply["ok"], reply
            return reply["result"]

        await invoke(False, False)
        desktop = asyncio.create_task(invoke(False))
        await asyncio.wait_for(gateway_started.wait(), 2)
        await invoke(True, True)
        assert await invoke(True) == ["bridge", True, True]
        assert not backend._agents_subscribed
        assert not backend._local_bridge_mode
        release_gateway.set()
        assert (await desktop)[0] == "Gateway offline"
        await invoke(False, True)
        await invoke(True, False)
        assert backend._agents_subscribed
        assert await invoke(False) == ["Gateway offline", False, True]
        assert backend._local_bridge_mode
        assert backend._is_remote_gateway_override()

    asyncio.run(run())
