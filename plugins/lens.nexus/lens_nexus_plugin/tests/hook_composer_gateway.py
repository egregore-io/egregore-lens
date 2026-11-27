"""Stdio peer for hookComposerGateway.test.tsx, run only via scripts/test-python."""
import asyncio
import json
import sys
import time
from pathlib import Path

import pytest
from aiohttp import web

from lens.electron_bridge import ElectronAppHandle, invoke, write_line
from lens.plugin.host import BackendHost
from lens.plugin.manifest import load_manifest
from lens_nexus_plugin.backend import register

LANE = {"agentId": "a_fixture", "sessionId": "s_fixture", "runtimeId": "rt_fixture"}
CURSOR = {**LANE, "streamIncarnation": "fixture-stream"}


def item(request_id, title):
    now = int(time.time() * 1000)
    return {**LANE, "requestId": request_id, "method": "session/request_permission", "harness": "agy",
            "createdAtMs": now, "deadlineMs": 60000, "deadlineAtMs": now + 60000,
            "params": {"sessionId": LANE["sessionId"],
                       "toolCall": {"toolCallId": request_id, "title": title, "rawInput": {"command": "synthetic preview"}},
                       "options": [{"optionId": "once", "name": "Permit fixture once", "kind": "allow_once"}]}}


@pytest.mark.loopback
def test_bridge(monkeypatch):
    async def run():
        sockets, posts = [], []
        async def socket(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            assert dict(request.query) == {"agentId": LANE["agentId"], "expectedSessionId": LANE["sessionId"], "historyTurns": "0"}
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sockets.append(ws)
            await ws.send_json({"t": "session.bound", **LANE})
            await ws.send_json({"t": "acp.requests.snapshot", **CURSOR, "seq": 0,
                                "items": [item("click", "First synthetic command"), item("terminal", "Second synthetic command")]})
            async for _ in ws:
                pass
            return ws

        async def respond(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            posts.append({"path": request.path, "body": await request.json()})
            receipt = {"requestId": request.match_info["request"], "state": "settled", "resolvedBy": "lens",
                       "settledAtMs": int(time.time() * 1000)}
            await sockets[-1].send_json({"t": "acp.request.settled", **CURSOR, "seq": 1, **receipt})
            return web.json_response(receipt)

        app = web.Application()
        app.router.add_get("/api/agui/ws", socket)
        app.router.add_post("/api/v1/sessions/s_fixture/acp-requests/{request}/respond", respond)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        url = f"http://127.0.0.1:{runner.addresses[0][1]}"
        monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", url)
        monkeypatch.setenv("LENS_NEXUS_BEARER", "fixture")
        host = BackendHost(load_manifest(Path(__file__).resolve().parents[2]))
        register(host)
        handle = ElectronAppHandle()
        try:
            while line := await asyncio.to_thread(sys.stdin.readline):
                msg = json.loads(line)
                cmd = msg["command"]
                if cmd.startswith("nexus.hook_request"):
                    await invoke(msg, handle)
                    continue
                if cmd == "fixture.gateway":
                    result = url
                elif cmd == "fixture.posts":
                    result = posts
                elif cmd == "fixture.tui":
                    await sockets[-1].send_json({"t": "acp.request.settled", **CURSOR, "seq": 2,
                                                 "requestId": "terminal", "state": "settled", "resolvedBy": "tui",
                                                 "settledAtMs": int(time.time() * 1000)})
                    result = True
                else:
                    raise AssertionError("unexpected fixture command")
                write_line({"type": "response", "ok": True, "id": msg["id"], "result": result})
        finally:
            for ws in sockets:
                await ws.close()
            await runner.cleanup()
    asyncio.run(run())
