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
CLAUDE_LANE = {"agentId": "a_claude", "sessionId": "s_claude", "runtimeId": "rt_claude"}
CLAUDE_CURSOR = {**CLAUDE_LANE, "streamIncarnation": "claude-fixture-stream"}


def item(request_id, title):
    now = int(time.time() * 1000)
    return {**LANE, "requestId": request_id, "method": "session/request_permission", "harness": "agy",
            "createdAtMs": now, "deadlineMs": 60000, "deadlineAtMs": now + 60000,
            "params": {"sessionId": LANE["sessionId"],
                       "toolCall": {"toolCallId": request_id, "title": title, "rawInput": {"command": "synthetic preview"}},
                       "options": [{"optionId": "once", "name": "Permit fixture once", "kind": "allow_once"}]}}


def claude_question_item(request_id):
    now = int(time.time() * 1000)
    return {
        **CLAUDE_LANE,
        "requestId": request_id,
        "method": "elicitation/create",
        "harness": "claude",
        "createdAtMs": now,
        "deadlineMs": 60000,
        "deadlineAtMs": now + 60000,
        "params": {
            "sessionId": CLAUDE_LANE["sessionId"],
            "mode": "form",
            "message": "Architecture choices",
            "requestedSchema": {
                "type": "object",
                "title": "Architecture choices",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "title": "Database",
                        "description": "Which database should store session state?",
                        "oneOf": [
                            {"const": "PostgreSQL", "title": "PostgreSQL", "_meta": {"description": "ACID relational store"}},
                            {"const": "SQLite", "title": "SQLite", "description": "Embedded file store"},
                        ],
                    },
                    "question_0_other": {
                        "type": "string",
                        "title": "Database (Other)",
                        "description": "Custom answer for: Which database should store session state?",
                    },
                    "question_1": {
                        "type": "array",
                        "title": "Features",
                        "description": "Which middleware features should be enabled?",
                        "items": {
                            "anyOf": [
                                {"const": "Auth", "title": "Auth", "_meta": {"description": "Token auth"}},
                                {"const": "Logging", "title": "Logging", "description": "Structured JSON logs"},
                            ],
                        },
                    },
                    "question_1_other": {
                        "type": "string",
                        "title": "Features (Other)",
                        "description": "Custom answer for: Which middleware features should be enabled?",
                    },
                    "question_2": {
                        "type": "string",
                        "title": "Rollout notes",
                        "description": "Any rollout constraints?",
                    },
                },
            },
        },
    }


@pytest.mark.loopback
def test_bridge(monkeypatch):
    async def run():
        sockets_by_session, posts, pending = {}, [], []
        global_lane = False

        async def permissions(request):
            if not global_lane:
                raise web.HTTPNotFound()  # Legacy watch scenarios run against an older Gateway.
            assert request.headers["Authorization"] == "Bearer fixture"
            return web.json_response({"ok": True, "items": pending})

        async def socket(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            query = dict(request.query)
            if query == {"agentId": LANE["agentId"], "expectedSessionId": LANE["sessionId"], "historyTurns": "0"}:
                lane, cursor = LANE, CURSOR
                items = [item("click", "First synthetic command"), item("terminal", "Second synthetic command")]
            elif query == {"agentId": CLAUDE_LANE["agentId"], "expectedSessionId": CLAUDE_LANE["sessionId"], "historyTurns": "0"}:
                lane, cursor = CLAUDE_LANE, CLAUDE_CURSOR
                items = [claude_question_item("claude_q1")]
            else:
                raise AssertionError(f"unexpected ws query: {query}")
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sockets_by_session.setdefault(lane["sessionId"], []).append(ws)
            await ws.send_json({"t": "session.bound", **lane})
            await ws.send_json({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": items})
            async for _ in ws:
                pass
            return ws

        async def respond(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            session_id = request.match_info["session"]
            cursor = CLAUDE_CURSOR if session_id == CLAUDE_LANE["sessionId"] else CURSOR
            posts.append({"path": request.path, "body": await request.json()})
            receipt = {"requestId": request.match_info["request"], "state": "settled", "resolvedBy": "lens",
                       "settledAtMs": int(time.time() * 1000)}
            if request.match_info["request"] == "background":
                assert not sockets_by_session and len(pending) == 1
                pending.clear()
            else:
                await sockets_by_session[session_id][-1].send_json({"t": "acp.request.settled", **cursor, "seq": 1, **receipt})
            return web.json_response(receipt)

        app = web.Application()
        app.router.add_get("/api/v1/permissions", permissions)
        app.router.add_get("/api/agui/ws", socket)
        app.router.add_post("/api/v1/sessions/{session}/acp-requests/{request}/respond", respond)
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
                elif cmd == "fixture.globalGateway":
                    global_lane = True
                    result = url
                elif cmd == "fixture.posts":
                    result = posts
                elif cmd == "fixture.open":
                    assert not pending and not sockets_by_session
                    pending.append({**item("background", "Review changes"), "harness": "codex"})
                    result = {"kind": "roster_changed", "keys": ["permissions"]}
                elif cmd == "fixture.tui":
                    await sockets_by_session[LANE["sessionId"]][-1].send_json({
                        "t": "acp.request.settled", **CURSOR, "seq": 2,
                        "requestId": "terminal", "state": "settled", "resolvedBy": "tui",
                        "settledAtMs": int(time.time() * 1000),
                    })
                    result = True
                else:
                    raise AssertionError("unexpected fixture command")
                write_line({"type": "response", "ok": True, "id": msg["id"], "result": result})
        finally:
            for session_sockets in sockets_by_session.values():
                for ws in session_sockets:
                    await ws.close()
            await runner.cleanup()
    asyncio.run(run())
