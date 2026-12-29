from __future__ import annotations

import asyncio
import json
import struct
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusAgentMemorySettingsSetArgs,
    NexusBackend,
    PluginCommandError,
)

_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"
_GEN_B = "f7e6d5c4b3a2410089abcdef76543210"

_VALID_RESPONSE = {
    "defaults": {"memoryHigh": "2G", "memoryMax": "4G", "harnesses": {}},
    "global": {"memoryHigh": "3G", "memoryMax": "6G"},
    "harnesses": {},
    "agents": {},
    "applyPolicy": "next_natural_restart",
}


def _run(coro):
    return asyncio.run(coro)


def _make_backend(*, local_bridge: bool = True, remote_override: bool = False) -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._local_bridge_mode = local_bridge
    backend._is_remote_gateway_override = lambda: remote_override
    backend._session_source_generation = _GEN_A
    backend._login_in_progress = 0
    return backend


def _write_endpoint(nexus_home, sock_path: str) -> None:
    nexus_home.mkdir(parents=True, exist_ok=True)
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps(
            {
                "version": 1,
                "path": sock_path,
                "token": "tok_test",
                "daemonBootId": "boot_test_1",
                "createdAt": 1,
            }
        ),
        encoding="utf-8",
    )


async def _serve_live_memory(sock_path: str, received: list[dict]):
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        (length,) = struct.unpack(">I", await reader.readexactly(4))
        payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
        call = payload.get("call") or {}
        req_id = payload.get("requestId")
        if call.get("method") == "local.operator.proof.register":
            resp = {
                "version": 1,
                "requestId": req_id,
                "result": {
                    "ok": True,
                    "daemonBootId": "boot_test_1",
                    "attestation": {
                        "daemonBootId": "boot_test_1",
                        "pubkey": (call.get("params") or {}).get("pubkey", ""),
                        "pid": 1234,
                        "issuedAtMs": 1_000,
                        "expiresAtMs": 9_999_999_999_999,
                        "sig": "daemon-attestation-sig",
                    },
                },
            }
        elif call.get("method") == "live.command":
            received.append(payload)
            outer = call.get("params") or {}
            inner = outer.get("params") or {}
            resp = {
                "version": 1,
                "requestId": req_id,
                "result": {
                    "ok": True,
                    "callId": outer.get("callId"),
                    "status": "done",
                    "result": {**_VALID_RESPONSE, "global": inner.get("global", _VALID_RESPONSE["global"])},
                },
            }
        else:
            resp = {
                "version": 1,
                "requestId": req_id,
                "error": {"code": -32601, "message": "method not found"},
            }
        encoded = json.dumps(resp).encode("utf-8")
        writer.write(struct.pack(">I", len(encoded)) + encoded)
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    return await asyncio.start_unix_server(handle, path=sock_path)


def test_agent_memory_settings_set_uses_signed_live_command(tmp_path, monkeypatch):
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    daemon_ipc.clear_live_command_key_cache()

    async def scenario():
        received: list[dict] = []
        server = await _serve_live_memory(sock_path, received)
        async with server:
            backend = _make_backend()
            return received, await backend.agent_memory_settings_set(
                NexusAgentMemorySettingsSetArgs(
                    expectedGatewayUrl="bridge://local",
                    expectedSourceGeneration=_GEN_A,
                    **{"global": {"memoryHigh": "4G", "memoryMax": "8G"}},
                ),
                None,
            )

    received, saved = _run(scenario())
    assert len(received) == 1
    outer = received[0]["call"]["params"]
    assert outer["method"] == "settings.agentMemory.set"
    assert outer["params"]["global"] == {"memoryHigh": "4G", "memoryMax": "8G"}
    assert outer["operatorProof"]["sig"]
    assert saved.global_settings.memory_max == "8G"


def test_agent_memory_settings_set_rechecks_source_after_connect_before_write(tmp_path, monkeypatch):
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    daemon_ipc.clear_live_command_key_cache()

    received_commands: list[dict] = []
    real_open = asyncio.open_unix_connection

    async def scenario():
        backend = _make_backend()
        server = await _serve_live_memory(sock_path, received_commands)
        async with server:
            # Prime the attested key first so the next connect is strictly live.command.
            endpoint = daemon_ipc.read_daemon_ipc_endpoint(tmp_path)
            await daemon_ipc._ensure_live_command_key(endpoint, timeout=5.0)

            async def open_and_rotate(path: str):
                conn = await real_open(path)
                backend._session_source_generation = _GEN_B
                return conn

            monkeypatch.setattr(asyncio, "open_unix_connection", open_and_rotate)
            with pytest.raises(PluginCommandError) as err:
                await backend.agent_memory_settings_set(
                    NexusAgentMemorySettingsSetArgs(
                        expectedGatewayUrl="bridge://local",
                        expectedSourceGeneration=_GEN_A,
                        **{"global": {"memoryHigh": "4G", "memoryMax": "8G"}},
                    ),
                    None,
                )
            assert err.value.kind in ("user", "stale")

    _run(scenario())
    assert received_commands == []


def test_agent_memory_settings_set_guards_errors_and_rotation_after_ack(monkeypatch):
    async def boom(*a, **kw):
        raise AssertionError("must not call daemon IPC when bridge is inactive")

    monkeypatch.setattr(daemon_ipc, "set_agent_memory_settings", boom)

    for backend in (
        _make_backend(local_bridge=False, remote_override=False),
        _make_backend(local_bridge=True, remote_override=True),
    ):
        with pytest.raises(PluginCommandError) as set_err:
            _run(
                backend.agent_memory_settings_set(
                    NexusAgentMemorySettingsSetArgs(
                        expectedGatewayUrl="bridge://local",
                        **{"global": {"memoryHigh": "4G", "memoryMax": "8G"}},
                    ),
                    None,
                )
            )
        assert set_err.value.kind == "unavailable"

    rot_backend = _make_backend()

    async def set_then_rotate(_payload, **_kwargs):
        rot_backend._session_source_generation = _GEN_B
        return _VALID_RESPONSE

    monkeypatch.setattr(daemon_ipc, "set_agent_memory_settings", set_then_rotate)
    res = _run(
        rot_backend.agent_memory_settings_set(
            NexusAgentMemorySettingsSetArgs(
                expectedGatewayUrl="bridge://local",
                **{"global": {"memoryHigh": "3G", "memoryMax": "6G"}},
            ),
            None,
        )
    )
    assert res.global_settings.memory_high == "3G"

    for exc, expected_kind in (
        (daemon_ipc.DaemonIpcCommandRefused("bad limit"), "user"),
        (daemon_ipc.DaemonIpcCommandUncertain("lost reply"), "upstream"),
        (daemon_ipc.DaemonIpcUnavailable("down"), "unavailable"),
    ):
        async def fail(_payload, _exc=exc, **_kwargs):
            raise _exc

        monkeypatch.setattr(daemon_ipc, "set_agent_memory_settings", fail)
        with pytest.raises(PluginCommandError) as err:
            _run(
                _make_backend().agent_memory_settings_set(
                    NexusAgentMemorySettingsSetArgs(
                        expectedGatewayUrl="bridge://local",
                        **{"global": {"memoryHigh": "3G", "memoryMax": "6G"}},
                    ),
                    None,
                )
            )
        assert err.value.kind == expected_kind

    async def bad_payload(_payload, **_kwargs):
        return {"unexpected": True}

    monkeypatch.setattr(daemon_ipc, "set_agent_memory_settings", bad_payload)
    with pytest.raises(PluginCommandError) as err:
        _run(
            _make_backend().agent_memory_settings_set(
                NexusAgentMemorySettingsSetArgs(
                    expectedGatewayUrl="bridge://local",
                    **{"global": {"memoryHigh": "3G", "memoryMax": "6G"}},
                ),
                None,
            )
        )
    assert err.value.kind == "upstream"
