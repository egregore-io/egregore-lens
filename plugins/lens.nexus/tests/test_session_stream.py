from __future__ import annotations

import asyncio
import json
from collections import deque
from types import SimpleNamespace
from typing import Any, cast

import aiohttp
import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.errors import NexusProtocolError
from lens_nexus.models import FrozenSessionModelSelection
from lens_nexus.transport.websocket import SessionStream, SessionTarget


class _ScriptedSocket:
    _END = object()

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.connected = asyncio.Event()
        self.sent_event = asyncio.Event()
        self.incoming: asyncio.Queue[object] = asyncio.Queue()

    async def send_json(self, frame: dict[str, Any]) -> None:
        self.sent.append(frame)
        self.sent_event.set()

    def __aiter__(self) -> "_ScriptedSocket":
        return self

    async def __anext__(self):
        frame = await self.incoming.get()
        if frame is self._END:
            raise StopAsyncIteration
        return SimpleNamespace(
            type=aiohttp.WSMsgType.TEXT,
            data=json.dumps(frame),
        )

    def feed(self, frame: dict[str, Any]) -> None:
        self.incoming.put_nowait(frame)

    def end(self) -> None:
        self.incoming.put_nowait(self._END)


class _SocketContext:
    def __init__(self, socket: _ScriptedSocket) -> None:
        self.socket = socket

    async def __aenter__(self) -> _ScriptedSocket:
        self.socket.connected.set()
        return self.socket

    async def __aexit__(self, *_args: object) -> None:
        return None


class _FakeClientSession:
    def __init__(self, socket: _ScriptedSocket) -> None:
        self.socket = socket

    async def __aenter__(self) -> "_FakeClientSession":
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    def ws_connect(self, *_args: object, **_kwargs: object) -> _SocketContext:
        return _SocketContext(self.socket)


def _stream(agent_id: str, session_id: str) -> SessionStream:
    return SessionStream(
        SessionTarget(
            gateway="http://127.0.0.1:4551",
            name="Bravo",
            agent_id=agent_id,
            session_id=session_id,
        ),
        auth=NexusAuth(
            human_cookie="human",
            csrf_token="csrf",
            gateway="http://127.0.0.1:4551",
        ),
        connect=False,
    )


def test_stream_url_and_protocol_bind_stable_agent_and_expected_session() -> None:
    stream = _stream("a_bravo", "s_bravo")

    assert stream.ws_url == (
        "ws://127.0.0.1:4551/api/agui/ws?session=Bravo&agentId=a_bravo&historyTurns=0"
    )
    assert stream.protocols == ("nexus-csrf.csrf",)
    assert stream.headers == {
        "Cookie": "nexus_human=human; nexus_csrf=csrf",
    }


@pytest.mark.asyncio
async def test_sent_input_requeues_same_envelope_exactly_once_after_drop() -> None:
    stream = _stream("a_bravo", "s_bravo")
    envelope = stream.enqueue_input(
        "hello", client_message_id="input_1"
    )
    sent = await stream.next_outbound()
    stream.mark_sent(sent)

    stream.requeue_pending()
    stream.requeue_pending()

    assert await stream.next_outbound() is envelope
    assert stream.outbound_size == 0
    stream.feed_frame(
        {
            "t": "input.ack",
            "clientMessageId": "input_1",
            "commandId": "cmd_1",
            "sessionId": "s_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
    )
    assert stream.input_result("input_1")["commandId"] == "cmd_1"
    assert stream.pending_ids == ()


@pytest.mark.asyncio
async def test_configured_input_requeues_the_exact_frozen_gateway_envelope() -> None:
    stream = _stream("a_bravo", "s_bravo")
    selection = FrozenSessionModelSelection(
        catalogRevision="rev-1",
        modelId="target-model",
        expectedSessionId="s_bravo",
        expectedRuntimeId="rt-1",
        expectedAdapterGeneration="gen-1",
    )
    envelope = stream.enqueue_input(
        "configured",
        client_message_id="input_configured",
        model_selection=selection,
    )

    assert envelope == {
        "t": "input",
        "text": "configured",
        "clientMessageId": "input_configured",
        "agentId": "a_bravo",
        "modelSelection": {
            "catalogRevision": "rev-1",
            "modelId": "target-model",
            "expectedSessionId": "s_bravo",
            "expectedRuntimeId": "rt-1",
            "expectedAdapterGeneration": "gen-1",
        },
    }

    sent = await stream.next_outbound()
    stream.mark_sent(sent)
    stream.requeue_pending()
    stream.requeue_pending()

    assert await stream.next_outbound() is envelope
    assert stream.outbound_size == 0


@pytest.mark.asyncio
async def test_connected_sender_waits_for_fresh_exact_session_binding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stream = _stream("a_bravo", "s_bravo")
    selection = FrozenSessionModelSelection(
        catalogRevision="rev-1",
        modelId="target-model",
        expectedSessionId="s_bravo",
        expectedRuntimeId="rt-1",
        expectedAdapterGeneration="gen-1",
    )
    envelope = stream.enqueue_input(
        "configured",
        client_message_id="input_binding",
        model_selection=selection,
    )
    sockets = deque(
        [_ScriptedSocket(), _ScriptedSocket(), _ScriptedSocket()]
    )
    monkeypatch.setattr(
        "lens_nexus.transport.websocket.aiohttp.ClientSession",
        lambda **_kwargs: _FakeClientSession(sockets.popleft()),
    )
    matching_snapshot = {
        "t": "queue.snapshot",
        "sessionId": "s_bravo",
        "target": "Bravo",
        "commands": [],
    }

    stream.feed_frame(matching_snapshot)
    missing = sockets[0]
    missing_run = asyncio.create_task(stream._run_once())
    try:
        await asyncio.wait_for(missing.connected.wait(), timeout=1)
        await asyncio.sleep(0)
        assert missing.sent == []
        missing.end()
        with pytest.raises(RuntimeError, match="session websocket ended"):
            await asyncio.wait_for(missing_run, timeout=1)
        assert missing.sent == []
    finally:
        missing_run.cancel()
        await asyncio.gather(missing_run, return_exceptions=True)

    stream.feed_frame(matching_snapshot)
    mismatched = sockets[0]
    mismatched_run = asyncio.create_task(stream._run_once())
    try:
        await asyncio.wait_for(mismatched.connected.wait(), timeout=1)
        await asyncio.sleep(0)
        assert mismatched.sent == []
        mismatched.feed(
            {
                "t": "queue.snapshot",
                "sessionId": "s_foreign",
                "target": "Bravo",
                "commands": [],
            }
        )
        with pytest.raises(NexusProtocolError, match="expected s_bravo"):
            await asyncio.wait_for(mismatched_run, timeout=1)
        assert mismatched.sent == []
    finally:
        mismatched_run.cancel()
        await asyncio.gather(mismatched_run, return_exceptions=True)

    # Even a stale ready signal from an earlier socket is cleared when the
    # next connection starts. Only its own matching snapshot releases work.
    stream.feed_frame(matching_snapshot)
    matched = sockets[0]
    matched_run = asyncio.create_task(stream._run_once())
    try:
        await asyncio.wait_for(matched.connected.wait(), timeout=1)
        await asyncio.sleep(0)
        assert matched.sent == []
        matched.feed(matching_snapshot)
        await asyncio.wait_for(matched.sent_event.wait(), timeout=1)
        assert len(matched.sent) == 1
        assert matched.sent[0] is envelope
        stream.feed_frame(
            {
                "t": "input.ack",
                "clientMessageId": "input_binding",
                "commandId": "cmd-binding",
                "sessionId": "s_bravo",
                "state": "queued",
                "revision": 1,
                "seq": 1,
            }
        )
        assert stream.pending_ids == ()
        matched.end()
        with pytest.raises(RuntimeError, match="session websocket ended"):
            await asyncio.wait_for(matched_run, timeout=1)
    finally:
        matched_run.cancel()
        await asyncio.gather(matched_run, return_exceptions=True)


@pytest.mark.asyncio
async def test_ordinary_input_frame_remains_byte_shape_compatible() -> None:
    stream = _stream("a_bravo", "s_bravo")

    envelope = stream.enqueue_input(
        "ordinary",
        client_message_id="input_ordinary",
    )

    assert envelope == {
        "t": "input",
        "text": "ordinary",
        "clientMessageId": "input_ordinary",
        "agentId": "a_bravo",
    }
    assert "modelSelection" not in envelope


def test_configured_input_rejects_invalid_or_foreign_selection() -> None:
    stream = _stream("a_bravo", "s_bravo")

    with pytest.raises(NexusProtocolError, match="invalid model selection"):
        stream.enqueue_input(
            "malformed",
            client_message_id="input_malformed",
            model_selection=cast(Any, 0),
        )
    with pytest.raises(NexusProtocolError, match="different runtime session"):
        stream.enqueue_input(
            "foreign",
            client_message_id="input_foreign",
            model_selection=FrozenSessionModelSelection(
                catalogRevision="rev-1",
                modelId="target-model",
                expectedSessionId="s_foreign",
                expectedRuntimeId="rt-1",
                expectedAdapterGeneration="gen-1",
            ),
        )

    assert stream.outbound_size == 0
    assert stream.pending_ids == ()


@pytest.mark.asyncio
async def test_agent_id_only_stream_omits_mutable_name_hints() -> None:
    stream = SessionStream(
        SessionTarget(
            gateway="http://127.0.0.1:4551",
            agent_id="a_bravo",
            session_id="s_bravo",
        ),
        connect=False,
    )

    assert stream.ws_url == (
        "ws://127.0.0.1:4551/api/agui/ws?agentId=a_bravo&historyTurns=0"
    )
    stream.enqueue_steer("redirect", client_message_id="steer-id-only")
    assert await stream.next_outbound() == {
        "t": "steer",
        "target": {"agentId": "a_bravo"},
        "text": "redirect",
        "clientMessageId": "steer-id-only",
    }
    stream.enqueue_commands_list()
    assert await stream.next_outbound() == {"t": "commands.list"}


def test_two_bound_streams_cannot_consume_each_others_frames() -> None:
    first_stream = _stream("a_bravo", "s_bravo")
    second_stream = _stream("a_prism", "s_prism")
    first_stream.enqueue_input("one", client_message_id="same")
    second_stream.enqueue_input("two", client_message_id="same")

    first_stream.feed_frame(
        {
            "t": "input.ack",
            "clientMessageId": "same",
            "commandId": "cmd_bravo",
            "sessionId": "s_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
    )

    assert first_stream.input_result("same")["commandId"] == "cmd_bravo"
    assert second_stream.input_result("same") is None
    assert second_stream.pending_ids == ("same",)


def test_input_ack_requires_the_exact_bound_runtime_session() -> None:
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("one", client_message_id="same")

    for observed in (None, "s_replacement"):
        frame = {
            "t": "input.ack",
            "clientMessageId": "same",
            "commandId": "cmd_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
        if observed is not None:
            frame["sessionId"] = observed
        with pytest.raises(NexusProtocolError, match="expected s_bravo"):
            stream.feed_frame(frame)
        assert stream.input_result("same") is None
        assert stream.pending_ids == ("same",)

    stream.feed_frame(
        {
            "t": "input.ack",
            "clientMessageId": "same",
            "commandId": "cmd_bravo",
            "sessionId": "s_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
    )
    assert stream.input_result("same")["commandId"] == "cmd_bravo"
    assert stream.pending_ids == ()


def test_input_error_may_omit_but_must_not_contradict_the_bound_session() -> None:
    missing = _stream("a_bravo", "s_bravo")
    missing.enqueue_input("one", client_message_id="missing")
    missing.feed_frame(
        {
            "t": "input.err",
            "clientMessageId": "missing",
            "error": "rejected before binding",
        }
    )
    assert missing.input_result("missing")["error"] == "rejected before binding"
    assert missing.pending_ids == ()

    foreign = _stream("a_bravo", "s_bravo")
    foreign.enqueue_input("one", client_message_id="foreign")
    with pytest.raises(NexusProtocolError, match="expected s_bravo"):
        foreign.feed_frame(
            {
                "t": "input.err",
                "clientMessageId": "foreign",
                "sessionId": "s_replacement",
                "error": "foreign failure",
            }
        )
    assert foreign.input_result("foreign") is None
    assert foreign.pending_ids == ("foreign",)


def test_command_receipt_requires_the_exact_bound_runtime_session() -> None:
    stream = _stream("a_bravo", "s_bravo")

    for observed in (None, "s_replacement"):
        frame = {
            "t": "command.receipt",
            "clientId": "same",
            "commandId": "cmd_bravo",
            "state": "completed",
        }
        if observed is not None:
            frame["sessionId"] = observed
        with pytest.raises(NexusProtocolError, match="expected s_bravo"):
            stream.feed_frame(frame)
        assert stream.command_receipt("same") is None

    stream.feed_frame(
        {
            "t": "command.receipt",
            "clientId": "same",
            "commandId": "cmd_bravo",
            "sessionId": "s_bravo",
            "state": "completed",
        }
    )
    assert stream.command_receipt("same")["commandId"] == "cmd_bravo"


def test_queue_snapshot_refuses_a_different_runtime_session() -> None:
    stream = _stream("a_bravo", "s_bravo")

    with pytest.raises(NexusProtocolError, match="expected s_bravo"):
        stream.feed_frame(
            {
                "t": "queue.snapshot",
                "target": "Bravo",
                "sessionId": "s_replacement",
                "turnActive": False,
                "steerCapability": "none",
                "commands": [],
            }
        )


@pytest.mark.asyncio
async def test_command_and_catalog_correlation_are_stream_local() -> None:
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_commands_list()
    catalog_frame = await stream.next_outbound()
    assert catalog_frame == {"t": "commands.list", "target": "Bravo"}

    stream.feed_frame(
        {
            "t": "commands.catalog",
            "harness": "codex",
            "catalogVersion": "1",
            "commands": [],
        }
    )
    stream.enqueue_command(
        "compact", args=None, client_command_id="command_1"
    )
    command_frame = await stream.next_outbound()
    stream.feed_frame(
        {
            "t": "command.done",
            "clientCommandId": "command_1",
            "ok": True,
        }
    )

    assert stream.catalog()["catalogVersion"] == "1"
    assert command_frame["clientCommandId"] == "command_1"
    assert stream.command_result("command_1")["ok"] is True
