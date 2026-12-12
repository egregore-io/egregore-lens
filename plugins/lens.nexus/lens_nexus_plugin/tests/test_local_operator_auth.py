"""Control credentials exercise the real backend, never a live Gateway."""
import asyncio
from collections import deque
import json
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module, recording_auth
from lens_nexus_plugin import local_operator_auth
from lens_nexus_plugin.bridge_models import NexusAgentLaunchArgs, NexusCommandArgs, NexusEmptyArgs, NexusPostArgs


GATEWAY = "http://localhost:19999"
SCOPES = ["message:read", "message:send", "agent:read", "agent:configure",
          "agent:lifecycle", "agent:launch", "thread:read", "thread:write", "search:read"]
LOGIN = {"name": "Test Operator", "project": "test-project", "mode": "local-operator"}
WHOAMI = {"name": "Test Operator", "project": "test-project", "sessionId": "local-operator",
          "kind": "human", "locality": "local", "tier": "admin"}
REAL_CLIENT = httpx.AsyncClient


def token(now=None, **changes):
    import time
    now = int(time.time() * 1000) if now is None else now
    return {"tokenId": "control-id", "familyId": "control-family", "accessToken": "control-access",
            "refreshToken": "control-refresh", "expiresAt": now + 900_000,
            "refreshExpiresAt": now + 3_600_000, "scopes": SCOPES, **changes}


@pytest.fixture
def setup(monkeypatch, tmp_path):
    from lens_nexus_plugin import daemon_ipc
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())
    async def _default_ipc_token(*, force_refresh: bool = False, **_kwargs):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _default_ipc_token)
    values, requests = {}, []
    selected = [GATEWAY, "storage"]
    backend = backend_module.NexusBackend(SimpleNamespace(
        storage=SimpleNamespace(
            get=lambda key, *_args: values.get(key),
            set=lambda key, val: values.__setitem__(key, val) if val is not None else values.pop(key, None),
        )))
    async def resolve():
        return tuple(selected)
    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    def handler(request):
        requests.append(request)
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-operator-token") == "nx_op_test"
            assert json.loads(request.content) == {"scopes": SCOPES, "ttlMs": 900_000, "refreshTtlMs": 3_600_000}
            return httpx.Response(201, json=token())
        return httpx.Response(200, json={"ok": True})
    def install(override=handler):
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: REAL_CLIENT(
            **{**kwargs, "transport": httpx.MockTransport(override)}))
    install()
    return SimpleNamespace(backend=backend, values=values, requests=requests, selected=selected,
                           handler=handler, install=install)


def test_fresh_local_status_and_actual_post_use_separate_control_token(setup):
    async def exercise():
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert status.connected and status.write_authenticated
        assert status.local_operator_name == LOGIN["name"]
        assert status.local_operator_project == LOGIN["project"]
        await setup.backend.post(NexusPostArgs(thread="test-thread", message="hello"), None)
        assert setup.backend._scoped_bearer(GATEWAY) == "control-access"
        assert setup.backend._recording_auth._cache == {}
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1
    mutation = next(r for r in setup.requests if r.url.path == "/api/v1/messages")
    assert mutation.headers["authorization"] == "Bearer control-access"
    assert not setup.values


@pytest.mark.parametrize("reply, expected", [(200, "accepted"), (403, "refused"), (503, "unknown")])
def test_channel_post_captures_exact_source_and_classifies_receipt(setup, reply, expected):
    def handler(request):
        if request.url.path == "/api/v1/messages":
            setup.requests.append(request)
            assert json.loads(request.content) == {
                "to": {"verb": "post", "thread": "test-thread"}, "body": "hello",
                "expectedThreadId": "thread-fixture", "clientMessageId": "client-fixture",
                "idempotencyKey": "lens-post:client-fixture",
            }
            return httpx.Response(reply, json={"messageId": "m_canonical"} if reply == 200 else {"error": "fixture"})
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        backend = setup.backend
        await backend._nexus()
        args = NexusPostArgs(thread="test-thread", message="hello", clientMessageId="client-fixture",
                             expectedThreadId="thread-fixture", expectedGatewayUrl=GATEWAY,
                             expectedSourceGeneration=backend._session_source_generation)
        result = await backend.post(args, None)
        assert result.status == expected
        assert result.message_id == ("m_canonical" if reply == 200 else None)
        assert (await backend.post(args.model_copy(update={"expected_source_generation": "stale"}), None)).status == "refused"
        assert [r.url.path for r in setup.requests].count("/api/v1/messages") == 1

    asyncio.run(exercise())


def test_agent_launch_uses_minted_and_rotated_control_bearers(setup):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]

    def handler(request):
        response = setup.handler(request)
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=token(clock[0]))
        if request.url.path == "/api/v1/auth/tokens/refresh":
            assert json.loads(request.content) == {"refreshToken": "control-refresh"}
            return httpx.Response(201, json=token(
                clock[0], accessToken="rotated-access", tokenId="rotated-id",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000,
            ))
        if request.url.path == "/api/v1/agents":
            assert request.method == "POST"
            assert json.loads(request.content) == {
                "kind": "claude", "name": "fixture-launch", "headless": False,
            }
            return httpx.Response(200, json={"sessionId": "s_fixture"})
        return response

    setup.install(handler)

    async def exercise():
        args = NexusAgentLaunchArgs(kind="claude", name="fixture-launch")
        first = await setup.backend.agent_launch(args, None)
        assert first.session_id == "s_fixture"
        clock[0] += 880_000
        await setup.backend.agent_launch(args, None)

    asyncio.run(exercise())
    launches = [r for r in setup.requests if r.url.path == "/api/v1/agents"]
    assert [r.headers["authorization"] for r in launches] == [
        "Bearer control-access", "Bearer rotated-access",
    ]
    assert "admin:*" not in SCOPES


def test_parallel_backend_acquisition_has_one_mint(setup):
    async def exercise():
        clients = await asyncio.gather(*(setup.backend._nexus() for _ in range(12)))
        assert all(client.auth.bearer == "control-access" for client in clients)
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


@pytest.mark.parametrize("phase", ["daemon_ipc", "/api/v1/auth/tokens"])
def test_changed_source_during_proof_or_mint_cannot_publish(monkeypatch, setup, phase):
    from lens_nexus_plugin import daemon_ipc
    if phase == "daemon_ipc":
        async def _ipc(**_kwargs):
            setup.selected[0] = "http://localhost:19998"
            return daemon_ipc.DaemonOperatorToken(token="nx_op_test", daemon_boot_id="b1", name=LOGIN["name"], project=LOGIN["project"])
        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)
    def handler(request):
        response = setup.handler(request)
        if request.url.path == phase:
            setup.selected[0] = "http://localhost:19998"
        return response
    setup.install(handler)
    with pytest.raises(RuntimeError, match="scope changed"):
        asyncio.run(setup.backend._nexus())
    assert setup.backend._scoped_bearer(GATEWAY) is None


@pytest.mark.parametrize("bad_token", [None, ("", "Test Operator", "test-project")])
def test_unsupported_or_remote_operator_stays_connected_signed_out(monkeypatch, setup, bad_token):
    from lens_nexus_plugin import daemon_ipc
    async def _bad_ipc(**_kwargs):
        if bad_token is None:
            raise daemon_ipc.DaemonIpcUnavailable("unavailable")
        tok, name, project = bad_token
        return daemon_ipc.DaemonOperatorToken(token=tok, daemon_boot_id="b1", name=name, project=project)
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _bad_ipc)
    async def exercise():
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert status.connected and not status.write_authenticated
        if bad_token is None:
            assert status.error is None
    asyncio.run(exercise())
    assert not any(r.method == "POST" for r in setup.requests)


def test_mint_denial_is_visible_sanitized_and_never_automatically_remints(setup):
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            return httpx.Response(403, json={"error": "secret-payload"})
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        for _ in range(2):
            status = await setup.backend.status(NexusEmptyArgs(), None)
            assert status.connected and not status.write_authenticated
            assert "403" in status.error and "secret-payload" not in status.error
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


@pytest.mark.parametrize("material", [
    {"bearer": "", "bearerGatewayUrl": GATEWAY}, {"bearer": "bad", "bearerGatewayUrl": "http://other"},
    {"humanCookie": ""}, {"csrfToken": "csrf"}, {"bearer": []},
])
def test_any_explicit_material_blocks_unsigned_bootstrap(setup, material):
    setup.values.update(material)
    asyncio.run(setup.backend._nexus())
    assert setup.requests == []


@pytest.mark.parametrize("phase", ["daemon_ipc", "/api/v1/auth/tokens"])
@pytest.mark.parametrize("change", ["credentials", "invalidate"])
def test_auth_replacement_or_invalidation_during_held_request_retires_owner(monkeypatch, setup, phase, change):
    from lens_nexus_plugin import daemon_ipc
    async def exercise():
        held, release = asyncio.Event(), asyncio.Event()
        if phase == "daemon_ipc":
            async def _ipc(**_kwargs):
                held.set()
                await release.wait()
                return daemon_ipc.DaemonOperatorToken(token="nx_op_test", daemon_boot_id="b1", name=LOGIN["name"], project=LOGIN["project"])
            monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)
        async def handler(request):
            response = setup.handler(request)
            if request.url.path == phase:
                held.set()
                await release.wait()
            return response
        setup.install(handler)
        pending = asyncio.create_task(setup.backend._nexus())
        await asyncio.wait_for(held.wait(), 1)
        if change == "credentials":
            setup.values["bearer"] = ""
        else:
            setup.backend._invalidate_session_sources()
        release.set()
        with pytest.raises(RuntimeError, match="scope changed"):
            await pending
        assert setup.backend._scoped_bearer(GATEWAY) is None
    asyncio.run(exercise())


def test_refresh_singleflight_preserves_scopes_identity_and_does_not_remint(setup):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    async def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            return httpx.Response(201, json=token(1_000_000))
        if request.url.path.endswith("/refresh"):
            setup.requests.append(request)
            await asyncio.sleep(0)
            assert json.loads(request.content) == {"refreshToken": "control-refresh"}
            assert "authorization" not in request.headers
            return httpx.Response(201, json=token(clock[0], tokenId="rotated-id", accessToken="rotated-access",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000))
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        original = await setup.backend._nexus()
        clock[0] += 880_000
        clients = await asyncio.gather(*(setup.backend._nexus() for _ in range(8)))
        assert all(client.auth.bearer == "rotated-access" for client in clients)
        assert not original.sessions._active
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert status.local_operator_name == LOGIN["name"]
        clock[0] += 900_001
        assert not setup.backend._write_authenticated(GATEWAY)
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens/refresh") == 1


@pytest.mark.parametrize("status", [401])
def test_rejected_control_write_retires_token_without_retry_or_remint(setup, status):
    def handler(request):
        if request.url.path == "/api/v1/messages":
            setup.requests.append(request)
            return httpx.Response(status, json={"error": "secret-body"})
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        with pytest.raises(RuntimeError) as error:
            await setup.backend.post(NexusPostArgs(thread="test", message="hello"), None)
        assert "secret-body" not in str(error.value)
        assert not setup.backend._write_authenticated(GATEWAY)
        await setup.backend.status(NexusEmptyArgs(), None)
        assert not setup.backend._write_authenticated(GATEWAY)
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/messages") == 1
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


def test_control_http_client_revalidates_source_before_dispatch(setup):
    async def exercise():
        client, _ = await setup.backend._client()
        setup.selected[0] = "http://localhost:19998"
        async with client:
            with pytest.raises(RuntimeError, match="scope changed"):
                await client.post("/api/v1/messages", json={"body": "hello"})
    asyncio.run(exercise())
    assert not any(r.url.path == "/api/v1/messages" for r in setup.requests)


def test_actual_command_boundary_uses_same_control_identity(setup, monkeypatch):
    captured, sent = [], []
    def ensure(url, headers, *args, **kwargs):
        captured.append((url, headers))
        return SimpleNamespace(send_command=lambda command, **kwargs: sent.append((command, kwargs)),
            command_result=lambda cid: {"t": "command.done", "ok": True, "clientCommandId": cid})
    monkeypatch.setattr(setup.backend._observers, "ensure", ensure)
    asyncio.run(setup.backend.command(NexusCommandArgs(name="test-agent", agentId="a_test",
        sessionId="s_test", command="compact"), SimpleNamespace(emit=lambda *_: None)))
    assert captured == [(GATEWAY, {"Authorization": "Bearer control-access"})]
    assert len(sent) == 1 and sent[0][0] == "compact"


def test_failed_refresh_is_consumed_without_replay_or_new_family(setup):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            return httpx.Response(201, json=token(1_000_000))
        if request.url.path.endswith("/refresh"):
            setup.requests.append(request)
            raise httpx.ReadTimeout("secret-transport")
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        await setup.backend._nexus()
        clock[0] += 880_000
        for _ in range(2):
            status = await setup.backend.status(NexusEmptyArgs(), None)
            assert status.connected and not status.write_authenticated
            assert status.local_operator_name is None
            assert "secret-transport" not in status.error
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens/refresh") == 1
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


@pytest.mark.loopback
def test_disposable_http_peer_proves_mints_and_receives_one_attributed_write(setup, monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    received = []
    class Peer(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass
        def do_GET(self):
            self.respond(200, {"ok": True})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append((self.path, {k.lower(): v for k, v in self.headers.items()}, body))
            self.respond(201 if self.path == "/api/v1/auth/tokens" else 200,
                         token() if self.path == "/api/v1/auth/tokens" else {"ok": True})
        def respond(self, status, value):
            payload = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Peer)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    setup.selected[0] = f"http://127.0.0.1:{server.server_port}"
    monkeypatch.setattr(httpx, "AsyncClient", REAL_CLIENT)
    try:
        async def exercise():
            status = await setup.backend.status(NexusEmptyArgs(), None)
            assert status.connected and status.write_authenticated
            assert status.local_operator_name == LOGIN["name"]
            await setup.backend.post(NexusPostArgs(thread="test", message="hello"), None)
        asyncio.run(exercise())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)
    assert len(received) == 2
    assert received[0][0] == "/api/v1/auth/tokens"
    assert received[0][1].get("x-nexus-operator-token") == "nx_op_test"
    assert received[0][2]["scopes"] == SCOPES
    assert {k.lower(): v for k, v in received[1][1].items()}["authorization"] == "Bearer control-access"


def test_old_portable_control_client_cannot_dispatch_under_replacement(setup):
    async def exercise():
        old = await setup.backend._nexus()
        setup.values.update(bearer="replacement", bearerGatewayUrl=GATEWAY)
        with pytest.raises(RuntimeError, match="scope changed"):
            await old.messages.post("test", "never send")
    asyncio.run(exercise())
    assert not any(r.url.path == "/api/v1/messages" for r in setup.requests)


@pytest.mark.parametrize("transition", ["rotation", "rejection"])
def test_control_transition_preserves_independent_recording_family(setup, transition):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    setup.backend._recording_auth._now_ms = lambda: 1_000_000
    minted_scopes = []
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            scopes = json.loads(request.content)["scopes"]
            minted_scopes.append(scopes)
            return httpx.Response(201, json=token(1_000_000, scopes=scopes,
                accessToken="read-access" if scopes == list(recording_auth.READ_SCOPES) else "control-access"))
        if request.url.path.endswith("/refresh"):
            return httpx.Response(201, json=token(clock[0], tokenId="rotated-id", accessToken="rotated-access",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000))
        if request.url.path == "/api/v1/messages":
            return httpx.Response(401, json={"error": "denied"})
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        await setup.backend._nexus()
        scope = await setup.backend._recording_auth_scope()
        async def current():
            return scope == await setup.backend._recording_auth_scope()
        credential = await setup.backend._recording_auth.acquire(scope, current)
        if transition == "rotation":
            clock[0] += 880_000
            await setup.backend._nexus()
        else:
            with pytest.raises(RuntimeError, match="401"):
                await setup.backend.post(NexusPostArgs(thread="test", message="hello"), None)
        assert await current()
        assert await setup.backend._recording_auth.acquire(scope, current) is credential
        assert minted_scopes == [SCOPES, list(recording_auth.READ_SCOPES)]
        setup.backend._invalidate_session_sources()
        assert not setup.backend._recording_auth._cache
    asyncio.run(exercise())


def test_forbidden_action_does_not_retire_valid_control_credentials(setup):
    def handler(request):
        if request.url.path == "/api/v1/messages":
            setup.requests.append(request)
            return httpx.Response(403, json={"error": "secret-body"})
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        with pytest.raises(RuntimeError, match="403") as error:
            await setup.backend.post(NexusPostArgs(thread="test", message="hello"), None)
        assert "secret-body" not in str(error.value)
        assert setup.backend._write_authenticated(GATEWAY)
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert status.write_authenticated and status.local_operator_name == LOGIN["name"]
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/messages") == 1
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


def test_captured_control_get_cannot_dispatch_with_rotated_token(setup):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=token(1_000_000))
        if request.url.path.endswith("/refresh"):
            return httpx.Response(201, json=token(clock[0], tokenId="rotated-id", accessToken="rotated-access",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000))
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        old = await setup.backend._nexus()
        clock[0] += 880_000
        with pytest.raises(RuntimeError, match="scope changed"):
            await old._http.get("/api/v1/members")
        assert setup.backend._scoped_bearer(GATEWAY) == "rotated-access"
    asyncio.run(exercise())
    assert not any(r.url.path == "/api/v1/members" for r in setup.requests)


@pytest.mark.parametrize("change_phase", ["headers", "body"])
def test_successful_control_read_revalidates_after_entire_body(setup, change_phase):
    class ChangingBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"members":'
            await asyncio.sleep(0)
            setup.selected[0] = "http://localhost:19998"
            yield b'[]}'
    def handler(request):
        if request.url.path == "/api/v1/members":
            if change_phase == "body":
                return httpx.Response(200, stream=ChangingBody())
            setup.selected[0] = "http://localhost:19998"
            return httpx.Response(200, json={"members": []})
        return setup.handler(request)
    setup.install(handler)
    with pytest.raises(RuntimeError, match="scope changed"):
        asyncio.run(setup.backend._get("/api/v1/members"))


@pytest.mark.parametrize("replaced_owner", [False, True])
def test_cancelled_refresh_cannot_remint_or_stop_replacement_owner(setup, replaced_owner):
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            return httpx.Response(201, json=token(clock[0]))
        if request.url.path.endswith("/refresh"):
            setup.requests.append(request)
            if replaced_owner:
                setup.backend._invalidate_session_sources()
            raise asyncio.CancelledError()
        return setup.handler(request)
    setup.install(handler)
    async def exercise():
        await setup.backend._nexus()
        clock[0] += 880_000
        with pytest.raises(asyncio.CancelledError):
            await setup.backend.status(NexusEmptyArgs(), None)
        if replaced_owner:
            assert not setup.backend._control_auth_stopped
        else:
            status = await setup.backend.status(NexusEmptyArgs(), None)
            assert status.connected and not status.write_authenticated
            assert status.error and status.local_operator_name is None
    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens/refresh") == 1


def test_disconnected_status_does_not_project_local_identity(setup):
    def handler(request):
        if request.url.path == "/api/v1/health":
            return httpx.Response(503, json={"error": "unavailable"})
        return setup.handler(request)
    setup.install(handler)
    status = asyncio.run(setup.backend.status(NexusEmptyArgs(), None))
    assert not status.connected
    assert status.local_operator_name is None and status.local_operator_project is None


@pytest.mark.parametrize("route", ["threads", "members", "runtimes"])
@pytest.mark.parametrize("change", ["same", "other_name", "other_project", "late_identity", "late_outage", "explicit"])
def test_recovery_roster_is_bound_to_expected_local_viewer(setup, monkeypatch, route, change):
    from lens_nexus_plugin.bridge_models import NexusMembersArgs, NexusRuntimesArgs, NexusThreadsArgs

    backend = setup.backend
    calls, subscriptions = [], []
    identity = [LOGIN["name"], LOGIN["project"]]
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_args, **_kwargs: subscriptions.append(True))

    def receive(request):
        if request.url.path == f"/api/v1/{route}":
            calls.append(request.url.path)
            if change in {"late_identity", "late_outage"}:
                identity[1] = "another-project"
            if change == "late_outage":
                raise httpx.ConnectError("disconnected", request=request)
            return httpx.Response(200, json={route: []})
        return setup.handler(request)

    setup.install(receive)
    async def run():
        await backend.status(NexusEmptyArgs(), None)
        monkeypatch.setattr(backend._control_auth, "identity", lambda _scope: tuple(identity))
        viewer = {"localOperatorName": LOGIN["name"], "localOperatorProject": LOGIN["project"]}
        if change == "other_name":
            viewer["localOperatorName"] = "Another Operator"
        if change == "other_project":
            viewer["localOperatorProject"] = "another-project"
        if change == "explicit":
            setup.values.update(bearer="another-token", bearerGatewayUrl=GATEWAY)
        args_type = {"members": NexusMembersArgs, "threads": NexusThreadsArgs, "runtimes": NexusRuntimesArgs}[route]
        args = args_type(expectedGatewayUrl=GATEWAY, expectedViewer=viewer)
        if change == "same":
            result = await getattr(backend, route)(args, None)
            assert getattr(result, route) == []
        else:
            with pytest.raises(backend_module.PluginCommandError, match="viewer changed"):
                await getattr(backend, route)(args, None)
    asyncio.run(run())
    assert len(calls) == int(change in {"same", "late_identity", "late_outage"})
    assert len(subscriptions) == int(route == "members" and change == "same")


@pytest.mark.parametrize("route", ["threads", "members", "runtimes"])
def test_viewer_scoped_recovery_requires_gateway_and_complete_identity(route):
    from pydantic import ValidationError
    from lens_nexus_plugin.bridge_models import NexusMembersArgs, NexusRuntimesArgs, NexusThreadsArgs

    args = {"members": NexusMembersArgs, "threads": NexusThreadsArgs, "runtimes": NexusRuntimesArgs}[route]
    viewer = {"localOperatorName": "A", "localOperatorProject": "alpha"}
    with pytest.raises(ValidationError):
        args(expectedViewer=viewer)
    for invalid in ({}, {**viewer, "localOperatorName": " "}, {**viewer, "localOperatorProject": ""}):
        with pytest.raises(ValidationError):
            args(expectedGatewayUrl=GATEWAY, expectedViewer=invalid)


def test_link_admin_auth_mints_admin_scope_on_loopback_and_stays_isolated_from_control_auth(setup):
    assert "admin:*" not in local_operator_auth.CONTROL_SCOPES
    assert "admin:*" not in local_operator_auth.LocalOperatorAuth._scopes
    assert local_operator_auth.LINK_ADMIN_SCOPES == ("admin:*",)
    assert local_operator_auth.LinkAdminAuth._scopes == ("admin:*",)

    minted_scopes = []

    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            payload = json.loads(request.content)
            minted_scopes.append(payload["scopes"])
            if payload["scopes"] == ["admin:*"]:
                return httpx.Response(201, json=token(
                    scopes=["admin:*"],
                    tokenId="link-id",
                    familyId="link-family",
                    accessToken="link-admin-access",
                    refreshToken="link-admin-refresh",
                ))
            return httpx.Response(201, json=token())
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        await setup.backend._nexus()
        scope = await setup.backend._recording_auth_scope()

        async def current():
            return scope == await setup.backend._recording_auth_scope()

        link_cred = await setup.backend._link_auth.acquire(scope, current)
        assert link_cred.access_token == "link-admin-access"
        assert setup.backend._control_auth.bearer(scope) == "control-access"
        assert setup.backend._link_auth.bearer(scope) == "link-admin-access"
        assert setup.backend._recording_auth._cache == {}

        # Non-loopback gateway is strictly refused by LinkAdminAuth.
        remote_scope = recording_auth.RecordingAuthScope(
            "https://remote.example.com:8795", "storage", scope.generation
        )
        with pytest.raises(recording_auth.RecordingAuthError, match="loopback|trusted"):
            await setup.backend._link_auth.acquire(remote_scope, current)

        # Explicit credentials are also refused by LinkAdminAuth (local-operator only).
        explicit_scope = recording_auth.RecordingAuthScope(
            GATEWAY, "storage", scope.generation, bearer="explicit-token"
        )
        with pytest.raises(recording_auth.LocalOperatorUnavailable):
            await setup.backend._link_auth.acquire(explicit_scope, current)

    asyncio.run(exercise())
    assert minted_scopes == [SCOPES, ["admin:*"]]
    assert setup.backend._control_auth._cache != setup.backend._link_auth._cache


def test_link_admin_refuses_mint_and_dispatch_while_sign_in_in_progress_and_after_generation_rotation(setup):
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.bridge_models import NexusLinksListArgs, NexusLoginArgs

    minted_scopes = []
    links_requests = []

    def handler(request):
        if request.url.path == "/api/login":
            return httpx.Response(
                200,
                headers=[
                    ("set-cookie", "nexus_human=new_cookie; Path=/"),
                    ("set-cookie", "nexus_csrf=new_csrf; Path=/"),
                ],
                json=LOGIN,
            )
        if request.url.path == "/api/v1/auth/tokens":
            payload = json.loads(request.content)
            minted_scopes.append(payload["scopes"])
            if payload["scopes"] == ["admin:*"]:
                return httpx.Response(201, json=token(
                    scopes=["admin:*"],
                    tokenId="link-id",
                    familyId="link-family",
                    accessToken="link-admin-access",
                    refreshToken="link-admin-refresh",
                ))
            return httpx.Response(201, json=token())
        if request.url.path == "/api/v1/links":
            links_requests.append(request)
            return httpx.Response(200, json={"node": "workstation", "links": []})
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        # 1. Pre-mint local-operator admin:* before login starts.
        initial_client = await setup.backend._link_client(GATEWAY)
        assert len(minted_scopes) == 1

        # 2. Pause login() while /api/v1/whoami is pending (sign-in in progress).
        whoami_entered = asyncio.Event()
        release_whoami = asyncio.Event()
        original_get = setup.backend._get

        async def gated_get(path, *args, **kwargs):
            if path == "/api/v1/whoami":
                whoami_entered.set()
                await release_whoami.wait()
            return await original_get(path, *args, **kwargs)

        setup.backend._get = gated_get
        login_task = asyncio.create_task(
            setup.backend.login(NexusLoginArgs(name="owner", password="pw"), None)
        )
        try:
            await asyncio.wait_for(whoami_entered.wait(), timeout=2.0)

            # _link_client refuses and never mints while sign-in is pending.
            with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
                await setup.backend._link_client(GATEWAY)
            with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
                await setup.backend.links_list(NexusLinksListArgs(expectedGatewayUrl=GATEWAY), None)

            # LinkAdminAuth.acquire refuses directly while sign-in is pending.
            scope = await setup.backend._recording_auth_scope()
            with pytest.raises(recording_auth.RecordingAuthError, match="Sign-in is in progress"):
                await setup.backend._link_auth.acquire(scope, lambda: asyncio.sleep(0, result=True))

            # Pre-built _LinkAdminTransport also refuses before HTTP dispatch.
            with pytest.raises(PluginCommandError, match="Sign-in is in progress"):
                await initial_client.links.list()
            assert links_requests == []
            assert len(minted_scopes) == 1
        finally:
            release_whoami.set()
        await asyncio.wait_for(login_task, timeout=2.0)

        # Even after login finishes (generation rotated + explicit cookie installed),
        # the pre-login _LinkAdminTransport fails closed at _check_scope.
        with pytest.raises(PluginCommandError, match="scope changed"):
            await initial_client.links.list()
        assert links_requests == []

    asyncio.run(exercise())


def test_link_admin_transport_restricts_route_traversal_and_method_before_attaching_credentials(setup):
    from lens.plugin import PluginCommandError

    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            payload = json.loads(request.content)
            if payload["scopes"] == ["admin:*"]:
                return httpx.Response(201, json=token(
                    scopes=["admin:*"],
                    tokenId="link-id",
                    familyId="link-family",
                    accessToken="link-admin-access",
                    refreshToken="link-admin-refresh",
                ))
            return httpx.Response(201, json=token())
        if request.url.path.startswith("/api/v1/links"):
            setup.requests.append(request)
            return httpx.Response(200, json={"node": "workstation", "links": []})
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        client = await setup.backend._link_client(GATEWAY)
        transport = await client._transport()
        setup.requests.clear()

        for bad_path in (
            "/api/v1/messages",
            "/api/v1/links-evil",
            "/api/v1/links/../messages",
            "/api/v1/links/%2e%2e/messages",
            "/api/v1/links/%2E%2E/messages",
            "/api/v1/links\\..\\messages",
            "https://evil.example/api/v1/links",
            "//evil.example/api/v1/links",
            "/api/v1/links?extra=1",
        ):
            with pytest.raises(PluginCommandError):
                await transport._request("GET", bad_path)

        for bad_method in ("HEAD", "OPTIONS", "TRACE", "CONNECT", "get"):
            with pytest.raises(PluginCommandError):
                await transport._request(bad_method, "/api/v1/links")

        assert setup.requests == []

        for ok_method, ok_path in (
            ("GET", "/api/v1/links"),
            ("POST", "/api/v1/links"),
            ("PUT", "/api/v1/links/laptop"),
            ("PATCH", "/api/v1/links/laptop"),
            ("DELETE", "/api/v1/links/laptop"),
        ):
            await transport._request(ok_method, ok_path)

        assert [(r.method, r.url.path, r.headers.get("authorization")) for r in setup.requests] == [
            ("GET", "/api/v1/links", "Bearer link-admin-access"),
            ("POST", "/api/v1/links", "Bearer link-admin-access"),
            ("PUT", "/api/v1/links/laptop", "Bearer link-admin-access"),
            ("PATCH", "/api/v1/links/laptop", "Bearer link-admin-access"),
            ("DELETE", "/api/v1/links/laptop", "Bearer link-admin-access"),
        ]

    asyncio.run(exercise())


def test_agent_memory_settings_use_the_admin_scoped_link_credential_not_control(setup):
    """Owner, Lens 7.2 + Nexus 7.3: 'Memory & restarts' showed 'HTTP 403: missing required scope:
    admin:*'. The Gateway gates /api/v1/admin/settings/* on admin:*, and the control credential
    deliberately excludes it. Memory settings must ride the existing admin-scoped LinkAdminAuth
    (as remote-access settings already do), never widen the control credential."""
    from lens_nexus_plugin.bridge_models import (
        NexusAgentMemorySettingsGetArgs,
        NexusAgentMemorySettingsSetArgs,
        NexusGlobalMemorySettings,
    )

    settings = {
        "defaults": {"memoryHigh": "2G", "memoryMax": "3G", "harnesses": {}},
        "global": {"memoryHigh": "2G", "memoryMax": "3G"},
        "harnesses": {},
        "agents": {},
        "applyPolicy": "next_natural_restart",
    }
    admin_calls = []

    def handler(request):
        path = request.url.path
        # T-1108 Part B: credentials are minted at POST /api/v1/auth/tokens with the daemon's
        # operator token (the open /api/v1/auth/operator-token route is gone).
        if path == "/api/v1/auth/tokens" and json.loads(request.content)["scopes"] == ["admin:*"]:
            setup.requests.append(request)
            assert request.headers.get("x-nexus-operator-token") == "nx_op_test"
            return httpx.Response(201, json=token(
                scopes=["admin:*"], tokenId="link-id", familyId="link-family",
                accessToken="link-admin-access", refreshToken="link-admin-refresh"))
        if path == "/api/v1/admin/settings/agent-memory":
            bearer = request.headers.get("Authorization")
            admin_calls.append((request.method, bearer))
            if bearer != "Bearer link-admin-access":
                return httpx.Response(403, json={"error": {
                    "code": "forbidden", "message": "missing required scope: admin:*"}})
            if request.method == "PUT":
                body = json.loads(request.content)
                return httpx.Response(200, json={**settings, "global": body["global"]})
            return httpx.Response(200, json=settings)
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        await setup.backend._nexus()
        got = await setup.backend.agent_memory_settings_get(
            NexusAgentMemorySettingsGetArgs(expectedGatewayUrl=GATEWAY), None)
        assert got.global_settings.memory_max == "3G"
        saved = await setup.backend.agent_memory_settings_set(
            NexusAgentMemorySettingsSetArgs(
                expectedGatewayUrl=GATEWAY,
                **{"global": NexusGlobalMemorySettings(memoryHigh="2.5G", memoryMax="4G"),
                   "harnesses": {}, "agents": {}}),
            None)
        assert saved.global_settings.memory_max == "4G"

    asyncio.run(exercise())
    assert admin_calls == [("GET", "Bearer link-admin-access"), ("PUT", "Bearer link-admin-access")]
    # The control credential stays without admin:*.
    assert "admin:*" not in local_operator_auth.CONTROL_SCOPES


def test_anonymous_dm_history_401_and_inbox_times_never_lock_out_local_operator(setup, tmp_path):
    """Batch 8 regression: inbox_times -> dm_history(me=owner) issues an anonymous GET.
    On Part B Gateway (no unsigned loopback fallback), that anonymous GET returns 401.
    An anonymous request never presented the control bearer, so its 401 MUST NOT
    reject _control_auth, bump source generation, or latch _control_auth_stopped."""
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.bridge_models import NexusInboxTimesArgs

    setup.backend._host.storage_dir = tmp_path
    seen: list[tuple[str, str, str | None]] = []

    def handler(request):
        path = request.url.path
        auth_header = request.headers.get("Authorization")
        seen.append((request.method, path, auth_header))
        if path == "/api/v1/dms/triage/history":
            if auth_header != "Bearer control-access":
                return httpx.Response(
                    401,
                    json={"error": {"code": "unauthorized", "message": "not logged in"}},
                )
            return httpx.Response(200, json={"entries": []})
        if path == "/api/v1/history":
            if auth_header != "Bearer control-access":
                return httpx.Response(
                    401,
                    json={"error": {"code": "unauthorized", "message": "not logged in"}},
                )
            return httpx.Response(200, json={"entries": []})
        if path == "/api/v1/messages/m_dm_1":
            if auth_header != "Bearer control-access":
                return httpx.Response(
                    401,
                    json={"error": {"code": "unauthorized", "message": "not logged in"}},
                )
            return httpx.Response(
                200,
                json={
                    "id": "m_dm_1",
                    "from": "triage",
                    "to": "Operator",
                    "content": "hi",
                    "createdAt": 1_700_000_000_000,
                },
            )
        if path == "/api/v1/messages/m_dm_missing":
            return httpx.Response(404, json={"error": {"code": "not_found", "message": "missing"}})
        if path == "/api/v1/members":
            if auth_header != "Bearer control-access":
                return httpx.Response(
                    401,
                    json={"error": {"code": "unauthorized", "message": "not logged in"}},
                )
            return httpx.Response(200, json={"members": []})
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        initial = await setup.backend.status(NexusEmptyArgs(), None)
        assert initial.write_authenticated is True
        assert setup.backend._control_auth_stopped is False

        # Reproduces the live batch 8 lockout ~3s after Lens launch:
        # m_dm_missing 404s on exact read and forces inbox_times down the
        # client.messages.dm_history(name, me=body.owner) -> anonymous=True path.
        dated = await setup.backend.inbox_times(
            NexusInboxTimesArgs(
                expectedGatewayUrl=GATEWAY,
                owner="Operator",
                items=[
                    {"id": "m_dm_1", "sender": "triage"},
                    {"id": "m_dm_missing", "sender": "triage"},
                ],
            ),
            None,
        )
        assert dated.times == {"m_dm_1": 1_700_000_000_000}
        assert ("GET", "/api/v1/dms/triage/history", None) in seen
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._write_authenticated(GATEWAY) is True

        # Direct anonymous _get 401 must also raise a normal HTTP error without killing control auth.
        with pytest.raises(PluginCommandError) as exc_info:
            await setup.backend._get(
                "/api/v1/dms/triage/history",
                params={"me": "Operator"},
                anonymous=True,
            )
        assert "Gateway control request unavailable" not in str(exc_info.value)
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._write_authenticated(GATEWAY) is True

        # Subsequent authenticated reads continue on the same minted control bearer.
        members = await setup.backend._get("/api/v1/members")
        assert members == {"members": []}

    asyncio.run(exercise())
    assert ("GET", "/api/v1/dms/triage/history", None) in seen
    assert ("GET", "/api/v1/members", "Bearer control-access") in seen
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1


def test_failed_password_login_restores_local_operator_control_and_link_auth(setup):
    """Batch 8 regression: attempting password login when signup_disabled (403) or
    rejected (401) must NOT leave _control_auth_stopped / _link_auth_stopped latched
    True on this machine when no explicit credentials were stored."""
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.bridge_models import (
        NexusLinksListArgs,
        NexusLoginArgs,
        NexusOwnerAuthStateArgs,
    )

    def handler(request):
        path = request.url.path
        auth_header = request.headers.get("Authorization")
        if path == "/api/login" and request.method == "POST":
            return httpx.Response(
                403,
                json={"error": {"code": "signup_disabled", "message": "Passkey sign-up required"}},
            )
        if path == "/api/v1/auth/tokens":
            payload = json.loads(request.content)
            if payload["scopes"] == ["admin:*"]:
                return httpx.Response(
                    201,
                    json=token(
                        scopes=["admin:*"],
                        tokenId="link-id",
                        familyId="link-family",
                        accessToken="link-admin-access",
                        refreshToken="link-admin-refresh",
                    ),
                )
            return httpx.Response(201, json=token())
        if path == "/api/v1/messages/m_dm_missing":
            return httpx.Response(404, json={"error": {"code": "not_found", "message": "missing"}})
        if path == "/api/v1/members":
            if auth_header != "Bearer control-access":
                return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "not logged in"}})
            return httpx.Response(200, json={"members": []})
        if path == "/api/v1/links":
            if auth_header != "Bearer link-admin-access":
                return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "not logged in"}})
            return httpx.Response(200, json={"node": "workstation", "links": []})
        if path == "/api/v1/device-auth/info":
            if auth_header != "Bearer link-admin-access":
                return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "not logged in"}})
            return httpx.Response(
                200,
                json={
                    "nodeId": "node-local-1",
                    "keyEpoch": 1,
                    "ownerEnrolled": False,
                    "ownerName": None,
                    "webAuthnRpId": None,
                    "remoteAccessEnabled": True,
                },
            )
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        initial = await setup.backend.status(NexusEmptyArgs(), None)
        assert initial.write_authenticated is True
        links_before = await setup.backend.links_list(
            NexusLinksListArgs(expectedGatewayUrl=GATEWAY), None
        )
        assert links_before.node == "workstation"

        with pytest.raises(PluginCommandError, match="403"):
            await setup.backend.login(NexusLoginArgs(name="Operator", password="pw"), None)

        assert not setup.backend._has_explicit_credentials()
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._link_auth_stopped is False

        # Local automatic sign-in + Devices/Owner admin routes both work again immediately.
        after_status = await setup.backend.status(NexusEmptyArgs(), None)
        assert after_status.write_authenticated is True
        members = await setup.backend._get("/api/v1/members")
        assert members == {"members": []}
        links_after = await setup.backend.links_list(
            NexusLinksListArgs(expectedGatewayUrl=GATEWAY), None
        )
        assert links_after.node == "workstation"
        owner_state = await setup.backend.owner_auth_state(
            NexusOwnerAuthStateArgs(expectedGatewayUrl=GATEWAY), None
        )
        assert owner_state.owner_enrolled is False

    asyncio.run(exercise())


def test_anonymous_get_keeps_trust_env_false_and_post_body_scope_check(setup, monkeypatch):
    """Timber H1 + legacy post-body scope check: anonymous _get under local-operator auth
    must still build AsyncClient with trust_env=False and follow_redirects=False (never
    honoring ambient proxy/TLS env vars), must still enforce post-body scope ownership on
    anonymous 200 responses, and must not reject _control_auth on anonymous 401."""
    from lens.plugin import PluginCommandError

    client_kwargs: list[dict] = []

    class _SwitchingStream(httpx.AsyncByteStream):
        def __init__(self, on_read):
            self._on_read = on_read

        async def __aiter__(self):
            self._on_read()
            yield b'{"entries": []}'

        async def aclose(self):
            return None

    mode = ["401"]

    def handler(request):
        if request.url.path == "/api/v1/dms/triage/history":
            assert request.headers.get("Authorization") is None
            if mode[0] == "401":
                return httpx.Response(
                    401,
                    json={"error": {"code": "unauthorized", "message": "not logged in"}},
                )
            return httpx.Response(
                200,
                headers={"content-type": "application/json"},
                stream=_SwitchingStream(lambda: setup.selected.__setitem__(0, "http://localhost:19998")),
            )
        return setup.handler(request)

    setup.install(handler)
    # Re-wrap the installed transport-bound AsyncClient factory so we observe exact kwargs.
    installed_client = httpx.AsyncClient

    def _spy_client(*args, **kwargs):
        client_kwargs.append({
            "trust_env": kwargs.get("trust_env", True),
            "follow_redirects": kwargs.get("follow_redirects", False),
            "has_hooks": bool(kwargs.get("event_hooks")),
        })
        return installed_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _spy_client)

    async def exercise():
        st = await setup.backend.status(NexusEmptyArgs(), None)
        assert st.write_authenticated is True
        client_kwargs.clear()

        # 1. Anonymous 401 must use trust_env=False, follow_redirects=False, and keep control auth alive.
        with pytest.raises(PluginCommandError):
            await setup.backend._get(
                "/api/v1/dms/triage/history",
                params={"me": "Operator"},
                anonymous=True,
            )
        assert len(client_kwargs) == 1
        assert client_kwargs[0]["trust_env"] is False
        assert client_kwargs[0]["follow_redirects"] is False
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._write_authenticated(GATEWAY) is True

        # 2. Legacy anonymous 200 must still fail closed if gateway source changes mid-body.
        mode[0] = "200-switch"
        with pytest.raises(PluginCommandError, match="scope changed"):
            await setup.backend._get(
                "/api/v1/dms/triage/history",
                params={"me": "triage"},
                anonymous=True,
            )

    asyncio.run(exercise())


def test_transient_daemon_ipc_unavailable_retries_after_backoff_and_recovers_write_auth(
    setup, monkeypatch, caplog
):
    """T-1245: If the first local-operator bearer fetch fails because daemon IPC
    is transiently unavailable on startup, Lens must log the cause, back off,
    and recover write credentials automatically on a later call instead of
    permanently setting _control_auth_stopped until restart."""
    import logging
    from lens_nexus_plugin import daemon_ipc

    mono = [100.0]
    setup.backend._control_auth._monotonic = lambda: mono[0]

    ipc_calls = [0]
    ready = [False]

    async def _flaky_ipc(**_kwargs):
        ipc_calls[0] += 1
        if not ready[0]:
            raise daemon_ipc.DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable")
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_test",
            daemon_boot_id="boot-test",
            name=LOGIN["name"],
            project=LOGIN["project"],
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _flaky_ipc)

    async def exercise():
        with caplog.at_level(logging.WARNING, logger="lens_nexus_plugin.backend"):
            first = await setup.backend.status(NexusEmptyArgs(), None)
        assert first.connected is True
        assert first.write_authenticated is False
        assert first.error is None
        assert setup.backend._control_auth_stopped is False
        assert ipc_calls[0] == 1
        assert any("local-operator" in rec.getMessage().lower() for rec in caplog.records)

        # Immediately inside backoff window: does not hammer daemon IPC.
        ready[0] = True
        within = await setup.backend.status(NexusEmptyArgs(), None)
        assert within.write_authenticated is False
        assert ipc_calls[0] == 1

        # After backoff expires: retries automatically and restores full write auth.
        mono[0] += 5.0
        recovered = await setup.backend.status(NexusEmptyArgs(), None)
        assert recovered.connected is True
        assert recovered.write_authenticated is True
        assert recovered.local_operator_name == LOGIN["name"]
        assert recovered.error is None
        await setup.backend.post(NexusPostArgs(thread="test-thread", message="after-recovery"), None)

    asyncio.run(exercise())
    assert ipc_calls[0] == 2
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1
    assert any(
        r.url.path == "/api/v1/messages" and r.headers.get("authorization") == "Bearer control-access"
        for r in setup.requests
    )


@pytest.mark.parametrize("failure_kind", ["connect-error", "http-503"])
def test_transient_initial_mint_failure_retries_after_backoff_while_403_and_refresh_stay_stopped(
    setup, caplog, failure_kind
):
    """T-1245: Transient transport/503 failure during initial control token mint
    (no refresh family consumed) must log and retry with backoff rather than
    permanently bricking writes; explicit 403 policy denial and failed refresh
    must still stop permanently."""
    import logging

    mono = [100.0]
    clock = [1_000_000]
    setup.backend._control_auth._monotonic = lambda: mono[0]
    setup.backend._control_auth._now_ms = lambda: clock[0]

    mint_calls = [0]
    fail_first = [True]

    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            setup.requests.append(request)
            mint_calls[0] += 1
            if fail_first[0]:
                fail_first[0] = False
                if failure_kind == "connect-error":
                    raise httpx.ConnectError("gateway starting")
                return httpx.Response(503, json={"error": "secret-boot-detail"})
            return httpx.Response(201, json=token(clock[0]))
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        with caplog.at_level(logging.WARNING, logger="lens_nexus_plugin.backend"):
            first = await setup.backend.status(NexusEmptyArgs(), None)
        assert first.connected is True
        assert first.write_authenticated is False
        assert setup.backend._control_auth_stopped is False
        assert mint_calls[0] == 1
        assert "secret-boot-detail" not in (first.error or "")
        assert any("local-operator" in rec.getMessage().lower() for rec in caplog.records)

        # Inside backoff window: no second mint attempt yet.
        within = await setup.backend.status(NexusEmptyArgs(), None)
        assert within.write_authenticated is False
        assert mint_calls[0] == 1

        # After backoff expires: retries, succeeds, clears error, and allows writes.
        mono[0] += 5.0
        recovered = await setup.backend.status(NexusEmptyArgs(), None)
        assert recovered.connected is True
        assert recovered.write_authenticated is True
        assert recovered.error is None
        await setup.backend.post(NexusPostArgs(thread="test-thread", message="recovered"), None)

    asyncio.run(exercise())
    assert mint_calls[0] == 2
    assert any(
        r.url.path == "/api/v1/messages" and r.headers.get("authorization") == "Bearer control-access"
        for r in setup.requests
    )


def test_exponential_backoff_caps_and_permanent_denials_never_retry_after_clock_advance(
    setup, monkeypatch
):
    """Verify exponential backoff progression (1s -> 2s -> 4s ... capped at 30s) on
    repeated transient daemon-IPC outages, and verify explicit 403 denial stays
    permanently stopped even after advancing monotonic time past max backoff."""
    from lens_nexus_plugin import daemon_ipc

    mono = [100.0]
    setup.backend._control_auth._monotonic = lambda: mono[0]

    ipc_calls = [0]

    async def _down_ipc(**_kwargs):
        ipc_calls[0] += 1
        raise daemon_ipc.DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable")

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _down_ipc)

    async def exercise_backoff():
        # Attempt 1 -> 1.0s backoff
        await setup.backend.status(NexusEmptyArgs(), None)
        assert ipc_calls[0] == 1
        mono[0] += 0.9
        await setup.backend.status(NexusEmptyArgs(), None)
        assert ipc_calls[0] == 1
        # Attempt 2 at +1.0s -> 2.0s backoff
        mono[0] += 0.2
        await setup.backend.status(NexusEmptyArgs(), None)
        assert ipc_calls[0] == 2
        mono[0] += 1.5
        await setup.backend.status(NexusEmptyArgs(), None)
        assert ipc_calls[0] == 2
        # Attempt 3 at +2.0s -> 4.0s backoff
        mono[0] += 0.6
        await setup.backend.status(NexusEmptyArgs(), None)
        assert ipc_calls[0] == 3

    asyncio.run(exercise_backoff())

    # Negative control: explicit 403 policy denial must stop permanently even after +120s.
    setup.backend._invalidate_session_sources()
    async def _ok_ipc(**_kwargs):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ok_ipc)
    mint_403 = [0]

    def deny_handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            mint_403[0] += 1
            return httpx.Response(403, json={"error": "denied"})
        return setup.handler(request)

    setup.install(deny_handler)

    async def exercise_403():
        await setup.backend.status(NexusEmptyArgs(), None)
        assert setup.backend._control_auth_stopped is True
        mono[0] += 120.0
        await setup.backend.status(NexusEmptyArgs(), None)
        assert setup.backend._control_auth_stopped is True

    asyncio.run(exercise_403())
    assert mint_403[0] == 1


def test_one_failed_bootstrap_shared_by_three_status_calls_backs_off_once(
    setup, monkeypatch
):
    from lens_nexus_plugin import daemon_ipc

    mono = [100.0]
    setup.backend._control_auth._monotonic = lambda: mono[0]
    ipc_calls = []

    async def exercise():
        held = asyncio.Event()
        release = asyncio.Event()

        async def _ipc(**_kwargs):
            ipc_calls.append(mono[0])
            if len(ipc_calls) == 1:
                held.set()
                await release.wait()
                raise daemon_ipc.DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable")
            return daemon_ipc.DaemonOperatorToken(
                token="nx_op_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
            )

        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)
        waiters = asyncio.gather(
            *(setup.backend.status(NexusEmptyArgs(), None) for _ in range(3))
        )
        try:
            await asyncio.wait_for(held.wait(), 1)
        finally:
            release.set()
        statuses = await waiters
        assert not any(status.write_authenticated for status in statuses)
        assert ipc_calls == [100.0]

        mono[0] = 100.9
        still_waiting = await setup.backend.status(NexusEmptyArgs(), None)
        assert not still_waiting.write_authenticated
        assert ipc_calls == [100.0]

        mono[0] = 101.1
        recovered = await setup.backend.status(NexusEmptyArgs(), None)
        assert recovered.write_authenticated, f"First backoff exceeded 1s: IPC attempts {ipc_calls}"
        assert ipc_calls == [100.0, 101.1]

    asyncio.run(exercise())


def test_capped_backoff_survives_overnight_daemon_outage(setup, monkeypatch, caplog):
    import logging
    from lens_nexus_plugin import daemon_ipc

    mono = [100.0]
    setup.backend._control_auth._monotonic = lambda: mono[0]
    ready = [False]
    ipc_calls = []

    async def _ipc(**_kwargs):
        ipc_calls.append(mono[0])
        if not ready[0]:
            raise daemon_ipc.DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable")
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)

    async def exercise():
        with caplog.at_level(logging.CRITICAL, logger="lens_nexus_plugin.backend"):
            # Simulate a status poll just beyond the cap for about nine hours.
            for _ in range(1025):
                status = await setup.backend.status(NexusEmptyArgs(), None)
                assert status.connected and not status.write_authenticated
                mono[0] += 31.0
        assert len(ipc_calls) == 1025
        assert not any(r.method == "POST" for r in setup.requests)

        ready[0] = True
        recovered = await setup.backend.status(NexusEmptyArgs(), None)
        assert recovered.connected and recovered.write_authenticated
        assert len(ipc_calls) == 1026

    asyncio.run(exercise())






@pytest.mark.parametrize("gateway_suffix", ["", "/"], ids=["canonical", "trailing-slash"])
@pytest.mark.parametrize("entry", ["portable", "http", "observer"])
def test_auto_approve_survives_proved_local_operator_refresh_only(setup, gateway_suffix, entry):
    from lens_nexus.config import NexusAuth
    from lens_nexus.transport.websocket import SessionTarget

    clock = [1_000_000]
    setup.selected[0] = GATEWAY + gateway_suffix
    setup.backend._control_auth._now_ms = lambda: clock[0]

    def handler(request):
        if request.url.path.endswith("/tokens"):
            return httpx.Response(201, json=token(clock[0]))
        if request.url.path.endswith("/refresh"):
            return httpx.Response(201, json=token(
                clock[0], tokenId="rotated-id", accessToken="rotated-access",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000,
            ))
        return setup.handler(request)

    setup.install(handler)

    async def exercise():
        backend = setup.backend
        registry = backend._hook_watches
        target = SessionTarget(GATEWAY, "kernel", "session")
        _, _, original = await backend._captured_source(GATEWAY)
        generation = backend._session_source_generation
        registry.set_auto_approve(target, original, True)
        previous_key = (registry._auto_key(target, original), "session", "runtime", "request")
        registry._auto_attempts[previous_key] = clock[0] + 900_000
        _, revision = registry.auto_approve_state(target, original)
        events = []
        backend._auto_approve_app = SimpleNamespace(emit=lambda name, payload: events.append((name, payload)))
        clock[0] += 880_000
        if entry == "http":
            await backend._resolve_client_snapshot()
        elif entry == "observer":
            await backend._refresh_local_operator_auth_after_reject(
                GATEWAY + gateway_suffix, original.bearer, generation,
            )
        if entry != "portable":
            refreshed = NexusAuth(gateway=GATEWAY + gateway_suffix, bearer="rotated-access")
            assert registry.auto_approve_state(target, refreshed) == (True, revision)
        _, _, renewed = await backend._captured_source(GATEWAY)
        assert renewed.bearer == "rotated-access"
        assert backend._session_source_generation == generation
        assert registry.auto_approve_state(target, renewed) == (True, revision)
        renewed_key = (registry._auto_key(target, renewed), "session", "runtime", "request")
        assert list(registry._auto_attempts) == [renewed_key]
        assert not events
        assert not registry.auto_approve_enabled(target, original)
        assert not registry.auto_approve_enabled(SessionTarget(GATEWAY, "other", "session"), renewed)
        backend._control_auth.invalidate()
        _, _, replacement = await backend._captured_source(GATEWAY)
        assert registry.auto_approve_state(target, replacement) == (False, revision + 1)
        assert events == [("nexus:hook-requests", {"kind": "auto-approve-reset", "revision": revision + 1})]
        with pytest.raises(ValueError, match="authority changed"):
            registry.update_auto_approve(target, replacement, True, revision=revision)
        assert not registry.auto_approve_enabled(target, replacement)
        assert not registry.auto_approve_enabled(
            target, NexusAuth(gateway=GATEWAY, bearer="rotated-access"),
        )

    asyncio.run(exercise())
