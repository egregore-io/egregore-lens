import asyncio
import copy
import json
from pathlib import Path
import sys

import pytest
from aiohttp import web

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus.config import NexusAuth
from lens_nexus.transport.runtime_snapshots import RuntimeSnapshotStream


async def serve(handler):
    app = web.Application()
    app.router.add_get("/api/agui/ws", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    return runner, f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}"


async def bounded_result(event, task):
    waiter = asyncio.create_task(event.wait())
    try:
        done, _ = await asyncio.wait([waiter, task], timeout=4, return_when=asyncio.FIRST_COMPLETED)
        assert waiter in done and event.is_set(), "real socket did not deliver the required canonical frames"
    finally:
        waiter.cancel()
        await asyncio.gather(waiter, return_exceptions=True)


@pytest.mark.loopback
def test_actual_socket_hydrates_fences_sequence_and_distinguishes_unavailable():
    async def scenario():
        requests, sent, events = [], [], []
        ready = asyncio.Event()
        async def handler(request):
            requests.append((request.path, request.query_string, dict(request.headers)))
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sub = await ws.receive_json()
            sent.append(sub)
            common = {"subscriptionId": sub["subscriptionId"], "agentId": sub["agentId"]}
            await ws.send_json({"t": "runtime.snapshot", **common, "sequence": 1, "runtimes": []})
            await ws.send_json({"t": "runtime.snapshot", **common, "sequence": 1, "runtimes": []})
            await ws.send_json({"t": "runtime.snapshot", **common, "subscriptionId": "foreign", "sequence": 20, "runtimes": []})
            await ws.send_json({"t": "runtime.unavailable", **common, "sequence": 2, "reason": "unauthorized"})
            async for message in ws:
                if message.type == web.WSMsgType.TEXT:
                    sent.append(json.loads(message.data))
            return ws
        runner, gateway = await serve(handler)
        stream = RuntimeSnapshotStream(gateway, "a_current", auth=NexusAuth(bearer="fixture-token", gateway=gateway))
        def receive(event):
            events.append(event)
            if event.get("frame", {}).get("t") == "runtime.unavailable": ready.set()
        task = asyncio.create_task(stream.run(receive))
        try:
            await bounded_result(ready, task)
            assert [e["kind"] for e in events] == ["connecting", "frame", "frame"]
            assert [e["frame"]["sequence"] for e in events if e["kind"] == "frame"] == [1, 2]
            assert requests[0][1] == "", "read-only watcher must not attach a conversation"
            assert requests[0][2]["Authorization"] == "Bearer fixture-token"
            assert sent[0] == {"t": "runtime.subscribe", "subscriptionId": events[0]["subscriptionId"], "agentId": "a_current"}
            assert "afterSeq" not in sent[0]
        finally:
            stream.invalidate()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
        assert sent[-1] == {"t": "runtime.unsubscribe", "subscriptionId": sent[0]["subscriptionId"]}
    asyncio.run(scenario())


@pytest.mark.loopback
def test_reconnect_uses_fresh_subscription_and_rehydrates_at_one():
    async def scenario():
        subscriptions, events = [], []
        ready = asyncio.Event()
        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sub = await ws.receive_json()
            subscriptions.append(sub["subscriptionId"])
            common = {"t": "runtime.snapshot", "subscriptionId": sub["subscriptionId"], "agentId": "a_current", "runtimes": []}
            await ws.send_json({**common, "sequence": 1})
            if len(subscriptions) == 1:
                await ws.close()
            else:
                await ws.send_json({**common, "subscriptionId": subscriptions[0], "sequence": 99})
                await ws.send_json({**common, "sequence": 2})
                async for _ in ws: pass
            return ws
        runner, gateway = await serve(handler)
        stream = RuntimeSnapshotStream(gateway, "a_current", auth=NexusAuth(bearer="fixture", gateway=gateway))
        def receive(event):
            events.append(event)
            if event.get("frame", {}).get("sequence") == 2: ready.set()
        task = asyncio.create_task(stream.run(receive))
        try:
            await bounded_result(ready, task)
            assert len(subscriptions) == 2 and subscriptions[0] != subscriptions[1]
            assert [e["kind"] for e in events] == ["connecting", "frame", "disconnected", "connecting", "frame", "frame"]
            assert [e["frame"]["sequence"] for e in events if e["kind"] == "frame"] == [1, 1, 2]
            assert [e.get("connectionGeneration") for e in events] == [1, 1, 1, 2, 2, 2]
        finally:
            stream.invalidate()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
    asyncio.run(scenario())


def test_foreign_gateway_credentials_are_rejected_before_any_connection():
    with pytest.raises(ValueError):
        RuntimeSnapshotStream("http://127.0.0.1:1234", "a", auth=NexusAuth(bearer="foreign", gateway="http://127.0.0.1:5678"))


@pytest.mark.loopback
@pytest.mark.parametrize("fixture_name", ["runtime.last-response-usage.json", "runtime.last-prompt-usage.json"])
def test_latest_usage_socket_preserves_replaced_samples_and_rejects_unknown_scope(fixture_name):
    fixture = json.loads((Path(__file__).parent / "fixtures" / fixture_name).read_text())
    samples = []
    for index, divisor in enumerate((1, 1, 10, None)):
        row = copy.deepcopy(fixture)
        row["modelReport"]["reportRevision"] += index
        usage = row["modelReport"]["telemetry"]["usage"]["observation"]
        for key in list(usage):
            if key.endswith("Tokens"):
                usage[key] = usage[key] // divisor if divisor else 0
        samples.append(row)

    async def scenario():
        events = []
        rejected = asyncio.Event()
        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sub = await ws.receive_json()
            assert sub["t"] == "runtime.subscribe"
            common = {"t": "runtime.snapshot", "subscriptionId": sub["subscriptionId"], "agentId": sub["agentId"]}
            for sequence, row in enumerate(samples, 1):
                await ws.send_json({**common, "sequence": sequence, "runtimes": [row]})
            unknown = copy.deepcopy(samples[-1])
            unknown["modelReport"]["telemetry"]["usage"]["observation"]["scope"] = "futureUnknownScope"
            await ws.send_json({**common, "sequence": 5, "runtimes": [unknown]})
            async for _ in ws:
                pass
            return ws
        runner, gateway = await serve(handler)
        stream = RuntimeSnapshotStream(gateway, fixture["agentId"], auth=NexusAuth(bearer="fixture", gateway=gateway))
        def receive(event):
            events.append(event)
            if event["kind"] == "disconnected":
                rejected.set()
                stream.invalidate()
        task = asyncio.create_task(stream.run(receive))
        try:
            await bounded_result(rejected, task)
            rows = [event["frame"]["runtimes"][0] for event in events if event["kind"] == "frame"]
            assert rows == samples
            assert [row["modelReport"]["telemetry"]["usage"]["observation"]["totalTokens"] for row in rows] == [230, 230, 23, 0]
            assert events[-1]["reason"] == "invalidSnapshot"
        finally:
            stream.invalidate()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()
    asyncio.run(scenario())
