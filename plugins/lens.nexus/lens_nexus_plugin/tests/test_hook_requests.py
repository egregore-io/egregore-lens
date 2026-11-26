"""Synthetic prompts only. Each connection belongs to the isolated fake Gateway."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from aiohttp import web

from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookReply, HookScope, HookWatch, HookUnwatch, parse_snapshot
from lens_nexus.transport.websocket import SessionStream, SessionTarget
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus_plugin.hook_watches import HookWatchRegistry

LANE = {"agentId": "a_test", "sessionId": "s_test"}
SCOPE = {**LANE, "runtimeId": "r_test"}
METHOD = "session/request_permission"
ITEM = {**SCOPE, "requestId": "q1", "harness": "agy", "method": METHOD,
        "createdAtMs": 10, "deadlineMs": 10000, "deadlineAtMs": 10010,
        "params": {"sessionId": "s_test", "toolCall": {"toolCallId": "call1", "title": "Review fixture", "rawInput": {"command": "demo"}},
                   "options": [{"kind": "allow_once", "optionId": "o1", "name": "Allow once"}]}}
RECEIPT = {"requestId": "q1", "state": "settled", "resolvedBy": "tui", "settledAtMs": 50}


def test_registered_commands():
    names = []
    register(SimpleNamespace(command=lambda fn: names.append(fn.__name__)))
    assert {"hook_requests_watch", "hook_requests_unwatch", "hook_request_reply", "hook_requests_snapshot"} <= set(names)


@pytest.mark.parametrize("bad_item", [
    {**ITEM, "runtimeId": "foreign"},
    {**ITEM, "params": {**ITEM["params"], "sessionId": "foreign"}},
    {**ITEM, "params": {**ITEM["params"], "options": ITEM["params"]["options"] * 2}},
    {**ITEM, "params": {**ITEM["params"], "toolCall": {"title": "a", "toolCallId": "x", "rawInput": "s" * 100000}}},
])
def test_reject_invalid_or_oversized_snapshot(bad_item):
    with pytest.raises(ValueError):
        parse_snapshot({**SCOPE, "items": [bad_item]}, **{"agent_id": "a_test", "session_id": "s_test"})


def test_reject_ambiguous_answers_without_echoing_content():
    base = dict(watchId="w", gatewayUrl="http://localhost:1", **SCOPE, method=METHOD, requestId="q1")
    with pytest.raises(ValueError) as caught:
        HookReply(**base, outcome={"outcome": "cancelled"}, content={"secret": "PRIVATE_ANSWER"})
    assert "PRIVATE_ANSWER" not in str(caught.value)


@pytest.mark.loopback
def test_fake_gateway_bind_gap_reconnect_reply_and_retirement():
    async def scenario():
        events = asyncio.Queue()
        loop = asyncio.get_running_loop()
        sockets, posts = [], []
        trigger = asyncio.Event()
        reply_status = [409]
        async def socket(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            assert dict(request.query) == {"agentId": LANE["agentId"], "expectedSessionId": LANE["sessionId"], "historyTurns": "0"}
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sockets.append(ws)
            incarnation = str(len(sockets))
            seq = {**SCOPE, "streamIncarnation": incarnation}
            await ws.send_json({"t": "session.bound", **LANE})
            await ws.send_json({"t": "acp.requests.snapshot", **seq, "seq": 0, "items": [ITEM]})
            if len(sockets) == 1:
                await trigger.wait()
                await ws.send_json({"t": "acp.request.settled", **seq, "seq": 2, **RECEIPT})
            else:
                await ws.send_json({"t": "acp.request.settled", **seq, "seq": 1, **RECEIPT})
                await ws.send_json({"t": "acp.request", **seq, "seq": 2, **{**ITEM, "requestId": "q2"}})
            async for _ in ws:
                pass
            return ws
        async def respond(request):
            posts.append((request.path, request.headers["Authorization"], await request.json()))
            status = reply_status[0]
            if status == 409:
                return web.json_response({**RECEIPT, "error": "already_settled", "unexpected": "HIDDEN"}, status=status)
            if status == 200:
                return web.json_response({**RECEIPT, "resolvedBy": "lens"}, status=status)
            return web.json_response({"error": "PRIVATE_BODY"}, status=status)
        async def snapshot(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            return web.json_response({**SCOPE, "items": [ITEM]})
        app = web.Application()
        app.router.add_get("/api/agui/ws", socket)
        app.router.add_get("/api/v1/sessions/s_test/acp-requests", snapshot)
        app.router.add_post("/api/v1/sessions/s_test/acp-requests/q1/respond", respond)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        url = f"http://127.0.0.1:{runner.addresses[0][1]}"
        auth = NexusAuth(bearer="fixture", gateway=url)
        body = {**LANE, "gatewayUrl": url, "watchId": "w"}
        answer = dict(**body, runtimeId="r_test", requestId="q1", method=METHOD, outcome={"outcome": "selected", "optionId": "o1"})
        value = NexusBackend.__new__(NexusBackend)
        value._host = SimpleNamespace(require_capability=Mock())
        value._hook_watches = HookWatchRegistry()
        value._captured_source = AsyncMock(return_value=(None, url, auth))
        value._check_captured_source = AsyncMock()
        value._require_portable_session_write_auth = Mock()
        value._client = AsyncMock(side_effect=lambda: (httpx.AsyncClient(base_url=url, headers=auth.headers_for(url)), url))
        def emit(name, event):
            assert name == "nexus:hook-requests"
            loop.call_soon_threadsafe(events.put_nowait, event)
        handle = SimpleNamespace(emit=emit)
        async def next_kind(kind):
            event = await asyncio.wait_for(events.get(), 5)
            assert event["kind"] == kind
            return event.get("frame")
        try:
            snap = await value.hook_requests_snapshot(HookScope(**LANE, gatewayUrl=url), handle)
            assert snap.model_dump(by_alias=True, exclude_none=True)["items"] == [ITEM]
            await value.hook_requests_watch(HookWatch(**body), handle)
            assert (await next_kind("frame"))["items"] == [ITEM]
            for bad in ({"runtimeId": "other"}, {"outcome": {"outcome": "selected", "optionId": "never_offered"}}):
                with pytest.raises(Exception):
                    await value.hook_request_reply(HookReply(**{**answer, **bad}), handle)
            assert posts == []
            result = await value.hook_request_reply(HookReply(**answer), handle)
            assert result.model_dump(by_alias=True, exclude_none=True) == RECEIPT
            assert posts[-1] == ("/api/v1/sessions/s_test/acp-requests/q1/respond", "Bearer fixture",
                                 {"runtimeId": "r_test", "method": METHOD, "outcome": answer["outcome"]})
            reply_status[0] = 403
            with pytest.raises(Exception) as caught:
                await value.hook_request_reply(HookReply(**answer), handle)
            assert "PRIVATE_BODY" not in str(caught.value)
            reply_status[0] = 200
            assert (await value.hook_request_reply(HookReply(**answer), handle)).resolved_by == "lens"
            trigger.set()
            await next_kind("disconnected")
            assert (await next_kind("frame"))["streamIncarnation"] == "2"
            assert (await next_kind("frame"))["resolvedBy"] == "tui"
            assert (await next_kind("frame"))["requestId"] == "q2"
            settled = await value.hook_request_reply(HookReply(**answer), handle)
            assert settled.model_dump(by_alias=True, exclude_none=True) == RECEIPT
            await value.hook_requests_unwatch(HookUnwatch(watchId="w"), handle)
            with pytest.raises(Exception):
                await value.hook_request_reply(HookReply(**answer), handle)
            assert len(posts) == 3
        finally:
            trigger.set()
            value._hook_watches.invalidate_all()
            for ws in sockets:
                await ws.close()
            await runner.cleanup()
    asyncio.run(scenario())

def test_dedicated_hook_frames_never_enter_observe_provenance_or_session_events():
    reader = ObserveReader.__new__(ObserveReader)
    reader._record_provenance = Mock()
    transport = SessionStream(SessionTarget("http://localhost:1", "a_test", "s_test"))
    for kind in ("acp.requests.snapshot", "acp.request", "acp.request.settled"):
        event = {"t": kind, **ITEM}
        reader._consume_message(json.dumps(event))
        transport.feed_frame(event)
    reader._record_provenance.assert_not_called()
    assert not transport._events


@pytest.mark.parametrize("mode", ["form", "url"])
@pytest.mark.parametrize("action", ["accept", "decline", "cancel"])
def test_elicitation_projects_and_answers_with_only_the_pinned_fields(mode, action):
    params = {"mode": mode, "message": "Synthetic question"}
    params.update({"requestedSchema": {"type": "object"}} if mode == "form" else
                  {"url": "https://example.test", "elicitationId": "e1"})
    item = {**ITEM, "method": "elicitation/create", "params": {**params, "unexpected": "private"}}
    result = parse_snapshot({**SCOPE, "items": [item]}, agent_id="a_test", session_id="s_test")
    assert result["items"][0]["params"] == params
    content = {"content": {"field": "fixture"}} if action == "accept" and mode == "form" else {}
    reply = HookReply(gatewayUrl="http://localhost:1", watchId="w", requestId="q1", method=item["method"],
                      action=action, **SCOPE, **content)
    assert reply.payload() == {"runtimeId": "r_test", "method": item["method"], "action": action, **content}
