"""Focused Slices 2 + 3 backend & lens_nexus client tests."""
from __future__ import annotations

import asyncio
import base64
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import aiohttp
import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus import Nexus, NexusAuth
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend, TERMINAL_EVENT
from lens_nexus_plugin.bridge_models import (
    NexusAgentLaunchArgs,
    NexusAgentLifecycleArgs,
    NexusAgentLifecycleStatusArgs,
    NexusAgentLifecycleSubmitArgs,
    NexusCompactArgs,
    NexusSteerArgs,
    NexusTerminalAttachArgs,
    NexusTerminalDetachArgs,
    NexusTerminalInputArgs,
    NexusTerminalResizeArgs,
    NexusTerminalStartArgs,
)

GATEWAY = "http://localhost:19999"
REAL_CLIENT = httpx.AsyncClient


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _make_backend(monkeypatch, handler=None):
    values = {
        "bearer": "tok_owner",
        "bearerGatewayUrl": GATEWAY,
        "gatewayUrl": GATEWAY,
    }
    storage = SimpleNamespace(
        get=lambda key, default=None: values.get(key, default),
        set=lambda key, val: values.__setitem__(key, val),
    )
    backend = NexusBackend(SimpleNamespace(storage=storage))

    async def resolve():
        return GATEWAY, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    if handler is not None:
        monkeypatch.setattr(
            httpx,
            "AsyncClient",
            lambda **kwargs: REAL_CLIENT(
                **{**kwargs, "transport": httpx.MockTransport(handler)}
            ),
        )
    return backend


class _AppHandle:
    def __init__(self):
        self.events: list[tuple[str, dict]] = []

    def emit(self, event: str, payload: dict) -> None:
        self.events.append((event, payload))


def test_portable_client_switch_mode_and_remote_lifecycle_wire_contracts():
    seen: list[tuple[str, str, list[tuple[str, str]], dict | None, dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append(
            (
                request.method,
                request.url.path,
                list(request.url.params.multi_items()),
                body,
                dict(request.headers),
            )
        )
        if request.method == "POST" and request.url.path == "/api/v1/sessions/s_rem/switch-mode":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "sessionId": "s_rem",
                    "agentId": "a_rem",
                    "mode": "headless",
                    "transportMode": "acp",
                    "runtimeId": "rt_2",
                },
            )
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_rem/lifecycle":
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_rem_1",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": 10,
                },
            )
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_rem/lifecycle/cmd_rem_1":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_rem_1",
                    "agentId": "a_rem",
                    "sessionId": "s_rem",
                    "action": "restart",
                    "phase": "resumed",
                    "revision": 2,
                },
            )
        if request.method == "DELETE" and request.url.path == "/api/v1/agents/a_rem":
            return httpx.Response(200, json={"status": "deleted"})
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    async def exercise():
        client = Nexus(
            gateway=GATEWAY,
            auth=NexusAuth(bearer="tok_owner", gateway=GATEWAY),
            client_transport=httpx.MockTransport(handler),
        )
        bound = client.sessions.bind(agent_id="a_rem", session_id="s_rem", name="courier@laptop", node="laptop")
        switched = await bound.switch_mode("headless")
        assert switched.ok is True
        assert switched.mode == "headless"
        assert switched.transport_mode == "acp"
        assert switched.runtime_id == "rt_2"

        receipt = await client.agents.submit_lifecycle(
            "a_rem",
            "s_rem",
            "restart",
            idempotency_key="key-rem-1",
            node="Laptop",
        )
        assert receipt.command_id == "cmd_rem_1"

        status = await client.agents.lifecycle_status(
            "a_rem",
            "cmd_rem_1",
            "s_rem",
            expected_action="restart",
            node="Laptop",
        )
        assert status.phase == "resumed"

        await client.agents.delete("a_rem", node="Laptop")

    _run(exercise())

    assert seen[0][0:4] == (
        "POST",
        "/api/v1/sessions/s_rem/switch-mode",
        [],
        {"mode": "headless", "agentId": "a_rem", "node": "laptop"},
    )
    assert seen[1][0:4] == (
        "POST",
        "/api/v1/agents/a_rem/lifecycle",
        [],
        {"sessionId": "s_rem", "action": "restart", "node": "laptop"},
    )
    assert seen[1][4].get("idempotency-key") == "key-rem-1"
    assert seen[2][0:3] == (
        "GET",
        "/api/v1/agents/a_rem/lifecycle/cmd_rem_1",
        [("sessionId", "s_rem"), ("node", "laptop")],
    )
    assert seen[3][0:3] == (
        "DELETE",
        "/api/v1/agents/a_rem",
        [("delete", "1"), ("node", "laptop")],
    )


def test_backend_switch_mode_and_error_mapping(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSwitchSessionModeArgs

    seen_bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen_bodies.append(body)
        if body["mode"] == "headless":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "sessionId": "s_rem",
                    "agentId": "a_rem",
                    "mode": "headless",
                    "transportMode": "acp",
                    "runtimeId": "rt_acp",
                },
            )
        return httpx.Response(409, json={"error": {"code": "busy", "message": "turn active"}})

    backend = _make_backend(monkeypatch, handler)
    res = _run(
        backend.switch_mode(
            NexusSwitchSessionModeArgs(
                name="courier@laptop",
                agentId="a_rem",
                sessionId="s_rem",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
                mode="headless",
            ),
            _AppHandle(),
        )
    )
    assert res.model_dump(by_alias=True) == {
        "ok": True,
        "sessionId": "s_rem",
        "agentId": "a_rem",
        "mode": "headless",
        "transportMode": "acp",
        "runtimeId": "rt_acp",
    }
    assert seen_bodies == [{"mode": "headless", "agentId": "a_rem", "node": "laptop"}]

    with pytest.raises(PluginCommandError) as exc_info:
        _run(
            backend.switch_mode(
                NexusSwitchSessionModeArgs(
                    name="courier@laptop",
                    agentId="a_rem",
                    sessionId="s_rem",
                    expectedGatewayUrl=GATEWAY,
                    node="laptop",
                    mode="headed",
                ),
                _AppHandle(),
            )
        )
    assert exc_info.value.kind == "busy"


def test_backend_remote_node_forwarding_for_lifecycle_spawn_steer_and_compact(monkeypatch):
    seen: list[tuple[str, str, list[tuple[str, str]], dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append((request.method, request.url.path, list(request.url.params.multi_items()), body))
        path = request.url.path
        if path == "/api/v1/whoami":
            return httpx.Response(
                200,
                json={
                    "name": "Overseer",
                    "project": "egregore",
                    "sessionId": "local-operator",
                    "kind": "human",
                    "locality": "local",
                    "tier": "admin",
                    "scopes": ["agent:lifecycle"],
                },
            )
        if path == "/api/v1/agents/a_rem/lifecycle" and request.method == "POST":
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_1",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": 1,
                },
            )
        if path == "/api/v1/agents/a_rem/lifecycle/cmd_1" and request.method == "GET":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_1",
                    "agentId": "a_rem",
                    "sessionId": "s_rem",
                    "action": "stop",
                    "phase": "stopped",
                    "revision": 2,
                },
            )
        if path == "/api/v1/agents" and request.method == "POST":
            return httpx.Response(200, json={"name": "courier@laptop", "sessionId": "s_new"})
        if path == "/api/v1/agents/a_rem" and request.method == "DELETE":
            return httpx.Response(200, json={"status": "deleted"})
        if path == "/api/conversation/compact" and request.method == "POST":
            return httpx.Response(
                201,
                headers={
                    "x-nexus-agent-id": "a_rem",
                    "x-nexus-session-id": "s_rem",
                    "x-nexus-runtime-id": "rt_rem",
                },
                json={"ok": True, "result": {"started": True, "sessionId": "s_rem"}},
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    backend = _make_backend(monkeypatch, handler)

    receipt = _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_rem",
                sessionId="s_rem",
                action="stop",
                idempotencyKey="k1",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
            ),
            _AppHandle(),
        )
    )
    assert receipt.command_id == "cmd_1"

    status = _run(
        backend.agent_lifecycle_status(
            NexusAgentLifecycleStatusArgs(
                agentId="a_rem",
                commandId="cmd_1",
                sessionId="s_rem",
                action="stop",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
            ),
            _AppHandle(),
        )
    )
    assert status.phase == "stopped"

    launched = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(kind="claude", name="courier", headless=True, node="Laptop"),
            _AppHandle(),
        )
    )
    assert launched.session_id == "s_new"

    deleted = _run(
        backend.delete_agent(
            NexusAgentLifecycleArgs(
                name="a_rem",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
            ),
            _AppHandle(),
        )
    )
    assert deleted.ok is True

    post_lifecycle = [x for x in seen if x[1] == "/api/v1/agents/a_rem/lifecycle"]
    assert post_lifecycle[0][3] == {"sessionId": "s_rem", "action": "stop", "node": "laptop"}
    get_lifecycle = [x for x in seen if x[1] == "/api/v1/agents/a_rem/lifecycle/cmd_1"]
    assert get_lifecycle[0][2] == [("sessionId", "s_rem"), ("node", "laptop")]
    post_launch = [x for x in seen if x[1] == "/api/v1/agents" and x[0] == "POST"]
    assert post_launch[0][3].get("node") == "laptop"
    del_agent = [x for x in seen if x[1] == "/api/v1/agents/a_rem" and x[0] == "DELETE"]
    assert ("node", "laptop") in del_agent[0][2]

    # Steer + compact forward expected_node to _session_reader
    reader_calls: list[dict] = []

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
            self._cid = client_message_id

        def steer_result(self, client_message_id):
            return {
                "t": "steer.ack",
                "sessionId": "s_rem",
                "clientMessageId": client_message_id,
                "accepted": True,
                "delivery": "native",
                "turnId": "t1",
            }

        def send_command(self, command, *, args=None, client_command_id):
            self._cmd_id = client_command_id

        def command_result(self, client_command_id):
            return {"t": "command.done", "ok": True, "clientCommandId": client_command_id}

    async def fake_session_reader(name, session_id=None, agent_id=None, **kwargs):
        reader_calls.append({"name": name, "session_id": session_id, "agent_id": agent_id, **kwargs})
        return _Reader()

    monkeypatch.setattr(backend, "_session_reader", fake_session_reader)
    steer_res = _run(
        backend.steer(
            NexusSteerArgs(
                name="courier@laptop",
                agentId="a_rem",
                sessionId="s_rem",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
                message="steer me",
                clientMessageId="steer_rem_1",
            ),
            _AppHandle(),
        )
    )
    assert steer_res.accepted is True
    compact_res = _run(
        backend.compact(
            NexusCompactArgs(
                name="courier@laptop",
                agentId="a_rem",
                sessionId="s_rem",
                expectedGatewayUrl=GATEWAY,
                node="Laptop",
            ),
            _AppHandle(),
        )
    )
    assert compact_res.ok is True
    assert reader_calls == [
        {
            "name": "courier@laptop",
            "session_id": "s_rem",
            "agent_id": "a_rem",
            "expected_gateway_url": GATEWAY,
            "expected_node": "laptop",
        }
    ]
    post_compact = [x for x in seen if x[1] == "/api/conversation/compact" and x[0] == "POST"]
    assert len(post_compact) == 1
    assert post_compact[0][3] == {
        "agentId": "a_rem",
        "expectedSessionId": "s_rem",
        "node": "laptop",
        "name": "courier@laptop",
    }


def test_backend_remote_terminal_attach_ws_bridge_and_clean_close(monkeypatch):
    backend = _make_backend(monkeypatch)

    # Reject legacy name-only remote attach at validation time
    with pytest.raises(ValueError):
        NexusTerminalAttachArgs(name="courier@laptop", node="laptop")

    # Local UDS helpers must NOT be called for remote terminal_attach
    def forbid_local(*_args, **_kwargs):
        raise AssertionError("remote terminal_attach must not use local UDS lookup")

    monkeypatch.setattr(backend_module, "read_terminal_endpoint_manifest", forbid_local)
    monkeypatch.setattr(backend, "_local_terminal_member", forbid_local)

    ws_connect_calls: list[dict] = []
    sent_frames: list[dict] = []

    class _FakeWsMsg:
        def __init__(self, msg_type, data=None):
            self.type = msg_type
            self.data = data

    class _FakeWs:
        def __init__(self):
            self.closed = False
            self._incoming = asyncio.Queue()
            self._incoming.put_nowait(
                _FakeWsMsg(
                    aiohttp.WSMsgType.TEXT,
                    json.dumps({"t": "hello", "sessionId": "s_rem", "cols": 100, "rows": 30}),
                )
            )
            self._incoming.put_nowait(
                _FakeWsMsg(
                    aiohttp.WSMsgType.TEXT,
                    json.dumps(
                        {
                            "t": "output",
                            "seq": 1,
                            "chunk": base64.b64encode(b"hello remote\r\n").decode("ascii"),
                        }
                    ),
                )
            )
            self._incoming.put_nowait(
                _FakeWsMsg(
                    aiohttp.WSMsgType.TEXT,
                    json.dumps({"t": "resize", "seq": 2, "cols": 120, "rows": 40}),
                )
            )

        async def send_json(self, payload: dict) -> None:
            sent_frames.append(payload)

        async def receive(self):
            return await self._incoming.get()

        async def close(self) -> None:
            self.closed = True
            await self._incoming.put(_FakeWsMsg(aiohttp.WSMsgType.CLOSED))

    fake_ws = _FakeWs()

    class _FakeHttpSession:
        def __init__(self):
            self.closed = False

        async def ws_connect(self, url: str, **kwargs):
            ws_connect_calls.append({"url": url, **kwargs})
            return fake_ws

        async def close(self) -> None:
            self.closed = True

    fake_session = _FakeHttpSession()
    monkeypatch.setattr(aiohttp, "ClientSession", lambda **_kwargs: fake_session)

    app = _AppHandle()

    async def exercise():
        attached = await backend.terminal_attach(
            NexusTerminalAttachArgs(
                expectedGatewayUrl=GATEWAY,
                agentId="a_rem",
                sessionId="s_rem",
                node="Laptop",
            ),
            app,
        )
        await backend.terminal_start(
            NexusTerminalStartArgs(attachId=attached.attach_id), app
        )
        # Allow reader loop to drain initial queued frames
        for _ in range(10):
            if any(ev[1].get("kind") == "resize" and ev[1].get("cols") == 120 for ev in app.events):
                break
            await asyncio.sleep(0.01)

        await backend.terminal_input(
            NexusTerminalInputArgs(
                attachId=attached.attach_id,
                data=base64.b64encode(b"ls\n").decode("ascii"),
            ),
            app,
        )
        await backend.terminal_resize(
            NexusTerminalResizeArgs(attachId=attached.attach_id, cols=132, rows=44),
            app,
        )
        await backend.terminal_detach(
            NexusTerminalDetachArgs(attachId=attached.attach_id),
            app,
        )

    _run(exercise())

    assert len(ws_connect_calls) == 1
    parsed = urlsplit(ws_connect_calls[0]["url"])
    assert parsed.scheme == "ws"
    assert parsed.path == "/api/v1/agent-sessions/s_rem/terminal"
    assert parse_qs(parsed.query) == {"node": ["laptop"], "agentId": ["a_rem"]}
    assert ws_connect_calls[0]["headers"]["Authorization"] == "Bearer tok_owner"

    terminal_events = [payload for name, payload in app.events if name == TERMINAL_EVENT]
    assert any(ev["kind"] == "resize" and ev["cols"] == 100 and ev["rows"] == 30 for ev in terminal_events)
    assert any(
        ev["kind"] == "output" and base64.b64decode(ev["chunk"]) == b"hello remote\r\n"
        for ev in terminal_events
    )
    assert any(ev["kind"] == "resize" and ev["cols"] == 120 and ev["rows"] == 40 for ev in terminal_events)
    assert any(ev["kind"] == "exit" for ev in terminal_events)

    assert sent_frames == [
        {"t": "input", "chunk": base64.b64encode(b"ls\n").decode("ascii")},
        {"t": "resize", "cols": 132, "rows": 44},
        {"t": "detach"},
    ]
    assert fake_ws.closed is True
    assert fake_session.closed is True


def test_remote_terminal_start_waits_for_first_nonempty_screen(monkeypatch):
    backend = _make_backend(monkeypatch)
    app = _AppHandle()

    async def exercise():
        frames = asyncio.Queue()
        awaiting_screen = asyncio.Event()

        def push_frame(**frame):
            frames.put_nowait(
                SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(frame))
            )

        class FakeSocket:
            closed = False

            async def receive(self):
                if frames.empty():
                    awaiting_screen.set()
                return await frames.get()

            async def send_json(self, payload):
                assert payload == {"t": "detach"}

            async def close(self):
                self.closed = True

        socket = FakeSocket()

        class FakeSession:
            async def ws_connect(self, _url, **_kwargs):
                return socket

            async def close(self):
                pass

        monkeypatch.setattr(aiohttp, "ClientSession", lambda **_kwargs: FakeSession())
        push_frame(t="hello", sessionId="s_rem")
        push_frame(t="resize", seq=1, cols=100, rows=30)
        push_frame(t="output", seq=2, chunk="")

        attached = await backend.terminal_attach(
            NexusTerminalAttachArgs(
                expectedGatewayUrl=GATEWAY, agentId="a_rem", sessionId="s_rem", node="laptop"
            ),
            app,
        )
        assert not app.events
        started = asyncio.create_task(
            backend.terminal_start(NexusTerminalStartArgs(attachId=attached.attach_id), app)
        )
        try:
            await asyncio.wait_for(awaiting_screen.wait(), timeout=1)
            done, _ = await asyncio.wait({started}, timeout=0.05)
            assert not done, "Hello, size, and an empty output frame do not prove screen readiness"

            screen = base64.b64encode(b"current screen\r\n").decode("ascii")
            push_frame(t="output", seq=3, chunk=screen)
            assert (await asyncio.wait_for(started, timeout=1)).ok is True
            assert [
                payload["chunk"]
                for event, payload in app.events
                if event == TERMINAL_EVENT
                and payload["attachId"] == attached.attach_id
                and payload["kind"] == "output"
            ] == [screen]
        finally:
            await backend.terminal_detach(NexusTerminalDetachArgs(attachId=attached.attach_id), app)
            await asyncio.gather(started, return_exceptions=True)

    _run(exercise())


@pytest.mark.parametrize(
    "case", ["early-exit", "exit-code", "retirement", "exit-notifier-failure"]
)
def test_remote_terminal_gateway_exit_lifecycle(monkeypatch, case):
    backend = _make_backend(monkeypatch)

    async def exercise():
        frames = asyncio.Queue()
        exited = asyncio.Event()

        def push_frame(**frame):
            frames.put_nowait(
                SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(frame))
            )

        class AppHandle(_AppHandle):
            def emit(self, event, payload):
                if event == TERMINAL_EVENT and payload.get("kind") == "exit":
                    exited.set()
                    if case == "exit-notifier-failure":
                        raise RuntimeError("terminal event transport unavailable")
                super().emit(event, payload)

        class FakeSocket:
            closed = False

            async def receive(self):
                return await frames.get()

            async def send_json(self, payload):
                assert payload == {"t": "detach"}

            async def close(self):
                if not self.closed:
                    self.closed = True
                    if case == "early-exit":
                        # Like aiohttp, close marks the socket closed before waiting
                        # for the peer's acknowledgement.
                        await asyncio.sleep(0.05)

        class FakeSession:
            closed = False

            async def ws_connect(self, _url, **_kwargs):
                return socket

            async def close(self):
                self.closed = True

        app = AppHandle()
        socket = FakeSocket()
        session = FakeSession()
        monkeypatch.setattr(aiohttp, "ClientSession", lambda **_kwargs: session)
        attached = await backend.terminal_attach(
            NexusTerminalAttachArgs(
                expectedGatewayUrl=GATEWAY, agentId="a_rem", sessionId="s_rem", node="laptop"
            ),
            app,
        )
        start = NexusTerminalStartArgs(attachId=attached.attach_id)
        try:
            if case == "early-exit":
                push_frame(t="exit", code=1, message="remote shell exited")
                with pytest.raises(PluginCommandError, match="remote shell exited"):
                    await backend.terminal_start(start, app)
                assert any(
                    event == TERMINAL_EVENT
                    and payload.get("kind") == "exit"
                    and payload.get("attachId") == attached.attach_id
                    for event, payload in app.events
                ), "start failure must not swallow the matching exit event"
                return

            push_frame(t="output", chunk=base64.b64encode(b"screen").decode("ascii"))
            assert (await backend.terminal_start(start, app)).ok is True
            reader = backend._terminals[attached.attach_id]._task
            push_frame(t="exit", code=1, message="remote shell exited")
            await asyncio.wait_for(exited.wait(), timeout=1)

            if case == "exit-code":
                assert [
                    payload.get("exitCode")
                    for event, payload in app.events
                    if event == TERMINAL_EVENT
                    and payload.get("kind") == "exit"
                    and payload.get("attachId") == attached.attach_id
                ] == [1]
            elif case == "retirement":
                assert attached.attach_id not in backend._terminals
            else:
                assert reader is not None
                # Observe reader completion, regardless of whether it reports the
                # failed notification, before any explicit detach can hide a leak.
                await asyncio.wait_for(
                    asyncio.gather(reader, return_exceptions=True), timeout=1
                )
                assert (socket.closed, session.closed) == (True, True)
                assert attached.attach_id not in backend._terminals
        finally:
            await backend.terminal_detach(NexusTerminalDetachArgs(attachId=attached.attach_id), app)

    _run(exercise())


def test_backend_remote_terminal_ws_error_exit_and_403_refusal(monkeypatch):
    backend = _make_backend(monkeypatch)

    class _ForbiddenSession:
        def __init__(self):
            self.closed = False

        async def ws_connect(self, url: str, **kwargs):
            raise aiohttp.WSServerHandshakeError(
                request_info=SimpleNamespace(real_url=url),
                history=(),
                status=403,
                message="Forbidden: talk link cannot attach terminal",
                headers={},
            )

        async def close(self) -> None:
            self.closed = True

    forbidden_session = _ForbiddenSession()
    monkeypatch.setattr(aiohttp, "ClientSession", lambda **_kwargs: forbidden_session)
    app = _AppHandle()
    with pytest.raises(PluginCommandError) as exc_info:
        _run(
            backend.terminal_attach(
                NexusTerminalAttachArgs(
                    expectedGatewayUrl=GATEWAY,
                    agentId="a_outpost",
                    sessionId="s_outpost",
                    node="outpost",
                ),
                app,
            )
        )
    assert exc_info.value.kind == "forbidden"
    assert forbidden_session.closed is True

    # S->C error + exit frames propagate cleanly and retire attach without leaking session
    class _FakeWsMsg:
        def __init__(self, msg_type, data=None):
            self.type = msg_type
            self.data = data

    class _ErrorWs:
        def __init__(self):
            self.closed = False
            self._frames = iter(
                [
                    _FakeWsMsg(
                        aiohttp.WSMsgType.TEXT,
                        json.dumps({"t": "error", "message": "pty gone", "code": "not_found"}),
                    ),
                    _FakeWsMsg(
                        aiohttp.WSMsgType.TEXT,
                        json.dumps({"t": "exit", "seq": 2, "code": 1, "message": "exited"}),
                    ),
                ]
            )

        async def send_json(self, _payload: dict) -> None:
            pass

        async def receive(self):
            try:
                return next(self._frames)
            except StopIteration:
                return _FakeWsMsg(aiohttp.WSMsgType.CLOSED)

        async def close(self) -> None:
            self.closed = True

    err_ws = _ErrorWs()

    class _ErrorSession:
        def __init__(self):
            self.closed = False

        async def ws_connect(self, url: str, **kwargs):
            return err_ws

        async def close(self) -> None:
            self.closed = True

    err_session = _ErrorSession()
    monkeypatch.setattr(aiohttp, "ClientSession", lambda **_kwargs: err_session)
    app2 = _AppHandle()

    async def exercise_error():
        attached = await backend.terminal_attach(
            NexusTerminalAttachArgs(
                expectedGatewayUrl=GATEWAY,
                agentId="a_rem",
                sessionId="s_rem",
                node="laptop",
            ),
            app2,
        )
        with pytest.raises(PluginCommandError, match="pty gone"):
            await backend.terminal_start(
                NexusTerminalStartArgs(attachId=attached.attach_id), app2
            )

    _run(exercise_error())
    events = [payload for name, payload in app2.events if name == TERMINAL_EVENT]
    assert any(ev["kind"] == "error" and "pty gone" in ev["message"] for ev in events)
    assert any(ev["kind"] == "exit" for ev in events)
    assert err_ws.closed is True
    assert err_session.closed is True
