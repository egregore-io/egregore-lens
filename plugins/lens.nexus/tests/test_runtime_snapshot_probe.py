"""The explicit acceptance probe uses the real portable reader over loopback."""
import asyncio
import json
import os
from pathlib import Path
import sys

from aiohttp import web
import pytest


PROBE = Path(__file__).resolve().parents[3] / "scripts/nexus-runtime-snapshot-probe.py"


@pytest.mark.loopback
@pytest.mark.parametrize("mode", ["matching", "changed", "counter_changed", "unavailable"])
def test_probe_requires_exact_report_and_rehydrates(tmp_path, mode):
    async def scenario():
        row = {"runtimeId": "s_test", "agentId": "a_test", "harness": "codex",
               "presence": "online", "active": True, "startedAt": 1,
               "modelReport": None}
        # A valid canonical report from the shared consumer fixture.
        fixture = Path(__file__).parent / "fixtures/runtime.telemetry.json"
        payload = json.loads(fixture.read_text())
        row["modelReport"] = payload["modelReport"]
        artifact = tmp_path / "artifact.json"
        artifact.write_text(json.dumps({"expected": {"newer": row}}))
        subscriptions = []

        async def handler(request):
            assert request.headers.get("Authorization") == "Bearer fixture-secret"
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sub = await ws.receive_json()
            subscriptions.append(sub["subscriptionId"])
            common = {"subscriptionId": sub["subscriptionId"], "agentId": "a_test", "sequence": 1}
            actual = json.loads(json.dumps(row))
            if mode == "changed":
                actual["active"] = False
            if mode == "counter_changed":
                actual["modelReport"]["telemetry"]["usage"]["observation"]["totalTokens"] += 1
            frame = ({"t": "runtime.unavailable", **common, "reason": "unauthorized"}
                     if mode == "unavailable" else
                     {"t": "runtime.snapshot", **common, "runtimes": [actual]})
            await ws.send_json(frame)
            async for _ in ws:
                pass
            return ws

        app = web.Application()
        app.router.add_get("/api/agui/ws", handler)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        env = {**os.environ, "NEXUS_PROBE_GATEWAY_URL": f"http://127.0.0.1:{port}",
               "NEXUS_PROBE_BEARER": "fixture-secret", "NEXUS_PROBE_AGENT_ID": "a_test",
               "NEXUS_PROBE_ARTIFACT": str(artifact), "NEXUS_PROBE_EXPECTED_PHASE": "newer"}
        try:
            proc = await asyncio.create_subprocess_exec(
                sys.executable, str(PROBE), env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            stdout, stderr = await asyncio.wait_for(proc.communicate(), 10)
            assert b"fixture-secret" not in stdout + stderr
            if mode == "matching":
                assert proc.returncode == 0, stderr.decode()
                assert json.loads(stdout)["connections"] == 2
                assert len(set(subscriptions)) == 2
            else:
                assert proc.returncode == 1
                assert len(subscriptions) == 1
        finally:
            await runner.cleanup()
    asyncio.run(scenario())
