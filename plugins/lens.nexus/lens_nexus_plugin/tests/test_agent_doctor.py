"""Live `agent.doctor` daemon IPC reader and `nexus.agent_doctor` command tests."""
from __future__ import annotations

import asyncio
import json
import struct
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusAgentDoctorArgs


async def _start_mock_daemon_ipc(tmp_path: Path, handler):
    sock_path = tmp_path / "daemon.sock"
    received: list[dict] = []

    async def _on_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            header = await reader.readexactly(4)
            (length,) = struct.unpack(">I", header)
            raw = await reader.readexactly(length)
            req = json.loads(raw.decode("utf-8"))
            received.append(req)
            resp = handler(req)
            encoded = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(encoded)) + encoded)
            await writer.drain()
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    server = await asyncio.start_unix_server(_on_client, path=str(sock_path))
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    manifest.write_text(
        json.dumps(
            {
                "version": 1,
                "path": str(sock_path),
                "token": "ipc-secret-token",
                "daemonBootId": "boot-doctor",
                "createdAt": 1_797_816_000_000,
            }
        ),
        encoding="utf-8",
    )
    return server, received


@pytest.mark.asyncio
async def test_query_agents_doctor_roundtrip_and_unavailable(tmp_path: Path):
    doctor_entry = {
        "agentId": "a_s_0123456700864604a190cede60dc6fe1",
        "name": "tester",
        "sessionId": "s_01234567008732b19691b40b188b5409",
        "harness": "agy",
        "transport": "acp",
        "registryActive": True,
        "registryPresence": "busy",
        "registrySessionPresence": "busy",
        "registryOsPid": 7612,
        "observedPidAlive": True,
        "backendBound": True,
        "acpLive": True,
        "acpPhase": "Ready",
        "activeTurn": True,
        "inputHealth": "healthy",
        "promptReadiness": "ready",
        "promptReady": True,
        "quotaExhausted": False,
        "pendingDeliveries": 0,
        "injectingDeliveries": 0,
        "deliveryStalled": False,
        "discrepancies": [],
        "healthy": True,
    }

    def _handler(req: dict) -> dict:
        assert req["call"]["mode"] == "query"
        assert req["call"]["method"] == "agent.doctor"
        return {
            "version": 1,
            "requestId": req["requestId"],
            "result": {
                "checkedAtMs": 1_797_816_602_208,
                "healthy": True,
                "totalAgents": 1,
                "unhealthyAgents": 0,
                "agents": [doctor_entry],
            },
        }

    server, received = await _start_mock_daemon_ipc(tmp_path, _handler)
    try:
        result = await daemon_ipc.query_agents_doctor(
            name="s_01234567008732b19691b40b188b5409",
            nexus_home=tmp_path,
        )
        assert result["healthy"] is True
        assert result["agents"][0]["name"] == "tester"
        assert received[0]["call"]["params"] == {
            "includeStopped": False,
            "name": "s_01234567008732b19691b40b188b5409",
        }
    finally:
        server.close()
        await server.wait_closed()

    with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
        await daemon_ipc.query_agents_doctor(nexus_home=tmp_path / "missing")


@pytest.mark.asyncio
async def test_backend_agent_doctor_matches_exact_session_and_rejects_remote(monkeypatch):
    backend = NexusBackend.__new__(NexusBackend)

    async def _fake_resolve():
        return ("http://127.0.0.1:4100", "config")

    monkeypatch.setattr(backend, "_resolve_gateway", _fake_resolve)

    # 1. Remote gateway URL returns available=False without querying local daemon IPC.
    called = False

    async def _should_not_run(**_kwargs):
        nonlocal called
        called = True
        return {}

    monkeypatch.setattr(daemon_ipc, "query_agents_doctor", _should_not_run)
    remote_res = await backend.agent_doctor(
        NexusAgentDoctorArgs(
            sessionId="s_remote",
            expectedGatewayUrl="https://remote.example.test:4100",
        ),
        SimpleNamespace(),
    )
    assert remote_res.available is False
    assert remote_res.reason == "remote_gateway"
    assert called is False

    # 2. Local daemon IPC matches exact sessionId (never cross-matches another session).
    async def _fake_doctor(*, name=None, include_stopped=False, **_kwargs):
        return {
            "checkedAtMs": 1_797_816_602_208,
            "healthy": True,
            "agents": [
                {
                    "agentId": "a_other",
                    "name": "tester",
                    "sessionId": "s_other",
                    "harness": "agy",
                    "transport": "pty",
                    "registryActive": True,
                    "registryPresence": "not_responding",
                    "inputHealth": "dead",
                    "promptReadiness": "not_ready:dead",
                    "promptReady": False,
                    "pendingDeliveries": 3,
                    "injectingDeliveries": 0,
                    "deliveryStalled": True,
                    "discrepancies": ["active_with_dead_backend"],
                    "healthy": False,
                },
                {
                    "agentId": "a_tester",
                    "name": "tester",
                    "sessionId": "s_tester_live",
                    "harness": "agy",
                    "transport": "acp",
                    "registryActive": True,
                    "registryPresence": "busy",
                    "observedPidAlive": True,
                    "backendBound": True,
                    "acpLive": True,
                    "acpPhase": "Ready",
                    "activeTurn": True,
                    "inputHealth": "healthy",
                    "promptReadiness": "ready",
                    "promptReady": True,
                    "pendingDeliveries": 0,
                    "injectingDeliveries": 0,
                    "deliveryStalled": False,
                    "discrepancies": [],
                    "healthy": True,
                },
            ],
        }

    monkeypatch.setattr(daemon_ipc, "query_agents_doctor", _fake_doctor)
    local_res = await backend.agent_doctor(
        NexusAgentDoctorArgs(
            sessionId="s_tester_live",
            agentId="a_tester",
            expectedGatewayUrl="http://127.0.0.1:4100",
        ),
        SimpleNamespace(),
    )
    assert local_res.available is True
    assert local_res.healthy is True
    assert local_res.agent is not None
    assert local_res.agent.session_id == "s_tester_live"
    assert local_res.agent.pending_deliveries == 0

    # 3. Daemon IPC unavailable degrades cleanly with available=False.
    async def _down(**_kwargs):
        raise daemon_ipc.DaemonIpcUnavailable("down")

    monkeypatch.setattr(daemon_ipc, "query_agents_doctor", _down)
    down_res = await backend.agent_doctor(
        NexusAgentDoctorArgs(
            sessionId="s_tester_live",
            expectedGatewayUrl="http://127.0.0.1:4100",
        ),
        SimpleNamespace(),
    )
    assert down_res.available is False
    assert down_res.reason == "daemon_ipc_unavailable"


@pytest.mark.asyncio
async def test_system_settings_commands_wire_plugins_dlq_checkup_and_recording_root(
    monkeypatch: pytest.MonkeyPatch,
):
    import os
    import sqlite3
    import tempfile
    import time as _time
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.system_settings_commands import (
        RecordingRootSetArgs,
        SystemCheckupArgs,
        SystemDlqActionArgs,
        SystemSettingsCommands,
        SystemStatusArgs,
    )

    with tempfile.TemporaryDirectory() as raw_base:
        base = Path(raw_base)
        os.chmod(base, 0o700)
        home = base / "nexus-home"
        home.mkdir(mode=0o700)
        os.chmod(home, 0o700)
        rec_dir = base / "custom-recordings"
        rec_dir.mkdir(mode=0o700)
        os.chmod(rec_dir, 0o700)
        (rec_dir / "chat.pact").write_bytes(b"abcdef")
        (home / "nexus.toml").write_text("[peer]\nallow_talk_links = false\n", encoding="utf-8")

        logs_dir = home / "logs"
        logs_dir.mkdir()
        logs_db = logs_dir / "logs.db"
        conn = sqlite3.connect(str(logs_db))
        conn.execute("CREATE TABLE log_events (id INTEGER PRIMARY KEY, ts_ms INTEGER, level TEXT)")
        now_ms = int(_time.time() * 1000)
        conn.execute("INSERT INTO log_events (ts_ms, level) VALUES (?, 'warn')", (now_ms,))
        conn.execute("INSERT INTO log_events (ts_ms, level) VALUES (?, 'info')", (now_ms,))
        conn.commit()
        conn.close()

        scope = ["http://127.0.0.1:4788", "gen-1", True]
        remote_dlq_responses: dict[str, list[dict]] = {"retry": [], "discard": []}
        remote_dlq_calls: list[tuple[str, str, str]] = []
        switch_during_resolve: list[tuple[str, str, bool]] = []

        class _RemoteDlq:
            def __init__(self, target_url: str) -> None:
                self._target_url = target_url

            async def retry(self, in_flight_id: str) -> dict:
                remote_dlq_calls.append(("retry", self._target_url, in_flight_id))
                return remote_dlq_responses["retry"].pop(0)

            async def discard(self, in_flight_id: str) -> dict:
                remote_dlq_calls.append(("discard", self._target_url, in_flight_id))
                return remote_dlq_responses["discard"].pop(0)

        async def _factory(expected_gateway_url: str | None = None, *, expected_source_generation: str | None = None):
            if switch_during_resolve:
                next_url, next_gen, next_local = switch_during_resolve.pop(0)
                scope[0], scope[1], scope[2] = next_url, next_gen, next_local
            if scope[2]:
                raise AssertionError("local system settings must not require Gateway")
            return SimpleNamespace(
                configured_gateway=scope[0],
                dlq=_RemoteDlq(scope[0]),
            )

        cmds = SystemSettingsCommands(
            _factory,
            gateway_scope_fn=lambda: (scope[0], scope[1], scope[2]),
            nexus_home_fn=lambda: home,
        )

        async def _fake_plugins(**_kw):
            return {
                "plugins": [
                    {
                        "record": {
                            "id": "proxy",
                            "state": "enabled",
                            "manifest": {
                                "name": "Proxy",
                                "version": "0.3.9",
                                "description": "Streams answers live",
                                "capabilities": ["proxy.stream"],
                            },
                        },
                        "activeInDaemon": True,
                        "desiredState": "enabled",
                        "actualState": "active",
                    },
                    {
                        "record": {
                            "id": "weather",
                            "state": "enabled",
                            "manifest": {
                                "name": "Weather",
                                "version": "1.2.0",
                                "description": "Weather checks",
                                "capabilities": ["weather.read"],
                            },
                        },
                        "activeInDaemon": False,
                        "desiredState": "enabled",
                        "actualState": "failed",
                        "failureReason": "Missing API key",
                    },
                ]
            }

        async def _fake_dlq(**_kw):
            return {
                "rows": [
                    {
                        "inFlightId": "dlq_99",
                        "sender": "operator",
                        "recipientName": "helper",
                        "bodyPreview": "Please summarize the build",
                        "errorReason": "Harness not running",
                        "deadLetteredAt": now_ms,
                    }
                ],
                "total": 1,
            }

        async def _fake_doctor(**_kw):
            return {
                "healthy": False,
                "agents": [
                    {
                        "agentId": "a_stuck",
                        "name": "builder",
                        "healthy": False,
                        "diagnostics": [{"message": "Runtime not responding"}],
                    }
                ],
            }

        monkeypatch.setattr(daemon_ipc, "query_plugins_list", _fake_plugins)
        monkeypatch.setattr(daemon_ipc, "query_dlq_list", _fake_dlq)
        monkeypatch.setattr(daemon_ipc, "query_agents_doctor", _fake_doctor)

        status = await cmds.system_status(
            SystemStatusArgs(expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-1"),
            SimpleNamespace(),
        )
        assert status["capabilities"]["pluginsList"] is True
        assert status["capabilities"]["undelivered"] is True
        assert status["capabilities"]["undeliveredActions"] is False
        assert status["capabilities"]["checkup"] is True
        assert status["capabilities"]["logs"] is True
        assert status["capabilities"]["recordingsFolder"] is True
        assert status["recordingsExists"] is False
        assert status["logWarningsToday"] == 1
        assert status["logRetentionDays"] == 3
        assert [p["id"] for p in status["plugins"]] == ["proxy", "weather"]
        assert status["plugins"][1]["running"] is False
        assert status["plugins"][1]["error"] == "Missing API key"
        assert len(status["undelivered"]) == 1
        assert status["undelivered"][0]["id"] == "dlq_99"

        # Local daemon IPC unavailability never falls back to Gateway HTTP.
        async def _ipc_down(**_kw):
            raise daemon_ipc.DaemonIpcUnavailable("down")

        monkeypatch.setattr(daemon_ipc, "query_plugins_list", _ipc_down)
        monkeypatch.setattr(daemon_ipc, "query_dlq_list", _ipc_down)
        offline_status = await cmds.system_status(
            SystemStatusArgs(expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-1"),
            SimpleNamespace(),
        )
        assert offline_status["capabilities"]["pluginsList"] is False
        assert offline_status["capabilities"]["undelivered"] is False
        assert offline_status["capabilities"]["undeliveredActions"] is False

        monkeypatch.setattr(daemon_ipc, "query_plugins_list", _fake_plugins)
        monkeypatch.setattr(daemon_ipc, "query_dlq_list", _fake_dlq)

        checkup = await cmds.system_checkup(
            SystemCheckupArgs(
                expectedGatewayUrl="http://127.0.0.1:4788",
                expectedSourceGeneration="gen-1",
                programIssues={"codex": "Sign-in expired"},
            ),
            SimpleNamespace(),
        )
        finding_ids = {item["id"] for item in checkup["findings"]}
        assert "agent-doctor:a_stuck" in finding_ids
        assert "plugin:weather" in finding_ids
        assert "harness:codex" in finding_ids
        issue = next(item for item in checkup["findings"] if item["id"] == "harness:codex")
        assert issue["detail"] == "Sign-in expired"
        assert issue["actionTarget"] == {"kind": "harness", "harness": "codex"}

        # Local DLQ mutations are honestly unsupported until the local daemon exposes them.
        with pytest.raises(PluginCommandError) as local_retry_err:
            await cmds.system_dlq_retry(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-1"),
                SimpleNamespace(),
            )
        assert local_retry_err.value.kind == "unsupported"
        with pytest.raises(PluginCommandError) as local_dismiss_err:
            await cmds.system_dlq_dismiss(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-1"),
                SimpleNamespace(),
            )
        assert local_dismiss_err.value.kind == "unsupported"

        rec_updated = await cmds.recording_root_set(
            RecordingRootSetArgs(root=str(rec_dir), expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-1"),
            SimpleNamespace(),
        )
        assert rec_updated["configured"] is True
        assert rec_updated["path"] == str(rec_dir)
        assert rec_updated["exists"] is True
        assert rec_updated["bytes"] == 6

        with pytest.raises(PluginCommandError) as stale_err:
            await cmds.recording_root_set(
                RecordingRootSetArgs(root=None, expectedGatewayUrl="http://127.0.0.1:4788", expectedSourceGeneration="gen-old"),
                SimpleNamespace(),
            )
        assert stale_err.value.kind == "stale"

        # Remote scope: DLQ actions require a confirmed count == 1 (never default missing count to 1).
        scope[0], scope[1], scope[2] = "https://remote.example", "gen-2", False
        remote_dlq_responses["retry"] = [{}, {"count": 0}, {"count": 1}]
        remote_dlq_responses["discard"] = [{}, {"count": 0}, {"count": 1}]

        with pytest.raises(PluginCommandError) as missing_retry:
            await cmds.system_dlq_retry(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert missing_retry.value.kind == "upstream"

        with pytest.raises(PluginCommandError) as zero_retry:
            await cmds.system_dlq_retry(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert zero_retry.value.kind == "not_found"

        ok_retry = await cmds.system_dlq_retry(
            SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
            SimpleNamespace(),
        )
        assert ok_retry == {"inFlightId": "dlq_99", "count": 1}

        with pytest.raises(PluginCommandError) as missing_dismiss:
            await cmds.system_dlq_dismiss(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert missing_dismiss.value.kind == "upstream"

        with pytest.raises(PluginCommandError) as zero_dismiss:
            await cmds.system_dlq_dismiss(
                SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert zero_dismiss.value.kind == "not_found"

        ok_dismiss = await cmds.system_dlq_dismiss(
            SystemDlqActionArgs(inFlightId="dlq_99", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
            SimpleNamespace(),
        )
        assert ok_dismiss == {"inFlightId": "dlq_99", "count": 1}

        # Switching A -> B while resolving the remote client must abort with stale and dispatch ZERO mutations on B.
        before_calls = len(remote_dlq_calls)
        switch_during_resolve.append(("https://remote-b.example", "gen-3", False))
        with pytest.raises(PluginCommandError) as switch_retry_err:
            await cmds.system_dlq_retry(
                SystemDlqActionArgs(inFlightId="dlq_a", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert switch_retry_err.value.kind == "stale"

        scope[0], scope[1], scope[2] = "https://remote.example", "gen-2", False
        switch_during_resolve.append(("https://remote-b.example", "gen-3", False))
        with pytest.raises(PluginCommandError) as switch_dismiss_err:
            await cmds.system_dlq_dismiss(
                SystemDlqActionArgs(inFlightId="dlq_a", expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert switch_dismiss_err.value.kind == "stale"
        assert len(remote_dlq_calls) == before_calls

        scope[0], scope[1], scope[2] = "https://remote.example", "gen-2", False
        with pytest.raises(PluginCommandError) as remote_err:
            await cmds.recording_root_set(
                RecordingRootSetArgs(root=None, expectedGatewayUrl="https://remote.example", expectedSourceGeneration="gen-2"),
                SimpleNamespace(),
            )
        assert remote_err.value.kind == "forbidden"
