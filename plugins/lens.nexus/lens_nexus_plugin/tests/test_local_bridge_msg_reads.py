from __future__ import annotations

import asyncio
import json
import struct
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusBackend,
    NexusDmRecencyArgs,
    NexusReadMessageArgs,
    NexusSearchArgs,
    NexusThreadMetadataArgs,
    PluginCommandError,
)

_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"
_GEN_B = "f7e6d5c4b3a2410089abcdef76543210"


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


async def _serve_msg_reads(sock_path: str, received: list[dict]):
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        (length,) = struct.unpack(">I", await reader.readexactly(4))
        payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
        received.append(payload)
        call = payload.get("call") or {}
        method = call.get("method")
        params = call.get("params") or {}
        if method == "messages.read" and params.get("id") == "m_missing":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "error": {"code": -32003, "message": "message not found: m_missing"},
            }
        elif method == "messages.read" and params.get("id") == "m_empty":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {},
            }
        elif method == "messages.read":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {
                    "id": "m_1",
                    "from": "sender",
                    "scope": "thread",
                    "thread": "general",
                    "body": "hello world",
                    "createdAt": 1234,
                },
            }
        elif method == "messages.search":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {"hits": [{"messageId": "m_1", "snippet": "hello"}]},
            }
        elif method == "thread.metadata.get":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {"entity": "thread", "metadata": {"description": "main room"}},
            }
        elif method == "dm.recency":
            limit = params.get("limit")
            count = limit if isinstance(limit, int) and not isinstance(limit, bool) else 100
            peers = [{"name": f"peer-{idx}", "when": 1000 - idx} for idx in range(min(count, 130))]
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {"peers": peers},
            }
        else:
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "error": {"code": -32601, "message": "method not found"},
            }
        encoded = json.dumps(resp).encode("utf-8")
        writer.write(struct.pack(">I", len(encoded)) + encoded)
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    return await asyncio.start_unix_server(handle, path=sock_path)


def test_message_reads_roundtrip_over_local_daemon_ipc(tmp_path, monkeypatch):
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    async def scenario():
        received: list[dict] = []
        server = await _serve_msg_reads(sock_path, received)
        async with server:
            backend = _make_backend()
            msg = await backend.read_message(
                NexusReadMessageArgs(
                    id="m_1",
                    expectedGatewayUrl="bridge://local",
                    expectedSourceGeneration=_GEN_A,
                ),
                None,
            )
            missing = await backend.read_message(
                NexusReadMessageArgs(
                    id="m_missing",
                    expectedGatewayUrl="bridge://local",
                ),
                None,
            )
            with pytest.raises(PluginCommandError) as empty_err:
                await backend.read_message(
                    NexusReadMessageArgs(
                        id="m_empty",
                        expectedGatewayUrl="bridge://local",
                    ),
                    None,
                )
            searched = await backend.search(
                NexusSearchArgs(query="hello", limit=10),
                None,
            )
            meta = await backend.thread_metadata(
                NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"),
                None,
            )
            recency = await backend.dm_recency(
                NexusDmRecencyArgs(expectedGatewayUrl="bridge://local", names=["peer-115"]),
                None,
            )
        return received, msg, missing, empty_err.value, searched, meta, recency

    received, msg, missing, empty_err, searched, meta, recency = _run(scenario())
    assert [r["call"]["method"] for r in received] == [
        "messages.read",
        "messages.read",
        "messages.read",
        "messages.search",
        "thread.metadata.get",
        "dm.recency",
    ]
    assert msg is not None and msg.id == "m_1" and msg.body == "hello world"
    assert missing is None
    assert empty_err.kind == "upstream"
    assert searched.hits == [{"messageId": "m_1", "snippet": "hello"}]
    assert meta.metadata == {"description": "main room"}
    assert received[5]["call"]["params"]["limit"] == 200
    assert recency.gateway_url == "bridge://local"
    assert recency.times == {"peer-115": 885}


def test_message_reads_guard_inactive_bridge_rotation_and_malformed_payload(monkeypatch):
    async def boom(*a, **kw):
        raise AssertionError("must not call daemon IPC when bridge is inactive")

    monkeypatch.setattr(daemon_ipc, "query_message_read", boom)
    monkeypatch.setattr(daemon_ipc, "query_messages_search", boom)
    monkeypatch.setattr(daemon_ipc, "query_thread_metadata", boom)
    monkeypatch.setattr(daemon_ipc, "query_dm_recency", boom)

    for backend in (
        _make_backend(local_bridge=False, remote_override=False),
        _make_backend(local_bridge=True, remote_override=True),
    ):
        with pytest.raises(PluginCommandError) as err1:
            _run(backend.read_message(NexusReadMessageArgs(id="m_1", expectedGatewayUrl="bridge://local"), None))
        assert err1.value.kind == "unavailable"
        with pytest.raises(PluginCommandError) as err2:
            _run(backend.thread_metadata(NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"), None))
        assert err2.value.kind == "unavailable"
        with pytest.raises(PluginCommandError) as err3:
            _run(backend.dm_recency(NexusDmRecencyArgs(expectedGatewayUrl="bridge://local", names=["peer-a"]), None))
        assert err3.value.kind == "unavailable"

    rot_backend = _make_backend()

    async def rotate_then_return(*a, **kw):
        rot_backend._session_source_generation = _GEN_B
        return {"hits": [], "metadata": {}, "peers": []}

    monkeypatch.setattr(daemon_ipc, "query_messages_search", rotate_then_return)
    with pytest.raises(PluginCommandError, match="source changed"):
        _run(rot_backend.search(NexusSearchArgs(query="hello"), None))

    mal_backend = _make_backend()

    async def bad_payload(*a, **kw):
        return {"wrong": True}

    async def bad_peer_recency(*a, **kw):
        return {"peers": [{"name": "peer-a", "when": 100}, {"name": "peer-bad", "when": True}]}

    monkeypatch.setattr(daemon_ipc, "query_dm_recency", bad_peer_recency)
    with pytest.raises(PluginCommandError) as bad_peer_err:
        _run(mal_backend.dm_recency(NexusDmRecencyArgs(expectedGatewayUrl="bridge://local", names=["peer-a"]), None))
    assert bad_peer_err.value.kind == "upstream"

    monkeypatch.setattr(daemon_ipc, "query_messages_search", bad_payload)
    monkeypatch.setattr(daemon_ipc, "query_thread_metadata", bad_payload)
    monkeypatch.setattr(daemon_ipc, "query_dm_recency", bad_payload)

    for coro in (
        mal_backend.search(NexusSearchArgs(query="hello"), None),
        mal_backend.thread_metadata(NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"), None),
        mal_backend.dm_recency(NexusDmRecencyArgs(expectedGatewayUrl="bridge://local", names=["peer-a"]), None),
    ):
        with pytest.raises(PluginCommandError) as err:
            _run(coro)
        assert err.value.kind == "upstream"
