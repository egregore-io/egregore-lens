import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.runtime_watches import RuntimeWatchArgs, RuntimeUnwatchArgs
from lens_nexus_plugin.runtime_watches import RuntimeWatchRegistry


def backend():
    # Exercise actual command methods without unrelated recorder/discovery construction.
    value = NexusBackend.__new__(NexusBackend)
    value._host = SimpleNamespace(require_capability=Mock())
    value._runtime_watches = SimpleNamespace(start=Mock(), stop=Mock(), invalidate_all=Mock())
    value._observers = SimpleNamespace(invalidate_source=Mock())
    auth = NexusAuth(bearer="fixture", gateway="http://localhost:1")
    value._nexus = AsyncMock(return_value=SimpleNamespace(configured_gateway=auth.gateway, auth=auth))
    return value, auth


def test_actual_commands_capture_auth_and_exact_gateway_and_emit_on_declared_stream():
    value, auth = backend()
    app = SimpleNamespace(emit=Mock())
    args = RuntimeWatchArgs(watchId="watch", agentId="a", gatewayUrl=auth.gateway)
    asyncio.run(value.runtime_watch(args, app))
    value._host.require_capability.assert_called_once_with("events:runtime-snapshot")
    value._runtime_watches.start.assert_called_once()
    call = value._runtime_watches.start.call_args.args
    assert call[:4] == ("watch", auth.gateway, "a", auth)
    call[4]({"kind": "connecting"})
    app.emit.assert_called_once_with("lens:runtime-snapshot", {"kind": "connecting"})
    asyncio.run(value.runtime_unwatch(RuntimeUnwatchArgs(watchId="watch"), app))
    value._runtime_watches.stop.assert_called_once_with("watch")


def test_gateway_mismatch_never_starts_reader():
    value, _ = backend()
    with pytest.raises(Exception, match="Gateway|gateway"):
        asyncio.run(value.runtime_watch(RuntimeWatchArgs(watchId="w", agentId="a", gatewayUrl="http://localhost:2"), SimpleNamespace()))
    value._runtime_watches.start.assert_not_called()


def test_existing_auth_invalidation_also_revokes_runtime_readers():
    value, _ = backend()
    value._invalidate_session_sources()
    value._runtime_watches.invalidate_all.assert_called_once()


@pytest.mark.loopback
def test_actual_command_registry_and_portable_socket_preserve_canonical_report(tmp_path):
    """Real command -> registry/thread -> SDK -> loopback WS -> typed bridge event.

    The server supplies canonical fixtures, not native harness evidence.
    """
    import json
    from pathlib import Path
    from aiohttp import web

    async def scenario():
        row = json.loads((Path(__file__).parents[2] / "tests/fixtures/runtime.telemetry.json").read_text())
        row["accountLoginHandle"] = "personal@example.org"
        agent_id = row["agentId"]
        unsubscribed = asyncio.Event()
        async def socket(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            assert request.query_string == ""
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sub = await ws.receive_json()
            assert sub["t"] == "runtime.subscribe" and sub["agentId"] == agent_id
            await ws.send_json({"t": "runtime.snapshot", "subscriptionId": sub["subscriptionId"],
                                "agentId": agent_id, "sequence": 1, "runtimes": [row]})
            async for message in ws:
                if message.type == web.WSMsgType.TEXT:
                    assert json.loads(message.data) == {"t": "runtime.unsubscribe", "subscriptionId": sub["subscriptionId"]}
                    unsubscribed.set()
            return ws
        app = web.Application()
        app.router.add_get("/api/agui/ws", socket)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        gateway = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}"
        value, _ = backend()
        value._runtime_watches = RuntimeWatchRegistry()
        value._nexus = AsyncMock(return_value=SimpleNamespace(configured_gateway=gateway,
            auth=NexusAuth(bearer="fixture", gateway=gateway)))
        emitted, received = [], asyncio.Event()
        loop = asyncio.get_running_loop()
        def emit(name, event):
            assert name == "lens:runtime-snapshot"
            emitted.append(event)
            if event["kind"] == "frame": loop.call_soon_threadsafe(received.set)
        handle = SimpleNamespace(emit=emit)
        try:
            await value.runtime_watch(RuntimeWatchArgs(watchId="composed", gatewayUrl=gateway, agentId=agent_id), handle)
            await asyncio.wait_for(received.wait(), 3)
            frame = next(event for event in emitted if event["kind"] == "frame")
            assert frame["watchId"] == "composed" and frame["gatewayUrl"] == gateway
            assert frame["frame"]["runtimes"][0]["accountLoginHandle"] == "personal@example.org"
            assert frame["frame"]["runtimes"][0]["modelReport"] == row["modelReport"]
            await value.runtime_unwatch(RuntimeUnwatchArgs(watchId="composed"), handle)
            await asyncio.wait_for(unsubscribed.wait(), 3)
            assert not value._runtime_watches._watches
        finally:
            value._runtime_watches.invalidate_all()
            await runner.cleanup()
    asyncio.run(scenario())
