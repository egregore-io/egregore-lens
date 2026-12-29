"""End-to-end backend regressions for prompt ACK settlement across bearer rotation
and live ObserveReader delivery_status events (12:53 false-failure incident)."""

from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace
from typing import Any

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.resources.sessions import BoundSession, SessionsResource
from lens_nexus.transport.websocket import SessionStream
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusPromptArgs


GATEWAY = "http://127.0.0.1:4551"


class _StubHost:
    def __init__(self, tmp_path) -> None:
        self.storage_dir = tmp_path
        self.lanes = None
        self._store: dict[str, Any] = {}
        self.storage = SimpleNamespace(
            get=lambda k, *_a: self._store.get(k),
            set=lambda k, v: self._store.__setitem__(k, v)
            if v is not None
            else self._store.pop(k, None),
        )


class _StubAppHandle:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, Any]] = []

    def emit(self, event: str, payload: Any) -> None:
        self.emitted.append((event, payload))


class _StubClient:
    def __init__(self, gateway: str, bearer: str, generation: str) -> None:
        self.configured_gateway = gateway
        self.auth = NexusAuth(bearer=bearer, gateway=gateway)
        self.sessions = SessionsResource(self)
        self.sessions.source_generation = generation

    async def _transport(self):  # pragma: no cover - unused in WS tests
        raise AssertionError("HTTP transport should not be called")


def _make_backend(tmp_path) -> tuple[NexusBackend, _StubClient, list[SessionStream]]:
    host = _StubHost(tmp_path)
    backend = NexusBackend(host)
    client = _StubClient(GATEWAY, "tok-initial", backend._session_source_generation)
    created_streams: list[SessionStream] = []

    orig_bind = client.sessions.bind

    def bind_no_connect(**kwargs) -> BoundSession:
        bound = orig_bind(**kwargs)
        bound.stream._connect = False
        created_streams.append(bound.stream)
        return bound

    client.sessions.bind = bind_no_connect  # type: ignore[method-assign]
    backend._portable_clients = {GATEWAY: client}
    backend._last_control_bearer = "tok-initial"
    backend._control_scope = None
    backend._scoped_bearer = lambda _gw: "tok-initial"  # type: ignore[method-assign]
    backend._scoped_pair = lambda _gw: (None, None)  # type: ignore[method-assign]
    backend._schedule_observer_ensure_after_send = lambda **_kw: None  # type: ignore[method-assign]

    async def _nexus():
        return client

    backend._nexus = _nexus  # type: ignore[method-assign]

    async def resolve_gateway():
        return GATEWAY, "test"

    backend._resolve_gateway = resolve_gateway
    return backend, client, created_streams


@pytest.mark.asyncio
async def test_proactive_bearer_rotation_mid_send_preserves_inflight_prompt_and_closes_cleanly(
    tmp_path,
) -> None:
    backend, _client, streams = _make_backend(tmp_path)
    app = _StubAppHandle()

    async def driver() -> None:
        while not streams:
            await asyncio.sleep(0.005)
        stream = streams[0]
        # Simulate proactive local-operator bearer refresh firing 1.4s into send
        # (before Gateway sends input.ack).
        backend._rotate_local_operator_clients(GATEWAY, "tok-rotated")
        assert stream.closed is False
        assert stream.headers["Authorization"] == "Bearer tok-rotated"
        assert stream in backend._retiring_session_streams

        # Gateway finishes and sends input.ack on the surviving WS.
        await asyncio.sleep(0.02)
        stream.feed_frame({
            "t": "input.ack",
            "commandId": "cmd_rot_ok",
            "clientMessageId": "cm_rot_ok",
            "sessionId": "s_agent",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        })

    started = time.monotonic()
    outcome, _ = await asyncio.wait_for(
        asyncio.gather(
            backend.prompt(
                NexusPromptArgs(
                    name="Agent",
                    agentId="a_agent",
                    sessionId="s_agent",
                    message="hello",
                    clientMessageId="cm_rot_ok",
                ),
                app,
            ),
            driver(),
        ),
        timeout=3.0,
    )
    elapsed = time.monotonic() - started

    assert elapsed < 1.0
    assert outcome.disposition == "acknowledged"
    assert outcome.receipt is not None
    assert outcome.receipt.command_id == "cmd_rot_ok"
    assert streams[0].closed is True


@pytest.mark.asyncio
async def test_observe_reader_delivery_status_from_worker_thread_settles_prompt_without_input_ack(
    tmp_path,
) -> None:
    backend, _client, streams = _make_backend(tmp_path)
    app = _StubAppHandle()

    async def driver() -> None:
        while not streams:
            await asyncio.sleep(0.005)
        # Even if bearer rotation moved the stream to retiring, live delivery_status
        # emitted by ObserveReader on its background thread must settle the prompt!
        backend._rotate_local_operator_clients(GATEWAY, "tok-rotated-2")

        def emit_from_observer_thread() -> None:
            time.sleep(0.02)
            callback = backend._observers._on_mutation
            assert callback is not None
            callback({
                "op": "delivery_status",
                "session": "Agent",
                "gateway": GATEWAY,
                "agentId": "a_agent",
                "runtimeSessionId": "s_agent",
                "delivery": {
                    "sessionId": "s_agent",
                    "agentId": "a_agent",
                    "kind": "transcript_seen",
                    "tier": "transcript",
                    "stage": "sent",
                    "state": "sent",
                    "confirmed": True,
                    "confirmedBy": "transcript",
                    "clientMessageIds": ["cm_obs_deliv"],
                },
            })

        thread = threading.Thread(target=emit_from_observer_thread, daemon=True)
        thread.start()
        thread.join(timeout=2.0)

    task = asyncio.create_task(driver())
    started = time.monotonic()
    outcome = await backend.prompt(
        NexusPromptArgs(
            name="Agent",
            agentId="a_agent",
            sessionId="s_agent",
            message="hello via voice",
            clientMessageId="cm_obs_deliv",
        ),
        app,
    )
    elapsed = time.monotonic() - started
    await task

    assert elapsed < 1.0
    assert outcome.disposition == "acknowledged"
    assert outcome.delivery is not None
    assert outcome.delivery.confirmed_by == "transcript"
    assert streams[0].closed is True


@pytest.mark.asyncio
async def test_source_invalidation_hard_closes_retiring_streams_immediately(
    tmp_path,
) -> None:
    backend, _client, streams = _make_backend(tmp_path)
    app = _StubAppHandle()

    async def driver() -> None:
        while not streams:
            await asyncio.sleep(0.005)
        backend._rotate_local_operator_clients(GATEWAY, "tok-rotated-3")
        assert streams[0].closed is False
        await asyncio.sleep(0.02)
        # Real authority change / logout MUST hard-close retiring streams immediately.
        backend._invalidate_session_sources()

    task = asyncio.create_task(driver())
    started = time.monotonic()
    outcome = await backend.prompt(
        NexusPromptArgs(
            name="Agent",
            agentId="a_agent",
            sessionId="s_agent",
            message="hello",
            clientMessageId="cm_invalidated",
        ),
        app,
    )
    elapsed = time.monotonic() - started
    await task

    assert elapsed < 1.0, f"expected immediate wake on source invalidation, took {elapsed:.3f}s"
    assert outcome.disposition == "ack_pending_uncertain"
    assert streams[0].closed is True
    assert not backend._retiring_session_streams
