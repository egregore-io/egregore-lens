"""T-1082 failing repros on Lens main (f6db13a3f) Python backend & TopicEventReader."""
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

GATEWAY = "http://localhost:19999"
SCOPES = [
    "message:read",
    "message:send",
    "agent:read",
    "agent:configure",
    "agent:lifecycle",
    "agent:launch",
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


def test_t1082_local_operator_token_rotation_preserves_observers_and_updates_fleet_headers(
    monkeypatch, tmp_path
):
    """At t=14.5m local-operator JWT rotation calls _invalidate_session_sources(retire_control=False),
    which silently stops/clears every ObserveReader without emitting a reconnect signal or rotating
    sourceGeneration, AND leaves self._fleet (TopicEventReader) holding the revoked bearer token."""
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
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

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/login":
            return httpx.Response(200, json=LOGIN)
        if path == "/api/v1/whoami":
            return httpx.Response(200, json=WHOAMI)
        if path == "/api/v1/auth/operator-token":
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


def test_t1082_topic_event_reader_does_not_silently_ignore_gateway_subscribe_err():
    """When Gateway ws.mjs:2167 sends subscribe.err and calls #stopTopic(topic, false) while
    leaving the WS open, TopicEventReader._consume() must NOT silently drop the frame (which
    leaves DM/channel updates permanently dead until reload)."""
    reader = observe_mod.TopicEventReader.__new__(observe_mod.TopicEventReader)
    reader.topics = (observe_mod.FLEET_STATUS_TOPIC, "sys.dm.trisha")
    reader._after_seq = {t: 0 for t in reader.topics}
    emitted: list[dict] = []

    async def emit(ev: dict):
        emitted.append(ev)

    reader._emit = emit
    payload = json.dumps(
        {"t": "subscribe.err", "topic": "sys.dm.trisha", "error": "SQLITE_BUSY"}
    )

    raised = False
    try:
        asyncio.run(reader._consume(payload))
    except RuntimeError:
        raised = True

    assert raised or len(emitted) > 0, (
        "T-1082 repro: TopicEventReader._consume() silently ignored Gateway subscribe.err "
        "while WS stayed open with a permanently unsubscribed DM/thread topic"
    )


def test_t1082_delayed_observe_stop_cannot_kill_reopened_chat_reader(tmp_path):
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

