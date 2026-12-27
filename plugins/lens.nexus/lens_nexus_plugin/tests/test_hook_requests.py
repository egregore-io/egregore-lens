"""Synthetic prompts only. Each connection belongs to the isolated fake Gateway."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from aiohttp import web

from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookReply, HookScope, HookWatch, HookUnwatch, parse_frame, parse_snapshot
from lens_nexus.transport.hook_requests import HookStream
from lens_nexus.transport.websocket import SessionStream, SessionTarget
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus.errors import NexusProtocolError
from lens_nexus_plugin.global_permissions import read_permissions
from lens_nexus_plugin.hook_watches import HookWatchRegistry

LANE = {"agentId": "a_test", "sessionId": "s_test"}
SCOPE = {**LANE, "runtimeId": "r_test"}
METHOD = "session/request_permission"
ITEM = {**SCOPE, "requestId": "q1", "harness": "agy", "method": METHOD,
        "createdAtMs": 10, "deadlineMs": 10000, "deadlineAtMs": 10010,
        "params": {"sessionId": "s_test", "toolCall": {"toolCallId": "call1", "title": "Review fixture", "rawInput": {"command": "demo"}},
                   "options": [{"kind": "allow_once", "optionId": "o1", "name": "Allow once"}]}}
RECEIPT = {"requestId": "q1", "state": "settled", "resolvedBy": "tui", "settledAtMs": 50}
NATIVE_EVIDENCE = {"trackerContinuous": False, "keyInputAfterAsk": None, "emptyAnswers": True, "elapsedMs": 50.5}


def test_registered_commands():
    names = []
    register(SimpleNamespace(command=lambda fn: names.append(fn.__name__)))
    assert {"hook_requests_watch", "hook_requests_unwatch", "hook_request_reply", "hook_requests_snapshot"} <= set(names)
    assert "hook_requests_global" in names


def test_permissions_without_session_watch_reject_stale_and_scope_changes():
    async def scenario():
        url = "http://localhost:1"
        auth = NexusAuth(bearer="fixture", gateway=url)
        posts = []
        items = [{**ITEM, "harness": "codex", "untrusted": "not projected"}]

        def gateway(request):
            assert request.headers["Authorization"] == "Bearer fixture"
            if request.method == "GET":
                assert request.url.path == "/api/v1/permissions"
                return httpx.Response(200, json={"ok": True, "items": items})
            posts.append((request.url.path, json.loads(request.content)))
            return httpx.Response(200, json={**RECEIPT, "resolvedBy": "lens"})

        value = NexusBackend.__new__(NexusBackend)
        value._host = SimpleNamespace(require_capability=Mock())
        value._hook_watches = HookWatchRegistry()
        value._captured_source = AsyncMock(return_value=(None, url, auth))
        value._check_captured_source = AsyncMock()
        value._require_portable_session_write_auth = Mock()
        value._client = AsyncMock(side_effect=lambda: (httpx.AsyncClient(
            base_url=url, headers=auth.headers_for(url), transport=httpx.MockTransport(gateway)), url))
        async def load():
            result = await value.hook_requests_global(SimpleNamespace(gateway_url=url), None)
            return result.items
        row, = await load()
        assert row["harness"] == "codex" and "untrusted" not in row
        assert await load() == [row]
        assert not value._hook_watches._watches
        answer = dict(gatewayUrl=url, **SCOPE, method=METHOD, requestId="q1",
                      outcome={"outcome": "selected", "optionId": "o1"},
                      **{k: row[k] for k in ("watchId", "streamIncarnation", "offerSeq")})
        for bad in ({"agentId": "another"}, {"runtimeId": "other"}, {"node": "peer"},
                    {"outcome": {"outcome": "selected", "optionId": "not-offered"}}):
            with pytest.raises(ValueError):
                await value.hook_request_reply(HookReply(**{**answer, **bad}), None)
        items[0]["createdAtMs"] += 1
        with pytest.raises(ValueError):
            await value.hook_request_reply(HookReply(**answer), None)
        changed, = await load()
        assert changed["watchId"] != row["watchId"]
        value._hook_watches.invalidate_all()
        fresh, = await load()
        assert fresh["watchId"] != changed["watchId"]
        assert not posts
        answer.update({k: fresh[k] for k in ("watchId", "streamIncarnation", "offerSeq")})
        delayed = value._hook_watches.begin_permissions()
        receipt = await value.hook_request_reply(HookReply(**answer), None)
        assert receipt.first_winner
        with pytest.raises(ValueError, match="superseded"):
            value._hook_watches.project_permissions(delayed, url, auth, items)
        assert posts == [("/api/v1/sessions/s_test/acp-requests/q1/respond",
                          {"runtimeId": "r_test", "method": METHOD, "outcome": answer["outcome"]})]
        items.clear()
        assert await load() == []
        with pytest.raises(ValueError):
            await value.hook_request_reply(HookReply(**answer), None)
        assert len(posts) == 1
    asyncio.run(scenario())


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
    base = dict(watchId="w", gatewayUrl="http://localhost:1", **SCOPE, method=METHOD, requestId="q1",
                streamIncarnation="inc", offerSeq=0)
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
        answer = dict(**body, runtimeId="r_test", requestId="q1", streamIncarnation="1", offerSeq=0,
                      method=METHOD, outcome={"outcome": "selected", "optionId": "o1"})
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
            assert result.model_dump(by_alias=True, exclude_none=True) == {**RECEIPT, "firstWinner": False}
            assert result.first_winner is False
            assert posts[-1] == ("/api/v1/sessions/s_test/acp-requests/q1/respond", "Bearer fixture",
                                 {"runtimeId": "r_test", "method": METHOD, "outcome": answer["outcome"]})
            reply_status[0] = 403
            with pytest.raises(Exception) as caught:
                await value.hook_request_reply(HookReply(**answer), handle)
            assert "PRIVATE_BODY" not in str(caught.value)
            reply_status[0] = 200
            win = await value.hook_request_reply(HookReply(**answer), handle)
            assert win.resolved_by == "lens"
            assert win.first_winner is True
            trigger.set()
            await next_kind("disconnected")
            assert (await next_kind("frame"))["streamIncarnation"] == "2"
            assert (await next_kind("frame"))["resolvedBy"] == "tui"
            assert (await next_kind("frame"))["requestId"] == "q2"
            with pytest.raises(Exception):
                await value.hook_request_reply(HookReply(**answer), handle)
            settled = await value.hook_request_reply(HookReply(**{**answer, "streamIncarnation": "2"}), handle)
            assert settled.model_dump(by_alias=True, exclude_none=True) == {**RECEIPT, "firstWinner": False}
            assert settled.first_winner is False
            await value.hook_requests_unwatch(HookUnwatch(watchId="w"), handle)
            with pytest.raises(Exception):
                await value.hook_request_reply(HookReply(**{**answer, "streamIncarnation": "2"}), handle)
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
    reply = HookReply(gatewayUrl="http://localhost:1", watchId="w", requestId="q1", streamIncarnation="inc", offerSeq=0,
                      method=item["method"], action=action, **SCOPE, **content)
    assert reply.payload() == {"runtimeId": "r_test", "method": item["method"], "action": action, **content}


@pytest.mark.parametrize("rule_context", [
    {"projectId": "proj_1", "toolId": "Bash", "actionDigest": "ab" * 32, "provenance": "native_hook"},
    {"projectId": "proj_1", "toolId": "mcp", "mcpServer": "github", "mcpTool": "create_issue",
     "actionDigest": "cd" * 32, "provenance": "native_acp"},
])
@pytest.mark.parametrize("as_snapshot", [True, False])
def test_optional_rule_context_accepted_when_present(rule_context, as_snapshot):
    item = {**ITEM, "ruleContext": rule_context}
    cursor = {**SCOPE, "streamIncarnation": "inc"}
    raw = ({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [item]} if as_snapshot
           else {"t": "acp.request", **cursor, "seq": 1, **item})
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if as_snapshot else frame
    assert projected["ruleContext"] == rule_context


def test_absent_rule_context_never_fabricated_on_pty_agy_prompt():
    snap = parse_snapshot({**SCOPE, "items": [ITEM]}, agent_id="a_test", session_id="s_test")
    assert "ruleContext" not in snap["items"][0]
    frame = parse_frame({"t": "acp.request", **SCOPE, "streamIncarnation": "inc", "seq": 1, **ITEM}, "a_test", "s_test")
    assert "ruleContext" not in frame


@pytest.mark.parametrize("bad_rule_context", [
    {"projectId": "proj_1", "toolId": "Bash", "actionDigest": "ab" * 32, "provenance": "pty_scrape"},
    {"projectId": "proj_1", "toolId": "Bash", "actionDigest": "not-a-sha256", "provenance": "native_hook"},
    {"projectId": "proj_1", "toolId": "Bash", "actionDigest": "ab" * 32, "provenance": "native_hook", "extra": "nope"},
])
def test_invalid_rule_context_rejected(bad_rule_context):
    with pytest.raises(ValueError):
        parse_snapshot({**SCOPE, "items": [{**ITEM, "ruleContext": bad_rule_context}]},
                       agent_id="a_test", session_id="s_test")


def test_rule_context_stripped_on_elicitation():
    item = {
        **ITEM,
        "method": "elicitation/create",
        "params": {"mode": "url", "message": "Sign in", "url": "https://example.test"},
        "ruleContext": {"projectId": "proj_1", "toolId": "Bash", "actionDigest": "ab" * 32, "provenance": "native_acp"},
    }
    result = parse_snapshot({**SCOPE, "items": [item]}, agent_id="a_test", session_id="s_test")
    assert "ruleContext" not in result["items"][0]


@pytest.mark.parametrize("key_input", [True, False, None])
def test_native_settlement_projects_only_documented_evidence_fields(key_input):
    evidence = {**NATIVE_EVIDENCE, "keyInputAfterAsk": key_input}
    raw = {
        **SCOPE, "t": "acp.request.settled", "streamIncarnation": "inc", "seq": 1,
        **RECEIPT, "state": "dismissed", "resolvedBy": "native",
        "nativeEvidence": {**evidence, "unexpected": "PRIVATE_ANSWER"},
    }
    assert parse_frame(raw, "a_test", "s_test") == {**raw, "nativeEvidence": evidence}


@pytest.mark.parametrize("bad_evidence", [
    [],
    {**NATIVE_EVIDENCE, "trackerContinuous": "false"},
    {**NATIVE_EVIDENCE, "keyInputAfterAsk": 0},
    {**NATIVE_EVIDENCE, "emptyAnswers": 1},
    {**NATIVE_EVIDENCE, "elapsedMs": True},
    {**NATIVE_EVIDENCE, "elapsedMs": -1},
    {**NATIVE_EVIDENCE, "elapsedMs": float("inf")},
])
def test_malformed_native_evidence_does_not_discard_the_settlement(bad_evidence):
    settlement = {
        **SCOPE, "t": "acp.request.settled", "streamIncarnation": "inc", "seq": 1,
        **RECEIPT, "state": "dismissed", "resolvedBy": "native",
    }
    assert parse_frame({**settlement, "nativeEvidence": bad_evidence}, "a_test", "s_test") == settlement


@pytest.mark.parametrize("resolver", ["native", "future_resolver"])
def test_conflict_returns_native_or_future_winning_receipt(resolver):
    from lens_nexus.transport.hook_requests import send_hook_reply
    url = "http://127.0.0.1:1"
    reply = HookReply(watchId="w", gatewayUrl=url, **SCOPE, requestId="q1", streamIncarnation="inc", offerSeq=0,
                      method="elicitation/create", action="accept", content={"choice": "fixture"})
    settlement = {**RECEIPT, "state": "dismissed", "resolvedBy": resolver, "nativeEvidence": NATIVE_EVIDENCE}

    async def handler(_request):
        return httpx.Response(409, json={**settlement, "error": "already_settled"})

    async def scenario():
        async with httpx.AsyncClient(base_url=url, transport=httpx.MockTransport(handler)) as client:
            evidence = await send_hook_reply(client, reply)
        assert evidence.first_winner is False
        assert evidence.receipt.model_dump(by_alias=True, exclude_none=True) == settlement

    asyncio.run(scenario())


def test_200_cancelled_outcome_accepts_resolved_by_cancelled():
    from lens_nexus.transport.hook_requests import send_hook_reply
    url = "http://127.0.0.1:1"
    reply = HookReply(watchId="w", gatewayUrl=url, **SCOPE, requestId="q1", streamIncarnation="inc", offerSeq=0,
                      method=METHOD, outcome={"outcome": "cancelled"})
    async def handler(_request):
        return httpx.Response(200, json={
            "requestId": "q1", "state": "dismissed", "resolvedBy": "cancelled", "settledAtMs": 55,
        })
    async def scenario():
        async with httpx.AsyncClient(base_url=url, transport=httpx.MockTransport(handler)) as client:
            evidence = await send_hook_reply(client, reply)
        assert evidence.first_winner is True
        assert evidence.receipt.state == "dismissed"
        assert evidence.receipt.resolved_by == "cancelled"
    asyncio.run(scenario())


@pytest.mark.parametrize("error_code", ["request_detached", "persistence_failed"])
def test_503_detached_or_persistence_failed_returns_delivery_unknown_and_retires_offer(error_code):
    from lens_nexus.transport.hook_requests import send_hook_reply
    url = "http://127.0.0.1:1"
    auth = NexusAuth(bearer="fixture", gateway=url)
    reply = HookReply(watchId="w", gatewayUrl=url, **SCOPE, requestId="q1", streamIncarnation="inc", offerSeq=0,
                      method=METHOD, outcome={"outcome": "selected", "optionId": "o1"})
    posts = []
    async def handler(request):
        posts.append(request.url.path)
        return httpx.Response(503, json={"error": error_code, "message": "PRIVATE_DETAIL"})

    async def scenario():
        async with httpx.AsyncClient(base_url=url, transport=httpx.MockTransport(handler)) as client:
            evidence = await send_hook_reply(client, reply)
        assert evidence.first_winner is False
        assert evidence.receipt.request_id == "q1"
        assert evidence.receipt.state == "delivery_unknown"
        assert evidence.receipt.resolved_by == "lens"
        assert evidence.receipt.error == error_code
        dumped = evidence.receipt.model_dump(by_alias=True, exclude_none=True)
        assert "PRIVATE_DETAIL" not in json.dumps(dumped)

        # Also verify backend + HookWatchRegistry retire the offer cleanly on 503 without corrupting other offers.
        watches = HookWatchRegistry()
        backend = NexusBackend.__new__(NexusBackend)
        backend._host = SimpleNamespace(require_capability=Mock())
        backend._hook_watches = watches
        backend._captured_source = AsyncMock(return_value=(None, url, auth))
        backend._check_captured_source = AsyncMock()
        backend._require_portable_session_write_auth = Mock()
        backend._client = AsyncMock(
            side_effect=lambda: (httpx.AsyncClient(base_url=url, headers=auth.headers_for(url),
                                                   transport=httpx.MockTransport(handler)), url)
        )
        from lens_nexus.transport.hook_requests import HookStream
        from lens_nexus_plugin.hook_watches import _Watch
        watch = _Watch(HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]), auth), lambda _e: None,
                       {**LANE, "gatewayUrl": url, "watchId": "w"})
        watch.publish({"kind": "frame", "frame": parse_frame(
            {"t": "acp.requests.snapshot", **SCOPE, "streamIncarnation": "inc", "seq": 0,
             "items": [ITEM, {**ITEM, "requestId": "q2"}]},
            LANE["agentId"], LANE["sessionId"],
        )})
        watches._watches["w"] = watch
        res = await backend.hook_request_reply(reply, None)
        assert res.state == "delivery_unknown" and res.error == error_code
        # Second pending offer q2 remains intact; q1 is retired to cached receipt so replay doesn't re-post.
        assert "q2" in watch.offers
        assert "q1" not in watch.offers
        replay = await backend.hook_request_reply(reply, None)
        assert replay == res
        assert len(posts) == 2  # 1 direct send_hook_reply + 1 backend call; replay hit cached receipt

    asyncio.run(scenario())


def test_503_unrecognized_error_still_raises_without_leaking_body():
    from lens_nexus.errors import NexusProtocolError
    from lens_nexus.transport.hook_requests import send_hook_reply
    url = "http://127.0.0.1:1"
    reply = HookReply(watchId="w", gatewayUrl=url, **SCOPE, requestId="q1", streamIncarnation="inc", offerSeq=0,
                      method=METHOD, outcome={"outcome": "selected", "optionId": "o1"})
    async def handler(_request):
        return httpx.Response(503, json={"error": "unexpected_503", "secret": "PRIVATE_503_SECRET"})
    async def scenario():
        async with httpx.AsyncClient(base_url=url, transport=httpx.MockTransport(handler)) as client:
            with pytest.raises(NexusProtocolError) as caught:
                await send_hook_reply(client, reply)
        assert "PRIVATE_503_SECRET" not in str(caught.value)
    asyncio.run(scenario())


@pytest.mark.parametrize("as_snapshot", [True, False])
@pytest.mark.parametrize("tool_call", [
    {
        "toolCallId": "call-combined",
        "title": "Run and edit",
        "rawInput": {"command": "npm test", "arguments": [False, 0, 7]},
        "content": [{"type": "diff", "path": "second.md", "oldText": "a", "newText": "b"}],
    },
    {
        "toolCallId": "call-content-only",
        "title": "Edit second.md",
        "content": [{"type": "diff", "path": "second.md", "oldText": "a", "newText": "b"}, None, True],
    },
])
def test_tool_call_content_preserved_on_snapshot_and_live_open(as_snapshot, tool_call):
    item = {**ITEM, "params": {**ITEM["params"], "toolCall": tool_call}}
    cursor = {**SCOPE, "streamIncarnation": "inc"}
    raw = ({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [item]} if as_snapshot
           else {"t": "acp.request", **cursor, "seq": 1, **item})
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if as_snapshot else frame
    assert projected["params"]["toolCall"] == tool_call


def test_oversized_tool_call_content_rejected():
    bad_item = {
        **ITEM,
        "params": {
            **ITEM["params"],
            "toolCall": {"title": "a", "toolCallId": "x", "content": [{"type": "text", "text": "s" * 100000}]},
        },
    }
    with pytest.raises(ValueError):
        parse_snapshot({**SCOPE, "items": [bad_item]}, agent_id="a_test", session_id="s_test")


@pytest.mark.parametrize("as_snapshot", [True, False])
@pytest.mark.parametrize("tool_call", [
    {
        "toolCallId": "call-null-raw-with-content",
        "title": "Edit second.md",
        "rawInput": None,
        "content": [{"type": "diff", "path": "second.md", "oldText": "a", "newText": "b"}],
    },
    {
        "toolCallId": "call-cmd-empty-content",
        "title": "Run ls",
        "rawInput": {"command": "ls"},
        "content": [],
    },
    {
        "toolCallId": "call-empty-obj-null-content",
        "title": "Empty object and null content",
        "rawInput": {},
        "content": None,
    },
    {
        "toolCallId": "call-raw-only",
        "title": "Raw input only",
        "rawInput": {"command": "ls"},
    },
    {
        "toolCallId": "call-content-only",
        "title": "Content only",
        "content": [{"type": "diff", "path": "second.md", "oldText": "a", "newText": "b"}],
    },
])
def test_tool_call_preserves_explicit_empty_or_null_without_inventing_absent(as_snapshot, tool_call):
    from lens_nexus.models.hook_requests import HookSnapshot
    item = {**ITEM, "params": {**ITEM["params"], "toolCall": tool_call}}
    cursor = {**SCOPE, "streamIncarnation": "inc"}
    raw = ({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [item]} if as_snapshot
           else {"t": "acp.request", **cursor, "seq": 1, **item})
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if as_snapshot else frame
    assert projected["params"]["toolCall"] == tool_call
    assert ("rawInput" in projected["params"]["toolCall"]) == ("rawInput" in tool_call)
    assert ("content" in projected["params"]["toolCall"]) == ("content" in tool_call)
    if as_snapshot:
        # Also verify HTTP HookSnapshot round-trip preserves explicit None/[] without inventing absent keys.
        roundtripped = HookSnapshot.model_validate(
            parse_snapshot({**SCOPE, "items": [item]}, agent_id="a_test", session_id="s_test")
        ).model_dump(by_alias=True, exclude_none=True)
        assert roundtripped["items"][0]["params"]["toolCall"] == tool_call


CLAUDE_FORM_QUESTION_SCHEMA = {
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
}


@pytest.mark.parametrize("as_snapshot", [True, False])
def test_claude_form_question_preserves_full_requested_schema(as_snapshot):
    claude_item = {
        **SCOPE,
        "requestId": "claude_q1",
        "harness": "claude",
        "method": "elicitation/create",
        "createdAtMs": 100,
        "deadlineMs": 60000,
        "deadlineAtMs": 60100,
        "params": {
            "sessionId": "s_test",
            "toolCallId": "toolu_ask_1",
            "mode": "form",
            "message": "Architecture choices",
            "requestedSchema": CLAUDE_FORM_QUESTION_SCHEMA,
        },
    }
    cursor = {**SCOPE, "streamIncarnation": "inc-cl"}
    raw = (
        {"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [claude_item]}
        if as_snapshot
        else {"t": "acp.request", **cursor, "seq": 1, **claude_item}
    )
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if as_snapshot else frame
    assert projected["harness"] == "claude"
    assert projected["method"] == "elicitation/create"
    assert projected["params"] == {
        "mode": "form",
        "message": "Architecture choices",
        "requestedSchema": CLAUDE_FORM_QUESTION_SCHEMA,
    }


@pytest.mark.parametrize("action,content,resolved_by", [
    (
        "accept",
        {
            "question_0": "PostgreSQL",
            "question_1": ["Auth", "Logging"],
            "question_1_other": "Rate limiting",
            "question_2": "Ship today",
            "retries": 3,
            "confirm": True,
        },
        "lens",
    ),
    ("decline", None, "lens"),
    ("cancel", None, "cancelled"),
    ("cancel", None, "lens"),
])
def test_form_elicitation_reply_and_scrubbed_watch_state(action, content, resolved_by):
    from lens_nexus.transport.hook_requests import HookStream, send_hook_reply
    from lens_nexus_plugin.hook_watches import _Watch

    url = "http://127.0.0.1:1"
    auth = NexusAuth(bearer="fixture", gateway=url)
    reply_kwargs = {"content": content} if content is not None else {}
    reply = HookReply(
        watchId="w",
        gatewayUrl=url,
        **SCOPE,
        requestId="claude_q1",
        streamIncarnation="inc",
        offerSeq=0,
        method="elicitation/create",
        action=action,
        **reply_kwargs,
    )
    posted = []

    async def handler(request):
        posted.append(json.loads(request.content))
        state = "dismissed" if action in ("decline", "cancel") else "settled"
        return httpx.Response(200, json={
            "requestId": "claude_q1",
            "state": state,
            "resolvedBy": resolved_by,
            "settledAtMs": 555,
        })

    async def scenario():
        async with httpx.AsyncClient(base_url=url, transport=httpx.MockTransport(handler)) as client:
            evidence = await send_hook_reply(client, reply)
        assert evidence.first_winner is True
        assert evidence.receipt.resolved_by == resolved_by
        expected_body = {"runtimeId": "r_test", "method": "elicitation/create", "action": action, **reply_kwargs}
        assert posted == [expected_body]

        # Watch registry stores minimal routing state only — never requestedSchema, message, or answers.
        watch = _Watch(
            HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]), auth),
            lambda _e: None,
            {**LANE, "gatewayUrl": url, "watchId": "w"},
        )
        claude_item = {
            **SCOPE,
            "requestId": "claude_q1",
            "harness": "claude",
            "method": "elicitation/create",
            "createdAtMs": 100,
            "deadlineMs": 60000,
            "deadlineAtMs": 60100,
            "params": {"mode": "form", "message": "SECRET_QUESTION", "requestedSchema": CLAUDE_FORM_QUESTION_SCHEMA},
        }
        watch.publish({"kind": "frame", "frame": parse_frame(
            {"t": "acp.requests.snapshot", **SCOPE, "streamIncarnation": "inc", "seq": 0, "items": [claude_item]},
            LANE["agentId"], LANE["sessionId"],
        )})
        assert "SECRET_QUESTION" not in repr(watch.offers)
        assert "PostgreSQL" not in repr(watch.offers)
        watches = HookWatchRegistry()
        watches._watches["w"] = watch
        assert watches.require_offer(reply, url, auth) is None

    asyncio.run(scenario())


@pytest.mark.parametrize("error_code", ["request_detached", "persistence_failed"])
def test_form_elicitation_503_returns_delivery_unknown_without_corrupting_other_offers(error_code):
    from lens_nexus.transport.hook_requests import HookStream
    from lens_nexus_plugin.hook_watches import _Watch

    url = "http://127.0.0.1:1"
    auth = NexusAuth(bearer="fixture", gateway=url)
    reply = HookReply(
        watchId="w",
        gatewayUrl=url,
        **SCOPE,
        requestId="claude_q1",
        streamIncarnation="inc",
        offerSeq=0,
        method="elicitation/create",
        action="accept",
        content={"question_0": "PostgreSQL"},
    )

    async def handler(_request):
        return httpx.Response(503, json={"error": error_code, "message": "PRIVATE_ELICIT_ERR"})

    async def scenario():
        watches = HookWatchRegistry()
        backend = NexusBackend.__new__(NexusBackend)
        backend._host = SimpleNamespace(require_capability=Mock())
        backend._hook_watches = watches
        backend._captured_source = AsyncMock(return_value=(None, url, auth))
        backend._check_captured_source = AsyncMock()
        backend._require_portable_session_write_auth = Mock()
        backend._client = AsyncMock(
            side_effect=lambda: (httpx.AsyncClient(base_url=url, headers=auth.headers_for(url),
                                                   transport=httpx.MockTransport(handler)), url)
        )
        watch = _Watch(
            HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]), auth),
            lambda _e: None,
            {**LANE, "gatewayUrl": url, "watchId": "w"},
        )
        q1 = {
            **SCOPE, "requestId": "claude_q1", "harness": "claude", "method": "elicitation/create",
            "createdAtMs": 100, "deadlineMs": 60000, "deadlineAtMs": 60100,
            "params": {"mode": "form", "message": "Q1", "requestedSchema": CLAUDE_FORM_QUESTION_SCHEMA},
        }
        q2 = {**q1, "requestId": "claude_q2"}
        watch.publish({"kind": "frame", "frame": parse_frame(
            {"t": "acp.requests.snapshot", **SCOPE, "streamIncarnation": "inc", "seq": 0, "items": [q1, q2]},
            LANE["agentId"], LANE["sessionId"],
        )})
        watches._watches["w"] = watch
        res = await backend.hook_request_reply(reply, None)
        assert res.state == "delivery_unknown" and res.error == error_code
        assert "claude_q1" not in watch.offers
        assert "claude_q2" in watch.offers

    asyncio.run(scenario())


@pytest.mark.parametrize("as_snapshot", [True, False])
@pytest.mark.parametrize("mode,mode_fields", [
    ("form", {"requestedSchema": CLAUDE_FORM_QUESTION_SCHEMA}),
    ("url", {"url": "https://example.test/auth", "elicitationId": "e1"}),
])
@pytest.mark.parametrize("bad_inner_session", [
    {"sessionId": "s_foreign"},
    {"session_id": "s_foreign"},
    {"sessionId": ""},
    {"sessionId": None},
    {"sessionId": "s_test", "session_id": "s_foreign"},
])
def test_elicitation_rejects_explicit_conflicting_or_invalid_inner_session_id(
    as_snapshot, mode, mode_fields, bad_inner_session
):
    bad_item = {
        **SCOPE,
        "requestId": "claude_bad_sess",
        "harness": "claude",
        "method": "elicitation/create",
        "createdAtMs": 100,
        "deadlineMs": 60000,
        "deadlineAtMs": 60100,
        "params": {
            "mode": mode,
            "message": "Question",
            **mode_fields,
            **bad_inner_session,
        },
    }
    cursor = {**SCOPE, "streamIncarnation": "inc-cl"}
    raw = (
        {"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [bad_item]}
        if as_snapshot
        else {"t": "acp.request", **cursor, "seq": 1, **bad_item}
    )
    with pytest.raises(ValueError):
        parse_frame(raw, "a_test", "s_test")
    if as_snapshot:
        with pytest.raises(ValueError):
            parse_snapshot({**SCOPE, "items": [bad_item]}, agent_id="a_test", session_id="s_test")


def test_stale_before_dispatch_and_stale_after_dispatch_fenced_to_backend_offer():
    """Reviewer HOLD bd27650: same-ID resnapshot must reject stale A before dispatch and protect B from A's late 503."""
    from lens_nexus.transport.hook_requests import HookStream
    from lens_nexus_plugin.hook_watches import _Watch

    url = "http://127.0.0.1:1"
    auth = NexusAuth(bearer="fixture", gateway=url)

    def make_offer_item(msg: str):
        return {
            **SCOPE,
            "requestId": "r1",
            "harness": "claude",
            "method": "elicitation/create",
            "createdAtMs": 100,
            "deadlineMs": 60000,
            "deadlineAtMs": 60100,
            "params": {
                "mode": "form",
                "message": msg,
                "requestedSchema": {"type": "object", "properties": {"q": {"type": "string"}}},
            },
        }

    def publish_snap(watch, incarnation: str, msg: str):
        watch.publish({"kind": "frame", "frame": parse_frame(
            {
                "t": "acp.requests.snapshot",
                **SCOPE,
                "streamIncarnation": incarnation,
                "seq": 0,
                "items": [make_offer_item(msg)],
            },
            LANE["agentId"],
            LANE["sessionId"],
        )})

    async def scenario():
        posts = []
        a_started = asyncio.Event()
        release_a = asyncio.Event()

        async def handler(request):
            body = json.loads(request.content)
            posts.append(body)
            answer_text = (body.get("content") or {}).get("q")
            if answer_text == "from-A-inflight":
                a_started.set()
                await release_a.wait()
                return httpx.Response(503, json={"error": "request_detached", "settledAtMs": 700})
            return httpx.Response(200, json={
                "requestId": "r1",
                "state": "settled",
                "resolvedBy": "lens",
                "settledAtMs": 800,
            })

        watches = HookWatchRegistry()
        backend = NexusBackend.__new__(NexusBackend)
        backend._host = SimpleNamespace(require_capability=Mock())
        backend._hook_watches = watches
        backend._captured_source = AsyncMock(return_value=(None, url, auth))
        backend._check_captured_source = AsyncMock()
        backend._require_portable_session_write_auth = Mock()
        backend._client = AsyncMock(
            side_effect=lambda: (
                httpx.AsyncClient(
                    base_url=url,
                    headers=auth.headers_for(url),
                    transport=httpx.MockTransport(handler),
                ),
                url,
            )
        )
        watch = _Watch(
            HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]), auth),
            lambda _e: None,
            {**LANE, "gatewayUrl": url, "watchId": "w"},
        )
        watches._watches["w"] = watch

        # 1. Stale-before-dispatch: A ("inc-1", seq 0) replaced by resnapshot B ("inc-2", seq 0).
        publish_snap(watch, "inc-1", "Question A")
        publish_snap(watch, "inc-2", "Question B")

        stale_a = HookReply(
            watchId="w",
            gatewayUrl=url,
            **SCOPE,
            requestId="r1",
            streamIncarnation="inc-1",
            offerSeq=0,
            method="elicitation/create",
            action="accept",
            content={"q": "stale-A"},
        )
        with pytest.raises(ValueError):
            await backend.hook_request_reply(stale_a, None)
        assert posts == []

        fresh_b = HookReply(
            watchId="w",
            gatewayUrl=url,
            **SCOPE,
            requestId="r1",
            streamIncarnation="inc-2",
            offerSeq=0,
            method="elicitation/create",
            action="accept",
            content={"q": "fresh-B"},
        )
        res_b = await backend.hook_request_reply(fresh_b, None)
        assert res_b.state == "settled" and res_b.resolved_by == "lens"
        assert len(posts) == 1 and posts[-1]["content"] == {"q": "fresh-B"}

        # 2. Stale-after-dispatch: A ("inc-3", seq 0) is in flight -> resnapshot B ("inc-4", seq 0) arrives ->
        # A finishes with 503 delivery_unknown -> B must stay intact and answerable!
        publish_snap(watch, "inc-3", "Question A2")
        inflight_a = HookReply(
            watchId="w",
            gatewayUrl=url,
            **SCOPE,
            requestId="r1",
            streamIncarnation="inc-3",
            offerSeq=0,
            method="elicitation/create",
            action="accept",
            content={"q": "from-A-inflight"},
        )
        task_a = asyncio.create_task(backend.hook_request_reply(inflight_a, None))
        await asyncio.wait_for(a_started.wait(), timeout=2)

        # Resnapshot replaces offer r1 with B ("inc-4", seq 0) while A is in flight.
        publish_snap(watch, "inc-4", "Question B2")
        release_a.set()
        res_a = await task_a
        assert res_a.state == "delivery_unknown"

        # B must remain live in watch.offers and must NOT have A's delivery_unknown cached for it.
        assert "r1" in watch.offers
        assert "r1" not in watch.receipts
        fresh_b2 = HookReply(
            watchId="w",
            gatewayUrl=url,
            **SCOPE,
            requestId="r1",
            streamIncarnation="inc-4",
            offerSeq=0,
            method="elicitation/create",
            action="accept",
            content={"q": "fresh-B2"},
        )
        res_b2 = await backend.hook_request_reply(fresh_b2, None)
        assert res_b2.state == "settled" and res_b2.resolved_by == "lens"
        assert posts[-1]["content"] == {"q": "fresh-B2"}

    asyncio.run(scenario())


@pytest.mark.parametrize("deadlines", [{}, {"deadlineMs": None, "deadlineAtMs": None}])
@pytest.mark.parametrize("as_snapshot", [True, False])
def test_untimed_request_is_accepted_without_inventing_a_deadline(deadlines, as_snapshot):
    """No-timer fix: a request may come with no deadline; it waits until answered."""
    item = {k: v for k, v in ITEM.items() if k not in ("deadlineMs", "deadlineAtMs")} | deadlines
    cursor = {**SCOPE, "streamIncarnation": "inc"}
    raw = ({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [item]} if as_snapshot
           else {"t": "acp.request", **cursor, "seq": 1, **item})
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if as_snapshot else frame
    assert projected["requestId"] == "q1"
    assert projected.get("deadlineMs") is None and projected.get("deadlineAtMs") is None


@pytest.mark.parametrize("bad", [{"deadlineMs": "soon", "deadlineAtMs": 1}, {"deadlineMs": 1, "deadlineAtMs": -5}])
def test_malformed_deadline_still_rejected(bad):
    cursor = {**SCOPE, "streamIncarnation": "inc"}
    with pytest.raises(Exception):
        parse_frame({"t": "acp.request", **cursor, "seq": 1, **ITEM, **bad}, "a_test", "s_test")



@pytest.mark.parametrize("empty_answers", [True, False, None])
def test_native_settlement_accepts_reported_or_unreported_answers(empty_answers):
    evidence = {**NATIVE_EVIDENCE, "emptyAnswers": empty_answers}
    raw = {
        **SCOPE, "t": "acp.request.settled", "streamIncarnation": "inc", "seq": 1,
        **RECEIPT, "state": "dismissed", "resolvedBy": "native", "nativeEvidence": evidence,
    }
    assert parse_frame(raw, "a_test", "s_test") == raw


def test_native_settlement_reads_omitted_unknown_evidence_as_null():
    evidence = {"trackerContinuous": False, "elapsedMs": 50.5}
    raw = {
        **SCOPE, "t": "acp.request.settled", "streamIncarnation": "inc", "seq": 1,
        **RECEIPT, "state": "dismissed", "resolvedBy": "native", "nativeEvidence": evidence,
    }
    assert parse_frame(raw, "a_test", "s_test")["nativeEvidence"] == {
        **evidence, "keyInputAfterAsk": None, "emptyAnswers": None,
    }


def test_hook_request_reply_preserves_first_winner_and_ignores_smuggled_flag():
    """409 already_settled (e.g. competing Lens cancel), 503, and local cache hits emit firstWinner=False."""
    from lens_nexus.transport.hook_requests import HookStream
    from lens_nexus_plugin.hook_watches import _Watch

    url = "http://127.0.0.1:49999"
    auth = NexusAuth(bearer="fixture", gateway=url)
    responses = [
        # 1. HTTP 409 winning Lens cancellation (no selectedOptionId) with smuggled firstWinner=True
        httpx.Response(409, json={
            "requestId": "q1",
            "state": "settled",
            "resolvedBy": "lens",
            "settledAtMs": 50,
            "error": "already_settled",
            "firstWinner": True,
        }),
        # 2. HTTP 503 delivery_unknown -> first_winner=False
        httpx.Response(503, json={"error": "request_detached", "settledAtMs": 60}),
        # 3. HTTP 200 winning Lens reply -> first_winner=True
        httpx.Response(200, json={
            "requestId": "q2",
            "state": "settled",
            "resolvedBy": "lens",
            "selectedOptionId": "o1",
            "settledAtMs": 70,
        }),
    ]

    async def handler(_request: httpx.Request) -> httpx.Response:
        return responses.pop(0)

    async def scenario():
        watches = HookWatchRegistry()
        backend = NexusBackend.__new__(NexusBackend)
        backend._host = SimpleNamespace(require_capability=Mock())
        backend._hook_watches = watches
        backend._captured_source = AsyncMock(return_value=(None, url, auth))
        backend._check_captured_source = AsyncMock()
        backend._require_portable_session_write_auth = Mock()
        backend._client = AsyncMock(
            side_effect=lambda: (httpx.AsyncClient(base_url=url, headers=auth.headers_for(url),
                                                   transport=httpx.MockTransport(handler)), url)
        )
        watch = _Watch(
            HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]), auth),
            lambda _e: None,
            {**LANE, "gatewayUrl": url, "watchId": "w"},
        )
        item2 = {**ITEM, "requestId": "q2"}
        watch.publish({"kind": "frame", "frame": parse_frame(
            {"t": "acp.requests.snapshot", **SCOPE, "streamIncarnation": "inc", "seq": 0, "items": [ITEM, item2]},
            LANE["agentId"], LANE["sessionId"],
        )})
        watches._watches["w"] = watch

        reply_q1 = HookReply(
            watchId="w", gatewayUrl=url, **SCOPE, requestId="q1",
            streamIncarnation="inc", offerSeq=0, method=METHOD,
            outcome={"outcome": "selected", "optionId": "o1"},
        )
        res_409 = await backend.hook_request_reply(reply_q1, None)
        assert res_409.state == "settled" and res_409.resolved_by == "lens" and res_409.selected_option_id is None
        assert res_409.first_winner is False
        assert res_409.model_dump(by_alias=True, exclude_none=True)["firstWinner"] is False

        res_503 = await backend.hook_request_reply(reply_q1, None)
        assert res_503.state == "delivery_unknown" and res_503.first_winner is False

        # Local cached settled receipt returns first_winner=False without making another HTTP call
        res_cached = await backend.hook_request_reply(reply_q1, None)
        assert res_cached.state == "delivery_unknown" and res_cached.first_winner is False

        reply_q2 = HookReply(
            watchId="w", gatewayUrl=url, **SCOPE, requestId="q2",
            streamIncarnation="inc", offerSeq=0, method=METHOD,
            outcome={"outcome": "selected", "optionId": "o1"},
        )
        res_200 = await backend.hook_request_reply(reply_q2, None)
        assert res_200.state == "settled" and res_200.resolved_by == "lens" and res_200.first_winner is True
        assert res_200.model_dump(by_alias=True, exclude_none=True)["firstWinner"] is True
        assert responses == []

    asyncio.run(scenario())


@pytest.mark.parametrize("status,body", [
    (503, {"error": {"code": "unavailable"}}), (200, {"ok": True, "items": None}), (200, {"ok": True}), (200, []),
    (200, {"ok": True, "items": [], "available": False}), (200, {"ok": True, "items": [], "unavailable": True}),
    (200, {"ok": True, "items": [], "error": "unavailable"}),
])
def test_an_unavailable_permission_service_is_never_an_empty_list(status, body):
    async def scenario():
        client = httpx.AsyncClient(base_url="http://localhost:1",
                                   transport=httpx.MockTransport(lambda request: httpx.Response(status, json=body)))
        async with client:
            with pytest.raises(NexusProtocolError):
                await read_permissions(client)

    asyncio.run(scenario())


@pytest.mark.loopback
def test_requests_that_the_gateway_cannot_read_count_as_a_lost_connection_until_its_next_snapshot():
    async def scenario():
        opened, events = [], asyncio.Queue()

        async def socket(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            opened.append(ws)
            cursor = {**SCOPE, "streamIncarnation": str(len(opened)), "seq": 0}
            await ws.send_json({"t": "session.bound", **LANE})
            if len(opened) != 2:
                await ws.send_json({"t": "acp.requests.snapshot", **cursor, "items": [ITEM]})
            if len(opened) < 3:
                await ws.send_json({"t": "acp.requests.unavailable", **SCOPE, "status": 503,
                                    "error": {"code": "hook_decisions_unavailable", "message": "PRIVATE_BODY"}})
            async for _ in ws:
                pass
            return ws

        app = web.Application()
        app.router.add_get("/api/agui/ws", socket)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        url = f"http://127.0.0.1:{runner.addresses[0][1]}"
        stream = HookStream(SessionTarget(url, LANE["agentId"], LANE["sessionId"]),
                            NexusAuth(bearer="fixture", gateway=url))
        running = asyncio.create_task(stream.run(events.put_nowait))
        try:
            seen = [await asyncio.wait_for(events.get(), 5) for _ in range(4)]
        finally:
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)
            await runner.cleanup()
        assert [event["kind"] for event in seen] == ["frame", "disconnected", "disconnected", "frame"]
        assert seen[-1]["frame"]["items"] == [ITEM]
        assert "PRIVATE_BODY" not in str(seen)

    asyncio.run(scenario())
