"""failing repros on Lens main (f6db13a3f) Python backend & TopicEventReader."""
from __future__ import annotations

import asyncio
from collections import deque
import json
import threading
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module, local_operator_auth, recording_auth
from lens_nexus_plugin.bridge_models import NexusEmptyArgs
from lens_nexus_plugin.projections import observe as observe_mod
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity

GATEWAY = "http://localhost:19999"
SCOPES = [
    "message:read",
    "message:send",
    "agent:read",
    "agent:configure",
    "agent:lifecycle",
    "agent:launch",
    "accounts:read",
    "thread:read",
    "thread:write",
    "search:read",
]
LOGIN = {"name": "Test Operator", "project": "test-project", "mode": "local-operator"}
WHOAMI = {
    "name": "Test Operator",
    "project": "test-project",
    "sessionId": "local-operator",
    "kind": "human",
    "locality": "local",
    "tier": "admin",
}
REAL_CLIENT = httpx.AsyncClient


def test_local_operator_token_rotation_preserves_observers_and_updates_fleet_headers(
    monkeypatch, tmp_path
):
    """At t=14.5m local-operator JWT rotation calls _invalidate_session_sources(retire_control=False),
    which silently stops/clears every ObserveReader without emitting a reconnect signal or rotating
    sourceGeneration, AND leaves self._fleet (TopicEventReader) holding the revoked bearer token."""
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

    clock = [1_000_000]
    values: dict[str, object] = {}
    backend = backend_module.NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, *_args: values.get(key),
                set=lambda key, val: values.__setitem__(key, val)
                if val is not None
                else values.pop(key, None),
            )
        )
    )
    backend._control_auth._now_ms = lambda: clock[0]

    async def resolve():
        return (GATEWAY, "storage")

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="operator", project="test-project"
        )

    install_program_identity(monkeypatch, _fake_ipc)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-1",
                    "familyId": "fam-1",
                    "accessToken": "access-token-1",
                    "refreshToken": "refresh-token-1",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        if path == "/api/v1/auth/tokens/refresh":
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-2",
                    "familyId": "fam-1",
                    "accessToken": "access-token-2",
                    "refreshToken": "refresh-token-2",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )

    # Stub TopicEventReader so no real network socket is opened.
    class _FakeFleetReader:
        def __init__(self, base_url, headers, topics, emit):
            self.base_url = base_url
            self._headers = dict(headers)
            self.topics = topics
            self.stopped = False

        def stop(self):
            self.stopped = True

    monkeypatch.setattr(backend_module, "TopicEventReader", _FakeFleetReader)

    emitted_mutations: list[dict] = []
    backend._observers.set_on_mutation(emitted_mutations.append)

    class _FakeObserver:
        def __init__(self):
            self.stopped = False
            self._base_url = GATEWAY
            self._headers = {"Authorization": "Bearer access-token-1"}
            self._source_active = threading.Event()
            self._source_active.set()

        def update_headers(self, headers):
            self._headers = dict(headers)

        def stop(self):
            self.stopped = True

    fake_observer = _FakeObserver()

    async def exercise():
        # 1. Initial auth mints access-token-1 and starts TopicEventReader + an active ObserveReader.
        await backend._nexus()
        assert backend._scoped_bearer(GATEWAY) == "access-token-1"
        gen_before = backend._session_source_generation
        backend._ensure_fleet_reader(GATEWAY, SimpleNamespace(emit=lambda *a, **kw: None))
        assert backend._fleet is not None
        assert backend._fleet._headers["Authorization"] == "Bearer access-token-1"
        backend._observers._readers[("remote-node", GATEWAY, "s_remote")] = fake_observer

        # 2. Advance 14m35s so local-operator token rotates (access-token-1 -> access-token-2).
        clock[0] += 875_000
        await backend._nexus()
        assert backend._scoped_bearer(GATEWAY) == "access-token-2"
        return gen_before, backend._session_source_generation

    gen_before, gen_after = asyncio.run(exercise())

    observer_still_active = (
        not fake_observer.stopped and len(backend._observers._readers) == 1
    )
    renderer_notified = (len(emitted_mutations) > 0) or (gen_after != gen_before)
    assert observer_still_active or renderer_notified, (
        "T-1082 repro: 14.5m token rotation silently killed active ObserveReader without "
        "notifying renderer or changing sourceGeneration"
    )
    assert fake_observer._headers.get("Authorization") == "Bearer access-token-2"
    assert backend._fleet._headers.get("Authorization") == "Bearer access-token-2", (
        "T-1082 repro: TopicEventReader (_fleet) left holding revoked access-token-1 after rotation"
    )

    # Negative control: actual HTTP 401 auth rejection must still fail closed and stop readers.
    backend._reject_control_auth(401)
    assert fake_observer.stopped is True
    assert len(backend._observers._readers) == 0


def test_topic_event_reader_transient_vs_permanent_subscribe_err():
    """Transient subscribe.err (e.g. SQLITE_BUSY) must trigger recovery, while a
    permanent topic-local refusal (e.g. fleet status unavailable on this gateway)
    must NOT tear down the multiplexed socket."""
    reader = observe_mod.TopicEventReader.__new__(observe_mod.TopicEventReader)
    reader.topics = (observe_mod.FLEET_STATUS_TOPIC, "sys.dm.coordinator")
    reader._after_seq = {t: 0 for t in reader.topics}
    emitted: list[dict] = []

    async def emit(ev: dict):
        emitted.append(ev)

    reader._emit = emit

    # Permanent topic-local refusal must NOT raise/close the socket.
    permanent_payload = json.dumps(
        {
            "t": "subscribe.err",
            "topic": observe_mod.FLEET_STATUS_TOPIC,
            "error": "fleet status push unavailable on this gateway",
        }
    )
    asyncio.run(reader._consume(permanent_payload))
    assert emitted == []

    # Transient SQLITE_BUSY without an active socket raises for reconnect recovery.
    transient_payload = json.dumps(
        {"t": "subscribe.err", "topic": "sys.dm.coordinator", "error": "SQLITE_BUSY"}
    )
    with pytest.raises(RuntimeError, match="SQLITE_BUSY"):
        asyncio.run(reader._consume(transient_payload))


@pytest.mark.loopback
def test_real_socket_permanent_topic_refusal_keeps_dm_live_and_recovers_transient_sqlite_busy(
    monkeypatch,
):
    """Real loopback WebSocket control (Reviewer hold):
    - Permanent topic refusal on sys.fleet.status does NOT close the socket or retry.
    - Healthy sys.messages.dm event delivers uninterrupted on connection #1.
    - Transient SQLITE_BUSY on sys.messages.thread recovers via in-place resubscribe
      on the SAME socket without dropping healthy topics or retrying the permanent refusal.
    """
    from aiohttp import web

    monkeypatch.setattr(observe_mod, "_TOPIC_RESUBSCRIBE_BASE_S", 0.05)

    async def check():
        connections = 0
        subscribe_counts: dict[str, int] = {}
        emitted: list[dict] = []
        both_delivered = asyncio.Event()

        async def websocket(request):
            nonlocal connections
            connections += 1
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for message in ws:
                frame = message.json()
                if frame.get("t") != "subscribe":
                    continue
                topic = frame.get("topic")
                subscribe_counts[topic] = subscribe_counts.get(topic, 0) + 1
                if topic == observe_mod.FLEET_STATUS_TOPIC:
                    await ws.send_json(
                        {
                            "t": "subscribe.err",
                            "topic": topic,
                            "error": "fleet status push unavailable on this gateway",
                        }
                    )
                elif topic == "sys.messages.dm":
                    await ws.send_json({"t": "subscribe.ack", "topic": topic})
                    await ws.send_json(
                        {
                            "type": "developer.event",
                            "event": {
                                "topic": topic,
                                "kind": "message.dm",
                                "seq": 1,
                                "body": "healthy dm while fleet refused",
                            },
                        }
                    )
                elif topic == "sys.messages.thread":
                    if subscribe_counts[topic] == 1:
                        await ws.send_json(
                            {
                                "t": "subscribe.err",
                                "topic": topic,
                                "error": "SQLITE_BUSY: database is locked",
                            }
                        )
                    else:
                        await ws.send_json({"t": "subscribe.ack", "topic": topic})
                        await ws.send_json(
                            {
                                "type": "developer.event",
                                "event": {
                                    "topic": topic,
                                    "kind": "message.thread",
                                    "seq": 1,
                                    "body": "recovered thread after sqlite busy",
                                },
                            }
                        )
            return ws

        app = web.Application()
        app.router.add_get("/api/agui/ws", websocket)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]

        async def emit(event: dict):
            emitted.append(event)
            kinds = {e.get("kind") for e in emitted}
            if {"message.dm", "message.thread"}.issubset(kinds):
                both_delivered.set()

        reader = observe_mod.TopicEventReader.__new__(observe_mod.TopicEventReader)
        reader.base_url = f"http://127.0.0.1:{port}"
        reader.topics = (
            observe_mod.FLEET_STATUS_TOPIC,
            "sys.messages.dm",
            "sys.messages.thread",
        )
        reader._headers = {}
        reader._emit = emit
        reader._after_seq = {t: 0 for t in reader.topics}
        reader._stop = threading.Event()
        reader._loop_lock = threading.Lock()
        reader._loop = None
        reader._members_covered = False
        reader._member_task = None
        reader._stop_async = None
        reader.live = False

        task = asyncio.create_task(reader._run_ws_once())
        try:
            await asyncio.wait_for(both_delivered.wait(), 3.0)
            # Wait briefly to confirm permanent refusal is never retried or closing socket.
            await asyncio.sleep(0.15)
            assert connections == 1
            assert subscribe_counts[observe_mod.FLEET_STATUS_TOPIC] == 1
            assert subscribe_counts["sys.messages.dm"] == 1
            assert subscribe_counts["sys.messages.thread"] == 2
            assert reader.live is True
            assert [e.get("kind") for e in emitted] == ["message.dm", "message.thread"]
            assert not any(e.get("kind") == "gateway_connection" for e in emitted)
        finally:
            reader.stop()
            await asyncio.wait_for(task, 3.0)
            await runner.cleanup()

    asyncio.run(check())


def test_delayed_observe_stop_cannot_kill_reopened_chat_reader(tmp_path):
    """On a quick B -> A -> B chat switch (or warm TTL expiry racing reopen), a delayed
    observe_stop carrying the old observerEpoch must NOT stop the freshly reopened
    ObserveReader at a newer mount_epoch."""
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    backend = backend_module.NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(get=lambda *_a: None, set=lambda *_a: None),
            storage_dir=tmp_path,
        )
    )
    backend._session_source_generation = "gen-1"

    class _EpochObserver:
        def __init__(self, mount_epoch: int):
            self.name = "beta"
            self.expected_agent_id = "a_s_beta"
            self.expected_session_id = "s_beta"
            self.expected_node = None
            self.mount_epoch = mount_epoch
            self.source_generation = "gen-1"
            self.stopped = False
            self._base_url = GATEWAY
            self._lock = threading.Lock()
            self._events = []
            self._last_stream_id = None
            self._stream_id_cleared = False

        def tail(self):
            return []

        def stop(self):
            self.stopped = True

    reopened = _EpochObserver(mount_epoch=2)
    key = backend._observers._reader_key(GATEWAY, "beta", "s_beta", "a_s_beta", None)
    backend._observers._readers[key] = reopened

    app_handle = SimpleNamespace(emit=lambda *_a, **_kw: None)
    stale_stop = NexusObserveArgs(
        name="beta",
        agentId="a_s_beta",
        sessionId="s_beta",
        gateway=GATEWAY,
        sourceGeneration="gen-1",
        observerEpoch=1,
    )
    asyncio.run(backend.observe_stop(stale_stop, app_handle))

    assert reopened.stopped is False, (
        "T-1082 repro: delayed observe_stop(observerEpoch=1) killed reopened ObserveReader(mount_epoch=2)"
    )
    assert key in backend._observers._readers

    # Negative control: matching current observerEpoch=2 stops the reader cleanly.
    current_stop = NexusObserveArgs(
        name="beta",
        agentId="a_s_beta",
        sessionId="s_beta",
        gateway=GATEWAY,
        sourceGeneration="gen-1",
        observerEpoch=2,
    )
    asyncio.run(backend.observe_stop(current_stop, app_handle))
    assert reopened.stopped is True
    assert key not in backend._observers._readers


def test_resolve_client_snapshot_token_rotation_updates_observers_and_fleet_headers(
    monkeypatch, tmp_path
):
    """reopened: when _resolve_client_snapshot triggers a 14.5m local-operator
    bearer rotation (without _nexus() running first), active ObserveReaders and
    TopicEventReader (_fleet) must receive the rotated Authorization header too."""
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

    clock = [1_000_000]
    values: dict[str, object] = {}
    backend = backend_module.NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, *_args: values.get(key),
                set=lambda key, val: values.__setitem__(key, val)
                if val is not None
                else values.pop(key, None),
            )
        )
    )
    backend._control_auth._now_ms = lambda: clock[0]

    async def resolve():
        return (GATEWAY, "storage")

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="operator", project="test-project"
        )

    install_program_identity(monkeypatch, _fake_ipc)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-1",
                    "familyId": "fam-1",
                    "accessToken": "access-token-1",
                    "refreshToken": "refresh-token-1",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        if path == "/api/v1/auth/tokens/refresh":
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-2",
                    "familyId": "fam-1",
                    "accessToken": "access-token-2",
                    "refreshToken": "refresh-token-2",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )

    class _FakeFleetReader:
        def __init__(self, base_url, headers, topics, emit):
            self.base_url = base_url
            self._headers = dict(headers)
            self.topics = topics
            self.stopped = False

        def update_headers(self, headers):
            self._headers = dict(headers)

        def stop(self):
            self.stopped = True

    monkeypatch.setattr(backend_module, "TopicEventReader", _FakeFleetReader)

    class _FakeObserver:
        def __init__(self):
            self.stopped = False
            self._base_url = GATEWAY
            self._headers = {"Authorization": "Bearer access-token-1"}
            self._source_active = threading.Event()
            self._source_active.set()

        def update_headers(self, headers):
            self._headers = dict(headers)

        def stop(self):
            self.stopped = True

    fake_observer = _FakeObserver()

    async def exercise():
        url, headers, bearer, _scope, _gen = await backend._resolve_client_snapshot()
        assert bearer == "access-token-1"
        assert headers.get("Authorization") == "Bearer access-token-1"
        backend._ensure_fleet_reader(url, SimpleNamespace(emit=lambda *a, **kw: None))
        backend._observers._readers[("local", GATEWAY, "s_designer")] = fake_observer

        clock[0] += 875_000
        _url2, headers2, bearer2, _scope2, _gen2 = await backend._resolve_client_snapshot()
        assert bearer2 == "access-token-2"
        assert headers2.get("Authorization") == "Bearer access-token-2"

    asyncio.run(exercise())

    assert fake_observer.stopped is False
    assert fake_observer._headers.get("Authorization") == "Bearer access-token-2"
    assert backend._fleet._headers.get("Authorization") == "Bearer access-token-2"


@pytest.mark.parametrize(
    ("elapsed", "read_on_ephemeral_loop"),
    [
        pytest.param(0, False, id="rejected-before-expiry"),
        pytest.param(900_001, False, id="expired-idle"),
        pytest.param(0, True, id="after-fleet-read-loop-closes"),
    ],
)
def test_observer_auth_error_forces_local_operator_refresh_and_fences_stale_generation(
    monkeypatch, tmp_path, elapsed, read_on_ephemeral_loop
):
    """When an active ObserveReader drops with fatal auth error before or after
    access expiry (while its refresh family remains valid), NexusBackend must
    force-refresh the local-operator bearer and push the rotated header to
    active readers and fleet, while ignoring stale source generations."""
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

    clock = [1_000_000]
    refresh_calls = [0]
    values: dict[str, object] = {}
    backend = backend_module.NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, *_args: values.get(key),
                set=lambda key, val: values.__setitem__(key, val)
                if val is not None
                else values.pop(key, None),
            )
        )
    )
    backend._control_auth._now_ms = lambda: clock[0]

    async def resolve():
        return (GATEWAY, "storage")

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="operator", project="test-project"
        )

    install_program_identity(monkeypatch, _fake_ipc)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-1",
                    "familyId": "fam-1",
                    "accessToken": "access-token-1",
                    "refreshToken": "refresh-token-1",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        if path == "/api/v1/auth/tokens/refresh":
            refresh_calls[0] += 1
            return httpx.Response(
                201,
                json={
                    "tokenId": f"tok-{refresh_calls[0] + 1}",
                    "familyId": "fam-1",
                    "accessToken": f"access-token-{refresh_calls[0] + 1}",
                    "refreshToken": f"refresh-token-{refresh_calls[0] + 1}",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )

    class _FakeObserver:
        def __init__(self):
            self._base_url = GATEWAY
            self._headers = {"Authorization": "Bearer access-token-1"}

        def update_headers(self, headers):
            self._headers = dict(headers)

        def stop(self):
            pass

    fake_observer = _FakeObserver()

    async def exercise():
        await backend._resolve_client_snapshot()
        gen = backend._session_source_generation
        backend._observers._readers[("local", GATEWAY, "s_designer")] = fake_observer

        # Stale generation is ignored and does not trigger refresh.
        await backend._refresh_local_operator_auth_after_reject(
            GATEWAY, "access-token-1", "stale-gen"
        )
        assert refresh_calls[0] == 0

        # No REST snapshot renews the bearer while the operator is idle.
        clock[0] += elapsed
        if read_on_ephemeral_loop:
            # Like TopicEventReader, this thread resolves a current snapshot on
            # an asyncio.run loop that then closes independently of the backend.
            await asyncio.to_thread(asyncio.run, backend._resolve_client_snapshot())
            finished = asyncio.Event()
            worker = backend._refresh_local_operator_auth_after_reject

            async def refresh(*args):
                try:
                    await worker(*args)
                finally:
                    finished.set()

            monkeypatch.setattr(backend, "_refresh_local_operator_auth_after_reject", refresh)
            backend._schedule_local_operator_auth_refresh(GATEWAY, "access-token-1", gen)
            assert backend._control_auth_refresh_inflight, (
                "Current-source observer auth drop did not schedule recovery"
            )
            await asyncio.wait_for(finished.wait(), 2)
        else:
            await backend._refresh_local_operator_auth_after_reject(
                GATEWAY, "access-token-1", gen
            )
        assert refresh_calls[0] == 1
        assert fake_observer._headers.get("Authorization") == "Bearer access-token-2"

        # A second reader reporting the already-rotated old bearer does NOT refresh again;
        # it just receives the current rotated headers.
        fake_observer._headers = {"Authorization": "Bearer access-token-1"}
        await backend._refresh_local_operator_auth_after_reject(
            GATEWAY, "access-token-1", gen
        )
        assert refresh_calls[0] == 1
        assert fake_observer._headers.get("Authorization") == "Bearer access-token-2"

    asyncio.run(exercise())

