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


@pytest.mark.parametrize("status", [400, 401, 403, 404, 500, 503, None])
def test_post_enqueue_input_error_keeps_original_pending_identity(status):
    stream = _stream("a_bravo", "s_bravo")
    original = stream.enqueue_input("original", client_message_id="same")
    stream.feed_frame({"t":"input.err", "clientMessageId":"same", "sessionId":"s_bravo", "status":status, "error":"unconfirmed"})
    assert stream.pending_ids == ("same",)
    stream.requeue_pending()
    assert list(stream._outbound) == [original]


def test_failed_terminal_retires_pending_and_late_error_cannot_weaken_it():
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    terminal = {"t":"command.receipt", "commandKind":"harness.prompt", "commandId":"cmd_original", "clientId":"same", "sessionId":"s_bravo", "state":"failed", "revision":2, "seq":2, "callerId":"s_human", "callerKind":"local.human", "callerName":"Human", "callerSessionId":"s_human", "error":{"code":-32011,"message":"unconfirmed"}}
    stream.feed_frame({"t":"command.transition", "commandKind":"harness.prompt", "commandId":"cmd_original", "clientMessageId":"same", "sessionId":"s_bravo", "correlationOwned":True, "state":"failed", "seq":2, "revision":2})
    stream.feed_frame(terminal)
    assert stream.pending_ids == ()
    assert stream.outbound_size == 0
    stream.feed_frame({"t":"input.err", "clientMessageId":"same", "sessionId":"s_bravo", "status":400, "error":"late"})
    assert stream.command_receipt("same") == terminal
    stream.requeue_pending()
    assert stream.outbound_size == 0


@pytest.mark.parametrize("state", ["completed", "failed", "cancelled"])
def test_owned_exact_snapshot_terminal_retires_only_original_prompt_domain(state):
    stream = _stream("a_bravo", "s_bravo")
    original = stream.enqueue_input("original", client_message_id="same")
    stream.enqueue_interrupt(client_message_id="interrupt")
    command = {"commandId":"cmd_original","clientMessageId":"same","sessionId":"s_bravo","state":state,"seq":2,"revision":2,"correlationOwned":True,"errorCode":-32011 if state == "failed" else None}
    value = {"target":"Bravo","sessionId":"s_bravo","seq":2,"revision":2,"commands":[command]}
    stream.reconcile_queue_snapshot(value)
    assert stream.pending_ids == ("interrupt",)
    stream.requeue_pending()
    assert original not in stream._outbound
    assert stream.prompt_outcome("same").disposition == ("terminal_uncertain" if state == "failed" else "acknowledged")


@pytest.mark.parametrize("state", ["queued", "claimed", "started"])
def test_owned_snapshot_recovers_lost_ack_before_completion_without_resend(state):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    stream.feed_frame({"t": "input.err", "clientMessageId": "same", "sessionId": "s_bravo", "error": "reply lost"})
    command = {"commandId": "cmd_original", "clientMessageId": "same", "sessionId": "s_bravo", "state": state, "mode": "queue", "seq": 7, "revision": 3, "correlationOwned": True}
    snapshot = {"target": "Bravo", "sessionId": "s_bravo", "seq": 7, "revision": 7, "commands": [command]}
    stream.reconcile_queue_snapshot(snapshot)
    outcome = stream.prompt_outcome("same")
    assert outcome is not None and outcome.disposition == "acknowledged"
    assert outcome.receipt.model_dump(by_alias=True) == {key: command[key] for key in ("commandId", "clientMessageId", "sessionId", "state", "seq", "revision")}
    assert outcome.terminal is None and outcome.queue_terminal is None
    assert stream.pending_ids == ()
    stream.reconcile_queue_snapshot(snapshot)
    stream.requeue_pending()
    assert stream.outbound_size == 0
    stream.feed_frame({"t": "input.err", "clientMessageId": "same", "sessionId": "s_bravo", "error": "late lost reply"})
    assert stream.prompt_outcome("same").disposition == "acknowledged"
    terminal = {"t": "command.receipt", "commandKind": "harness.prompt", "commandId": "cmd_original", "clientId": "same", "sessionId": "s_bravo", "state": "completed", "revision": 4, "seq": 8, "callerId": "s_human", "callerKind": "local.human", "callerName": "Human", "callerSessionId": "s_human"}
    stream.feed_frame(terminal)
    assert stream.prompt_outcome("same").terminal.command_id == "cmd_original"


@pytest.mark.parametrize("known", [False, True])
@pytest.mark.parametrize("state", ["queued", "completed"])
def test_redirect_snapshot_cannot_invent_original_prompt_operation(known, state):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    if known:
        stream.feed_frame({"t": "command.transition", "commandKind": "harness.prompt", "commandId": "cmd", "clientMessageId": "same", "sessionId": "s_bravo", "state": "queued", "seq": 1, "revision": 1, "correlationOwned": True})
    stream.reconcile_queue_snapshot({"target": "Bravo", "sessionId": "s_bravo", "seq": 2, "revision": 2, "commands": [{"commandId": "cmd", "clientMessageId": "same", "sessionId": "s_bravo", "mode": "redirect", "state": state, "seq": 2, "revision": 2, "correlationOwned": True}]})
    assert (stream.prompt_outcome("same") is not None) is known


@pytest.mark.parametrize("changes", [{"correlationOwned": False}, {"correlationOwned": None}, {"seq": 0}, {"revision": 0}])
def test_nonterminal_snapshot_requires_owned_positive_command_evidence(changes):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    command = {"commandId": "cmd_original", "clientMessageId": "same", "sessionId": "s_bravo", "state": "started", "seq": 7, "revision": 3, "correlationOwned": True, **changes}
    stream.reconcile_queue_snapshot({"target": "Bravo", "sessionId": "s_bravo", "seq": 7, "revision": 7, "commands": [command]})
    assert stream.pending_ids == ("same",)
    assert stream.prompt_outcome("same") is None


@pytest.mark.parametrize("bad", [{"sessionId":"foreign"}, {"correlationOwned":"true"}, {"errorCode":True}, {"commandId":""}])
def test_snapshot_validation_precedes_any_partial_retirement(bad):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    command = {"commandId":"cmd_original","clientMessageId":"same","sessionId":"s_bravo","state":"failed","seq":2,"revision":2,"correlationOwned":True,"errorCode":-32011}
    with pytest.raises(NexusProtocolError):
        stream.reconcile_queue_snapshot({"target":"Bravo","sessionId":"s_bravo","seq":2,"revision":2,"commands":[command,{**command, **bad}]})
    assert stream.pending_ids == ("same",)
    assert stream.outbound_size == 1


@pytest.mark.parametrize("bad_header", [{"seq":True}, {"revision":False}, {"seq":2**53}, {"revision":"5"}])
def test_snapshot_rejects_malformed_header_before_retirement(bad_header):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    command = {"commandId":"cmd", "clientMessageId":"same", "sessionId":"s_bravo", "state":"failed", "seq":5, "revision":1, "correlationOwned":True}
    with pytest.raises(NexusProtocolError):
        stream.reconcile_queue_snapshot({"target":"Bravo", "sessionId":"s_bravo", "seq":5, "revision":1, "commands":[command], **bad_header})
    assert stream.pending_ids == ("same",)


@pytest.mark.parametrize("duplicate_client", [False, True])
def test_snapshot_rejects_reverse_command_association_atomically(duplicate_client):
    stream = _stream("a_bravo", "s_bravo")
    for cid in ("c1", "c2"):
        stream.enqueue_input(cid, client_message_id=cid)
    commands = [{"commandId":"same-command", "clientMessageId":cid, "sessionId":"s_bravo", "state":"failed", "seq":5, "revision":1, "correlationOwned":True} for cid in ("c1", "c2")]
    if duplicate_client:
        commands[1].update(clientMessageId="c1", state="cancelled")
    with pytest.raises(NexusProtocolError):
        stream.reconcile_queue_snapshot({"target":"Bravo", "sessionId":"s_bravo", "seq":5, "revision":1, "commands":commands})
    assert stream.pending_ids == ("c1", "c2")


def test_live_owned_transition_cannot_reassign_a_known_command_to_another_client():
    stream = _stream("a_bravo", "s_bravo")
    for cid in ("c1", "c2"):
        stream.enqueue_input(cid, client_message_id=cid)
    transition = {"t":"command.transition", "commandKind":"harness.prompt", "commandId":"cmd", "sessionId":"s_bravo", "state":"started", "seq":1, "revision":1, "correlationOwned":True}
    stream.feed_frame({**transition, "clientMessageId":"c1"})
    with pytest.raises(NexusProtocolError, match="client identity"):
        stream.feed_frame({**transition, "clientMessageId":"c2", "seq":2})
    assert stream._known_command_ids == {"c1":"cmd"}
    assert stream.pending_ids == ("c1", "c2")


def test_http_snapshot_cursor_is_a_retirement_floor_without_ws_hydration():
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    stream.reconcile_queue_snapshot({"target":"Bravo", "sessionId":"s_bravo", "seq":10, "revision":1, "commands":[]})
    command = {"commandId":"cmd", "clientMessageId":"same", "sessionId":"s_bravo", "state":"failed", "seq":5, "revision":1, "correlationOwned":True}
    stream.reconcile_queue_snapshot({"target":"Bravo", "sessionId":"s_bravo", "seq":5, "revision":1, "commands":[command]})
    assert stream.pending_ids == ("same",)
    assert stream._queue_snapshot is None


@pytest.mark.asyncio
async def test_sender_checks_pending_after_dequeue_barrier(monkeypatch):
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="original")
    unrelated = stream.enqueue_input("unrelated", client_message_id="unrelated")
    original_next = stream.next_outbound
    async def retire_after_dequeue():
        frame = await original_next()
        if frame["clientMessageId"] == "original":
            stream.reconcile_queue_snapshot({"target":"Bravo", "sessionId":"s_bravo", "seq":5, "revision":1, "commands":[{"commandId":"cmd", "clientMessageId":"original", "sessionId":"s_bravo", "state":"completed", "seq":5, "revision":1, "correlationOwned":True}]})
            stream.requeue_pending()
        return frame
    monkeypatch.setattr(stream, "next_outbound", retire_after_dequeue)
    socket = _ScriptedSocket()
    stream._binding_ready.set()
    sender = asyncio.create_task(stream._send(socket))
    try:
        await asyncio.wait_for(socket.sent_event.wait(), 1)
        assert socket.sent == [unrelated]
        assert stream.pending_ids == ("unrelated",)
    finally:
        sender.cancel()
        await asyncio.gather(sender, return_exceptions=True)


def test_converted_prompt_terminal_requires_owned_association_before_receipt():
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("original", client_message_id="same")
    receipt = {"t":"command.receipt", "commandKind":"harness.steer", "commandId":"cmd", "clientId":"same", "sessionId":"s_bravo", "state":"failed", "seq":2, "revision":2, "callerId":"s_human", "callerKind":"local.human", "callerName":"Human", "callerSessionId":"s_human", "error":{"code":-32011,"message":"uncertain"}}
    with pytest.raises(NexusProtocolError, match="operation"):
        stream.feed_frame(receipt)
    assert stream.pending_ids == ("same",)
    stream.feed_frame({"t":"command.transition", "commandKind":"harness.steer", "commandId":"cmd", "clientMessageId":"same", "sessionId":"s_bravo", "state":"started", "seq":1, "revision":1, "correlationOwned":True})
    stream.feed_frame(receipt)
    assert stream.pending_ids == ()
    assert stream.prompt_outcome("same").disposition == "terminal_uncertain"


@pytest.mark.parametrize("identity", [{"agent_id": " ", "session_id": "s"}, {"agent_id": "a", "session_id": " "}, {"agent_id": 1, "session_id": "s"}])
def test_session_target_requires_nonempty_stable_string_identity(identity) -> None:
    with pytest.raises(ValueError):
        SessionTarget(gateway="http://localhost:4551", **identity)


def test_stream_url_and_protocol_bind_stable_agent_and_expected_session() -> None:
    stream = _stream("a_bravo", "s_bravo")

    assert stream.ws_url == (
        "ws://127.0.0.1:4551/api/agui/ws?session=Bravo&agentId=a_bravo&expectedSessionId=s_bravo&historyTurns=0"
    )
    assert stream.protocols == ("nexus-csrf.csrf",)
    assert stream.headers == {
        "Cookie": "nexus_human=human; nexus_csrf=csrf",
    }


@pytest.mark.parametrize("original,foreign", [
    (original, foreign)
    for original in ("input", "steer", "interrupt", "queue.mutation")
    for foreign in ("input", "steer", "interrupt", "queue.mutation")
    if original != foreign
])
@pytest.mark.parametrize("suffix", ["ack", "err"])
def test_reply_family_cannot_retire_another_pending_operation(original, foreign, suffix):
    stream = _stream("a_bravo", "s_bravo")
    if original in ("input", "steer"):
        getattr(stream, f"enqueue_{original}")("draft", client_message_id="same")
    elif original == "interrupt":
        stream.enqueue_interrupt(client_message_id="same")
    else:
        stream.enqueue_queue_mutation("queue.cancel", client_mutation_id="same", payload={})
    getters = {
        "input": stream.input_result, "steer": stream.steer_result,
        "interrupt": stream.interrupt_result, "queue.mutation": stream.mutation_result,
    }
    def reply(family, kind):
        key = "clientMutationId" if family == "queue.mutation" else "clientMessageId"
        return {"t": f"{family}.{kind}", key: "same", "sessionId": "s_bravo", **({"commandId":"cmd", "state":"queued", "seq":1, "revision":1} if family == "input" and kind == "ack" else {"error":"rejected"})}
    with pytest.raises(NexusProtocolError, match="operation"):
        stream.feed_frame(reply(foreign, suffix))
    assert stream.pending_ids == ("same",)
    assert stream.outbound_size == 1
    assert getters[foreign]("same") is None
    matching = reply(original, "ack")
    stream.feed_frame(matching)
    assert stream.pending_ids == ()
    assert getters[original]("same") == matching
    stream.feed_frame(matching)
    assert getters[original]("same") == matching


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "queue.cancel", "queue.edit", "queue.reorder", "queue.redirect", "command"])
async def test_every_mutation_emits_the_immutable_exact_pair(operation: str) -> None:
    stream = _stream("a_bravo", "s_bravo")
    if operation == "input":
        stream.enqueue_input("draft", client_message_id="stable")
    elif operation == "steer":
        stream.enqueue_steer("draft", client_message_id="stable")
    elif operation == "interrupt":
        stream.enqueue_interrupt(client_message_id="stable")
    elif operation == "command":
        stream.enqueue_command("compact", args=None, client_command_id="stable")
    else:
        stream.enqueue_queue_mutation(operation, client_mutation_id="stable", payload={"commandId": "cmd"})
    frame = await stream.next_outbound()
    assert frame["agentId"] == "a_bravo"
    assert frame["expectedSessionId"] == "s_bravo"
    if isinstance(frame.get("target"), dict):
        assert frame["target"]["agentId"] == "a_bravo"
        assert frame["target"]["expectedSessionId"] == "s_bravo"


@pytest.mark.parametrize("operation,kind", [("input", "prompt"), ("steer", "steer"), ("interrupt", "interrupt")])
def test_valid_receipt_before_ack_preserves_only_original_operation(operation, kind):
    stream = _stream("a_bravo", "s_bravo")
    if operation == "interrupt":
        stream.enqueue_interrupt(client_message_id="same")
    else:
        getattr(stream, f"enqueue_{operation}")("draft", client_message_id="same")
    receipt = {
        "t": "command.receipt", "clientId": "same", "commandId": "cmd",
        "sessionId": "s_bravo", "state": "completed", "commandKind": f"harness.{kind}",
        "revision":2,"seq":2,"callerId":"s_human","callerKind":"local.human","callerName":"Human","callerSessionId":"s_human",
    }
    with pytest.raises(NexusProtocolError, match="operation"):
        stream.feed_frame({**receipt, "commandKind": "harness.compact"})
    assert stream.command_receipt("same") is None
    assert stream.pending_ids == ("same",)
    if operation in {"input", "steer"}:
        stream.feed_frame({"t":"command.transition", "commandKind":f"harness.{kind}", "commandId":"cmd", "clientMessageId":"same", "sessionId":"s_bravo", "state":"started", "seq":1, "revision":1, "correlationOwned":True})
    stream.feed_frame(receipt)
    assert stream.pending_ids == ()
    stream.feed_frame({"t": f"{operation}.ack", "clientMessageId": "same", "sessionId": "s_bravo", **({"commandId":"cmd", "state":"queued", "seq":1, "revision":1} if operation == "input" else {})})
    assert stream.command_receipt("same") == receipt


@pytest.mark.parametrize("invalid", [{"commandId": ""}, {"state": "queued"}, {"commandKind": "harness.compact"}])
def test_unproven_receipt_cannot_authorize_an_unsolicited_ack(invalid):
    stream = _stream("a_bravo", "s_bravo")
    receipt = {"t": "command.receipt", "clientId": "same", "commandId": "cmd", "sessionId": "s_bravo", "state": "completed", "commandKind": "harness.prompt", **invalid}
    try:
        stream.feed_frame(receipt)
    except NexusProtocolError:
        pass
    with pytest.raises(NexusProtocolError, match="operation"):
        stream.feed_frame({"t": "input.ack", "clientMessageId": "same", "sessionId": "s_bravo", "commandId":"cmd", "state":"queued", "seq":1, "revision":1})
    assert stream.input_result("same") is None


@pytest.mark.parametrize("payload", [
    {"t": "input"}, {"clientMutationId": "other"},
    {"agentId": "a_other"}, {"expectedSessionId": "s_other"},
    {"target": {"agentId": "a_other", "expectedSessionId": "s_other"}},
])
def test_mutation_payload_cannot_override_bound_envelope(payload: dict[str, Any]) -> None:
    stream = _stream("a_bravo", "s_bravo")
    with pytest.raises((ValueError, NexusProtocolError)):
        stream.enqueue_queue_mutation("queue.cancel", client_mutation_id="stable", payload=payload)
    assert stream.pending_ids == ()
    assert stream.outbound_size == 0


@pytest.mark.parametrize("operation", ["steer", "interrupt", "queue.mutation"])
@pytest.mark.parametrize("observed", [{}, {"sessionId": None}, {"sessionId": ""}, {"sessionId": "s_other"}])
def test_control_ack_validates_session_before_settling(operation: str, observed: dict[str, Any]) -> None:
    stream = _stream("a_bravo", "s_bravo")
    if operation == "steer":
        stream.enqueue_steer("draft", client_message_id="stable")
        result = stream.steer_result
    elif operation == "interrupt":
        stream.enqueue_interrupt(client_message_id="stable")
        result = stream.interrupt_result
    else:
        stream.enqueue_queue_mutation("queue.cancel", client_mutation_id="stable", payload={})
        result = stream.mutation_result
    key = "clientMutationId" if operation == "queue.mutation" else "clientMessageId"
    with pytest.raises(NexusProtocolError):
        stream.feed_frame({"t": f"{operation}.ack", key: "stable", **observed})
    assert stream.pending_ids == ("stable",)
    assert result("stable") is None
    stream.feed_frame({"t": f"{operation}.ack", key: "stable", "sessionId": "s_bravo"})
    assert stream.pending_ids == ()


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "queue.mutation", "command"])
def test_explicit_null_error_identity_is_not_an_omitted_correlated_error(operation: str) -> None:
    stream = _stream("a_bravo", "s_bravo")
    key = "clientCommandId" if operation == "command" else "clientMutationId" if operation == "queue.mutation" else "clientMessageId"
    with pytest.raises(NexusProtocolError):
        stream.feed_frame({"t": f"{operation}.err", key: "stable", "sessionId": None})


def test_session_bound_validates_without_adopting_foreign_identity() -> None:
    stream = _stream("a_bravo", "s_bravo")
    with pytest.raises(NexusProtocolError):
        stream.feed_frame({"t": "session.bound", "agentId": "a_other", "sessionId": "s_bravo"})
    assert stream.target.agent_id == "a_bravo"
    assert not stream._binding_ready.is_set()
    stream.feed_frame({"t": "session.bound", "agentId": "a_bravo", "sessionId": "s_bravo"})
    assert stream._binding_ready.is_set()


def test_structured_completion_requires_original_client_correlation() -> None:
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_command("compact", args=None, client_command_id="original")
    stream.feed_frame({"t": "command.done", "clientCommandId": "foreign", "ok": True})
    assert stream.command_result("foreign") is None
    for session in (None, "", "s_other"):
        with pytest.raises(NexusProtocolError):
            stream.feed_frame({"t": "command.done", "clientCommandId": "original", "ok": True, "sessionId": session})
        assert stream.command_result("original") is None
    stream.feed_frame({"t": "command.done", "clientCommandId": "original", "ok": True})
    assert stream.command_result("original")["ok"] is True


@pytest.mark.asyncio
async def test_sent_input_waits_for_original_receipt_without_replay_after_drop() -> None:
    stream = _stream("a_bravo", "s_bravo")
    envelope = stream.enqueue_input(
        "hello", client_message_id="input_1"
    )
    sent = await stream.next_outbound()
    stream.mark_sent(sent)

    stream.requeue_pending()
    stream.requeue_pending()

    assert stream.outbound_size == 0
    assert stream.pending_ids == ("input_1",)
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
async def test_configured_input_retains_frozen_envelope_without_replay() -> None:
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
        "expectedSessionId": "s_bravo",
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

    assert stream.outbound_size == 0
    assert stream._pending["input_configured"] is envelope


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["error", "cancel"])
async def test_input_send_attempt_is_not_replayed_when_socket_outcome_is_unknown(failure: str) -> None:
    stream = _stream("a_bravo", "s_bravo")
    stream.enqueue_input("once", client_message_id="original")
    stream._binding_ready.set()
    entered = asyncio.Event()

    class UncertainSocket:
        async def send_json(self, frame: dict[str, Any]) -> None:
            assert frame["clientMessageId"] == "original"
            entered.set()
            if failure == "error":
                raise OSError("connection lost after possible write")
            await asyncio.Event().wait()

    sender = asyncio.create_task(stream._send(cast(Any, UncertainSocket())))
    await asyncio.wait_for(entered.wait(), 1)
    if failure == "cancel":
        sender.cancel()
    await asyncio.gather(sender, return_exceptions=True)
    stream.requeue_pending()
    stream.requeue_pending()
    assert stream.pending_ids == ("original",)
    assert stream.outbound_size == 0
    assert stream.prompt_outcome("original") is None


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
async def test_ordinary_input_frame_carries_exact_binding_without_model_selection() -> None:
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
        "expectedSessionId": "s_bravo",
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
        "ws://127.0.0.1:4551/api/agui/ws?agentId=a_bravo&expectedSessionId=s_bravo&historyTurns=0"
    )
    stream.enqueue_steer("redirect", client_message_id="steer-id-only")
    assert await stream.next_outbound() == {
        "t": "steer",
        "agentId": "a_bravo",
        "expectedSessionId": "s_bravo",
        "target": {"agentId": "a_bravo", "expectedSessionId": "s_bravo"},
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
            "error": "unconfirmed",
        }
    )
    assert missing.input_result("missing")["error"] == "unconfirmed"
    assert missing.pending_ids == ("missing",)
    original = missing._pending["missing"]
    missing.requeue_pending()
    assert list(missing._outbound) == [original]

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
    stream.enqueue_input("original", client_message_id="same")

    for observed in (None, "s_replacement"):
        frame = {
            "t": "command.receipt",
            "clientId": "same",
            "commandId": "cmd_bravo",
            "state": "completed",
            "commandKind":"harness.prompt", "revision":2, "seq":2, "callerId":"s_human", "callerKind":"local.human", "callerName":"Human", "callerSessionId":"s_human",
        }
        if observed is not None:
            frame["sessionId"] = observed
        with pytest.raises(NexusProtocolError, match="expected s_bravo"):
            stream.feed_frame(frame)
        assert stream.command_receipt("same") is None

    stream.feed_frame({"t":"command.transition", "commandKind":"harness.prompt", "commandId":"cmd_bravo", "clientMessageId":"same", "sessionId":"s_bravo", "state":"started", "seq":1, "revision":1, "correlationOwned":True})
    stream.feed_frame(
        {
            "t": "command.receipt",
            "clientId": "same",
            "commandId": "cmd_bravo",
            "sessionId": "s_bravo",
            "state": "completed",
            "commandKind":"harness.prompt", "revision":2, "seq":2, "callerId":"s_human", "callerKind":"local.human", "callerName":"Human", "callerSessionId":"s_human",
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
