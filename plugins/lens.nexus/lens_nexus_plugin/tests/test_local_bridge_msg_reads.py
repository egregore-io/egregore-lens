from __future__ import annotations

import asyncio
import json
import struct
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusBackend,
    NexusDmHistoryArgs,
    NexusDmRecencyArgs,
    NexusReadMessageArgs,
    NexusSearchArgs,
    NexusThreadMetadataArgs,
    PluginCommandError,
)

_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"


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


async def _serve_thread_metadata(sock_path: str, received: list[dict]):
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        (length,) = struct.unpack(">I", await reader.readexactly(4))
        payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
        received.append(payload)
        call = payload.get("call") or {}
        if call.get("method") == "thread.metadata.get":
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {"entity": "thread", "metadata": {"description": "main room"}},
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


def test_local_message_reads_reject_python_gateway_fallback_and_thread_metadata_keeps_ipc(
    tmp_path, monkeypatch
):
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    async def scenario():
        received: list[dict] = []
        server = await _serve_thread_metadata(sock_path, received)
        async with server:
            backend = _make_backend()
            for coro in (
                backend.read_message(
                    NexusReadMessageArgs(id="m_1", expectedGatewayUrl="bridge://local"),
                    None,
                ),
                backend.search(NexusSearchArgs(query="hello", limit=10), None),
                backend.dm_recency(
                    NexusDmRecencyArgs(expectedGatewayUrl="bridge://local", names=["peer-a"]),
                    None,
                ),
                backend.dm_history(
                    NexusDmHistoryArgs(name="peer-a", expectedGatewayUrl="bridge://local"),
                    None,
                ),
            ):
                with pytest.raises(PluginCommandError, match="Nexus SDK") as err:
                    await coro
                assert err.value.kind == "user"

            meta = await backend.thread_metadata(
                NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"),
                None,
            )
        return received, meta

    received, meta = _run(scenario())
    assert [r["call"]["method"] for r in received] == ["thread.metadata.get"]
    assert meta.metadata == {"description": "main room"}


def test_thread_metadata_guards_inactive_bridge_and_malformed_payload(monkeypatch):
    async def boom(*a, **kw):
        raise AssertionError("must not call daemon IPC when bridge is inactive")

    monkeypatch.setattr(daemon_ipc, "query_thread_metadata", boom)

    for backend in (
        _make_backend(local_bridge=False, remote_override=False),
        _make_backend(local_bridge=True, remote_override=True),
    ):
        with pytest.raises(PluginCommandError) as err:
            _run(backend.thread_metadata(NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"), None))
        assert err.value.kind == "unavailable"

    mal_backend = _make_backend()

    async def bad_payload(*a, **kw):
        return {"wrong": True}

    monkeypatch.setattr(daemon_ipc, "query_thread_metadata", bad_payload)
    with pytest.raises(PluginCommandError) as err:
        _run(mal_backend.thread_metadata(NexusThreadMetadataArgs(name="general", expectedGatewayUrl="bridge://local"), None))
    assert err.value.kind == "upstream"


def test_local_bridge_skips_discovered_local_fleet_ws_but_preserves_remote_loopback_tunnel(monkeypatch):
    from types import SimpleNamespace
    from lens_nexus_plugin import backend as backend_mod

    stopped = []

    class FakeFleet:
        base_url = "http://127.0.0.1:4100"
        topics = ("sys.fleet",)
        push_unsupported = False

        def stop(self):
            stopped.append(True)

    monkeypatch.setattr(backend_mod, "_gateway_discovery", lambda: {"url": "http://127.0.0.1:4100"})
    backend = _make_backend(local_bridge=True, remote_override=False)
    backend._host = SimpleNamespace(storage=SimpleNamespace(get=lambda _k: None))
    backend._fleet = FakeFleet()
    backend._fleet_headers = {"Authorization": "Bearer test"}
    backend._topics_for = lambda _url: ("sys.fleet",)
    backend._ensure_fleet_reader("http://127.0.0.1:4100", None)
    assert stopped == [True]
    assert backend._fleet is None
    assert backend._fleet_headers is None

    # A loopback SSH tunnel URL (different port from discovered local gateway.json) MUST keep its fleet reader!
    tunnel_fleet = FakeFleet()
    tunnel_fleet.base_url = "http://127.0.0.1:19999"
    backend._fleet = tunnel_fleet
    backend._fleet_headers = {}
    backend._fleet_reader_source_generation = _GEN_A
    backend._env_bearer_error = lambda _url: None
    backend._scoped_pair = lambda _url: (None, None)
    backend._scoped_bearer = lambda _url: None
    backend._ensure_fleet_reader("http://127.0.0.1:19999", None)
    assert backend._fleet is tunnel_fleet
    assert stopped == [True]

    # Manual loopback SSH tunnel must also count as a remote override so local bridge mode never hijacks it.
    manual_tunnel = object.__new__(NexusBackend)
    manual_tunnel._host = SimpleNamespace(
        storage=SimpleNamespace(
            get=lambda k: {"gatewayChoice": "manual", "gatewayUrl": "http://127.0.0.1:19999"}.get(k)
        )
    )
    assert manual_tunnel._is_remote_gateway_override() is True

    manual_discovered_local = object.__new__(NexusBackend)
    manual_discovered_local._host = SimpleNamespace(
        storage=SimpleNamespace(
            get=lambda k: {"gatewayChoice": "manual", "gatewayUrl": "http://127.0.0.1:4100"}.get(k)
        )
    )
    assert manual_discovered_local._is_remote_gateway_override() is False
