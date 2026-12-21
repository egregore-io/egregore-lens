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
