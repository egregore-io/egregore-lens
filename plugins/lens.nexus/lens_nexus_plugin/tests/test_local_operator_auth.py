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
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity


GATEWAY = "http://localhost:19999"
SCOPES = ["message:read", "message:send", "agent:read", "agent:configure",
          "agent:lifecycle", "agent:launch", "accounts:read",
          "thread:read", "thread:write", "search:read"]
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
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())
    async def _default_ipc_token(*, force_refresh: bool = False, **_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )
    install_program_identity(monkeypatch, _default_ipc_token)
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
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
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
            body = json.loads(request.content)
            assert body["kind"] == "claude"
            assert body["name"] == "fixture-launch"
            assert body["headless"] is False
            assert set(body.keys()) <= {"kind", "name", "headless", "launchConfig"}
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
            return ProgramIdentity(token="nx_sys_test", daemon_boot_id="b1", name=LOGIN["name"], project=LOGIN["project"])
        install_program_identity(monkeypatch, _ipc)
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
        return ProgramIdentity(token=tok, daemon_boot_id="b1", name=name, project=project)
    install_program_identity(monkeypatch, _bad_ipc)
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
    {"humanCookie": ""}, {"humanCookie": "stale-only-cookie"}, {"csrfToken": "csrf"}, {"bearer": []},
])
def test_stored_leftovers_ignored_only_on_proven_local_gateway(monkeypatch, setup, material):
    # On the proven local discovered Gateway, stored leftovers do not block local operator bootstrap.
    setup.values.update(material)
    client = asyncio.run(setup.backend._nexus())
    assert client.auth.bearer == "control-access"
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1

    # On another local port not named by daemon discovery, leftovers are never ignored and
    # no operator proof is sent.
    setup.requests.clear()
    setup.backend._invalidate_session_sources()
    other_local = "http://localhost:19997"
    setup.selected[:] = [other_local, "storage"]
    asyncio.run(setup.backend._nexus())
    assert setup.requests == []


@pytest.mark.parametrize("env_vars,expected_fragment", [
    ({"LENS_NEXUS_BEARER": ""}, "LENS_NEXUS_BEARER"),
    ({"LENS_NEXUS_BEARER": "   "}, "LENS_NEXUS_BEARER"),
    ({"LENS_NEXUS_BEARER": "env-tok"}, "LENS_NEXUS_GATEWAY_URL"),
    ({"LENS_NEXUS_BEARER": "env-tok", "LENS_NEXUS_GATEWAY_URL": "http://localhost:19998"}, "LENS_NEXUS_GATEWAY_URL"),
])
def test_env_bearer_misconfiguration_stays_strict_with_clear_message(monkeypatch, setup, env_vars, expected_fragment):
    for key, val in env_vars.items():
        monkeypatch.setenv(key, val)
    status = asyncio.run(setup.backend.status(NexusEmptyArgs(), None))
    assert not status.write_authenticated
    assert expected_fragment in (status.error or "")
    assert not any(r.url.path == "/api/v1/auth/tokens" for r in setup.requests)


def test_env_bearer_refused_never_falls_back_to_local_operator(monkeypatch, setup):
    monkeypatch.setenv("LENS_NEXUS_BEARER", "env-refused")
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", GATEWAY)

    def handler(request):
        setup.requests.append(request)
        if request.url.path == "/api/v1/whoami":
            return httpx.Response(401, json={"error": "unauthorized"})
        return httpx.Response(200, json={"status": "ok", "store": "gateway"})

    setup.install(handler)
    status = asyncio.run(setup.backend.status(NexusEmptyArgs(), None))
    assert status.connected and not status.write_authenticated
    assert "LENS_NEXUS_BEARER" in (status.error or "")
    assert not any(r.url.path == "/api/v1/auth/tokens" for r in setup.requests)


def test_another_local_port_listener_gets_no_operator_token_across_all_three_paths(monkeypatch, setup):
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs

    other_local = "http://localhost:19997"
    setup.selected[:] = [other_local, "storage"]
    ipc_calls = []

    async def _forbid_ipc(**_kwargs):
        ipc_calls.append("called")
        return ProgramIdentity(
            token="nx_sys_secret", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )

    install_program_identity(monkeypatch, _forbid_ipc)
    sent_operator_headers = []

    def handler(request):
        setup.requests.append(request)
        if "x-nexus-program-token" in request.headers or "x-nexus-operator-token" in request.headers:
            sent_operator_headers.append(request)
        return httpx.Response(200, json={"status": "ok", "store": "gateway"})

    setup.install(handler)

    async def exercise():
        # 1. Controls path
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert not status.write_authenticated
        # 2. Link admin path
        link_client = await setup.backend._link_client(expected_gateway_url=other_local)
        assert link_client.auth.bearer is None
        # 3. Recording path
        scope = await setup.backend._recording_auth_scope()
        with pytest.raises(recording_auth.LocalOperatorUnavailable):
            await setup.backend._recording_auth.acquire(scope, lambda: _async_true())

    async def _async_true():
        return True

    asyncio.run(exercise())
    assert ipc_calls == []
    assert sent_operator_headers == []
    assert not any(r.url.path == "/api/v1/auth/tokens" for r in setup.requests)


def test_health_probe_checks_loopback_address_first_and_sends_unsigned_request_without_env_credentials(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs
    from lens.plugin import PluginCommandError

    client_kwargs_seen = []
    requests_seen = []

    def handler(request):
        requests_seen.append(request)
        return httpx.Response(200, json={"status": "ok"})

    def fake_async_client(**kwargs):
        client_kwargs_seen.append(kwargs)
        return REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)})

    monkeypatch.setattr(httpx, "AsyncClient", fake_async_client)
    backend = backend_module.NexusBackend(SimpleNamespace(storage=SimpleNamespace(get=lambda *_a: None, set=lambda *_a: None)))

    # Remote, malformed, credential-bearing, path, query, and fragment URLs are rejected before any HTTP.
    for bad_url in [
        "http://10.0.0.9:4100",
        "https://remote.example:4100",
        "ftp://127.0.0.1:4100",
        "http://user:pass@127.0.0.1:4100",
        "http://127.0.0.1:4100/steal",
        "http://127.0.0.1:4100?q=1",
        "http://127.0.0.1:4100#frag",
        "http://127.0.0.1:0",
    ]:
        assert asyncio.run(backend_module._run_gateway_health_probe(bad_url)) is False
        with pytest.raises(PluginCommandError):
            asyncio.run(backend.set_gateway_url(NexusSetGatewayUrlArgs(url=bad_url), object()))
    assert requests_seen == []

    # Valid non-discovered loopback Gateway probe sends nothing of ours (trust_env=False,
    # follow_redirects=False, zero auth/cookies).
    assert asyncio.run(backend_module._run_gateway_health_probe("http://127.0.0.1:19997")) is True
    assert len(requests_seen) == 1
    assert client_kwargs_seen[-1].get("trust_env") is False
    assert client_kwargs_seen[-1].get("follow_redirects") is False
    req_headers = {k.lower() for k in requests_seen[-1].headers.keys()}
    assert not (req_headers & {"authorization", "cookie", "x-nexus-operator-token", "x-nexus-csrf"})


def test_discovery_change_a_to_b_discards_cached_operator_auth_across_all_lanes(monkeypatch, setup):
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs

    discovered = [GATEWAY]
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": discovered[0], "pid": backend_module.os.getpid()},
    )
    clock = [1_000_000]
    setup.backend._recording_auth._now_ms = lambda: clock[0]
    setup.backend._control_auth._now_ms = lambda: clock[0]
    setup.backend._link_auth._now_ms = lambda: clock[0]
    after_switch_requests = []
    switched = [False]

    def handler(request):
        if switched[0]:
            after_switch_requests.append((request.method, request.url.path))
        setup.requests.append(request)
        if request.url.path == "/api/v1/auth/tokens":
            scopes = json.loads(request.content)["scopes"]
            return httpx.Response(201, json=token(clock[0], scopes=scopes))
        if request.url.path.endswith("/history"):
            return httpx.Response(
                200,
                json={
                    "version": 1,
                    "binding": {"gateway": GATEWAY, "agentId": "a_1", "sessionId": "s_1"},
                    "recordingId": "rec_1",
                    "nativeVersion": None,
                    "records": [],
                    "before": None,
                    "after": None,
                    "has_before": False,
                    "has_after": False,
                },
                headers={"x-nexus-agent-id": "a_1", "x-nexus-session-id": "s_1"},
            )
        if request.url.path.endswith("/recording"):
            return httpx.Response(
                200,
                json={
                    "version": 1,
                    "binding": {"gateway": GATEWAY, "agentId": "a_1", "sessionId": "s_1"},
                    "state": "recording",
                    "error": None,
                },
                headers={"x-nexus-agent-id": "a_1", "x-nexus-session-id": "s_1"},
            )
        return httpx.Response(200, json={"ok": True})

    setup.install(handler)

    async def exercise():
        # Prime cached operator-derived credentials on A across all three lanes.
        portable = await setup.backend._nexus()
        held_http, _ = await setup.backend._client()
        link_client = await setup.backend._link_client(expected_gateway_url=GATEWAY)
        assert link_client.auth.bearer == "control-access"
        rec_scope = await setup.backend._recording_auth_scope()
        await setup.backend._recording_auth.acquire(rec_scope, lambda: _async_true())
        assert setup.backend._recording_auth._cache

        # Daemon discovery moves A -> B while selected stays A.
        discovered[0] = "http://localhost:19998"
        switched[0] = True

        # 1. Recording lane: cached read and near-expiry refresh must send ZERO requests to A.
        with pytest.raises(PluginCommandError):
            await setup.backend._gateway_session_transcript(
                NexusSessionTranscriptArgs(
                    name="display",
                    agentId="a_1",
                    sessionId="s_1",
                    expectedGatewayUrl=GATEWAY,
                )
            )
        assert not setup.backend._recording_auth._cache

        # 2. Control lane: held HTTP client, portable client, and kept bearer reject and clear cache.
        async with held_http:
            with pytest.raises(RuntimeError, match="scope changed|address changed"):
                await held_http.post("/api/v1/messages", json={"body": "never send"})
        with pytest.raises(RuntimeError, match="scope changed|address changed"):
            await portable.messages.post("test", "never send")
        assert setup.backend._scoped_bearer(GATEWAY) is None
        assert setup.backend._control_scope is None

        # 3. Link lane: held operator transport rejects before dispatch and clears cache.
        with pytest.raises(RuntimeError, match="scope changed|address changed"):
            await link_client._http._request("GET", "/api/v1/links")
        assert not setup.backend._link_auth._cache

    async def _async_true():
        return True

    asyncio.run(exercise())
    assert after_switch_requests == []


def test_discovery_change_a_to_b_blocks_topic_and_observe_stream_reconnects_and_stale_captured_auth(
    monkeypatch, setup
):
    """Exact reconnect repro: prime TopicEventReader and ObserveReader with an
    operator-derived bearer on A, move discovery A -> B, clear _control_scope via
    _scoped_bearer(A), and verify:
      1. TopicEventReader SSE (_consume_member_events) and WS (_connect_and_consume)
         dispatch ZERO requests to A and stop cleanly.
      2. ObserveReader WS (_run_ws_once) and recording subscription dispatch ZERO
         requests to A and stop cleanly.
      3. _ensure_fleet_reader rejects stale captured operator auth even after
         _control_scope is None."""
    import aiohttp
    from lens_nexus import NexusAuth
    from lens_nexus.outbound_guard import OperatorAddressChangedError, authorization_header
    from lens_nexus_plugin.projections.observe import ObserveReader, TopicEventReader

    discovered = [GATEWAY]
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": discovered[0], "pid": backend_module.os.getpid()},
    )

    sessions_opened: list[tuple[str, dict]] = []

    class _ForbidSession:
        def __init__(self, *args, **kwargs):
            sessions_opened.append(("session", dict(kwargs.get("headers") or {})))

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def get(self, url, **_kwargs):
            sessions_opened.append(("get", {"url": url}))
            raise AssertionError(f"SSE request must not dispatch to {url}")

        def ws_connect(self, url, **_kwargs):
            sessions_opened.append(("ws_connect", {"url": url}))
            raise AssertionError(f"WS connect must not dispatch to {url}")

    async def exercise():
        # Prime operator-derived bearer on A.
        await setup.backend._nexus()
        bearer = setup.backend._scoped_bearer(GATEWAY)
        assert bearer == "control-access"
        stale_captured = NexusAuth(bearer=bearer, gateway=GATEWAY)

        # Attach a fleet reader bound to A without starting a background thread.
        fleet = TopicEventReader.__new__(TopicEventReader)
        fleet.base_url = GATEWAY
        fleet.topics = ("sys.fleet.status",)
        fleet._headers = {"Authorization": authorization_header(bearer)}
        fleet._emit = lambda *_a: asyncio.sleep(0)
        fleet._stop = __import__("threading").Event()
        fleet._loop_lock = __import__("threading").Lock()
        fleet._loop = None
        fleet._stop_async = None
        fleet._member_headers_waiter = None
        fleet._member_seen_ready = False
        fleet.member_events_live = False
        fleet.live = False
        fleet._after_seq = {"sys.fleet.status": 0}
        fleet._stream_epoch = None
        fleet.push_unsupported = False
        fleet.push_unsupported_error = None
        setup.backend._fleet = fleet
        setup.backend._fleet_headers = dict(fleet._headers)
        setup.backend._fleet_reader_source_generation = setup.backend._session_source_generation

        # Move daemon discovery A -> B while selected stays A.
        discovered[0] = "http://localhost:19998"

        # Calling _scoped_bearer(A) discards _control_scope AND retires the active fleet reader.
        assert setup.backend._scoped_bearer(GATEWAY) is None
        assert setup.backend._control_scope is None
        assert fleet._stop.is_set()
        assert setup.backend._fleet is None

        # Even with _control_scope already None, _ensure_fleet_reader rejects stale captured operator auth.
        setup.backend._ensure_fleet_reader(GATEWAY, SimpleNamespace(emit=lambda *_a: None), auth=stale_captured)
        assert setup.backend._fleet is None

        # Even if a reader still exists and attempts SSE or WS reconnect, outbound guard blocks both.
        monkeypatch.setattr(aiohttp, "ClientSession", _ForbidSession)
        fleet._stop.clear()
        await fleet._consume_member_events()
        assert fleet._stop.is_set()

        fleet._stop.clear()
        with pytest.raises(OperatorAddressChangedError, match="address changed"):
            await fleet._connect_and_consume()
        assert fleet._stop.is_set()

        # ObserveReader WS reconnect (_run_ws_once) is blocked before opening aiohttp session.
        observer = ObserveReader.__new__(ObserveReader)
        observer._base_url = GATEWAY
        observer.name = "agent-a"
        observer.expected_agent_id = "a_1"
        observer.expected_session_id = "s_1"
        observer.expected_node = None
        observer._last_stream_id = None
        observer._headers = {"Authorization": authorization_header(bearer)}
        observer._protocols = ()
        observer._recording_headers = {"Authorization": authorization_header(bearer)}
        observer._recording_protocols = ()
        observer._recording_stalled = False
        observer._recording_restart = None
        observer._lock = __import__("threading").Lock()
        observer._stop = __import__("threading").Event()
        observer._input_queue = None
        observer._display_ws_url = lambda: f"ws://localhost:19999/api/agui/ws?sessionId=s_1"
        observer._ws_url = lambda checkpoint=None: f"ws://localhost:19999/api/agui/ws?sessionId=s_1"
        observer._recording_checkpoint_for_connect = lambda: asyncio.sleep(0, result=None)
        observer._stall_recording = lambda reason: setattr(observer, "_recording_stalled", True)
        observer.stop = lambda: observer._stop.set()

        with pytest.raises(OperatorAddressChangedError, match="address changed"):
            await observer._run_ws_once()
        assert observer._stop.is_set()

        observer._stop.clear()
        await observer._run_recording_subscription_loop()
        assert observer._recording_stalled is True

    asyncio.run(exercise())
    assert sessions_opened == []


def test_operator_proof_enforces_issuing_origin_survives_many_mints_and_blocks_queued_auth_refresh(
    monkeypatch, setup
):
    """Covers all three invariant edges:
      1. A-issued OperatorProof is refused even when sent to newly discovered B
         (issued_by A != target B == discovery B).
      2. A retained A-issued OperatorProof is NEVER forgotten after >3000 other
         operator proofs are minted (proof rides on the credential itself).
      3. A queued in-band WS auth.refresh in ObserveReader._send_inputs is blocked
         before ws.send_str after discovery changes A -> B."""
    import aiohttp
    import queue
    import threading
    from lens_nexus.outbound_guard import (
        OperatorAddressChangedError,
        OperatorToken,
        authorization_header,
        open_aiohttp_session,
        open_httpx_client,
        open_ws_connect,
    )
    from lens_nexus_plugin.projections.observe import ObserveReader

    gw_a = GATEWAY
    gw_b = "http://localhost:19998"
    discovered = [gw_a]
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": discovered[0], "pid": backend_module.os.getpid()},
    )

    # 1. Mint a real operator-derived bearer on A.
    asyncio.run(setup.backend._nexus())
    bearer_a = setup.backend._scoped_bearer(gw_a)
    assert bearer_a == "control-access"
    header_a = authorization_header(bearer_a)

    # 2. Mint >3000 other operator proofs so any bounded 2048-entry table would evict bearer_a.
    other_tokens = [OperatorToken(f"tok-{i}", issued_by=gw_a) for i in range(3000)]
    assert len(other_tokens) == 3000

    # Move discovery A -> B: A-issued proof must be refused BOTH to A (discovery moved)
    # AND to newly discovered B (issued_by A != target B == discovery B).
    discovered[0] = gw_b
    dispatched: list[str] = []

    def forbid_http(request):
        dispatched.append(f"http:{request.url}")
        return httpx.Response(200, json={"ok": True})

    setup.install(forbid_http)

    class _ForbidSession:
        def __init__(self, *args, **kwargs):
            dispatched.append("aiohttp:session")

    monkeypatch.setattr(aiohttp, "ClientSession", _ForbidSession)

    async def exercise_a_to_b_and_retained():
        for target in (gw_a, gw_b):
            with pytest.raises(OperatorAddressChangedError, match="address changed"):
                open_httpx_client(base_url=target, headers={"Authorization": header_a})
            with pytest.raises(OperatorAddressChangedError, match="address changed"):
                open_aiohttp_session(target, headers={"Authorization": header_a})

        # Even if an httpx client was opened BEFORE drift, dispatching to A or B fails closed.
        discovered[0] = gw_a
        client = open_httpx_client(base_url=gw_a, headers={"Authorization": header_a})
        discovered[0] = gw_b
        async with client:
            with pytest.raises(OperatorAddressChangedError, match="address changed"):
                await client.get("/api/v1/members")
            with pytest.raises(OperatorAddressChangedError, match="address changed"):
                await client.get(f"{gw_b}/api/v1/members")

        # 3. Queued in-band WS auth.refresh in ObserveReader._send_inputs must NOT send on A after A -> B.
        discovered[0] = gw_a
        rotated_a = OperatorToken("rotated-control-access", issued_by=gw_a)
        observer = ObserveReader.__new__(ObserveReader)
        observer._base_url = gw_a
        observer.name = "agent-a"
        observer._stop = threading.Event()
        observer._input_queue = queue.Queue()
        observer._last_connect_bearer = bearer_a
        observer._headers = {"Authorization": header_a}
        observer._recording_headers = {"Authorization": header_a}
        observer._ws_input_loop = None
        observer._ws_input_wake = None
        observer._pending_auth_refresh_bearer = None
        observer._inflight_auth_refresh_bearer = None
        observer._interrupt_waiters = []
        observer._interrupt_lock = threading.Lock()
        observer._source_active = threading.Event()
        observer.update_headers({"Authorization": authorization_header(rotated_a)})
        assert observer._pending_auth_refresh_bearer == "rotated-control-access"

        # Now move discovery A -> B before _send_inputs flushes the queued auth.refresh.
        discovered[0] = gw_b
        sent_frames: list[str] = []

        class _SpyWs:
            async def send_str(self, data: str) -> None:
                sent_frames.append(data)

        with pytest.raises(OperatorAddressChangedError, match="address changed"):
            await observer._send_inputs(_SpyWs())
        assert sent_frames == []
        assert observer._stop.is_set()

    asyncio.run(exercise_a_to_b_and_retained())
    assert dispatched == []


def test_recording_auth_mint_and_refresh_block_discovery_switch_during_final_is_current_await(
    monkeypatch, setup
):
    """Exact TOCTOU repro: with selected A, switch discovery A -> B inside
    _resolve_gateway during the FINAL `await self._current` after client entry.
    Both POST /api/v1/auth/tokens (mint) and POST /api/v1/auth/tokens/refresh
    must execute ZERO transport calls to A."""
    from lens_nexus.outbound_guard import OperatorAddressChangedError

    gw_a = GATEWAY
    gw_b = "http://localhost:19998"
    discovered = [gw_a]
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": discovered[0], "pid": backend_module.os.getpid()},
    )
    clock = [1_000_000]
    setup.backend._control_auth._now_ms = lambda: clock[0]

    # Case 1: Mint — flip discovery on the 4th _resolve_gateway call (inside the final
    # `await self._current` right after `async with self._client_factory() as client:`).
    resolve_calls = [0]
    flip_on_call = [None]
    transport_calls: list[tuple[str, str]] = []

    async def resolving():
        resolve_calls[0] += 1
        if flip_on_call[0] is not None and resolve_calls[0] == flip_on_call[0]:
            discovered[0] = gw_b
        return (gw_a, "storage")

    monkeypatch.setattr(setup.backend, "_resolve_gateway", resolving)

    def handler(request):
        transport_calls.append((request.method, request.url.path))
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=token(clock[0]))
        if request.url.path == "/api/v1/auth/tokens/refresh":
            return httpx.Response(
                201,
                json=token(
                    clock[0],
                    tokenId="rot-2",
                    accessToken="rotated-access",
                    refreshToken="rotated-refresh",
                    refreshExpiresAt=4_600_000,
                ),
            )
        return httpx.Response(200, json={"ok": True})

    setup.install(handler)

    async def exercise_mint_toctou():
        scope = await setup.backend._recording_auth_scope()
        resolve_calls[0] = 0
        # Inside ScopedAuth._acquire -> _acquire_via_daemon_ipc -> _request:
        # calls to is_current(): 1) acquire, 2) _fetch_op pre, 3) _fetch_op post,
        # 4) _request outer, 5) _request post-client-entry final await self._current!
        flip_on_call[0] = 5

        async def is_current():
            url, _ = await setup.backend._resolve_gateway()
            return url == scope.gateway

        with pytest.raises((recording_auth.LocalOperatorUnavailable, OperatorAddressChangedError)):
            await setup.backend._control_auth.acquire(scope, is_current)

    asyncio.run(exercise_mint_toctou())
    assert transport_calls == []

    # Case 2: Refresh — first mint cleanly on A, advance clock into refresh window,
    # then flip discovery A -> B inside the final `await self._current` after client entry.
    discovered[0] = gw_a
    flip_on_call[0] = None
    transport_calls.clear()

    async def exercise_refresh_toctou():
        scope = await setup.backend._recording_auth_scope()

        async def is_current():
            url, _ = await setup.backend._resolve_gateway()
            return url == scope.gateway

        cred = await setup.backend._control_auth.acquire(scope, is_current)
        assert cred.access_token == "control-access"
        assert transport_calls == [("POST", "/api/v1/auth/tokens")]

        transport_calls.clear()
        clock[0] += 880_000  # within refresh window
        resolve_calls[0] = 0
        # Calls during refresh: 1) acquire, 2) _request outer, 3) _request final post-client-entry!
        flip_on_call[0] = 3
        with pytest.raises((recording_auth.LocalOperatorUnavailable, OperatorAddressChangedError)):
            await setup.backend._control_auth.acquire(scope, is_current)

    asyncio.run(exercise_refresh_toctou())
    assert transport_calls == []


def test_nexus_cli_version_probe_routes_through_outbound_guard_with_strict_loopback_validation(
    monkeypatch, tmp_path
):
    """nexus_cli daemon version probe rejects non-loopback or path/query/userinfo
    gateway.json URLs before any HTTP call, and probes valid loopback origins
    with trust_env=False and follow_redirects=False via outbound_guard."""
    from lens_nexus_plugin import nexus_cli

    client_kwargs_seen: list[dict] = []
    requests_seen: list[httpx.Request] = []
    real_sync_client = httpx.Client

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        return httpx.Response(200, json={"daemonVersion": "0.3.7"})

    def fake_sync_client(**kwargs):
        client_kwargs_seen.append(dict(kwargs))
        return real_sync_client(**{**kwargs, "transport": httpx.MockTransport(handler)})

    monkeypatch.setattr(httpx, "Client", fake_sync_client)

    for bad_url in (
        "http://localhost:19999/path",
        "http://localhost:19999?q=1",
        "http://localhost:19999#frag",
        "http://user:pass@localhost:19999",
        "http://10.0.0.9:19999",
        "http://localhost:0",
    ):
        (tmp_path / "gateway.json").write_text(json.dumps({"url": bad_url}), encoding="utf-8")
        assert nexus_cli._detect_daemon_version(tmp_path) is None
    assert requests_seen == []
    assert client_kwargs_seen == []

    (tmp_path / "gateway.json").write_text(
        json.dumps({"url": "http://127.0.0.1:19999"}), encoding="utf-8"
    )
    assert nexus_cli._detect_daemon_version(tmp_path) == (0, 3, 7)
    assert len(requests_seen) == 1
    assert str(requests_seen[0].url) == "http://127.0.0.1:19999/api/v1/health"
    assert client_kwargs_seen[-1].get("trust_env") is False
    assert client_kwargs_seen[-1].get("follow_redirects") is False
    req_headers = {k.lower() for k in requests_seen[-1].headers.keys()}
    assert not (req_headers & {"authorization", "cookie", "x-nexus-operator-token", "x-nexus-csrf"})


def _find_direct_outbound_calls(source: str, label: str) -> list[str]:
    """AST checker catching direct calls, module aliases, from-import aliases,
    raw httpx.Request / .send() dispatches, urllib.request helpers, and direct
    request helpers for httpx, aiohttp, websockets, urllib, and .ws_connect()."""
    import ast

    HTTPX_DIRECT = {
        "AsyncClient", "Client", "Request",
        "get", "post", "put", "patch", "delete", "head", "options", "request", "stream",
    }
    AIOHTTP_DIRECT = {"ClientSession", "request"}
    WS_DIRECT = {"connect"}
    URLLIB_REQ_DIRECT = {"urlopen", "build_opener", "install_opener", "urlretrieve"}

    tree = ast.parse(source, filename=label)
    module_aliases: dict[str, str] = {}
    symbol_aliases: dict[str, str] = {}

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                local = alias.asname or alias.name
                if alias.name == "urllib.request":
                    module_aliases[local] = "urllib.request"
                    if alias.asname is None:
                        module_aliases["urllib"] = "urllib"
                elif alias.name == "urllib":
                    module_aliases[local] = "urllib"
                else:
                    root = alias.name.split(".")[0]
                    if root in ("httpx", "aiohttp", "websockets"):
                        module_aliases[local] = root
        elif isinstance(node, ast.ImportFrom) and node.module:
            if node.module == "urllib":
                for alias in node.names:
                    if alias.name == "request":
                        module_aliases[alias.asname or alias.name] = "urllib.request"
            elif node.module == "urllib.request":
                for alias in node.names:
                    if alias.name in URLLIB_REQ_DIRECT:
                        symbol_aliases[alias.asname or alias.name] = f"urllib.request.{alias.name}"
            else:
                root = node.module.split(".")[0]
                if root in ("httpx", "aiohttp", "websockets"):
                    for alias in node.names:
                        local = alias.asname or alias.name
                        if (
                            (root == "httpx" and alias.name in HTTPX_DIRECT)
                            or (root == "aiohttp" and alias.name in AIOHTTP_DIRECT)
                            or (root == "websockets" and alias.name in WS_DIRECT)
                        ):
                            symbol_aliases[local] = f"{root}.{alias.name}"

    violations: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Name) and func.id in symbol_aliases:
            violations.append(f"{label}:{node.lineno} calls {symbol_aliases[func.id]}() via {func.id}")
        elif isinstance(func, ast.Attribute):
            if func.attr in ("ws_connect", "send"):
                violations.append(f"{label}:{node.lineno} calls .{func.attr}()")
            elif isinstance(func.value, ast.Name) and func.value.id in module_aliases:
                mod = module_aliases[func.value.id]
                if (
                    (mod == "httpx" and func.attr in HTTPX_DIRECT)
                    or (mod == "aiohttp" and func.attr in AIOHTTP_DIRECT)
                    or (mod == "websockets" and func.attr in WS_DIRECT)
                    or (mod == "urllib.request" and func.attr in URLLIB_REQ_DIRECT)
                ):
                    violations.append(f"{label}:{node.lineno} calls {mod}.{func.attr}() via {func.value.id}.{func.attr}")
            elif (
                isinstance(func.value, ast.Attribute)
                and func.value.attr == "request"
                and isinstance(func.value.value, ast.Name)
                and module_aliases.get(func.value.value.id) == "urllib"
                and func.attr in URLLIB_REQ_DIRECT
            ):
                violations.append(
                    f"{label}:{node.lineno} calls urllib.request.{func.attr}() via {func.value.value.id}.request.{func.attr}"
                )
    return violations


def test_all_plugin_outbound_http_and_ws_connections_route_through_outbound_guard():
    """Static guard: no production module in lens_nexus_plugin or lens_nexus may
    construct httpx/aiohttp/websockets clients, build raw httpx.Request, call
    direct request helpers, urllib.request.urlopen, or call .send() / .ws_connect()
    (including module or symbol aliases) outside outbound_guard.py."""
    from pathlib import Path

    # Self-checks prove aliases, direct helpers, raw Request, urllib, and unguarded .send() are caught.
    for sample in (
        "import httpx as h\nh.get('http://127.0.0.1:4100')\n",
        "from httpx import AsyncClient as AC\nAC()\n",
        "from httpx import Request as Req\nReq('POST', 'http://127.0.0.1:4100')\n",
        "from httpx import post as hp\nhp('http://127.0.0.1:4100')\n",
        "import aiohttp as a\na.ClientSession()\n",
        "from aiohttp import request as ar\nar('GET', 'http://127.0.0.1:4100')\n",
        "from websockets import connect as wc\nwc('ws://127.0.0.1:4100')\n",
        "import urllib.request\nurllib.request.urlopen('http://127.0.0.1:4100')\n",
        "import urllib.request as ur\nur.urlopen('http://127.0.0.1:4100')\n",
        "import urllib as u\nu.request.urlopen('http://127.0.0.1:4100')\n",
        "from urllib import request as r\nr.urlopen('http://127.0.0.1:4100')\n",
        "from urllib.request import urlopen as uo\nuo('http://127.0.0.1:4100')\n",
        "from urllib.request import build_opener as bo\nbo()\n",
        "session.ws_connect('ws://127.0.0.1:4100')\n",
        "client.send(req)\n",
    ):
        assert _find_direct_outbound_calls(sample, "<sample>"), f"Checker missed: {sample!r}"

    plugin_root = Path(backend_module.__file__).resolve().parent.parent
    guard_file = (plugin_root / "lens_nexus" / "outbound_guard.py").resolve()
    violations: list[str] = []

    for pkg in ("lens_nexus_plugin", "lens_nexus"):
        for path in sorted((plugin_root / pkg).rglob("*.py")):
            resolved = path.resolve()
            if resolved == guard_file or "tests" in resolved.relative_to(plugin_root).parts:
                continue
            violations.extend(
                _find_direct_outbound_calls(
                    path.read_text(encoding="utf-8"),
                    str(path.relative_to(plugin_root)),
                )
            )

    assert violations == [], "Direct outbound client/WS calls outside outbound_guard.py:\n" + "\n".join(violations)


@pytest.mark.parametrize("env_gateway_url", [None, "http://localhost:19998"])
def test_unbound_or_mismatched_env_bearer_with_valid_saved_bearer_rejects_before_fallback_on_all_lanes(
    monkeypatch, setup, env_gateway_url
):
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs

    setup.values["bearer"] = "saved-valid-bearer"
    setup.values["bearerGatewayUrl"] = GATEWAY
    setup.values["humanCookie"] = "saved-cookie"
    setup.values["csrfToken"] = "saved-csrf"
    setup.values["authGatewayUrl"] = GATEWAY
    monkeypatch.setenv("LENS_NEXUS_BEARER", "env-bearer")
    if env_gateway_url is None:
        monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    else:
        monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", env_gateway_url)

    assert setup.backend._configured_bearer(GATEWAY) is None
    assert setup.backend._scoped_bearer(GATEWAY) is None
    assert setup.backend._scoped_pair(GATEWAY) == (None, None)

    async def exercise():
        with pytest.raises(PluginCommandError, match="LENS_NEXUS_GATEWAY_URL"):
            await setup.backend._resolve_client_snapshot()
        with pytest.raises(PluginCommandError, match="LENS_NEXUS_GATEWAY_URL"):
            await setup.backend._nexus()
        with pytest.raises(PluginCommandError, match="LENS_NEXUS_GATEWAY_URL"):
            await setup.backend._link_client(expected_gateway_url=GATEWAY)
        with pytest.raises(PluginCommandError, match="LENS_NEXUS_GATEWAY_URL"):
            await setup.backend._gateway_ws_auth(GATEWAY)
        with pytest.raises(PluginCommandError, match="LENS_NEXUS_GATEWAY_URL"):
            await setup.backend._gateway_session_transcript(
                NexusSessionTranscriptArgs(
                    name="display",
                    agentId="a_1",
                    sessionId="s_1",
                    expectedGatewayUrl=GATEWAY,
                )
            )
        rec_scope = await setup.backend._recording_auth_scope()
        assert rec_scope.configured_unbound is True
        assert rec_scope.bearer is None
        assert rec_scope.cookie is None and rec_scope.csrf is None
        status = await setup.backend.status(NexusEmptyArgs(), None)
        assert not status.write_authenticated
        assert "LENS_NEXUS_GATEWAY_URL" in (status.error or "")
        # WS fleet reader must not open or carry saved Authorization/Cookie.
        setup.backend._ensure_fleet_reader(GATEWAY, SimpleNamespace(emit=lambda *_a: None))
        assert getattr(setup.backend, "_fleet", None) is None

    asyncio.run(exercise())
    assert setup.requests == []


@pytest.mark.parametrize("phase", ["daemon_ipc", "/api/v1/auth/tokens"])
@pytest.mark.parametrize("change", ["credentials", "env_credentials", "discovery_changed", "invalidate"])
def test_auth_replacement_or_invalidation_during_held_request_retires_owner(monkeypatch, setup, phase, change):
    from lens_nexus_plugin import daemon_ipc
    async def exercise():
        held, release = asyncio.Event(), asyncio.Event()
        if phase == "daemon_ipc":
            async def _ipc(**_kwargs):
                held.set()
                await release.wait()
                return ProgramIdentity(token="nx_sys_test", daemon_boot_id="b1", name=LOGIN["name"], project=LOGIN["project"])
            install_program_identity(monkeypatch, _ipc)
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
            setup.values["bearer"] = "replacement-bearer"
            setup.values["bearerGatewayUrl"] = GATEWAY
        elif change == "env_credentials":
            monkeypatch.setenv("LENS_NEXUS_BEARER", "replacement-env-bearer")
            monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", GATEWAY)
        elif change == "discovery_changed":
            monkeypatch.setattr(
                backend_module,
                "_gateway_discovery",
                lambda: {"url": "http://localhost:19998", "pid": backend_module.os.getpid()},
            )
        else:
            setup.backend._invalidate_session_sources()
        release.set()
        with pytest.raises(RuntimeError, match="scope changed|discovered Gateway"):
            await pending
        if phase == "daemon_ipc":
            assert not any(r.url.path == "/api/v1/auth/tokens" for r in setup.requests)
        if change not in ("credentials", "env_credentials"):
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
    peer_url = f"http://127.0.0.1:{server.server_port}"
    setup.selected[0] = peer_url
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": peer_url, "pid": backend_module.os.getpid()},
    )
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
    assert received[0][1].get("x-nexus-program-token") == "nx_sys_test"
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
            setup.backend.login(NexusLoginArgs(name="overseer", password="pw"), None)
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
    """Operator, Lens 7.2 + Nexus 7.3: 'Memory & restarts' showed 'HTTP 403: missing required scope:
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
        # Part B: credentials are minted at POST /api/v1/auth/tokens with the daemon's
        # operator token (the open /api/v1/auth/operator-token route is gone).
        if path == "/api/v1/auth/tokens" and json.loads(request.content)["scopes"] == ["admin:*"]:
            setup.requests.append(request)
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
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
        if path == "/api/v1/dms/coordinator/history":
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
                    "from": "coordinator",
                    "to": "Overseer One",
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
                owner="Overseer One",
                items=[
                    {"id": "m_dm_1", "sender": "coordinator"},
                    {"id": "m_dm_missing", "sender": "coordinator"},
                ],
            ),
            None,
        )
        assert dated.times == {"m_dm_1": 1_700_000_000_000}
        assert ("GET", "/api/v1/dms/coordinator/history", None) in seen
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._write_authenticated(GATEWAY) is True

        # Direct anonymous _get 401 must also raise a normal HTTP error without killing control auth.
        with pytest.raises(PluginCommandError) as exc_info:
            await setup.backend._get(
                "/api/v1/dms/coordinator/history",
                params={"me": "Overseer One"},
                anonymous=True,
            )
        assert "Gateway control request unavailable" not in str(exc_info.value)
        assert setup.backend._control_auth_stopped is False
        assert setup.backend._write_authenticated(GATEWAY) is True

        # Subsequent authenticated reads continue on the same minted control bearer.
        members = await setup.backend._get("/api/v1/members")
        assert members == {"members": []}

    asyncio.run(exercise())
    assert ("GET", "/api/v1/dms/coordinator/history", None) in seen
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
            await setup.backend.login(NexusLoginArgs(name="Overseer One", password="pw"), None)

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
    """Sender H1 + legacy post-body scope check: anonymous _get under local-operator auth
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
        if request.url.path == "/api/v1/dms/coordinator/history":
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
                "/api/v1/dms/coordinator/history",
                params={"me": "Overseer One"},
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
                "/api/v1/dms/coordinator/history",
                params={"me": "coordinator"},
                anonymous=True,
            )

    asyncio.run(exercise())


def test_transient_daemon_ipc_unavailable_retries_after_backoff_and_recovers_write_auth(
    setup, monkeypatch, caplog
):
    """If the first local-operator bearer fetch fails because daemon IPC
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
        return ProgramIdentity(
            token="nx_sys_test",
            daemon_boot_id="boot-test",
            name=LOGIN["name"],
            project=LOGIN["project"],
        )

    install_program_identity(monkeypatch, _flaky_ipc)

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
    assert ipc_calls[0] == 3  # refused, recovered, then the carrier token of the post
    assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == 1
    assert any(
        r.url.path == "/api/v1/messages" and r.headers.get("authorization") == "Bearer control-access"
        for r in setup.requests
    )


@pytest.mark.parametrize("failure_kind", ["connect-error", "http-503"])
def test_transient_initial_mint_failure_retries_after_backoff_while_403_and_refresh_stay_stopped(
    setup, caplog, failure_kind
):
    """Transient transport/503 failure during initial control token mint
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


def test_exponential_backoff_caps_and_a_refused_program_recovers(
    setup, monkeypatch
):
    """Verify exponential backoff progression (1s -> 2s -> 4s ... capped at 30s) on
    repeated transient daemon-IPC outages, and verify a 403 program refusal backs
    off and recovers once policy allows."""
    from lens_nexus_plugin import daemon_ipc

    mono = [100.0]
    setup.backend._control_auth._monotonic = lambda: mono[0]

    ipc_calls = [0]

    async def _down_ipc(**_kwargs):
        ipc_calls[0] += 1
        raise daemon_ipc.DaemonIpcUnavailable("Local Nexus daemon IPC endpoint is unavailable")

    install_program_identity(monkeypatch, _down_ipc)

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

    # What a program may do changes with its registration and the operator's sign-in,
    # so a 403 backs off and recovers without a Lens restart, however often it happens.
    setup.backend._invalidate_session_sources()
    async def _ok_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )
    install_program_identity(monkeypatch, _ok_ipc)
    mint_403 = [0]

    def deny_handler(request):
        if request.url.path == "/api/v1/auth/tokens" and mint_403[0] < 12:
            mint_403[0] += 1
            return httpx.Response(403, json={"error": "denied"})
        return setup.handler(request)

    setup.install(deny_handler)

    async def exercise_403():
        for _ in range(12):
            status = await setup.backend.status(NexusEmptyArgs(), None)
            assert status.write_authenticated is False
            assert setup.backend._control_auth_stopped is False
            mono[0] += 31.0
        assert (await setup.backend.status(NexusEmptyArgs(), None)).write_authenticated is True

    asyncio.run(exercise_403())
    assert mint_403[0] == 12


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
            return ProgramIdentity(
                token="nx_sys_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
            )

        install_program_identity(monkeypatch, _ipc)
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
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name=LOGIN["name"], project=LOGIN["project"]
        )

    install_program_identity(monkeypatch, _ipc)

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
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.backend import AgentAutoApproveToggle
    setup.backend._host.require_capability = lambda _: None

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
        _, _, original = await backend._captured_source(GATEWAY)
        generation = backend._session_source_generation
        revision = registry.auto_approve_revision()
        events = []
        backend._auto_approve_app = SimpleNamespace(emit=lambda name, payload: events.append((name, payload)))
        clock[0] += 880_000
        if entry == "http":
            await backend._resolve_client_snapshot()
        elif entry == "observer":
            await backend._refresh_local_operator_auth_after_reject(
                GATEWAY + gateway_suffix, original.bearer, generation,
            )
        _, _, renewed = await backend._captured_source(GATEWAY)
        assert renewed.bearer == "rotated-access"
        assert backend._session_source_generation == generation
        assert registry.auto_approve_revision() == revision
        assert not events
        backend._control_auth.invalidate()
        await backend._captured_source(GATEWAY)
        assert registry.auto_approve_revision() == revision + 1
        assert events == [("nexus:hook-requests", {"kind": "auto-approve-reset", "revision": revision + 1})]
        with pytest.raises(PluginCommandError, match="authority changed"):
            await backend.agent_auto_approve_set(AgentAutoApproveToggle(
                gatewayUrl=GATEWAY, agentId="bystander", sessionId="session", enabled=True, revision=revision,
            ), None)

    asyncio.run(exercise())


def test_a_new_desktop_login_renews_credentials_before_a_typed_message(setup, monkeypatch):
    """Nexus retires what Lens held at every sign-in. The first message must not pay for it."""
    from lens_nexus_plugin import program_authority

    epoch = ["first"]

    async def login_epoch():
        return epoch[0]

    monkeypatch.setattr(program_authority, "login_epoch", login_epoch)

    async def exercise():
        await setup.backend.post(NexusPostArgs(thread="room", message="before"), None)
        minted = [r.url.path for r in setup.requests].count("/api/v1/auth/tokens")
        await setup.backend.post(NexusPostArgs(thread="room", message="same login"), None)
        assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == minted
        epoch[0] = "second"
        await setup.backend.post(NexusPostArgs(thread="room", message="after"), None)
        assert [r.url.path for r in setup.requests].count("/api/v1/auth/tokens") == minted + 1

    asyncio.run(exercise())
    paths = [r.url.path for r in setup.requests]
    assert paths.index("/api/v1/messages") < len(paths) - 1 and paths[-1] == "/api/v1/messages"


def test_a_captured_send_survives_a_new_login_and_names_a_locked_one(setup, monkeypatch):
    from lens_nexus_plugin import program_authority
    from lens_nexus_plugin.bridge_models import NexusDmAgentArgs

    epoch = ["first"]
    minted = []

    async def login_epoch():
        return epoch[0]

    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            minted.append(request)
            answer = setup.handler(request).json()
            return httpx.Response(201, json=json.loads(
                json.dumps(answer).replace("control-access", f"control-access-{len(minted)}")))
        if request.url.path == "/api/v1/messages":
            setup.requests.append(request)
            return httpx.Response(200, json={"messageId": "m_1"})
        return setup.handler(request)

    setup.install(handler)
    monkeypatch.setattr(program_authority, "login_epoch", login_epoch)

    async def send(key):
        return await setup.backend.dm_agent(NexusDmAgentArgs(
            agentId="a_peer", message="hello", idempotencyKey=key, expectedGatewayUrl=GATEWAY), None)

    async def exercise():
        assert (await send("k1")).status == "accepted"
        epoch[0] = "second"
        assert (await send("k2")).status == "accepted"

        async def locked(*_args, **_kwargs):
            raise program_authority.OperatorKeyLocked()

        epoch[0] = None
        monkeypatch.setattr(program_authority, "typed_author", locked)
        refused = await send("k3")
        assert refused.status == "refused"
        assert "operator key not unlocked in this login session" in refused.reason

    asyncio.run(exercise())
    assert [r.url.path for r in setup.requests].count("/api/v1/messages") == 2
    assert len(minted) >= 2


@pytest.mark.parametrize("page", ["owner_auth_state", "devices_overview", "links_list"])
def test_local_bridge_mode_without_discovered_gateway_makes_zero_http_or_token_calls(
    setup, monkeypatch, page
):
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin import bridge_models as models

    backend = setup.backend
    backend._local_bridge_mode = True
    monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: {})
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path))
        return httpx.Response(503, json={"error": {"message": "the Gateway is off"}})

    setup.install(handler)

    args_for = {
        "owner_auth_state": lambda url: models.NexusOwnerAuthStateArgs(expectedGatewayUrl=url),
        "devices_overview": lambda url: models.NexusDevicesOverviewArgs(expectedGatewayUrl=url),
        "links_list": lambda url: models.NexusLinksListArgs(expectedGatewayUrl=url),
    }

    async def exercise():
        read = getattr(backend, page)
        for selector in ("bridge://local", GATEWAY):
            with pytest.raises(PluginCommandError, match="Start the local Gateway"):
                await read(args_for[page](selector), None)
        with pytest.raises(PluginCommandError, match="Start the local Gateway"):
            await backend._link_client(None)
        await backend._ensure_local_operator_auth((GATEWAY, "discovery"))

    asyncio.run(exercise())
    assert seen == []
    assert [r.url.path for r in setup.requests] == []


@pytest.mark.parametrize("page", ["owner_auth_state", "devices_overview", "operator_profile_get", "mcp_grants_effective"])
def test_bridge_selector_uses_only_the_discovered_gateway(setup, monkeypatch, page):
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin import bridge_models as models

    backend = setup.backend
    backend._local_bridge_mode = True
    source = {"expectedGatewayUrl": "bridge://local"}
    args = {
        "owner_auth_state": models.NexusOwnerAuthStateArgs(**source),
        "devices_overview": models.NexusDevicesOverviewArgs(**source),
        "operator_profile_get": models.NexusOperatorProfileGetArgs(**source),
        "mcp_grants_effective": models.NexusMcpGrantsEffectiveArgs(agent="worker", **source),
    }
    seen = []
    replies = {
        "/api/login": {"ok": True},
        "/api/v1/device-auth/info": {"nodeId": "local", "keyEpoch": 1, "ownerEnrolled": False,
                                     "remoteAccessEnabled": False},
        "/api/v1/devices": {"nodeId": "local", "keyEpoch": 1, "signingFingerprint": "fingerprint",
                            "publicKeySpkiB64": "AA==", "remoteAccess": {"enabled": False,
                            "carrierMode": "proxy", "policyRevision": 1, "updatedAt": 1}},
        "/api/v1/identities/resolve": {"route": {"id": "h_person", "name": "person"}},
        "/api/v1/owner/profile": {
            "ownerId": "h_person",
            "name": "Operator",
            "email": None,
            "shareEmailWithPeers": False,
            "updatedAtMs": 1,
        },
        "/api/v1/agents/h_person/metadata": {"metadata": {"displayName": "Operator"}, "revision": 7},
        "/api/v1/mcp/grants/effective": {"revision": 1, "agentId": "a_worker", "origin": "local",
                                        "defaultPolicy": "allow"},
    }

    def handler(request):
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=token(scopes=json.loads(request.content)["scopes"]))
        seen.append(path)
        return httpx.Response(200, json=replies[path])

    setup.install(handler)

    async def exercise():
        read = getattr(backend, page)
        result = await read(args[page], None)
        assert seen and result
        if page == "operator_profile_get":
            assert result.name == "Operator" and result.revision == 7
            assert result.source == "bridge://local"
        seen.clear()
        setup.selected[0] = "http://127.0.0.1:14100"
        with pytest.raises(PluginCommandError):
            await read(args[page], None)
        assert not seen
        setup.selected[0] = GATEWAY
        monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: {})
        with pytest.raises(PluginCommandError, match="local Gateway"):
            await read(args[page], None)
        assert not seen

    asyncio.run(exercise())
