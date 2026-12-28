"""Focused live-projection contract tests (separate from durable PACT)."""

from __future__ import annotations

import asyncio
import json
import queue
import threading
import time
from collections import deque
from urllib.parse import parse_qs, urlparse

import pytest

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry


def _reader(mutations: list[dict]) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "organizer"
    reader.expected_session_id = None
    reader.expected_agent_id = None
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._open_message_chunks = {}
    reader._open_message_chars = {}
    reader._open_tool_arg_chunks = {}
    reader._open_tool_arg_chars = {}
    reader._pending_record_rows = {}
    reader._pending_record_turns = deque()
    reader._recording_stalled = False
    reader._input_errors = deque(maxlen=32)
    reader._input_results = {}
    reader._steer_results = {}
    reader._interrupt_results = {}
    reader._pending_inputs = {}
    reader._queued_input_ids = set()
    reader._known_command_ids = {}
    reader._command_receipts = {}
    reader._input_queue = observe._InputDeque()
    reader._queue_snapshot = {
        "target": "organizer",
        "sessionId": None,
        "turnActive": False,
        "steerCapability": "none",
        "seq": 0,
        "revision": 0,
        "commands": [],
    }
    reader._queue_mutation_results = {}
    reader._pending_mutations = {}
    reader._queued_mutation_ids = set()
    reader._lock = threading.Lock()
    reader._recorder = None
    reader._on_mutation = mutations.append
    reader.turn_active = False
    reader._queue_hydrated = False
    reader._queue_authority_ok = True
    reader._queue_err_typed = False
    return reader


def _feed(reader: ObserveReader, event: dict) -> None:
    reader._consume_message(json.dumps(event))


@pytest.mark.parametrize("frame_kind", ["command.transition", "queue.snapshot"])
def test_live_projection_preserves_interruption_reason(frame_kind: str) -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    command = {
        "commandId": "cmd-interrupted",
        "clientMessageId": "client-interrupted",
        "sessionId": "s_organizer",
        "state": "cancelled",
        "text": "stopped early",
        "mode": "queue",
        "seq": 10,
        "revision": 2,
        "errorCode": -32004,
        "errorReason": "interrupted",
        "correlationOwned": True,
    }
    if frame_kind == "command.transition":
        _feed(reader, {"t": frame_kind, **command})
        projected = next(m["command"] for m in mutations if m["op"] == "queue_transition")
    else:
        _feed(reader, {"t": frame_kind, "target": "organizer", "sessionId": "s_organizer", "seq": 10,
                       "revision": 2, "commands": [command]})
        projected = next(m["commands"][0] for m in mutations if m["op"] == "queue_snapshot")
    assert projected.get("correlationOwned") is True
    assert projected.get("errorCode") == -32004
    assert projected.get("errorReason") == "interrupted"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["error", "cancel", "success"])
async def test_attempted_steer_is_inspected_not_replayed(failure):
    reader = _reader([])
    reader._stop = threading.Event()
    payload = {"t": "steer", "clientMessageId": "original"}
    reader._pending_inputs["original"] = payload
    reader._queued_input_ids.add("original")
    reader._input_queue.put(payload)
    sent = []

    class Socket:
        async def send_json(self, frame):
            sent.append(frame)
            if failure == "cancel":
                raise asyncio.CancelledError()
            if failure == "error":
                raise ConnectionError("acknowledgement lost")
            reader._stop.set()

    reader._record_provenance = lambda *_args, **_kwargs: None
    if failure == "success":
        await reader._send_inputs(Socket())
    else:
        with pytest.raises((ConnectionError, asyncio.CancelledError)):
            await reader._send_inputs(Socket())
    reader._stop.clear()
    reader._requeue_pending_inputs()
    assert sent == [payload]
    assert reader._pending_inputs["original"] == payload
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()


@pytest.mark.parametrize("owned,mode", [(True, "redirect"), (False, "redirect"), (True, "queue")])
def test_steer_admission_read_releases_pending_without_native_success(owned, mode):
    reader = _reader([])
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs["original"] = {"t": "steer", "clientMessageId": "original"}
    reader._attempted_steers = {"original"}
    reader.reconcile_queue_snapshot({
        "target": "organizer", "sessionId": "s_organizer", "seq": 9, "revision": 2,
        "commands": [{"commandId": "cmd", "clientMessageId": "original",
            "sessionId": "s_organizer", "seq": 9, "revision": 2, "state": "started",
            "mode": mode, "correlationOwned": owned}],
    })
    if owned and mode == "redirect":
        assert "original" not in reader._pending_inputs
        assert "original" not in reader._attempted_steers
        assert reader._known_command_ids["original"] == "cmd"
    else:
        assert "original" in reader._pending_inputs
    assert reader._steer_results == {}


@pytest.mark.parametrize("known", [False, True])
@pytest.mark.parametrize("pending_type,mode", [("steer", "queue"), ("input", "redirect")])
def test_observer_terminal_cannot_guess_original_operation(known, pending_type, mode):
    reader = _reader([])
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs["original"] = {"t": pending_type, "clientMessageId": "original"}
    if known:
        reader._known_command_ids["original"] = "cmd"
    reader.reconcile_queue_snapshot({
        "target": "organizer", "sessionId": "s_organizer", "seq": 9, "revision": 2,
        "commands": [{"commandId": "cmd", "clientMessageId": "original",
            "sessionId": "s_organizer", "seq": 9, "revision": 2, "state": "completed",
            "mode": mode, "correlationOwned": True}],
    })
    assert ("original" not in reader._pending_inputs) == known


@pytest.mark.parametrize("status", [400, 401, 403, 404, 500, None])
def test_post_enqueue_error_keeps_observer_original_pending(monkeypatch, status):
    monkeypatch.setattr(ObserveReader,"_run",lambda self: None)
    reader = ObserveReader("http://localhost:19999",{},"organizer",expected_agent_id="a_organizer",expected_session_id="s_organizer")
    reader.send_input("original", client_message_id="same")
    _feed(reader,{"t":"input.err","clientMessageId":"same","sessionId":"s_organizer","status":status,"error":"unconfirmed"})
    assert "same" in reader._pending_inputs
    assert reader._input_queue.get_nowait()["clientMessageId"] == "same"


def test_observer_terminal_snapshot_removal_cannot_be_resurrected(monkeypatch):
    monkeypatch.setattr(ObserveReader,"_run",lambda self: None)
    reader = ObserveReader("http://localhost:19999",{},"organizer",expected_agent_id="a_organizer",expected_session_id="s_organizer")
    reader.send_input("original",client_message_id="same")
    original = reader._input_queue.get_nowait()
    reader.reconcile_queue_snapshot({"target":"organizer","sessionId":"s_organizer","seq":2,"revision":2,"commands":[{"commandId":"cmd","clientMessageId":"same","sessionId":"s_organizer","state":"failed","seq":2,"revision":2,"errorCode":-32011,"correlationOwned":True}]})
    reader._requeue_input_at_head(original)
    reader._requeue_pending_inputs()
    assert "same" not in reader._pending_inputs
    with pytest.raises(queue.Empty): reader._input_queue.get_nowait()
    assert not reader._queue_hydrated


@pytest.mark.parametrize("malformation", ["duplicate-command", "boolean-cursor", "boolean-revision", "sparse-header", "older-http"])
def test_observer_snapshot_atomic_identity_and_cursor_fence(malformation):
    reader = _reader([])
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs = {cid:{"t":"input", "clientMessageId":cid} for cid in ("c1", "c2")}
    commands = [{"commandId":cid, "clientMessageId":cid, "sessionId":"s_organizer", "state":"failed", "seq":5, "revision":1, "correlationOwned":True} for cid in ("c1", "c2")]
    value = {"target":"organizer", "sessionId":"s_organizer", "seq":5, "revision":1, "commands":commands}
    if malformation == "duplicate-command":
        commands[1]["commandId"] = "c1"
    elif malformation == "boolean-cursor":
        value["seq"] = True
    elif malformation == "boolean-revision":
        value["revision"] = False
    elif malformation == "sparse-header":
        del value["seq"]
    else:
        reader.reconcile_queue_snapshot({"target":"organizer", "sessionId":"s_organizer", "seq":10, "revision":1, "commands":[]})
    if malformation in {"sparse-header", "older-http"}:
        reader.reconcile_queue_snapshot(value)
    else:
        with pytest.raises(RuntimeError, match="snapshot authority"):
            reader.reconcile_queue_snapshot(value)
    assert set(reader._pending_inputs) == {"c1", "c2"}
    assert reader._queue_snapshot["seq"] == 0


@pytest.mark.asyncio
async def test_observer_sender_checks_retirement_after_dequeue(monkeypatch):
    reader = _reader([])
    reader.expected_session_id = "s_organizer"
    reader._stop = threading.Event()
    original = {"t":"input", "clientMessageId":"original"}
    unrelated = {"t":"input", "clientMessageId":"unrelated"}
    reader._pending_inputs = {"original":original,"unrelated":unrelated}
    frames = deque([original, unrelated, None])
    def dequeue():
        frame = frames.popleft()
        if frame is original:
            reader.reconcile_queue_snapshot({"target":"organizer", "sessionId":"s_organizer", "seq":5, "revision":1, "commands":[{"commandId":"cmd", "clientMessageId":"original", "sessionId":"s_organizer", "state":"completed", "seq":5, "revision":1, "correlationOwned":True}]})
            reader._requeue_input_at_head(original)
        return frame
    monkeypatch.setattr(reader._input_queue,"get_nowait",dequeue)
    monkeypatch.setattr(reader,"_record_provenance",lambda *_args, **_kwargs:None)
    sent = []
    class Socket:
        async def send_json(self, frame): sent.append(frame)
    await reader._send_inputs(Socket())
    assert sent == [unrelated]
    assert set(reader._pending_inputs) == {"unrelated"}


def test_registry_constructor_callback_has_reserved_current_source(monkeypatch):
    observed = threading.Event()
    def run(reader):
        reader._emit_mutation({"op":"upsert", "row":{"text":"first callback"}})
        observed.set()
    monkeypatch.setattr(ObserveReader,"_run",run)
    registry = ObserveRegistry()
    events = []
    registry.set_on_mutation(events.append)
    reader = registry.ensure("http://localhost:19999",{},"organizer","s_organizer",expected_agent_id="a_organizer")
    try:
        assert observed.wait(1)
        assert events[0]["sourceGeneration"] == registry.source_generation
        assert events[0]["row"]["text"] == "first callback"
    finally:
        registry.stop_all()


def test_registry_replacement_fences_saved_old_callback_and_results(monkeypatch):
    monkeypatch.setattr(ObserveReader,"_run",lambda self: None)
    events = []
    registry = ObserveRegistry()
    registry.set_on_mutation(events.append)
    old = registry.ensure("http://localhost:19999",{"Cookie":"A"},"organizer","s_organizer",expected_agent_id="a_organizer")
    old.send_input("old",client_message_id="same")
    callback = old._on_mutation
    current = registry.ensure("http://localhost:19999",{"Cookie":"B"},"organizer","s_organizer",expected_agent_id="a_organizer")
    callback({"op":"input_uncertain","clientMessageId":"same"})
    _feed(old,{"t":"input.err","clientMessageId":"same","sessionId":"s_organizer","error":"old"})
    assert events == []
    assert old.input_result("same") is None
    current._emit_mutation({"op":"input_uncertain","clientMessageId":"same"})
    assert len(events) == 1
    assert isinstance(events[0]["sourceGeneration"], str)


def test_rename_keeps_the_original_exact_pending_envelope(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_input("original", client_message_id="same")
    original = json.loads(json.dumps(reader._pending_inputs["same"]))
    reader.retarget("organizer", "new label")
    assert reader._pending_inputs["same"] == original
    assert reader._input_queue.get_nowait() == original


@pytest.mark.parametrize("original,foreign", [
    (original, foreign)
    for original in ("input", "steer", "interrupt", "queue.mutation")
    for foreign in ("input", "steer", "interrupt", "queue.mutation")
    if original != foreign
])
@pytest.mark.parametrize("suffix", ["ack", "err"])
def test_reply_family_cannot_retire_or_project_another_operation(monkeypatch, original, foreign, suffix):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    mutations = []
    reader._on_mutation = mutations.append
    reader.turn_active = True
    if original in ("input", "steer"):
        getattr(reader, f"send_{original}")("draft", client_message_id="same")
    elif original == "interrupt":
        reader.send_interrupt(client_message_id="same")
    else:
        reader.send_queue_mutation("cancel", client_mutation_id="same")
    getters = {
        "input": reader.input_result, "steer": reader.steer_result,
        "interrupt": reader.interrupt_result, "queue.mutation": reader.queue_mutation_result,
    }
    def reply(family, kind):
        key = "clientMutationId" if family == "queue.mutation" else "clientMessageId"
        return {"t": f"{family}.{kind}", key: "same", "sessionId": "s_organizer", **({"commandId": "cmd:same", "state": "queued", "revision": 1, "seq": 1} if kind == "ack" and family == "input" else {"error": "rejected"})}
    pending = reader._pending_mutations if original == "queue.mutation" else reader._pending_inputs
    with pytest.raises(RuntimeError, match="operation"):
        _feed(reader, reply(foreign, suffix))
    assert "same" in pending
    assert getters[foreign]("same") is None
    assert mutations == []
    assert reader.turn_active is True
    matching = reply(original, "ack")
    _feed(reader, matching)
    assert "same" not in pending
    assert getters[original]("same") == matching
    _feed(reader, matching)
    assert getters[original]("same") == matching


def test_structured_done_requires_original_correlation_and_rejects_explicit_foreign_session(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_command("compact", client_command_id="original")
    _feed(reader, {"t": "command.done", "clientCommandId": "foreign", "ok": True})
    assert reader.command_result("foreign") is None
    for session in (None, "", "s_other"):
        with pytest.raises(RuntimeError):
            _feed(reader, {"t": "command.done", "clientCommandId": "original", "ok": True, "sessionId": session})
        assert reader.command_result("original") is None
    _feed(reader, {"t": "command.done", "clientCommandId": "original", "ok": True})
    assert reader.command_result("original")["ok"] is True


def test_provisional_command_ack_with_benign_metadata_waits_for_command_done(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_command("compact", client_command_id="cid-ack-meta")
    reader.send_command("compact", client_command_id="cid-ack-msg-only")
    reader.send_command("compact", client_command_id="cid-ack-refused")
    reader.send_command("compact", client_command_id="cid-ack-err-no-ok")

    # Benign metadata on ok: True or untyped ack MUST stay provisional.
    _feed(reader, {
        "t": "command.ack",
        "clientCommandId": "cid-ack-meta",
        "ok": True,
        "message": "accepted",
        "detail": "queued",
    })
    assert reader.command_acked("cid-ack-meta") is True
    assert reader.command_result("cid-ack-meta") is None
    assert "cid-ack-meta" in reader._pending_command_ids
    assert reader.has_pending_work() is True

    _feed(reader, {
        "t": "command.ack",
        "clientCommandId": "cid-ack-msg-only",
        "message": "accepted",
        "detail": "queued",
    })
    assert reader.command_acked("cid-ack-msg-only") is True
    assert reader.command_result("cid-ack-msg-only") is None

    # Terminal command.done settles the provisional ack cleanly.
    _feed(reader, {"t": "command.done", "clientCommandId": "cid-ack-meta", "ok": True})
    assert reader.command_result("cid-ack-meta")["ok"] is True
    assert reader.command_acked("cid-ack-meta") is False
    assert "cid-ack-meta" not in reader._pending_command_ids

    # Explicit refusals settle immediately.
    _feed(reader, {
        "t": "command.ack",
        "clientCommandId": "cid-ack-refused",
        "ok": False,
        "error": "headed_pre_entry_deferred: waiting for prompt",
    })
    assert reader.command_result("cid-ack-refused")["error"] == "headed_pre_entry_deferred: waiting for prompt"

    _feed(reader, {
        "t": "command.ack",
        "clientCommandId": "cid-ack-err-no-ok",
        "error": "explicit refusal without ok flag",
    })
    assert reader.command_result("cid-ack-err-no-ok")["error"] == "explicit refusal without ok flag"


def test_send_inputs_records_command_dispatched_at_only_after_ws_send(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_command("compact", client_command_id="cid-ws-send")
    assert reader.command_dispatched_at("cid-ws-send") is None

    sent: list[dict[str, Any]] = []

    class _FakeWs:
        async def send_json(self, payload):
            sent.append(payload)
            reader.stop()

    asyncio.run(reader._send_inputs(_FakeWs(), require_binding=False))
    assert len(sent) == 1
    assert sent[0]["t"] == "command"
    assert sent[0]["clientCommandId"] == "cid-ws-send"
    assert isinstance(reader.command_dispatched_at("cid-ws-send"), float)
    assert reader.command_write_attempted("cid-ws-send") is True


def test_pre_dispatch_cancel_retires_queued_command_with_zero_late_writes_on_reconnect(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    async def exercise():
        sent: list[dict[str, Any]] = []

        class _Ws:
            async def send_json(self, payload):
                sent.append(payload)

        # Hold sender before transport write (waiting for session.bound).
        reader._ws_binding_ready = asyncio.Event()
        sender1 = asyncio.create_task(reader._send_inputs(_Ws(), require_binding=True))
        reader.send_command("compact", client_command_id="cid-pre-cancel")
        await asyncio.sleep(0.02)
        assert sent == []
        assert reader.command_write_attempted("cid-pre-cancel") is False

        # Cancel pre-dispatch before transport write; stops sender1 like disconnect.
        assert reader.cancel_pending_command("cid-pre-cancel") is False
        assert "cid-pre-cancel" not in reader._pending_command_ids
        assert "cid-pre-cancel" in reader._cancelled_command_ids
        sender1.cancel()
        await asyncio.gather(sender1, return_exceptions=True)

        # Simulate reconnect + Retry offering a new clientCommandId.
        reader._requeue_pending_inputs()
        _feed(reader, {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        reader._ws_binding_ready.set()
        reader.send_command("compact", client_command_id="cid-retry-2")
        reader._input_queue.put(None)

        await reader._send_inputs(_Ws(), require_binding=True)
        assert [p["clientCommandId"] for p in sent] == ["cid-retry-2"]

    asyncio.run(exercise())


def test_send_inputs_marks_write_attempted_before_ws_send_and_never_requeues_after_attempt(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    async def exercise():
        attempted_during_send: list[bool] = []

        class _DropOnSendWs:
            async def send_json(self, payload):
                attempted_during_send.append(reader.command_write_attempted(payload["clientCommandId"]))
                raise RuntimeError("socket dropped mid-write")

        reader.send_command("compact", client_command_id="cid-attempted-drop")
        with pytest.raises(RuntimeError, match="socket dropped mid-write"):
            await reader._send_inputs(_DropOnSendWs(), require_binding=False)

        assert attempted_during_send == [True]
        assert reader.command_write_attempted("cid-attempted-drop") is True
        assert reader.command_dispatched_at("cid-attempted-drop") is None
        assert reader.cancel_pending_command("cid-attempted-drop") is True

        # Reconnect after an attempted write does NOT re-send cid-attempted-drop.
        reconnected_sent: list[dict[str, Any]] = []

        class _HealthyWs:
            async def send_json(self, payload):
                reconnected_sent.append(payload)

        reader._requeue_pending_inputs()
        reader._input_queue.put(None)
        await reader._send_inputs(_HealthyWs(), require_binding=False)
        assert reconnected_sent == []

    asyncio.run(exercise())


def test_session_bound_is_checked_transport_metadata_not_adopted_authority(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    for identity in ({}, {"agentId": "a_foreign", "sessionId": "s_organizer"}, {"agentId": "a_organizer", "sessionId": "s_other"}):
        with pytest.raises(RuntimeError):
            _feed(reader, {"t": "session.bound", **identity})
    _feed(reader, {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
    assert reader.expected_agent_id == "a_organizer"
    assert reader.expected_session_id == "s_organizer"
    assert reader.turn_active is False
    assert reader.tail() == []


@pytest.mark.parametrize("binding", [
    {},
    {"expected_agent_id": "a_organizer"},
    {"expected_session_id": "s_organizer"},
    {"expected_agent_id": "a_organizer", "expected_session_id": "s_organizer"},
])
def test_session_bound_allows_observation_without_adopting_mutation_authority(
    monkeypatch, binding,
):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", **binding)
    _feed(reader, {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
    _feed(reader, {
        "t": "queue.snapshot", "target": "organizer", "sessionId": "s_organizer",
        "seq": 1, "revision": 1, "commands": [],
    })
    _feed(reader, {
        "type": "TEXT_MESSAGE_START", "messageId": "observed",
        "role": "assistant", "streamEventId": "10",
    })
    _feed(reader, {
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "observed",
        "delta": "live output", "streamEventId": "11",
    })
    _feed(reader, {
        "type": "TEXT_MESSAGE_END", "messageId": "observed",
        "streamEventId": "12",
    })
    assert [row["text"] for row in reader.tail()] == ["live output"]
    assert reader.expected_agent_id == binding.get("expected_agent_id")
    assert reader.expected_session_id == binding.get("expected_session_id")
    assert reader.observed_session_id == "s_organizer"
    if len(binding) < 2:
        mutations = [
            lambda: reader.send_input("draft", client_message_id="input"),
            lambda: reader.send_steer("draft", client_message_id="steer"),
            lambda: reader.send_interrupt(client_message_id="interrupt"),
            lambda: reader.send_command("compact", client_command_id="command"),
            *[
                lambda operation=operation: reader.send_queue_mutation(
                    operation, client_mutation_id=operation,
                )
                for operation in ("cancel", "edit", "reorder", "redirect_now")
            ],
        ]
        for mutate in mutations:
            with pytest.raises(RuntimeError, match="captured stable agent"):
                mutate()
        assert reader._pending_inputs == {}
        assert reader._pending_mutations == {}
        with pytest.raises(queue.Empty):
            reader._input_queue.get_nowait()


@pytest.mark.parametrize("binding,field", [
    ({"expected_agent_id": "a_organizer"}, "agentId"),
    ({"expected_session_id": "s_organizer"}, "sessionId"),
    ({"expected_agent_id": "a_organizer", "expected_session_id": "s_organizer"}, "agentId"),
    ({"expected_agent_id": "a_organizer", "expected_session_id": "s_organizer"}, "sessionId"),
])
def test_session_bound_rejects_each_captured_field_mismatch(monkeypatch, binding, field):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", **binding)
    event = {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"}
    event[field] = "foreign"
    with pytest.raises(RuntimeError, match="does not match the captured session binding"):
        _feed(reader, event)
    assert reader.expected_agent_id == binding.get("expected_agent_id")
    assert reader.expected_session_id == binding.get("expected_session_id")


@pytest.mark.parametrize("field", ["agentId", "sessionId"])
@pytest.mark.parametrize("value", [None, "", " ", 1])
def test_session_bound_rejects_malformed_observation_identity(monkeypatch, field, value):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
    event = {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"}
    event[field] = value
    with pytest.raises(RuntimeError, match="does not match the captured session binding"):
        _feed(reader, event)


@pytest.mark.parametrize("operation,kind", [("input", "prompt"), ("steer", "steer"), ("interrupt", "interrupt")])
def test_receipt_before_ack_keeps_original_operation_correlation(monkeypatch, operation, kind):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    if operation == "interrupt":
        reader.send_interrupt(client_message_id="same")
    else:
        getattr(reader, f"send_{operation}")("draft", client_message_id="same")
    receipt = _terminal_receipt(f"harness.{kind}", "same")
    with pytest.raises(RuntimeError, match="operation"):
        _feed(reader, {**receipt, "commandKind": "harness.compact"})
    assert reader.command_receipt("same") is None
    assert "same" in reader._pending_inputs
    if operation in {"input", "steer"}:
        _feed(reader, {"t":"command.transition", "commandKind":f"harness.{kind}", "commandId":receipt["commandId"], "clientMessageId":"same", "sessionId":"s_organizer", "state":"started", "seq":1, "revision":1, "correlationOwned":True})
    _feed(reader, receipt)
    _feed(reader, {"t": f"{operation}.ack", "clientMessageId": "same", "sessionId": "s_organizer", **({"commandId":receipt["commandId"], "state":"queued", "revision":1, "seq":1} if operation == "input" else {})})
    assert reader.command_receipt("same") == receipt
    assert "same" not in reader._pending_inputs


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "queue.mutation"])
def test_explicit_foreign_error_does_not_clear_original_pending(monkeypatch, operation):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    if operation in ("input", "steer"):
        getattr(reader, f"send_{operation}")("draft", client_message_id="stable")
    elif operation == "interrupt":
        reader.send_interrupt(client_message_id="stable")
    else:
        reader.send_queue_mutation("cancel", client_mutation_id="stable")
    key = "clientMutationId" if operation == "queue.mutation" else "clientMessageId"
    pending = reader._pending_mutations if operation == "queue.mutation" else reader._pending_inputs
    for session in (None, "", "s_other"):
        with pytest.raises(RuntimeError):
            _feed(reader, {"t": f"{operation}.err", key: "stable", "sessionId": session, "error": "rejected"})
        assert "stable" in pending
    _feed(reader, {"t": f"{operation}.err", key: "stable", "error": "rejected"})
    assert ("stable" in pending) is (operation == "input")


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "cancel", "edit", "reorder", "redirect_now", "command"])
def test_mutation_emitter_uses_only_captured_exact_pair(monkeypatch, operation) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    if operation == "input":
        reader.send_input("draft", client_message_id="stable")
    elif operation == "steer":
        reader.send_steer("draft", client_message_id="stable")
    elif operation == "interrupt":
        reader.send_interrupt(client_message_id="stable")
    elif operation == "command":
        reader.send_command("compact", client_command_id="stable")
    else:
        reader.send_queue_mutation(operation, client_mutation_id="stable")
    frame = reader._input_queue.get_nowait()
    assert frame["agentId"] == "a_organizer"
    assert frame["expectedSessionId"] == "s_organizer"
    if isinstance(frame.get("target"), dict):
        assert frame["target"]["agentId"] == "a_organizer"
        assert frame["target"]["expectedSessionId"] == "s_organizer"


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "cancel", "command"])
@pytest.mark.parametrize("binding", [{}, {"expected_agent_id": "a_organizer"}, {"expected_agent_id": "a_organizer", "expected_session_id": " "}])
def test_unbound_reader_cannot_enqueue_mutations(monkeypatch, operation, binding) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", **binding)
    with pytest.raises(RuntimeError):
        if operation == "input":
            reader.send_input("draft", client_message_id="stable")
        elif operation == "steer":
            reader.send_steer("draft", client_message_id="stable")
        elif operation == "interrupt":
            reader.send_interrupt(client_message_id="stable")
        elif operation == "command":
            reader.send_command("compact", client_command_id="stable")
        else:
            reader.send_queue_mutation(operation, client_mutation_id="stable")
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "cancel"])
def test_reader_rejects_caller_agent_override(monkeypatch, operation) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    with pytest.raises(RuntimeError):
        if operation in ("input", "steer"):
            getattr(reader, f"send_{operation}")("draft", client_message_id="stable", agent_id="a_foreign")
        elif operation == "interrupt":
            reader.send_interrupt(client_message_id="stable", agent_id="a_foreign")
        else:
            reader.send_queue_mutation(operation, client_mutation_id="stable", agent_id="a_foreign")
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()


@pytest.mark.parametrize("operation", ["input", "steer", "interrupt", "queue.mutation"])
@pytest.mark.parametrize("observed", [{}, {"sessionId": None}, {"sessionId": ""}, {"sessionId": "s_other"}])
def test_reader_ack_validates_exact_session_before_pending_settlement(monkeypatch, operation, observed) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    if operation in ("input", "steer"):
        getattr(reader, f"send_{operation}")("draft", client_message_id="stable")
    elif operation == "interrupt":
        reader.send_interrupt(client_message_id="stable")
    else:
        reader.send_queue_mutation("cancel", client_mutation_id="stable")
    key = "clientMutationId" if operation == "queue.mutation" else "clientMessageId"
    result = reader.queue_mutation_result if operation == "queue.mutation" else getattr(reader, f"{operation}_result")
    with pytest.raises(RuntimeError):
        _feed(reader, {"t": f"{operation}.ack", key: "stable", **observed})
    assert result("stable") is None
    assert "stable" in (reader._pending_mutations if operation == "queue.mutation" else reader._pending_inputs)


def _terminal_receipt(
    command_kind: str,
    client_id: str,
    *,
    state: str = "completed",
    result: object | None = None,
) -> dict:
    receipt = {
        "t": "command.receipt",
        "commandKind": command_kind,
        "commandId": f"cmd:{client_id}",
        "clientId": client_id,
        "sessionId": "s_organizer",
        "state": state,
        "revision": 1,
        "seq": 1,
        "callerId": "s_human",
        "callerKind": "local.human",
        "callerName": "Operator",
        "callerSessionId": "s_human",
    }
    if state == "failed":
        receipt["error"] = {"code": -32001, "message": "failed"}
    elif command_kind == "harness.prompt":
        receipt["result"] = (
            {"delivered": True} if result is None else result
        )
    elif command_kind == "harness.steer":
        receipt["result"] = (
            {"accepted": True, "delivery": "steered"}
            if result is None
            else result
        )
    elif result is not None:
        receipt["result"] = result
    return receipt


def test_emits_bounded_authoritative_redraw_after_text_deltas() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "m1",
            "role": "assistant",
            "streamEventId": "10",
        },
    )
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": "m1",
            "delta": "partial",
            "streamEventId": "11",
        },
    )
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": "m1",
            "streamEventId": "12",
        },
    )

    assert [mutation["op"] for mutation in mutations] == [
        "upsert",
        "append_text",
        "upsert",
        "settle",
    ]
    redraw = mutations[-2]
    assert redraw["row"]["id"] == "m1"
    assert redraw["row"]["text"] == "partial"
    assert redraw["sourceEventId"]
    assert "events" not in redraw


def test_many_text_deltas_use_bounded_chunks_and_stop_projection_amplification(
    monkeypatch,
) -> None:
    monkeypatch.setattr(observe, "TEXT_PREVIEW_CHARS", 96)
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "large",
            "role": "assistant",
            "streamEventId": "start",
        },
    )
    for index in range(200):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": "large",
                "delta": "0123456789",
                "streamEventId": f"delta:{index}",
            },
        )

    # The backend retains chunks, not a repeatedly copied accumulated string;
    # once the bounded preview is full it emits no more React mutations.
    assert reader._open_messages["large"]["text"] == ""
    assert len("".join(reader._open_message_chunks["large"])) == 96
    assert sum(mutation["op"] == "append_text" for mutation in mutations) < 12

    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": "large",
            "streamEventId": "end",
        },
    )
    projected = reader.tail()[0]["text"]
    assert len(projected) == 96
    assert "truncated" in projected


def test_emits_correlated_input_ack_error_and_turn_state() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_agent_id = "a_organizer"
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs = {
        cid: {"t": "input", "clientMessageId": cid}
        for cid in ("client-1", "client-2")
    }
    _feed(reader, {"t": "input.ack", "sessionId": "s_organizer", "clientMessageId": "client-1", "commandId":"cmd:client-1", "state":"queued", "revision":1, "seq":1})
    _feed(
        reader,
        {
            "t": "input.err",
            "clientMessageId": "client-2",
            "error": "denied",
        },
    )
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "20"})
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "21"})

    assert [mutation for mutation in mutations if mutation["op"] != "queue_transition"] == [{"agentId": "a_organizer", "runtimeSessionId": "s_organizer", **mutation} for mutation in [
        {
            "session": "organizer",
            "op": "input_ack",
            "clientMessageId": "client-1",
        },
        {
            "session": "organizer",
            "op": "input_uncertain",
            "disposition": "ack_pending_uncertain",
            "clientMessageId": "client-2",
            "error": "denied",
        },
        {"session": "organizer", "op": "turn_active", "turnActive": True},
        {"session": "organizer", "op": "turn_active", "turnActive": False},
    ]]


def test_steer_timeout_waits_for_durable_receipt_without_false_error(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-timeout",
        agent_id="a_organizer",
    )

    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-timeout",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_1",
        },
    )

    assert "steer-timeout" in reader._pending_inputs
    assert mutations == []
    reader._known_command_ids["steer-timeout"] = "cmd:steer-timeout"  # preceding admitted command association

    _feed(
        reader,
        _terminal_receipt("harness.steer", "steer-timeout"),
    )

    assert "steer-timeout" not in reader._pending_inputs
    assert mutations == [
            {
                "session": "organizer",
                "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
                "op": "command_receipt",
            "commandKind": "harness.steer",
            "commandId": "cmd:steer-timeout",
            "clientId": "steer-timeout",
            "sessionId": "s_organizer",
            "state": "completed",
            "revision": 1,
            "seq": 1,
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
            "result": {"accepted": True, "delivery": "steered"},
        },
            {
                "session": "organizer",
                "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
                "op": "input_ack",
            "clientMessageId": "steer-timeout",
        }
    ]


@pytest.mark.parametrize("receipt_first", [False, True])
def test_exact_steer_completion_retires_original_input_across_ack_race(
    monkeypatch, receipt_first,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
        on_mutation=mutations.append,
    )
    reader.send_steer("original", client_message_id="exact-steer", agent_id="a_organizer")
    original = reader._input_queue.get_nowait()
    reader._known_command_ids["exact-steer"] = "cmd:exact-steer"
    receipt = _terminal_receipt(
        "harness.steer",
        "exact-steer",
        result={
            "sessionId": "s_organizer",
            "accepted": True,
            "delivery": "steered",
            "turnId": "native-turn",
        },
    )
    timeout = {
        "t": "steer.err",
        "clientMessageId": "exact-steer",
        "sessionId": "s_organizer",
        "status": 503,
        "error": "daemon IPC request timed out after 10000ms: rpc_exact",
    }
    for event in ([receipt, timeout] if receipt_first else [timeout, receipt]):
        _feed(reader, event)
    _feed(reader, receipt)

    assert "exact-steer" not in reader._pending_inputs
    assert reader.command_receipt("exact-steer") == receipt
    assert [m["op"] for m in mutations].count("command_receipt") == 1
    assert [m["op"] for m in mutations].count("input_ack") == (0 if receipt_first else 1)
    reader._requeue_input_at_head(original)
    reader._requeue_pending_inputs()
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()


@pytest.mark.parametrize(
    "result",
    [
        {"accepted": False, "delivery": "steered"},
        {"accepted": True, "delivery": "steered", "sessionId": "s_foreign"},
        {"accepted": True, "delivery": "steered", "sessionId": ""},
        {"accepted": True, "delivery": "steered", "sessionId": None},
    ],
)
def test_steer_completion_requires_positive_acceptance_and_matching_result_session(
    result,
):
    receipt = _terminal_receipt("harness.steer", "exact-steer", result=result)
    assert not observe.is_completed_steer_receipt(receipt, "exact-steer")


def test_invalid_steer_result_cannot_settle_a_pending_timeout(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-invalid",
        agent_id="a_organizer",
    )
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-invalid",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_bad",
        },
    )
    receipt = _terminal_receipt(
        "harness.steer",
        "steer-invalid",
        result={"accepted": True, "delivery": "invented"},
    )
    reader._known_command_ids["steer-invalid"] = receipt["commandId"]

    _feed(reader, receipt)

    assert "steer-invalid" in reader._pending_inputs
    assert mutations == [
            {
                "session": "organizer",
                "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
                "op": "command_receipt",
            **{key: value for key, value in receipt.items() if key != "t"},
        }
    ]


def test_completed_steer_receipt_before_timeout_suppresses_late_false_error(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-race",
        agent_id="a_organizer",
    )

    reader._known_command_ids["steer-race"] = "cmd:steer-race"
    _feed(reader, _terminal_receipt("harness.steer", "steer-race"))
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-race",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_2",
        },
    )

    assert mutations == [
            {
                "session": "organizer",
                "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
                "op": "command_receipt",
            "commandKind": "harness.steer",
            "commandId": "cmd:steer-race",
            "clientId": "steer-race",
            "sessionId": "s_organizer",
            "state": "completed",
            "revision": 1,
            "seq": 1,
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
            "result": {"accepted": True, "delivery": "steered"},
        }
    ]


def test_typed_no_active_turn_rejection_settles_stale_busy_projection(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer", on_mutation=mutations.append
    )
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "native_steer",
            "seq": 4,
            "revision": 4,
            "commands": [],
        },
    )
    mutations.clear()
    reader.send_steer("redirect now", client_message_id="steer-rejected")

    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-rejected",
            "status": 409,
            "error": "no active turn to steer",
        },
    )

    assert "steer-rejected" not in reader._pending_inputs
    assert reader.turn_active is False
    assert reader.queue_snapshot()["turnActive"] is False
    assert mutations == [
        {
            "session": "organizer",
            "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
            "runtimeSessionId": "s_organizer",
            "op": "turn_active",
            "turnActive": False,
            "turnEndObserved": False,
        },
        {
            "session": "organizer",
            "gateway": "http://localhost:19999",
                "agentId": "a_organizer", "runtimeSessionId": "s_organizer",
            "runtimeSessionId": "s_organizer",
            "op": "input_error",
            "clientMessageId": "steer-rejected",
            "error": "no active turn to steer",
        },
    ]


def test_queue_snapshot_and_transition_project_daemon_truth_without_losing_text():
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 4,
            "revision": 4,
            "commands": [
                {
                    "commandId": "cmd-1",
                    "clientMessageId": "client-1",
                    "sessionId": "s_organizer",
                    "text": "keep this body",
                    "state": "queued",
                    "mode": "queue",
                    "revision": 1,
                    "seq": 4,
                    "createdAt": 100,
                },
                {
                    "commandId": "cmd-2",
                    "clientMessageId": "client-2",
                    "sessionId": "s_organizer",
                    "text": "stay second",
                    "state": "queued",
                    "mode": "queue",
                    "revision": 1,
                    "seq": 4,
                    "createdAt": 101,
                },
            ],
        },
    )
    _feed(
        reader,
        {
            "t": "command.transition",
            "commandId": "cmd-1",
            "clientMessageId": "client-1",
            "sessionId": "s_organizer",
            "state": "claimed",
            "mode": "queue",
            "revision": 2,
            "seq": 5,
        },
    )

    snapshot = reader.queue_snapshot()
    assert snapshot["turnActive"] is True
    assert reader.turn_active is False
    assert snapshot["steerCapability"] == "interrupt_and_send"
    assert snapshot["seq"] == 5
    assert snapshot["commands"] == [
        {
            "commandId": "cmd-1",
            "clientMessageId": "client-1",
            "sessionId": "s_organizer",
            "text": "keep this body",
            "state": "claimed",
            "mode": "queue",
            "revision": 2,
            "sequence": 5,
            "createdAt": 100,
        },
        {
            "commandId": "cmd-2",
            "clientMessageId": "client-2",
            "sessionId": "s_organizer",
            "text": "stay second",
            "state": "queued",
            "mode": "queue",
            "revision": 1,
            "sequence": 4,
            "createdAt": 101,
        },
    ]
    assert [mutation["op"] for mutation in mutations] == [
        "queue_snapshot",
        "queue_transition",
    ]
    assert "turnActive" not in mutations[0]

    # Older replay cannot rewind the queue after the transition, and updating
    # cmd-1 did not move it behind cmd-2.
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 4,
            "revision": 4,
            "commands": [],
        },
    )
    assert reader.queue_snapshot()["seq"] == 5
    assert [
        command["commandId"] for command in reader.queue_snapshot()["commands"]
    ] == ["cmd-1", "cmd-2"]


def test_queue_snapshot_rejects_a_different_runtime_session() -> None:
    reader = _reader([])
    reader.expected_session_id = "s_current"

    with pytest.raises(RuntimeError, match="runtime session changed"):
        _feed(
            reader,
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_previous",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 9,
                "revision": 9,
                "commands": [],
            },
        )

    assert reader.queue_snapshot()["sessionId"] is None


def test_session_socket_url_binds_the_exact_agent_identity() -> None:
    reader = _reader([])
    reader._base_url = "http://127.0.0.1:4100"
    reader.expected_session_id = "s_current"
    reader.expected_agent_id = "a_current"
    reader._last_stream_id = None

    parsed = urlparse(reader._ws_url())

    assert parsed.path == "/api/agui/ws"
    assert parse_qs(parsed.query) == {
        "session": ["organizer"],
        "agentId": ["a_current"],
        "expectedSessionId": ["s_current"],
        "historyTurns": [str(observe._INITIAL_HISTORY_TURNS)],
    }


def test_queue_err_subscribe_rejection_fails_the_reader_loudly() -> None:
    # Regression (the finding): the gateway's subscription onError emits
    # {t: "queue.err", error} (ws.mjs). Before the fix this frame fell
    # through _consume_message silently, leaving the reader marked live
    # with no queue projection. Pre-hydration it must raise so the socket
    # loop tears down, flips live=False, and reconnects with backoff.
    reader = _reader([])

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        _feed(reader, {"t": "queue.err", "error": "session socket required"})


def _queue_snapshot_frame(seq: int) -> dict:
    return {
        "t": "queue.snapshot",
        "target": "organizer",
        "sessionId": "s_organizer",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": seq,
        "revision": seq,
        "commands": [],
    }


def test_post_hydration_queue_err_degrades_authority_without_raising() -> None:
    # the review: the gateway reuses queue.err for recoverable
    # snapshot-refresh/poll failures AFTER a successful hydration. Those
    # must not tear down the multiplexed session socket — they surface
    # queue-authority-unavailable and the next snapshot restores it.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(reader, {"t": "queue.err", "error": "event page poll failed"})

    degraded = [m for m in mutations if m.get("op") == "queue_authority"]
    assert degraded and degraded[-1]["available"] is False
    assert "event page poll failed" in degraded[-1]["error"]

    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert authority[-1]["available"] is True
    assert reader.queue_snapshot()["seq"] == 2


def _fake_ws_session(monkeypatch, socket) -> None:
    class Connect:
        async def __aenter__(self):
            return socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            return Connect()

    monkeypatch.setattr(observe.aiohttp, "ClientSession", Session)


class _ScriptedSocket:
    def __init__(self, frames: list[dict]):
        self._frames = [json.dumps(frame) for frame in frames]
        self.on_serve = None  # called with frames-remaining before serving

    async def send_json(self, _payload):
        return None

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._frames:
            if self.on_serve is not None:
                self.on_serve(len(self._frames))
            data = self._frames.pop(0)
            return type(
                "Message",
                (),
                {"type": observe.aiohttp.WSMsgType.TEXT, "data": data},
            )()
        raise StopAsyncIteration


def test_initial_queue_err_tears_down_socket_and_requeues_via_full_receiver(
    monkeypatch,
) -> None:
    # External lifecycle proof (not a direct _consume_message call): an
    # initial subscribe rejection fails the receiver task inside
    # _run_ws_once, tearing down the socket, flipping live=False, and
    # requeueing pending input for the backoff reconnect.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_input("hello", client_message_id="client-queue-err")

    socket = _ScriptedSocket(
        [{"t": "queue.err", "error": "session socket required"}]
    )
    _fake_ws_session(monkeypatch, socket)

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert reader.live is False
    retry = reader._input_queue.get_nowait()
    assert retry["clientMessageId"] == "client-queue-err"


def test_post_hydration_queue_err_keeps_session_socket_live(
    monkeypatch,
) -> None:
    # External lifecycle proof: after queue.snapshot hydrates the socket,
    # a queue.err degrades queue authority but the receiver keeps
    # consuming later frames on a still-live socket (no RuntimeError, no
    # teardown mid-stream), and the next snapshot restores authority.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {"t": "queue.err", "error": "snapshot refresh failed"},
            _queue_snapshot_frame(2),
            # Final frame only triggers the clean _stop shutdown below —
            # by the time it is served, snapshot seq=2 (post-err) has
            # already been consumed on the same socket.
            {"t": "pong"},
        ]
    )
    live_when_serving_post_err_frame: list[bool] = []

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 2:  # serving the frame AFTER queue.err
            live_when_serving_post_err_frame.append(reader.live)
        if frames_remaining == 1:  # all post-err frames consumed: clean stop
            reader._stop.set()

    socket.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket)

    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert live_when_serving_post_err_frame == [True]
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]
    assert "snapshot refresh failed" in authority[0]["error"]
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert snapshots and snapshots[-1]["queueSequence"] == 2
    assert reader.live is False  # normal end-of-iterator teardown


def test_long_lived_reader_dedupe_sets_stay_bounded(monkeypatch) -> None:
    monkeypatch.setattr(observe, "_SEEN_EVENT_LIMIT", 3)
    monkeypatch.setattr(observe, "_SETTLED_ID_LIMIT", 3)
    mutations: list[dict] = []
    reader = _reader(mutations)

    for index in range(7):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": f"m{index}",
                "role": "assistant",
                "streamEventId": f"{index}:start",
                "timestamp": index,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": f"m{index}",
                "delta": str(index),
                "streamEventId": f"{index}:content",
                "timestamp": index,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": f"m{index}",
                "streamEventId": f"{index}:end",
                "timestamp": index,
            },
        )

    assert len(reader._seen_event_keys) <= 3
    assert len(reader._settled_messages) <= 3


def test_semantic_replay_key_preserves_identical_messages_on_distinct_anchors() -> None:
    reader = _reader([])
    for message_id, timestamp, anchor in (
        ("fallback:1", 100, "anchor-1"),
        ("fallback:2", 101, "anchor-2"),
    ):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": message_id,
                "role": "assistant",
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": "same answer",
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": message_id,
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )

    assert [row["text"] for row in reader.tail()] == [
        "same answer",
        "same answer",
    ]


def test_unmarked_native_lookalike_ids_remain_two_live_rows() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    for message_id in ("session:stream:42:msg:1", "session:stream:42:msg:9"):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": message_id,
                "role": "assistant",
                "streamEventId": "42",
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": "same finalized answer",
                "streamEventId": "42",
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": message_id,
                "streamEventId": "42",
            },
        )

    projected: dict[str, dict] = {}
    for mutation in mutations:
        if mutation["op"] == "upsert":
            row = mutation["row"]
            projected[row["messageId"]] = row
        elif mutation["op"] == "append_text":
            projected[mutation["rowId"]]["text"] += mutation["delta"]
        elif mutation["op"] == "remove":
            projected.pop(mutation["rowId"], None)

    assert [row["text"] for row in reader.tail()] == ["same finalized answer"] * 2
    assert list(projected) == ["session:stream:42:msg:1", "session:stream:42:msg:9"]
    assert [mutation["op"] for mutation in mutations[-2:]] == [
        "upsert",
        "settle",
    ]


def test_generic_projected_row_has_stable_source_identity() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    frame = {
        "type": "CUSTOM_OUTPUT",
        "text": "stable",
        "streamEventId": "event-44",
        "timestamp": 44,
    }
    _feed(reader, frame)
    first = mutations[-1]

    # Exact at-least-once replay is dropped by the reader, and the row itself
    # is addressable for an authoritative redraw.
    _feed(reader, frame)
    assert len(mutations) == 1
    assert first["row"]["id"].startswith("event:")
    assert first["row"]["streamEventId"] == "event-44"


def test_input_write_failure_requeues_same_correlated_envelope_at_head(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_input("hello", client_message_id="client-stable")

    class BrokenSocket:
        async def send_json(self, payload):
            assert payload["clientMessageId"] == "client-stable"
            raise OSError("socket dropped during write")

    with pytest.raises(OSError, match="socket dropped"):
        asyncio.run(reader._send_inputs(BrokenSocket()))

    retry = reader._input_queue.get_nowait()
    assert retry == {
        "t": "input",
        "agentId": "a_organizer", "expectedSessionId": "s_organizer",
        "text": "hello",
        "clientMessageId": "client-stable",
    }
    assert reader._pending_inputs["client-stable"] is retry

    reader._consume_message(
        json.dumps({"t": "input.ack", "sessionId": "s_organizer", "clientMessageId": "client-stable", "commandId":"cmd:client-stable", "state":"queued", "revision":1, "seq":1})
    )
    assert "client-stable" not in reader._pending_inputs


def test_input_write_failure_ends_socket_cycle_for_immediate_reconnect(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_input("hello", client_message_id="client-reconnect")

    class BrokenSocket:
        def __init__(self):
            self._bound_sent = False

        async def send_json(self, _payload):
            raise OSError("socket write failed")

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self._bound_sent:
                self._bound_sent = True
                from types import SimpleNamespace

                return SimpleNamespace(
                    type=observe.aiohttp.WSMsgType.TEXT,
                    data=json.dumps(
                        {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"}
                    ),
                )
            await asyncio.sleep(60)
            raise StopAsyncIteration

    class Connect:
        async def __aenter__(self):
            return BrokenSocket()

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            return Connect()

    monkeypatch.setattr(observe.aiohttp, "ClientSession", Session)

    with pytest.raises(OSError, match="socket write failed"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    retry = reader._input_queue.get_nowait()
    assert retry["clientMessageId"] == "client-reconnect"
    assert reader.live is False


def test_queue_mutation_write_failure_retries_same_id_until_correlated_ack(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_queue_mutation(
        "edit",
        client_mutation_id="mutation-stable",
        command_id="cmd-1",
        expected_revision=3,
        text="edited once",
    )

    class BrokenSocket:
        async def send_json(self, payload):
            assert payload["clientMutationId"] == "mutation-stable"
            raise OSError("socket dropped after durable mutation")

    with pytest.raises(OSError, match="durable mutation"):
        asyncio.run(reader._send_inputs(BrokenSocket()))

    retry = reader._input_queue.get_nowait()
    assert retry is reader._pending_mutations["mutation-stable"]
    assert retry == {
        "t": "queue.edit",
        "agentId": "a_organizer", "expectedSessionId": "s_organizer",
        "clientMutationId": "mutation-stable",
        "commandId": "cmd-1",
        "expectedRevision": 3,
        "text": "edited once",
    }

    reader._consume_message(
        json.dumps(
            {
                "t": "queue.mutation.ack", "sessionId": "s_organizer",
                "action": "edit",
                "clientMutationId": "mutation-stable",
                "commandId": "cmd-1",
                "state": "queued",
                "steerCapability": "native_steer",
                "revision": 4,
                "seq": 8,
            }
        )
    )
    assert "mutation-stable" not in reader._pending_mutations
    assert reader.queue_mutation_result("mutation-stable")["revision"] == 4


def test_server_close_is_a_failure_so_reconnect_backoff_does_not_reset() -> None:
    reader = _reader([])
    reader._stop = threading.Event()

    class ClosedSocket:
        close_code = 1011

        def __aiter__(self):
            return self

        async def __anext__(self):
            if getattr(self, "yielded", False):
                raise StopAsyncIteration
            self.yielded = True
            return type("Message", (), {"type": observe.aiohttp.WSMsgType.CLOSE})()

    with pytest.raises(RuntimeError, match="1011"):
        asyncio.run(reader._receive_messages(ClosedSocket()))


def test_pending_input_capacity_fails_loud_without_dropping_unacked_inputs(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    for index in range(observe._PENDING_INPUT_LIMIT):
        reader.send_input(f"message-{index}", client_message_id=f"client-{index}")

    with pytest.raises(RuntimeError, match="no unacknowledged input was dropped"):
        reader.send_input("overflow", client_message_id="client-overflow")

    assert len(reader._pending_inputs) == observe._PENDING_INPUT_LIMIT
    assert "client-0" in reader._pending_inputs
    assert f"client-{observe._PENDING_INPUT_LIMIT - 1}" in reader._pending_inputs
    assert "client-overflow" not in reader._pending_inputs
    queued_ids = [
        reader._input_queue.get_nowait()["clientMessageId"]
        for _ in range(observe._PENDING_INPUT_LIMIT)
    ]
    assert queued_ids[0] == "client-0"
    assert queued_ids[-1] == f"client-{observe._PENDING_INPUT_LIMIT - 1}"


def test_registry_rekeys_existing_reader_after_identity_rename() -> None:
    registry = ObserveRegistry()
    reader = _reader([])
    reader.name = "drafter"
    reader._base_url = "http://gateway"
    reader._headers = {}
    reader._protocols = ()
    reader._queue_snapshot["target"] = "drafter"
    reader._pending_inputs = {}
    reader._input_queue = observe._InputDeque()
    pending = {
        "t": "steer",
        "target": {"name": "drafter", "agentId": "a_drafter"},
        "text": "keep going",
        "clientMessageId": "client-1",
    }
    reader._pending_inputs["client-1"] = pending
    reader._input_queue.put(pending)
    registry._readers = {registry._key_for_reader(reader): reader}

    registry.rename("drafter", "apollo")

    assert list(registry._readers.values()) == [reader]
    assert reader.name == "apollo"
    assert reader.queue_snapshot()["target"] == "apollo"
    assert reader._pending_inputs["client-1"]["target"] == {
        "name": "apollo",
        "agentId": "a_drafter",
    }
    assert reader._input_queue.get_nowait()["target"] == {
        "name": "apollo",
        "agentId": "a_drafter",
    }


def test_registry_keeps_distinct_exact_lanes_and_replaces_changed_auth(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    first = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "organizer",
        "s_first",
        expected_agent_id="a_first",
    )
    same = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "organizer",
        "s_first",
        expected_agent_id="a_first",
    )
    second = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "organizer",
        "s_second",
        expected_agent_id="a_first",
    )
    with pytest.raises(RuntimeError, match="ambiguous"):
        registry.ensure("http://gateway-one", {"Cookie": "one"}, "organizer")
    third = registry.ensure(
        "http://gateway-two",
        {"Cookie": "two"},
        "organizer",
        "s_second",
        expected_agent_id="a_first",
    )
    fourth = registry.ensure(
        "http://gateway-two",
        {"Cookie": "two"},
        "organizer",
        "s_second",
        expected_agent_id="a_second",
    )
    replacement = registry.ensure(
        "http://gateway-one",
        {"Cookie": "renewed"},
        "organizer",
        "s_first",
        expected_agent_id="a_first",
    )

    assert same is first
    assert second is not first
    assert third is not second
    assert fourth is not third
    assert replacement is not first
    assert first.stopped is True
    assert second.stopped is False
    assert third.stopped is False
    assert fourth.stopped is False
    assert replacement.stopped is False
    assert len(created) == 5


def test_registry_keeps_exact_same_name_lanes_and_stops_only_one(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    old = registry.ensure(
        "http://gateway",
        {"Cookie": "one"},
        "worker",
        "s_old",
        expected_agent_id="a_shared",
    )
    new = registry.ensure(
        "http://gateway",
        {"Cookie": "one"},
        "worker",
        "s_new",
        expected_agent_id="a_shared",
    )

    assert old is not new
    assert old.stopped is False
    assert new.stopped is False
    assert (
        registry.ensure(
            "http://gateway",
            {"Cookie": "one"},
            "worker",
            "s_old",
            expected_agent_id="a_shared",
        )
        is old
    )
    with pytest.raises(RuntimeError, match="ambiguous"):
        registry.ensure("http://gateway", {"Cookie": "one"}, "worker")

    registry.stop("worker", "s_old", expected_agent_id="a_shared")

    assert old.stopped is True
    assert new.stopped is False
    assert registry.ensure("http://gateway", {"Cookie": "one"}, "worker") is new
    assert len(created) == 2


def test_registry_old_gateway_cleanup_stops_only_its_exact_reader(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    old = registry.ensure(
        "http://gateway-old",
        {"Cookie": "old"},
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
    )
    new = registry.ensure(
        "http://gateway-new",
        {"Cookie": "new"},
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
    )

    registry.stop(
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
        base_url="http://gateway-old",
    )

    assert old.stopped is True
    assert new.stopped is False
    assert list(registry._readers.values()) == [new]
    assert len(created) == 2


def test_registry_rename_retargets_only_the_stable_agent_reader(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

        def retarget(self, previous, current):
            assert self.name == previous
            self.name = current

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()
    renamed = registry.ensure(
        "http://gateway",
        {},
        "worker",
        "s_left",
        expected_agent_id="a_left",
    )
    untouched = registry.ensure(
        "http://gateway",
        {},
        "worker",
        "s_right",
        expected_agent_id="a_right",
    )

    registry.rename("worker", "renamed", expected_agent_id="a_left")

    assert renamed.name == "renamed"
    assert untouched.name == "worker"
    assert renamed.stopped is False
    assert untouched.stopped is False
    assert (
        registry.ensure(
            "http://gateway",
            {},
            "worker",
            "s_left",
            expected_agent_id="a_left",
        )
        is renamed
    )
    assert renamed.name == "renamed"
    registry.stop("worker", "s_left", expected_agent_id="a_left")
    assert renamed.stopped is True
    assert untouched.stopped is False
    assert len(created) == 2


def test_mutation_envelope_carries_exact_gateway_agent_and_session() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._base_url = "http://gateway"
    reader.expected_agent_id = "a_organizer"
    reader.expected_session_id = "s_organizer"

    reader._emit_mutation({"op": "turn_active", "turnActive": True})

    assert mutations == [
        {
            "session": "organizer",
            "gateway": "http://gateway",
            "agentId": "a_organizer",
            "runtimeSessionId": "s_organizer",
            "op": "turn_active",
            "turnActive": True,
        }
    ]


def test_registry_session_scoped_stop_cannot_kill_replacement_reader() -> None:
    registry = ObserveRegistry()
    current = _reader([])
    current._base_url = "http://gateway"
    current._headers = {}
    current._protocols = ()
    current.expected_session_id = "s_current"
    stopped = []
    current.stop = lambda: stopped.append("current")
    registry._readers = {registry._key_for_reader(current): current}

    registry.stop("organizer", "s_previous")
    assert list(registry._readers.values()) == [current]
    assert stopped == []

    registry.stop("organizer", "s_current")
    assert registry._readers == {}
    assert stopped == ["current"]


# ---------------------------------------------------------------------------
# Contract tests — typed queue.err wire contract (Maintainer, CONFIRMED
# direct message; Gateway external suite 61/61):
#   queue.err      -> {"t": "queue.err", "error": str,
#                      "phase": "subscribe"|"hydrate"|"refresh"|"events",
#                      "fatal": bool}
#     * fatal=true  (initial subscribe / retained-gap hydrate): socket-fatal
#       even after hydration — no snapshot will ever restore authority on
#       this socket. Reconnect.
#     * fatal=false (refresh/events): degrade queue authority only; healthy
#       AG-UI streaming on the multiplexed socket must continue.
#   queue.restored -> {"t": "queue.restored", "seq": int}: explicit recovery
#       frame emitted by the gateway once all recoverable degraded phases
#       converge.
# The rest pin current-behavior corners Reviewer asked to cover (second-socket
# reset, mismatch, stale snapshot, backoff).
# ---------------------------------------------------------------------------


def test_contract_fatal_err_after_prior_snapshot_is_socket_fatal() -> None:
    # RED: a gap-rehydrate failure is terminal for this socket's queue
    # authority even though a snapshot hydrated earlier. Lens must raise so
    # _run_ws_once tears down and reconnects instead of wedging degraded.
    reader = _reader([])
    _feed(reader, _queue_snapshot_frame(1))

    with pytest.raises(RuntimeError):
        _feed(
            reader,
            {
                "t": "queue.err",
                "error": "gap rehydrate failed",
                "phase": "hydrate",
                "fatal": True,
            },
        )


def test_contract_explicit_recovery_frame_restores_queue_authority() -> None:
    # RED: after a retryable degradation, the gateway's explicit recovery
    # frame must flip queue authority back to available without requiring
    # a fresh queue.snapshot.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "event",
            "fatal": False,
        },
    )
    _feed(reader, {"t": "queue.restored", "seq": 1})

    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_snapshot_does_not_clear_typed_degradation() -> None:
    # the correction (via Maintainer, direct message): in
    # typed mode a queue.snapshot hydrates queue contents but must NOT clear
    # queue-authority degradation. Only explicit queue.restored does.
    # Overlap: events+refresh degraded, snapshot arrives, still unavailable
    # until queue.restored.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "events",
            "fatal": False,
        },
    )
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "snapshot refresh failed",
            "phase": "refresh",
            "fatal": False,
        },
    )

    # Snapshot arrives mid-outage: contents hydrate, authority stays down.
    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, False]
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert snapshots and snapshots[-1]["queueSequence"] == 2

    _feed(reader, {"t": "queue.restored", "seq": 3})
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, False, True]


def test_contract_snapshot_may_restore_legacy_untyped_degradation() -> None:
    # Snapshot-restore is reserved for legacy/untyped peers that never
    # advertised typed queue.err phase/fatal: post-hydration untyped err
    # degrades via the hydration heuristic, and the next session-matching
    # snapshot restores authority.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(reader, {"t": "queue.err", "error": "transient queue hiccup"})

    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_retryable_err_keeps_agui_frames_flowing(monkeypatch) -> None:
    # A typed retryable queue.err must not interrupt AG-UI frames on the
    # same socket: RUN_STARTED served mid-degradation still projects.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {
                "t": "queue.err",
                "error": "event page poll failed",
                "phase": "events",
                "fatal": False,
            },
            {"type": "RUN_STARTED", "streamEventId": "20"},
            _queue_snapshot_frame(2),
            {"t": "queue.restored", "seq": 3},
            {"t": "pong"},
        ]
    )

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket)

    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]
    turn = [m for m in mutations if m.get("op") == "turn_active"]
    assert turn and turn[0]["turnActive"] is True


def test_contract_second_socket_resets_hydration_state(monkeypatch) -> None:
    # A fresh socket means a fresh subscribe: hydration proven on socket 1
    # must not make an early queue.err on socket 2 recoverable.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")

    socket1 = _ScriptedSocket([_queue_snapshot_frame(1), {"t": "pong"}])

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket1.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket1)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader._queue_hydrated is True

    reader._stop.clear()
    socket2 = _ScriptedSocket(
        [{"t": "queue.err", "error": "session socket required"}]
    )
    _fake_ws_session(monkeypatch, socket2)
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader.live is False


def test_contract_reconnect_resets_typed_flag_so_snapshot_restores(
    monkeypatch,
) -> None:
    # the review finding (direct message): the typed
    # flag is per-socket. Socket 1 sees a typed recoverable queue.err and
    # drops; socket 2 is a fresh subscribe whose peer may be a healthy
    # Gateway that never emits queue.restored. The fresh session-matching
    # snapshot on socket 2 must restore authority; stale typed=true from
    # socket 1 must not suppress it, or the banner degrades forever.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket1 = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {
                "t": "queue.err",
                "error": "event page poll failed",
                "phase": "events",
                "fatal": False,
            },
            {"t": "pong"},
        ]
    )

    def on_serve1(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket1.on_serve = on_serve1
    _fake_ws_session(monkeypatch, socket1)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader._queue_err_typed is True
    assert reader._queue_authority_ok is False

    # Socket 2: fresh connect, matching snapshot, no queue.restored.
    reader._stop.clear()
    socket2 = _ScriptedSocket([_queue_snapshot_frame(2), {"t": "pong"}])

    def on_serve2(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket2.on_serve = on_serve2
    _fake_ws_session(monkeypatch, socket2)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert reader._queue_err_typed is False
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_mismatched_snapshot_never_hydrates_then_err_is_fatal() -> None:
    # A session-mismatched snapshot must not count as hydration: it raises,
    # and any queue.err on the still-unhydrated socket stays socket-fatal.
    reader = _reader([])
    reader.expected_session_id = "s_real"

    with pytest.raises(RuntimeError, match="runtime session changed"):
        _feed(reader, _queue_snapshot_frame(1))  # carries sessionId "s_organizer"
    assert reader._queue_hydrated is False

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        _feed(reader, {"t": "queue.err", "error": "session socket required"})


def test_contract_stale_matching_snapshot_still_proves_hydration() -> None:
    # A session-matching snapshot whose seq is stale is discarded as
    # payload but still proves the subscribe settled: a later retryable
    # queue.err degrades instead of tearing down the socket.
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._queue_snapshot = {**reader._queue_snapshot, "seq": 5}

    _feed(reader, _queue_snapshot_frame(3))  # stale (3 < 5), same session
    assert reader.queue_snapshot()["seq"] == 5  # stale payload ignored

    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "event",
            "fatal": False,
        },
    )
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert authority and authority[-1]["available"] is False


def test_lower_queue_cursor_preserves_newer_native_observation():
    mutations = []
    reader = _reader(mutations)
    first = {**_queue_snapshot_frame(10), "observation":{"sessionId":"s_organizer", "state":"nativeOpen", "owner":"A", "revision":2, "steerCapability":"none"}}
    _feed(reader, first)
    _feed(reader, {**first, "seq":9, "observation":{**first["observation"], "state":"verifiedIdle", "revision":3}})
    assert reader.queue_snapshot()["seq"] == 10
    assert reader.queue_snapshot()["observation"]["state"] == "verifiedIdle"
    assert mutations[-1]["observation"]["revision"] == 3


def test_native_idle_clears_reader_activity_without_a_run_finished():
    mutations = []
    reader = _reader(mutations)
    frame = {**_queue_snapshot_frame(10), "observation": {
        "sessionId": "s_organizer", "state": "nativeOpen", "owner": "A",
        "revision": 1, "steerCapability": "none",
    }}
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "101"})
    _feed(reader, frame)
    assert reader.turn_active is True
    # Native revision, not queue sequence or an assistant text end, owns idle.
    _feed(reader, {**frame, "seq": 9, "observation": {
        **frame["observation"], "state": "verifiedIdle", "revision": 2,
    }})
    assert reader.turn_active is False
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "102"})
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "103"})
    assert reader.turn_active is False
    assert [m["turnActive"] for m in mutations if m["op"] == "turn_active"] == [True]
    _feed(reader, {**frame, "observation": {**frame["observation"], "revision": 3}})
    assert reader.turn_active is True
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "104"})
    assert reader.turn_active is True
    _feed(reader, {**frame, "observation": {
        **frame["observation"], "state": "unknown", "revision": 4,
    }})
    _feed(reader, {**frame, "observation": {
        **frame["observation"], "state": "verifiedIdle", "revision": 2,
    }})
    assert reader.turn_active is True


@pytest.mark.parametrize("new_state,active", [
    ("nativeOpen", True), ("unknown", True), ("verifiedIdle", False),
])
def test_delayed_no_active_steer_refusal_cannot_clear_new_stamped_open(
    monkeypatch, new_state, active,
):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    emitted = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer",
        expected_session_id="s_organizer", on_mutation=emitted.append,
    )

    def frame(state, rev, busy):
        return {**_queue_snapshot_frame(rev), "turnActive": busy, "observation": {
            "sessionId": "s_organizer", "state": state, "owner": "A",
            "revision": rev, "steerCapability": "native_steer",
        }}

    _feed(reader, frame("nativeOpen", 1, True))
    reader.send_steer("draft", client_message_id="s1")
    _feed(reader, frame("verifiedIdle", 2, False))
    if new_state == "unknown":
        _feed(reader, frame("nativeOpen", 3, True))
    _feed(reader, frame(new_state, 4, active))
    emitted.clear()
    _feed(reader, {"t": "steer.err", "clientMessageId": "s1",
        "status": 409, "error": "no active turn to steer"})
    assert "s1" not in reader._pending_inputs
    assert reader.steer_result("s1") is not None
    assert reader.queue_snapshot()["observation"]["revision"] == 4
    assert reader.turn_active is active
    assert reader.queue_snapshot()["turnActive"] is active
    assert not any(event["op"] == "turn_active" for event in emitted)
    assert any(event["op"] == "input_error" and event["clientMessageId"] == "s1"
               for event in emitted)


def test_contract_run_loop_applies_growing_backoff(monkeypatch) -> None:
    # Actual _run loop proof: repeated socket failures retry with growing
    # backoff (base, then doubled) and leave live=False between attempts.
    import time

    reader = _reader([])
    reader._stop = threading.Event()
    reader.live = True
    attempts: list[float] = []

    async def failing_ws_once() -> None:
        attempts.append(time.monotonic())
        raise RuntimeError("scripted socket failure")

    reader._run_ws_once = failing_ws_once
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.05)
    monkeypatch.setattr(observe, "_BACKOFF_MAX_S", 0.5)

    thread = threading.Thread(target=reader._run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while len(attempts) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    reader._stop.set()
    thread.join(timeout=2)

    assert len(attempts) >= 3
    assert reader.live is False
    gap1 = attempts[1] - attempts[0]
    gap2 = attempts[2] - attempts[1]
    assert gap1 >= 0.045
    assert gap2 >= 0.09  # backoff doubled after the second failure


def test_contract_pre_hydration_typed_fatal_false_is_still_socket_fatal(
    monkeypatch,
) -> None:
    # Before the first matching queue.snapshot this socket has proven nothing:
    # a queue.err claiming fatal:false cannot be trusted to leave a usable
    # queue lane behind. Effective fatality is (not hydrated) or fatal=True —
    # a contradictory pre-hydration fatal:false frame tears the socket down.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
    socket = _ScriptedSocket(
        [{"t": "queue.err", "error": "refresh blew up", "phase": "refresh", "fatal": False}]
    )
    _fake_ws_session(monkeypatch, socket)
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader.live is False
    assert reader._queue_hydrated is False


# ---------------------------------------------------------------------------
# Evidence-only observe provenance (Maintainer m_37224dd4, option B): lab-gated
# bounded JSONL, correlation fields, and absolute behavioral neutrality.
# ---------------------------------------------------------------------------


def test_provenance_records_only_inside_lab(tmp_path, monkeypatch):
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "a" * 64)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(
        json.dumps({"t": "queue.restored", "seq": 7, "messageId": "m_1"})
    )
    lines = (tmp_path / "lab" / "observe-provenance.jsonl").read_text().splitlines()
    record = json.loads(lines[0])
    assert record["runId"] == "burn-x"
    assert record["readinessSha256"] == "a" * 64
    assert record["seq"] == 7
    assert record["messageId"] == "m_1"
    assert record["t"] == "queue.restored"
    assert record["ts"] > 0


def test_provenance_requires_valid_readiness_before_count_or_write(
    tmp_path, monkeypatch
):
    # Maintainer m_4f5f9c89: runId present but readiness env missing/invalid is
    # exactly the preserved-lab process shape. The recorder must refuse to
    # write AND consume zero budget — otherwise LP8-LP12 can claim unbound
    # evidence out of the provenance file.
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    for bad in ("", "xyz", "a" * 63, "g" * 64, ("a" * 63) + "Z"):
        if bad:
            monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", bad)
        else:
            monkeypatch.delenv(
                "NEXUS_V015_READINESS_LEDGER_SHA256", raising=False
            )
        reader._consume_message(
            json.dumps({"t": "queue.restored", "seq": 3})
        )
        assert not (tmp_path / "lab" / "observe-provenance.jsonl").exists()
        assert getattr(reader, "_provenance_count", 0) == 0
    # Zero budget consumed: with a valid binding the SAME reader still has
    # its full record budget and writes immediately.
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "a" * 64)
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 4}))
    lines = (
        (tmp_path / "lab" / "observe-provenance.jsonl")
        .read_text()
        .splitlines()
    )
    assert len(lines) == 1
    assert json.loads(lines[0])["seq"] == 4
    assert reader._provenance_count == 1


def test_provenance_absent_outside_lab(tmp_path, monkeypatch):
    monkeypatch.delenv("NEXUS_V015_RUN_ID", raising=False)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 1}))
    assert not (tmp_path / "lab").exists()


def test_provenance_failure_never_breaks_consumption(tmp_path, monkeypatch):
    # lab dir path occupied by a FILE: mkdir fails, consumption must not.
    (tmp_path / "lab").write_text("not a dir")
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 2}))
    assert reader._queue_authority_ok is True  # frame still consumed


# --- LP11: visible session Stop -> interrupt frame + receipt (Maintainer m_50144b46,
# frame contract confirmed by Reviewer m_f4fe3621) --------------------------------


def test_send_interrupt_emits_exactly_one_frame_and_refuses_duplicates(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")

    reader.send_interrupt(client_message_id="int-1", agent_id="a_organizer")

    frame = reader._input_queue.get_nowait()
    assert frame == {
        "t": "interrupt",
        "agentId": "a_organizer", "expectedSessionId": "s_organizer",
        "target": {"name": "organizer", "agentId": "a_organizer", "expectedSessionId": "s_organizer"},
        "clientMessageId": "int-1",
    }
    # A socket drop must requeue the SAME unacknowledged frame — pending
    # discipline identical to input/steer.
    assert reader._pending_inputs["int-1"] is frame
    with pytest.raises(RuntimeError, match="already awaiting"):
        reader.send_interrupt(client_message_id="int-1", agent_id="a_organizer")


def test_send_interrupt_without_caller_id_uses_captured_pair(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_interrupt(client_message_id="int-2")
    frame = reader._input_queue.get_nowait()
    assert frame["target"] == {"name": "organizer", "agentId": "a_organizer", "expectedSessionId": "s_organizer"}


def test_interrupt_ack_and_completed_receipt_route_in_either_order(
    monkeypatch,
) -> None:
    # The durable command.receipt and the interrupt.ack race independently
    # after the daemon commits (Reviewer m_f4fe3621): the receipt correlates by
    # clientId (NOT clientMessageId) and success vocabulary is exactly
    # state == "completed".
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_interrupt(client_message_id="int-3", agent_id="a_organizer")

    _feed(
        reader,
        _terminal_receipt("harness.interrupt", "int-3"),
    )
    _feed(
        reader,
        {"t": "interrupt.ack", "sessionId": "s_organizer", "clientMessageId": "int-3", "interrupted": True},
    )

    receipt = reader.command_receipt("int-3")
    assert receipt["commandId"] == "cmd:int-3"
    assert receipt["state"] == "completed"
    ack = reader.interrupt_result("int-3")
    assert ack["t"] == "interrupt.ack"
    assert ack["interrupted"] is True
    # The ack settles the pending frame so a reconnect does not replay it.
    assert "int-3" not in reader._pending_inputs


def test_interrupt_err_is_the_failure_terminal_and_clears_pending(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_interrupt(client_message_id="int-4", agent_id="a_organizer")

    _feed(
        reader,
        {
            "t": "interrupt.err",
            "clientMessageId": "int-4",
            "status": 409,
            "error": "no active turn",
        },
    )

    err = reader.interrupt_result("int-4")
    assert err["t"] == "interrupt.err"
    assert err["status"] == 409
    assert "int-4" not in reader._pending_inputs


def test_sent_interrupt_dropped_before_ack_requeues_exactly_once(
    monkeypatch,
) -> None:
    # Reviewer m_164db1e8: _send_inputs applied successful-send clientMessageId
    # discipline only to input/steer, so a SENT interrupt stayed in
    # _queued_input_ids and the reconnect requeue skipped it — a dropped
    # socket silently lost the Stop. The accepted-then-dropped envelope must
    # re-send with the SAME clientMessageId exactly once.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_interrupt(client_message_id="int-drop", agent_id="a_organizer")
    expected = {
        "t": "interrupt",
        "agentId": "a_organizer", "expectedSessionId": "s_organizer",
        "target": {"name": "organizer", "agentId": "a_organizer", "expectedSessionId": "s_organizer"},
        "clientMessageId": "int-drop",
    }
    # Stop the sender loop after the one accepted frame.
    reader._input_queue.put(None)

    accepted = []

    class AcceptThenDrop:
        async def send_json(self, payload):
            assert payload == expected
            accepted.append(payload)

    asyncio.run(reader._send_inputs(AcceptThenDrop()))
    assert accepted == [expected]
    # Accepted but UNACKED: the socket drops here, before any interrupt.ack.
    assert reader._pending_inputs["int-drop"] == expected

    # Reconnect path (what _run_ws_once does after the drop).
    reader._requeue_pending_inputs()
    retry = reader._input_queue.get_nowait()
    assert retry == expected
    assert retry["clientMessageId"] == "int-drop"
    # Exactly once — no duplicate copy behind it.
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()
    # And a second requeue pass must not double it either.
    reader._requeue_pending_inputs()
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()

    reader._consume_message(
        json.dumps(
            {"t": "interrupt.ack", "sessionId": "s_organizer", "clientMessageId": "int-drop", "interrupted": True}
        )
    )
    assert "int-drop" not in reader._pending_inputs


def test_send_interrupt_jumps_ahead_of_queued_input(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    reader.send_input("queued message", client_message_id="input-1")
    reader.send_interrupt(client_message_id="int-priority", agent_id="a_organizer")

    first = reader._input_queue.get_nowait()
    second = reader._input_queue.get_nowait()
    assert first is not None and first["t"] == "interrupt"
    assert first["clientMessageId"] == "int-priority"
    assert second is not None and second["t"] == "input"
    assert second["clientMessageId"] == "input-1"


@pytest.mark.asyncio
async def test_send_inputs_wakes_immediately_on_send_interrupt(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    sent: list[dict] = []
    sent_event = asyncio.Event()
    in_wake = asyncio.Event()
    wake_stats = {"completions": 0, "timeouts": 0}
    real_wait_for = asyncio.wait_for

    async def deterministic_wait_for(awaitable, timeout):
        # Prove _send_inputs wakes via the asyncio.Event rather than the 50ms poll timeout.
        if timeout == 0.05:
            in_wake.set()
            try:
                result = await real_wait_for(awaitable, timeout=2.0)
                wake_stats["completions"] += 1
                return result
            except asyncio.TimeoutError:
                wake_stats["timeouts"] += 1
                raise
        return await real_wait_for(awaitable, timeout=timeout)

    monkeypatch.setattr(observe.asyncio, "wait_for", deterministic_wait_for)

    class Socket:
        async def send_json(self, frame):
            sent.append(frame)
            sent_event.set()

    sender = asyncio.create_task(reader._send_inputs(Socket()))
    try:
        await real_wait_for(in_wake.wait(), timeout=1.0)
        worker = threading.Thread(
            target=lambda: reader.send_interrupt(
                client_message_id="int-wake",
                agent_id="a_organizer",
            )
        )
        worker.start()
        worker.join(timeout=1.0)
        await real_wait_for(sent_event.wait(), timeout=1.0)
        assert wake_stats["timeouts"] == 0
        assert wake_stats["completions"] >= 1
        assert [frame["t"] for frame in sent] == ["interrupt"]
        assert sent[0]["clientMessageId"] == "int-wake"
    finally:
        reader.stop()
        await real_wait_for(sender, timeout=1.0)


def test_requeue_pending_inputs_preserves_interrupt_priority_over_ordinary_retries(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader.send_input("first", client_message_id="input-1")
    popped = reader._input_queue.get_nowait()
    assert popped is not None and popped["clientMessageId"] == "input-1"
    reader._queued_input_ids.discard("input-1")
    # Stop sits in _input_queue while popped input-1 is missing from _input_queue.
    reader.send_interrupt(client_message_id="int-requeue", agent_id="a_organizer")

    reader._requeue_pending_inputs()

    first = reader._input_queue.get_nowait()
    second = reader._input_queue.get_nowait()
    assert first is not None and first["t"] == "interrupt"
    assert first["clientMessageId"] == "int-requeue"
    assert second is not None and second["clientMessageId"] == "input-1"

    # Also when both frames were popped (dropped socket) and requeued together.
    reader.send_input("third", client_message_id="input-2")
    reader._input_queue.get_nowait()
    reader._queued_input_ids.clear()
    reader._requeue_pending_inputs()
    ordered = [
        reader._input_queue.get_nowait()["clientMessageId"],
        reader._input_queue.get_nowait()["clientMessageId"],
        reader._input_queue.get_nowait()["clientMessageId"],
    ]
    assert ordered[0] == "int-requeue"
    assert set(ordered[1:]) == {"input-1", "input-2"}


# --- Evidence-only provenance extension (Maintainer m_bacf848f / m_647f2264):
# outbound envelopes recorded at the send boundary; inbound command.receipt
# recorded with the complete caller-bound fields; never read by behavior. ---


def _lab_env(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-ev")
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "e" * 64)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))


def _provenance_rows(tmp_path):
    fh = open(tmp_path / "lab" / "observe-provenance.jsonl", encoding="utf-8")
    return [json.loads(line) for line in fh if line.strip()]


def test_send_boundary_records_sent_envelopes_with_exact_client_message_id(
    monkeypatch, tmp_path
) -> None:
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_interrupt(client_message_id="int-ev", agent_id="a_organizer")
    reader._input_queue.put(None)

    class Accept:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Accept()))

    rows = _provenance_rows(tmp_path)
    sent = [r for r in rows if r.get("direction") == "sent"]
    assert len(sent) == 1
    assert sent[0]["t"] == "interrupt"
    assert sent[0]["clientMessageId"] == "int-ev"
    assert sent[0]["runId"] == "burn-ev"


def test_inbound_command_receipt_records_complete_caller_bound_fields(
    monkeypatch, tmp_path
) -> None:
    _lab_env(monkeypatch, tmp_path)
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt("harness.interrupt", "int-ev")
    receipt.update(
        {
            "commandId": "cmd_9",
            "callerId": "s_hum",
            "callerKind": "human",
            "callerName": "v015-human",
            "callerSessionId": "s_hum",
            "revision": 4,
            "seq": 11,
        }
    )
    _feed(reader, receipt)

    rows = _provenance_rows(tmp_path)
    row = next(r for r in rows if r.get("t") == "command.receipt")
    assert row["direction"] == "recv"
    for key in (
        "commandKind", "clientId", "sessionId", "state", "callerId",
        "callerKind", "callerName", "callerSessionId", "revision", "seq",
    ):
        assert row[key] == receipt[key], key
    assert row.get("callerAgentId") is None
    assert row["runId"] == "burn-ev"
    assert mutations == [
        {
            "session": "organizer",
            "op": "command_receipt",
            "commandKind": "harness.interrupt",
            "commandId": "cmd_9",
            "clientId": "int-ev",
            "sessionId": "s_organizer",
            "state": "completed",
            "callerId": "s_hum",
            "callerKind": "human",
            "callerName": "v015-human",
            "callerSessionId": "s_hum",
            "revision": 4,
            "seq": 11,
        }
    ]


def test_prompt_command_receipt_emits_exact_terminal_result_or_error() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_organizer"
    reader._command_receipts = {}
    completed = _terminal_receipt(
        "harness.prompt",
        "client-1",
        result={
            "delivered": True,
            "appliedModel": {
                "catalogRevision": "catalog-1",
                "modelId": "model-1",
                "runtimeId": "runtime-1",
                "adapterGeneration": "adapter-1",
                "nativeAckId": "native-1",
            },
        },
    )
    completed.update(
        {
            "commandId": "cmd_prompt_1",
            "callerId": "h_overseer",
            "callerName": "overseer",
            "callerAgentId": "h_overseer",
            "revision": 4,
            "seq": 11,
        }
    )
    failed = _terminal_receipt(
        "harness.prompt", "client-2", state="failed"
    )
    failed.update(
        {
            "commandId": "cmd_prompt_2",
            "callerId": "h_overseer",
            "callerName": "overseer",
            "callerAgentId": "h_overseer",
            "revision": 5,
            "seq": 12,
            "error": {
                "code": -32001,
                "message": "model apply failed",
            },
        }
    )

    reader._known_command_ids.update({completed["clientId"]: completed["commandId"], failed["clientId"]: failed["commandId"]})
    _feed(reader, completed)
    _feed(reader, failed)

    assert mutations == [
        {
            "session": "organizer",
            "runtimeSessionId": "s_organizer",
            "op": "command_receipt",
            **{key: value for key, value in completed.items() if key != "t"},
        },
        {
            "session": "organizer",
            "runtimeSessionId": "s_organizer",
            "op": "command_receipt",
            **{key: value for key, value in failed.items() if key != "t"},
        },
    ]
    assert reader.command_receipt("client-1") == completed
    assert reader.command_receipt("client-2") == failed


def test_command_receipt_without_client_id_does_not_emit_a_mutation() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt(
        "harness.prompt", "missing-client", state="failed"
    )
    receipt.pop("clientId")

    _feed(reader, receipt)

    assert mutations == []


def test_observer_passes_state_appropriate_raw_terminal_payload() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt(
        "harness.prompt",
        "raw-prompt",
        result={"delivered": True, "producerExtension": {"opaque": 1}},
    )

    reader._known_command_ids[receipt["clientId"]] = receipt["commandId"]
    _feed(reader, receipt)

    assert reader.command_receipt("raw-prompt") == receipt
    assert mutations == [
        {
            "session": "organizer",
            "op": "command_receipt",
            **{key: value for key, value in receipt.items() if key != "t"},
        }
    ]


def test_malformed_receipt_has_zero_storage_waiter_or_steer_settlement(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-malformed",
        agent_id="a_organizer",
    )
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-malformed",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_bad",
        },
    )

    missing_authority = _terminal_receipt(
        "harness.steer", "steer-malformed"
    )
    missing_authority.pop("callerSessionId")
    foreign_human = _terminal_receipt("harness.steer", "steer-malformed")
    foreign_human["callerId"] = "s_foreign"
    foreign_agent = _terminal_receipt("harness.steer", "steer-malformed")
    foreign_agent["callerId"] = "a_foreign"
    foreign_agent["callerAgentId"] = "a_operator"
    kind_alias = _terminal_receipt("harness.steer", "steer-malformed")
    kind_alias["kind"] = kind_alias.pop("commandKind")
    for malformed in (
        missing_authority,
        foreign_human,
        foreign_agent,
        kind_alias,
    ):
        _feed(reader, malformed)

    assert reader.command_receipt("steer-malformed") is None
    assert "steer-malformed" in reader._pending_inputs
    assert mutations == []


def test_command_receipt_carrier_accepts_prompt_steer_interrupt_and_compact() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}

    for command_kind, client_id in (
        ("harness.prompt", "prompt-1"),
        ("harness.steer", "steer-1"),
        ("harness.interrupt", "interrupt-1"),
        ("harness.compact", "compact-1"),
    ):
        receipt = _terminal_receipt(command_kind, client_id)
        reader._known_command_ids[client_id] = receipt["commandId"]
        _feed(reader, receipt)

    assert [
        mutation["commandKind"]
        for mutation in mutations
        if mutation["op"] == "command_receipt"
    ] == [
        "harness.prompt",
        "harness.steer",
        "harness.interrupt",
        "harness.compact",
    ]
    assert set(reader._command_receipts) == {
        "prompt-1",
        "steer-1",
        "interrupt-1",
        "compact-1",
    }


def test_provenance_is_write_only_evidence_never_read_by_behavior() -> None:
    import inspect

    src = inspect.getsource(observe)
    # The JSONL is opened exactly once, append-only — no behavior reads it.
    opens = [
        seg for seg in src.split("open(")[1:]
        if "observe-provenance.jsonl" in seg[:200]
    ]
    assert len(opens) == 1
    assert '"a"' in opens[0][:260]


def test_send_boundary_records_sent_command_envelope_with_exact_client_command_id(
    monkeypatch, tmp_path
) -> None:
    # Reviewer (via Maintainer m_8d4c1813): LP12 binding needs the SENT compact command
    # recorded — t=command with the exact clientCommandId and name.
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer", expected_session_id="s_organizer")
    reader.send_command("compact", client_command_id="cmd-ev-1")
    reader._input_queue.put(None)

    class Accept:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Accept()))

    rows = _provenance_rows(tmp_path)
    sent = [r for r in rows if r.get("direction") == "sent"]
    assert len(sent) == 1
    assert sent[0]["t"] == "command"
    assert sent[0]["name"] == "compact"
    assert sent[0]["clientCommandId"] == "cmd-ev-1"
    assert sent[0]["runId"] == "burn-ev"


def test_observe_tail_marks_settled_only_after_end_for_text_and_reasoning() -> None:
    from lens_nexus_plugin.bridge_models import NexusObserveEvent
    from lens_nexus_plugin.tests.test_observe_recorder import (
        FakeRecorder,
        _bound_reader,
        _opaque_cursor,
    )

    # 1. Unbound / cursorless reader cannot prove source/boot/occurrence -> stays
    #    unsettled even after END.
    unbound_mutations: list[dict] = []
    unbound = _reader(unbound_mutations)
    for event in (
        {"type": "TEXT_MESSAGE_START", "messageId": "u-text", "role": "assistant", "streamEventId": "1"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "u-text", "delta": "Unbound **text", "streamEventId": "2"},
        {"type": "TEXT_MESSAGE_END", "messageId": "u-text", "streamEventId": "3"},
    ):
        unbound._consume_message(json.dumps(event))
    assert "settled" not in unbound.tail()[0]
    assert all(
        m.get("row", {}).get("settled") is not True
        for m in unbound_mutations
        if m.get("op") == "upsert"
    )

    # 2. Bound reader with matching cursor + epoch proves source, boot,
    #    occurrence, and displayed version for both text and reasoning.
    mutations: list[dict] = []
    reader = _bound_reader(FakeRecorder())
    reader._separate_recording = True
    reader._on_mutation = mutations.append

    def stamped(seq: int, payload: dict) -> str:
        return json.dumps(
            {
                **payload,
                "streamEventId": seq,
                "cursor": _opaque_cursor("boot-A", seq),
                "epoch": "boot-A",
                "timestamp": 123,
            }
        )

    reader._consume_message(stamped(1, {"type": "TEXT_MESSAGE_START", "messageId": "m-text", "role": "assistant"}))
    reader._consume_message(stamped(2, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-text", "delta": "Streaming **text"}))
    reader._consume_message(stamped(3, {"type": "REASONING_MESSAGE_START", "messageId": "m-reason", "role": "assistant"}))
    reader._consume_message(stamped(4, {"type": "REASONING_MESSAGE_CONTENT", "messageId": "m-reason", "delta": "Streaming **thought"}))
    reader._consume_message(stamped(5, {"type": "CUSTOM_NOTE", "text": "Unqualified **note"}))

    midstream_tail = reader.tail()
    assert len(midstream_tail) == 3
    for row in midstream_tail:
        assert "settled" not in row
        dumped = NexusObserveEvent.model_validate(row).model_dump(by_alias=True)
        assert "settled" not in dumped

    # Legitimate END with streamEventId (mid-turn endOpenChannel) AND without
    # streamEventId (turn_end closeRun bracket with monotonic cursor + epoch).
    reader._consume_message(stamped(6, {"type": "TEXT_MESSAGE_END", "messageId": "m-text"}))
    reader._consume_message(
        json.dumps(
            {
                "type": "REASONING_MESSAGE_END",
                "messageId": "m-reason",
                "cursor": _opaque_cursor("boot-A", 7),
                "epoch": "boot-A",
                "timestamp": 123,
            }
        )
    )

    settled_by_mid = {row.get("messageId") or row["id"]: row for row in reader.tail()}
    assert settled_by_mid["m-text"].get("settled") is True
    assert settled_by_mid["m-reason"].get("settled") is True
    unqualified = next(row for row in reader.tail() if row["id"].startswith("event:"))
    assert "settled" not in unqualified
    assert (
        NexusObserveEvent.model_validate(settled_by_mid["m-text"]).model_dump(by_alias=True)["settled"]
        is True
    )
    assert (
        NexusObserveEvent.model_validate(settled_by_mid["m-reason"]).model_dump(by_alias=True)["settled"]
        is True
    )
    attested_upserts = [
        m["row"]
        for m in mutations
        if m.get("op") == "upsert" and m.get("row", {}).get("settled") is True
    ]
    assert {r["messageId"] for r in attested_upserts} == {"m-text", "m-reason"}


def _topic_reader_for_socket_test(monkeypatch, base_url, emit):
    # Initialize the real loop/stop state, but drive the socket on the test loop.
    with monkeypatch.context() as setup:
        setup.setattr(threading.Thread, "start", lambda _thread: None)
        return observe.TopicEventReader(base_url, {}, ("sys.fleet.status",), emit)


def test_idle_topic_socket_loss_reports_gateway_without_a_bus_message(monkeypatch):
    emitted = []

    async def emit(event):
        emitted.append(event)

    reader = _topic_reader_for_socket_test(monkeypatch, "http://127.0.0.1:18882", emit)
    _fake_ws_session(monkeypatch, _ScriptedSocket([]))
    with pytest.raises(RuntimeError, match="websocket ended"):
        asyncio.run(reader._run_ws_once())
    assert emitted == [{"kind": "gateway_connection", "gatewayUrl": reader.base_url,
                        "state": "disconnected"}]
    assert reader.live is False


@pytest.mark.loopback
def test_real_idle_topic_socket_disconnect_emits_loss_without_a_message(monkeypatch):
    from aiohttp import web

    async def check():
        accepted = asyncio.get_running_loop().create_future()
        received = []
        emitted = []

        async def websocket(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for message in ws:
                received.append(message.json())
                if not accepted.done():
                    accepted.set_result(request.transport)
            return ws

        app = web.Application()
        app.router.add_get("/api/agui/ws", websocket)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        async def emit(event):
            emitted.append(event)

        reader = _topic_reader_for_socket_test(monkeypatch, f"http://127.0.0.1:{port}", emit)
        task = asyncio.create_task(reader._run_ws_once())
        try:
            transport = await asyncio.wait_for(accepted, 3)
            assert reader.live
            assert emitted == []
            # No application event has been sent. Simulate the idle peer dying.
            transport.abort()
            with pytest.raises(RuntimeError, match="websocket ended|websocket closed"):
                await asyncio.wait_for(task, 3)
            assert emitted == [{"kind":"gateway_connection", "gatewayUrl":reader.base_url,
                                "state":"disconnected"}]
            assert reader.live is False
            assert len(received) == 1
        finally:
            reader._stop.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await runner.cleanup()

    asyncio.run(check())


def test_input_ack_tags_terminal_receipt_only_when_completed() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_agent_id = "a_organizer"
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs = {
        "client-queued": {"t": "input", "clientMessageId": "client-queued", "text": "queued text"},
        "client-completed": {"t": "input", "clientMessageId": "client-completed", "text": "completed text"},
    }

    _feed(
        reader,
        {
            "t": "input.ack",
            "sessionId": "s_organizer",
            "clientMessageId": "client-queued",
            "commandId": "cmd-queued",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        },
    )
    _feed(
        reader,
        {
            "t": "input.ack",
            "sessionId": "s_organizer",
            "clientMessageId": "client-completed",
            "commandId": "cmd-completed",
            "state": "completed",
            "revision": 2,
            "seq": 2,
        },
    )

    transitions = [m for m in mutations if m.get("op") == "queue_transition"]
    assert len(transitions) == 2
    assert transitions[0]["command"]["commandId"] == "cmd-queued"
    assert "terminalReceiptOnly" not in transitions[0]
    assert transitions[1]["command"]["commandId"] == "cmd-completed"
    assert transitions[1]["terminalReceiptOnly"] is True


@pytest.mark.parametrize("interrupted", [True, False])
def test_stop_diag_observe_emits_ws_send_ack_receipt_and_single_verified_idle(
    monkeypatch, tmp_path, interrupted
) -> None:
    import hashlib

    monkeypatch.delenv("LENS_NEXUS_STOP_DIAG_LOG", raising=False)
    monkeypatch.delenv("NEXUS_LAB_ROOT", raising=False)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader.send_interrupt(client_message_id="stop-obs-1", agent_id="a_organizer")
    reader._input_queue.put(None)

    class Socket:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Socket()))
    _feed(
        reader,
        {
            "t": "interrupt.ack",
            "sessionId": "s_organizer",
            "clientMessageId": "stop-obs-1",
            "interrupted": interrupted,
        },
    )
    receipt = _terminal_receipt("harness.interrupt", "stop-obs-1")
    receipt.update({"commandId": "cmd_obs_1", "revision": 4, "seq": 9})
    _feed(reader, receipt)

    # Active snapshot first, then two verifiedIdle snapshots -> only first idle emits.
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 4,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "nativeOpen",
                "owner": "A",
                "revision": 4,
                "steerCapability": "interrupt_and_send",
            },
        },
    )
    assert reader.turn_active is True

    for seq, rev in ((11, 5), (12, 6)):
        _feed(
            reader,
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": False,
                "steerCapability": "none",
                "seq": seq,
                "revision": rev,
                "commands": [],
                "observation": {
                    "sessionId": "s_organizer",
                    "state": "verifiedIdle",
                    "owner": "A",
                    "revision": rev,
                    "steerCapability": "none",
                },
            },
        )
    assert reader.turn_active is False

    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    assert flush_stop_diag(timeout=2.0) is True
    diag_file = tmp_path / "logs" / "nexus-stop-diag.jsonl"
    assert diag_file.is_file()
    raw = diag_file.read_text(encoding="utf-8")
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    assert [r["phase"] for r in rows] == [
        "ws_send",
        "ack_receive",
        "receipt_receive",
        "verified_idle",
    ]
    expected_stop_id = hashlib.sha256(b"stop-obs-1").hexdigest()[:16]
    expected_session_digest = hashlib.sha256(b"s_organizer").hexdigest()[:16]
    expected_cmd_digest = hashlib.sha256(b"cmd_obs_1").hexdigest()[:16]
    assert "stop-obs-1" not in raw
    assert "s_organizer" not in raw
    assert "cmd_obs_1" not in raw
    assert all(r["event"] == "stop_diagnostic" for r in rows)
    assert all("clientMessageId" not in r for r in rows)
    assert all("sessionId" not in r for r in rows)
    assert all("commandId" not in r for r in rows)
    assert all("owner" not in r for r in rows)
    assert all(r["stopId"] == expected_stop_id for r in rows)
    assert all(r["sessionDigest"] == expected_session_digest for r in rows)
    assert rows[1]["ackType"] == "interrupt.ack"
    assert rows[1]["interrupted"] is interrupted
    assert rows[2]["commandDigest"] == expected_cmd_digest
    assert rows[2]["state"] == "completed"
    assert rows[3]["state"] == "verifiedIdle"
    assert rows[3]["hasOwner"] is True
    assert rows[3]["attribution"] == ("effect" if interrupted else "observation")
    assert rows[3]["interrupted"] is interrupted
    assert rows[3]["revision"] == 5
    assert rows[3]["seq"] == 11
    assert rows[3]["turnActive"] is False


def test_stop_diag_swallows_io_errors_and_strips_secrets(
    monkeypatch, tmp_path
) -> None:
    from lens_nexus_plugin import stop_diagnostics

    diag_file = tmp_path / "stop-diag.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    reader = ObserveReader(
        "http://localhost:19999",
        {"Authorization": "Bearer super-secret-token"},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader.send_interrupt(client_message_id="stop-secret-1", agent_id="a_organizer")
    _feed(
        reader,
        {
            "t": "interrupt.err",
            "sessionId": "s_organizer",
            "clientMessageId": "stop-secret-1",
            "status": 409,
            "error": "Bearer super-secret-token prompt=secret-body",
        },
    )
    assert stop_diagnostics.flush_stop_diag(timeout=2.0) is True
    raw = diag_file.read_text(encoding="utf-8")
    assert "super-secret-token" not in raw
    assert "secret-body" not in raw
    assert "stop-secret-1" not in raw
    assert "s_organizer" not in raw
    row = json.loads(raw.splitlines()[-1])
    assert row["phase"] == "ack_receive"
    assert row["ackType"] == "interrupt.err"
    assert row["status"] == 409
    assert row["interrupted"] is False

    # Unwritable path / I/O failure is completely swallowed and never fails Stop.
    def boom(*_args, **_kwargs):
        raise PermissionError("disk read-only")

    monkeypatch.setattr(stop_diagnostics, "_write_bounded_line", boom)
    reader.send_interrupt(client_message_id="stop-io-err", agent_id="a_organizer")
    _feed(
        reader,
        {
            "t": "interrupt.ack",
            "sessionId": "s_organizer",
            "clientMessageId": "stop-io-err",
            "interrupted": True,
        },
    )
    assert stop_diagnostics.flush_stop_diag(timeout=2.0) is True
    assert reader.interrupt_result("stop-io-err")["t"] == "interrupt.ack"


def test_stop_diag_rotates_bounded_file(monkeypatch, tmp_path) -> None:
    from lens_nexus_plugin.stop_diagnostics import emit_stop_diag, flush_stop_diag

    diag_file = tmp_path / "nexus-stop-diag.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    for i in range(15):
        emit_stop_diag(
            "ws_send",
            client_message_id=f"stop-rot-{i}",
            session_id="s_organizer",
            max_bytes=512,
        )
    assert flush_stop_diag(timeout=2.0) is True

    backup = tmp_path / "nexus-stop-diag.jsonl.1"
    assert diag_file.is_file()
    assert backup.is_file()
    assert diag_file.stat().st_size <= 512
    assert backup.stat().st_size <= 512


def test_reconnect_requeue_keeps_interrupt_ahead_of_queue_cancel_and_mutations(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    # 1. Previously popped queue.cancel + queue.edit and ordinary input, plus a
    # waiting interrupt: actual _run_ws_once teardown order runs inputs then
    # mutations — interrupt MUST stay at the very front, with mutations FIFO.
    reader.send_queue_mutation(
        "cancel",
        client_mutation_id="mut-cancel-1",
        agent_id="a_organizer",
        command_id="cmd-1",
        expected_revision=2,
    )
    reader.send_queue_mutation(
        "edit",
        client_mutation_id="mut-edit-1",
        agent_id="a_organizer",
        command_id="cmd-2",
        expected_revision=3,
        text="updated",
    )
    reader.send_input("ordinary-1", client_message_id="input-1")

    popped = [
        reader._input_queue.get_nowait(),
        reader._input_queue.get_nowait(),
        reader._input_queue.get_nowait(),
    ]
    assert [p["t"] for p in popped] == ["queue.cancel", "queue.edit", "input"]
    reader._queued_mutation_ids.clear()
    reader._queued_input_ids.clear()

    reader.send_interrupt(client_message_id="int-waiting", agent_id="a_organizer")

    # Actual _run_ws_once teardown call order: inputs first, then mutations.
    reader._requeue_pending_inputs()
    reader._requeue_pending_mutations()

    ordered = [
        reader._input_queue.get_nowait(),
        reader._input_queue.get_nowait(),
        reader._input_queue.get_nowait(),
        reader._input_queue.get_nowait(),
    ]
    assert [item["t"] for item in ordered] == [
        "interrupt",
        "queue.cancel",
        "queue.edit",
        "input",
    ]
    assert ordered[0]["clientMessageId"] == "int-waiting"
    assert ordered[1]["clientMutationId"] == "mut-cancel-1"
    assert ordered[1]["commandId"] == "cmd-1"
    assert ordered[2]["clientMutationId"] == "mut-edit-1"
    assert ordered[3]["clientMessageId"] == "input-1"

    # 2. Single-frame retry prepend (_requeue_mutation_at_head) must NOT jump
    # ahead of an already-waiting Stop.
    reader._queued_input_ids.clear()
    reader._requeue_pending_inputs()
    assert reader._input_queue.get_nowait()["t"] == "interrupt"
    # Re-stage interrupt waiting in deque, then simulate send failure on queue.cancel.
    reader._pending_inputs.pop("int-waiting", None)
    reader.send_interrupt(client_message_id="int-waiting-2", agent_id="a_organizer")
    reader._queued_mutation_ids.discard("mut-cancel-1")
    reader._requeue_mutation_at_head(ordered[1])
    first = reader._input_queue.get_nowait()
    second = reader._input_queue.get_nowait()
    assert first is not None and first["t"] == "interrupt"
    assert first["clientMessageId"] == "int-waiting-2"
    assert second is not None and second["t"] == "queue.cancel"
    assert second["clientMutationId"] == "mut-cancel-1"


def test_stop_diag_verified_idle_requires_post_send_same_lane_and_labels_observation(
    monkeypatch, tmp_path
) -> None:
    import hashlib
    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    diag_file = tmp_path / "verified-idle-guards.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    # 1. Queued Stop NOT yet sent on WebSocket: an accepted verifiedIdle snapshot
    # must NOT emit verified_idle and must NOT consume the diagnostic slot.
    reader.send_interrupt(client_message_id="stop-unsent-first", agent_id="a_organizer")
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 5,
            "revision": 2,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "A",
                "revision": 2,
                "steerCapability": "none",
            },
        },
    )
    assert flush_stop_diag(timeout=2.0) is True
    assert not diag_file.exists()
    assert reader._stop_diag_slot("stop-unsent-first")["settled"] is False

    # 2. Now actually send the Stop on WS, receive ack(interrupted=True) + receipt,
    # and receive a post-send verifiedIdle -> emits verified_idle with attribution="effect".
    class _Socket:
        async def send_json(self, _payload):
            pass

    reader._input_queue.put(None)
    asyncio.run(reader._send_inputs(_Socket()))
    _feed(
        reader,
        {
            "t": "interrupt.ack",
            "sessionId": "s_organizer",
            "clientMessageId": "stop-unsent-first",
            "interrupted": True,
        },
    )
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 6,
            "revision": 3,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "A",
                "revision": 3,
                "steerCapability": "none",
            },
        },
    )
    assert flush_stop_diag(timeout=2.0) is True
    rows = [json.loads(line) for line in diag_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    idle_rows = [r for r in rows if r["phase"] == "verified_idle"]
    assert len(idle_rows) == 1
    assert idle_rows[0]["stopId"] == hashlib.sha256(b"stop-unsent-first").hexdigest()[:16]
    assert idle_rows[0]["attribution"] == "effect"

    # 3. Post-send verifiedIdle WITHOUT causal proof (no ack/receipt) -> labeled
    # as "observation", not "effect".
    reader._input_queue = observe._InputDeque()
    reader.send_interrupt(client_message_id="stop-unproven-2", agent_id="a_organizer")
    reader._input_queue.put(None)
    asyncio.run(reader._send_inputs(_Socket()))
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 7,
            "revision": 4,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "A",
                "revision": 4,
                "steerCapability": "none",
            },
        },
    )
    assert flush_stop_diag(timeout=2.0) is True
    rows = [json.loads(line) for line in diag_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    unproven = [
        r for r in rows
        if r["phase"] == "verified_idle"
        and r["stopId"] == hashlib.sha256(b"stop-unproven-2").hexdigest()[:16]
    ]
    assert len(unproven) == 1
    assert unproven[0]["attribution"] == "observation"

    # 4. Rejected Stop (interrupt.err) must NOT attribute subsequent verifiedIdle.
    reader._input_queue = observe._InputDeque()
    reader.send_interrupt(client_message_id="stop-rejected-3", agent_id="a_organizer")
    reader._input_queue.put(None)
    asyncio.run(reader._send_inputs(_Socket()))
    _feed(
        reader,
        {
            "t": "interrupt.err",
            "sessionId": "s_organizer",
            "clientMessageId": "stop-rejected-3",
            "status": 409,
            "error": "no active turn",
        },
    )
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 8,
            "revision": 5,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "A",
                "revision": 5,
                "steerCapability": "none",
            },
        },
    )
    assert flush_stop_diag(timeout=2.0) is True
    rows = [json.loads(line) for line in diag_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    rejected_idle = [
        r for r in rows
        if r["phase"] == "verified_idle"
        and r["stopId"] == hashlib.sha256(b"stop-rejected-3").hexdigest()[:16]
    ]
    assert rejected_idle == []


@pytest.mark.parametrize("ack_interrupted", [None, "yes"])
def test_stop_diag_observe_omitted_or_nonbool_interrupted_stays_observation(
    monkeypatch, tmp_path, ack_interrupted
) -> None:
    import hashlib
    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    diag_file = tmp_path / "omitted-interrupted.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader.send_interrupt(client_message_id="stop-omit-1", agent_id="a_organizer")
    reader._input_queue.put(None)

    class Socket:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Socket()))
    ack_frame: dict[str, Any] = {
        "t": "interrupt.ack",
        "sessionId": "s_organizer",
        "clientMessageId": "stop-omit-1",
    }
    if ack_interrupted is not None:
        ack_frame["interrupted"] = ack_interrupted
    _feed(reader, ack_frame)
    receipt = _terminal_receipt("harness.interrupt", "stop-omit-1")
    receipt.update({"commandId": "cmd_omit_1", "revision": 4, "seq": 9})
    _feed(reader, receipt)
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 10,
            "revision": 5,
            "commands": [],
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "A",
                "revision": 5,
                "steerCapability": "none",
            },
        },
    )
    assert flush_stop_diag(timeout=2.0) is True
    rows = [json.loads(line) for line in diag_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    expected_stop_id = hashlib.sha256(b"stop-omit-1").hexdigest()[:16]
    ack_rows = [r for r in rows if r["phase"] == "ack_receive" and r["stopId"] == expected_stop_id]
    idle_rows = [r for r in rows if r["phase"] == "verified_idle" and r["stopId"] == expected_stop_id]
    assert len(ack_rows) == 1
    assert "interrupted" not in ack_rows[0]
    assert len(idle_rows) == 1
    assert idle_rows[0]["attribution"] == "observation"
    assert "interrupted" not in idle_rows[0]


def test_observe_preserves_producer_message_id_without_occurrence_overwrite() -> None:
    from lens_nexus_plugin.tests.test_observe_recorder import (
        FakeRecorder,
        _bound_reader,
        _opaque_cursor,
    )

    reader = _bound_reader(FakeRecorder())
    reader._queue_snapshot = {}
    events = [
        {"type": "TEXT_MESSAGE_START", "messageId": "acp_msg_stable_1", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "acp_msg_stable_1", "delta": "Hello ACP"},
        {"type": "TEXT_MESSAGE_END", "messageId": "acp_msg_stable_1"},
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "acp_prompt_1",
            "role": "user",
            "nexusMessageOrigin": {
                "kind": "generated",
                "sessionId": "session-exact",
                "sourceEventId": 4,
                "channel": "user",
            },
        },
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": "acp_prompt_1",
            "delta": "User prompt",
            "nexusMessageOrigin": {
                "kind": "generated",
                "sessionId": "session-exact",
                "sourceEventId": 4,
                "channel": "user",
            },
        },
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": "acp_prompt_1",
            "nexusMessageOrigin": {
                "kind": "generated",
                "sessionId": "session-exact",
                "sourceEventId": 4,
                "channel": "user",
            },
        },
        {"type": "REASONING_MESSAGE_START", "messageId": "acp_thought_1", "role": "assistant"},
        {"type": "REASONING_MESSAGE_CONTENT", "messageId": "acp_thought_1", "delta": "Thinking..."},
        {"type": "REASONING_MESSAGE_END", "messageId": "acp_thought_1"},
    ]
    for seq, ev in enumerate(events, start=1):
        reader._consume_message(
            json.dumps(
                {
                    **ev,
                    "streamEventId": seq,
                    "cursor": _opaque_cursor("boot-A", seq),
                    "epoch": "boot-A",
                    "timestamp": 123,
                }
            )
        )

    rows = reader.tail()
    assert [row["messageId"] for row in rows] == ["acp_msg_stable_1", "acp_prompt_1", "acp_thought_1"]
    assert [row["mid"] for row in rows] == ["acp_msg_stable_1", "acp_prompt_1", "acp_thought_1"]
    assert all(not str(row["messageId"]).startswith("nexus-occurrence:v1:") for row in rows)
    assert all(str(row.get("occurrenceId", "")).startswith("nexus-occurrence:v1:") for row in rows)


def test_real_reader_reconnect_gates_activity_live_until_bound_witness(monkeypatch, tmp_path) -> None:
    """Reviewer's R4 real-reader reconnect control:
    1. Socket 1 connects, binds (session.bound), hydrates (queue.snapshot + text) -> live=True, activity_live=True.
    2. Socket 1 disconnects -> live=False, activity_live=False, cached turn_active/queue/events retained.
    3. Socket 2 reconnects (ws_connect sets live=True) with session.bound HELD -> activity_live=False, observe_tail keeps events with activityLive=False.
    4. Socket 2 receives exact session.bound with snapshot/activity HELD (plus pong/command.ack/independent reconcile_queue_snapshot) -> activity_live=False!
    5. Socket 2 receives fresh bound queue.snapshot -> activity_live=True and observe_tail rearms activityLive=True."""
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    class _PacedSocket:
        def __init__(self) -> None:
            self.incoming: asyncio.Queue[dict | None] = asyncio.Queue()
            self.connected = asyncio.Event()

        async def send_json(self, _payload) -> None:
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            item = await self.incoming.get()
            if item is None:
                raise StopAsyncIteration
            return SimpleNamespace(
                type=observe.aiohttp.WSMsgType.TEXT,
                data=json.dumps(item),
            )

    sockets: list[_PacedSocket] = []
    socket_created: asyncio.Event | None = None

    class _Connect:
        def __init__(self, socket: _PacedSocket) -> None:
            self._socket = socket

        async def __aenter__(self):
            self._socket.connected.set()
            return self._socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            sock = _PacedSocket()
            sockets.append(sock)
            if socket_created is not None:
                socket_created.set()
            return _Connect(sock)

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _Session)

    host = SimpleNamespace(
        storage_dir=tmp_path,
        storage=SimpleNamespace(get=lambda k, d=None: "tok" if k == "bearer" else ("http://localhost:19999" if k == "bearerGatewayUrl" else d)),
    )
    backend = NexusBackend(host)
    registry = observe.ObserveRegistry()
    backend._observers = registry
    monkeypatch.setattr(backend, "_resolve_gateway", lambda *_a, **_kw: ("http://localhost:19999", "test"))
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_a: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_a: None)
    monkeypatch.setattr(backend, "_scoped_pair", lambda _u: (None, None))
    monkeypatch.setattr(backend, "_scoped_bearer", lambda _u: "tok")

    async def _noop_check(*_a, **_kw):
        return None

    monkeypatch.setattr(backend, "_check_captured_source", _noop_check)

    async def portable():
        return SimpleNamespace(
            configured_gateway="http://localhost:19999",
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    async def tail():
        return await backend.observe_tail(
            NexusObserveArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            SimpleNamespace(emit=lambda *_a: None),
        )

    async def scenario():
        nonlocal socket_created
        socket_created = asyncio.Event()
        reader = await backend._session_reader("organizer", "s_organizer", "a_organizer")

        # 1. Socket 1 connects, binds, and hydrates.
        socket_created.clear()
        ws1_task = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[0].connected.wait()
        await sockets[0].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[0].incoming.put(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": True,
                "steerCapability": "interrupt_and_send",
                "seq": 1,
                "revision": 1,
                "observation": {
                    "sessionId": "s_organizer",
                    "state": "nativeOpen",
                    "owner": "boot-1",
                    "revision": 5,
                    "steerCapability": "interrupt_and_send",
                },
                "commands": [],
            }
        )
        await sockets[0].incoming.put(
            {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant", "streamEventId": "1"}
        )
        await sockets[0].incoming.put(
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "cached transcript", "streamEventId": "2"}
        )
        await sockets[0].incoming.put(
            {"type": "TEXT_MESSAGE_END", "messageId": "m1", "streamEventId": "3"}
        )
        # Wait for receiver to process all queued frames.
        while not sockets[0].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

        assert reader.live is True
        assert reader.activity_live is True
        t1 = await tail()
        assert t1.live is True
        assert t1.activity_live is True
        assert t1.model_dump(by_alias=True)["activityLive"] is True
        assert t1.turn_active is True
        assert [row.text for row in t1.events] == ["cached transcript"]

        # 2. Socket 1 disconnects (EOF -> StopAsyncIteration -> _run_ws_once exits).
        await sockets[0].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws1_task

        assert reader.live is False
        assert reader.activity_live is False
        assert reader.turn_active is True
        t_disc = await tail()
        assert t_disc.live is False
        assert t_disc.activity_live is False
        assert t_disc.turn_active is True
        assert [row.text for row in t_disc.events] == ["cached transcript"]

        # 3. Socket 2 reconnects (ws_connect sets live=True), session.bound HELD.
        socket_created.clear()
        ws2_task = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[1].connected.wait()
        await sockets[1].incoming.put({"t": "pong"})
        await sockets[1].incoming.put({"t": "command.ack"})
        while not sockets[1].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

        assert reader.live is True
        assert reader.activity_live is False
        t_unbound = await tail()
        assert t_unbound.live is True
        assert t_unbound.activity_live is False
        assert t_unbound.model_dump(by_alias=True)["activityLive"] is False
        assert t_unbound.turn_active is True
        assert [row.text for row in t_unbound.events] == ["cached transcript"]

        # 4. Socket 2 receives exact session.bound while snapshot/activity is STILL HELD,
        #    and receives all 6 non-authoritative / malformed / stale negative cases plus
        #    independent HTTP reconcile_queue_snapshot -> activityLive MUST stay False and queue MUST be None!
        await sockets[1].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[1].incoming.put({"t": "pong"})
        # Negative 1: replayed AND genuinely unseen transcript events (text + tool)
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant", "streamEventId": "1"}
        )
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "cached transcript", "streamEventId": "2"}
        )
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_END", "messageId": "m1", "streamEventId": "3"}
        )
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_START", "messageId": "m-unseen", "role": "assistant", "streamEventId": "10"}
        )
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-unseen", "delta": "unseen replay", "streamEventId": "11"}
        )
        await sockets[1].incoming.put(
            {"type": "TEXT_MESSAGE_END", "messageId": "m-unseen", "streamEventId": "12"}
        )
        await sockets[1].incoming.put(
            {"type": "TOOL_CALL_START", "toolCallId": "tool-unseen", "toolCallName": "Bash", "streamEventId": "13"}
        )
        await sockets[1].incoming.put(
            {"type": "TOOL_CALL_RESULT", "toolCallId": "tool-unseen", "status": "completed", "content": "ok", "streamEventId": "14"}
        )
        await sockets[1].incoming.put(
            {"type": "TOOL_CALL_RESULT", "toolCallId": "orphan-1", "status": "completed", "content": "ignored"}
        )
        # Negative 2: malformed or foreign nexus.activity
        await sockets[1].incoming.put(
            {"type": "CUSTOM", "name": "nexus.activity", "value": {"active": "yes"}}
        )
        await sockets[1].incoming.put(
            {"type": "CUSTOM", "name": "nexus.activity", "value": {"status": "working"}}
        )
        await sockets[1].incoming.put(
            {"type": "CUSTOM", "name": "nexus.activity", "value": {"active": True, "turnActive": False}}
        )
        await sockets[1].incoming.put(
            {"type": "CUSTOM", "name": "nexus.activity", "sessionId": "s_foreign", "value": {"active": False}}
        )
        # Negative 3: queue.restored
        await sockets[1].incoming.put({"t": "queue.restored", "seq": 2})
        # Negative 4: bare command.transition
        await sockets[1].incoming.put(
            {
                "t": "command.transition",
                "commandId": "cmd-bare-1",
                "sessionId": "s_organizer",
                "state": "queued",
                "seq": 2,
                "revision": 2,
            }
        )
        # Negative 5: replayed RUN_STARTED / RUN_FINISHED
        await sockets[1].incoming.put({"type": "RUN_STARTED", "streamEventId": "4"})
        await sockets[1].incoming.put({"type": "RUN_FINISHED", "streamEventId": "5"})
        # Negative 6a & 6b: stale-native and unstamped queue.snapshot
        await sockets[1].incoming.put(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": True,
                "steerCapability": "interrupt_and_send",
                "seq": 2,
                "revision": 2,
                "observation": {
                    "sessionId": "s_organizer",
                    "state": "nativeOpen",
                    "owner": "boot-1",
                    "revision": 4,  # stale (< Socket 1's revision 5)
                    "steerCapability": "interrupt_and_send",
                },
                "commands": [],
            }
        )
        await sockets[1].incoming.put(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": True,
                "steerCapability": "interrupt_and_send",
                "seq": 2,
                "revision": 2,
                "commands": [],
            }
        )
        while not sockets[1].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        reader.reconcile_queue_snapshot(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": True,
                "steerCapability": "interrupt_and_send",
                "seq": 2,
                "revision": 2,
                "commands": [],
            }
        )

        assert reader.live is True
        assert reader.activity_live is False
        assert reader.queue_live is False
        t_bound_unhydrated = await tail()
        assert t_bound_unhydrated.live is True
        assert t_bound_unhydrated.activity_live is False
        assert t_bound_unhydrated.queue is None
        assert t_bound_unhydrated.model_dump(by_alias=True)["activityLive"] is False
        assert [row.text for row in t_bound_unhydrated.events] == ["cached transcript", "unseen replay", ""]

        # Valid well-formed nexus.activity updates turn_active and witnesses activity_live,
        # while queue_live stays False and observe_tail STILL omits stale cached nativeOpen queue!
        await sockets[1].incoming.put(
            {"type": "CUSTOM", "name": "nexus.activity", "value": {"active": False}}
        )
        while not sockets[1].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        assert reader.activity_live is True
        assert reader.queue_live is False
        assert reader.turn_active is False
        t_activity_only = await tail()
        assert t_activity_only.activity_live is True
        assert t_activity_only.turn_active is False
        assert t_activity_only.queue is None

        # Negative 6c: wrong-session queue.snapshot fails closed (raises, drops socket 2).
        await sockets[1].incoming.put(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_other",
                "turnActive": False,
                "steerCapability": "none",
                "seq": 3,
                "revision": 3,
                "commands": [],
            }
        )
        with pytest.raises(RuntimeError, match="runtime session changed"):
            await ws2_task
        assert reader.live is False
        assert reader.activity_live is False
        assert reader.queue_live is False
        t_after_wrong_session = await tail()
        assert t_after_wrong_session.activity_live is False
        assert t_after_wrong_session.queue is None

        # 5. Socket 3 connects, binds, and receives fresh bound queue.snapshot -> activity_live AND queue_live rearm!
        socket_created.clear()
        ws3_task = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[2].connected.wait()
        await sockets[2].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[2].incoming.put(
            {
                "t": "queue.snapshot",
                "target": "organizer",
                "sessionId": "s_organizer",
                "turnActive": True,
                "steerCapability": "interrupt_and_send",
                "seq": 3,
                "revision": 3,
                "observation": {
                    "sessionId": "s_organizer",
                    "state": "nativeOpen",
                    "owner": "boot-1",
                    "revision": 6,
                    "steerCapability": "interrupt_and_send",
                },
                "commands": [],
            }
        )
        while not sockets[2].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

        assert reader.live is True
        assert reader.activity_live is True
        assert reader.queue_live is True
        assert reader.turn_active is True
        t_rearmed = await tail()
        assert t_rearmed.live is True
        assert t_rearmed.activity_live is True
        assert t_rearmed.queue is not None
        assert t_rearmed.queue["seq"] == 3
        assert t_rearmed.queue["observation"]["revision"] == 6
        assert t_rearmed.model_dump(by_alias=True)["activityLive"] is True

        reader._stop.set()
        await sockets[2].incoming.put(None)
        await ws3_task

    try:
        asyncio.run(asyncio.wait_for(scenario(), timeout=5))
    finally:
        registry.stop_all()


def test_mixed_clock_decoupling_and_ownerless_snapshot_activity_controls(monkeypatch, tmp_path) -> None:
    """Reviewer's R5 reconnect controls:
    1. Mixed-clock snapshot: Socket 1 had seq=10, obs rev=5, commands=[A]; Socket 2 sends
       seq=9 (<10), obs rev=6 (>5, verifiedIdle), commands=[B] -> queue_live=False and
       observe_tail returns queue=None (never exports cached A), while activity_live=True
       and turnActive=False from obs rev=6.
    2. Ownerless true->false & stub negative: retained ownerless turn_active=True; ownerless
       stub queue.snapshot missing turnActive -> activity_live=False, turn_active=True; then
       ownerless fresh queue.snapshot with explicit turnActive=False -> activity_live=True,
       turn_active=False, observe_tail returns activityLive=True, turnActive=False."""
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    class _PacedSocket:
        def __init__(self) -> None:
            self.incoming: asyncio.Queue[dict | None] = asyncio.Queue()
            self.connected = asyncio.Event()

        async def send_json(self, _payload) -> None:
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            item = await self.incoming.get()
            if item is None:
                raise StopAsyncIteration
            return SimpleNamespace(
                type=observe.aiohttp.WSMsgType.TEXT,
                data=json.dumps(item),
            )

    sockets: list[_PacedSocket] = []
    socket_created: asyncio.Event | None = None

    class _Connect:
        def __init__(self, socket: _PacedSocket) -> None:
            self._socket = socket

        async def __aenter__(self):
            self._socket.connected.set()
            return self._socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            sock = _PacedSocket()
            sockets.append(sock)
            if socket_created is not None:
                socket_created.set()
            return _Connect(sock)

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _Session)

    host = SimpleNamespace(
        storage_dir=tmp_path,
        storage=SimpleNamespace(get=lambda k, d=None: "tok" if k == "bearer" else ("http://localhost:19999" if k == "bearerGatewayUrl" else d)),
    )
    backend = NexusBackend(host)
    registry = observe.ObserveRegistry()
    backend._observers = registry
    monkeypatch.setattr(backend, "_resolve_gateway", lambda *_a, **_kw: ("http://localhost:19999", "test"))
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_a: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_a: None)
    monkeypatch.setattr(backend, "_scoped_pair", lambda _u: (None, None))
    monkeypatch.setattr(backend, "_scoped_bearer", lambda _u: "tok")

    async def _noop_check(*_a, **_kw):
        return None

    monkeypatch.setattr(backend, "_check_captured_source", _noop_check)

    async def portable():
        return SimpleNamespace(
            configured_gateway="http://localhost:19999",
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    cmd_a = {
        "commandId": "cmd-a",
        "clientMessageId": "client-a",
        "sessionId": "s_organizer",
        "commandKind": "harness.prompt",
        "text": "A",
        "state": "queued",
        "seq": 10,
        "revision": 10,
        "createdAt": 1,
        "updatedAt": 1,
    }
    cmd_b = {
        "commandId": "cmd-b",
        "clientMessageId": "client-b",
        "sessionId": "s_organizer",
        "commandKind": "harness.prompt",
        "text": "B",
        "state": "queued",
        "seq": 9,
        "revision": 9,
        "createdAt": 2,
        "updatedAt": 2,
    }

    async def scenario():
        nonlocal socket_created
        socket_created = asyncio.Event()

        # Part 1: Mixed-clock snapshot control.
        reader = await backend._session_reader("organizer", "s_organizer", "a_organizer")
        socket_created.clear()
        ws1 = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[0].connected.wait()
        await sockets[0].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 10,
            "observation": {
                "sessionId": "s_organizer",
                "state": "nativeOpen",
                "owner": "boot-1",
                "revision": 5,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [cmd_a],
        })
        while not sockets[0].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        assert reader.queue_live is True
        assert reader.activity_live is True
        assert reader.turn_active is True

        await sockets[0].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws1

        socket_created.clear()
        ws2 = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[1].connected.wait()
        await sockets[1].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[1].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "boot-1",
                "revision": 6,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [cmd_b],
        })
        while not sockets[1].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

        assert reader.queue_live is False
        assert reader.activity_live is True
        assert reader.turn_active is False
        t_mixed = await backend.observe_tail(
            NexusObserveArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            SimpleNamespace(emit=lambda *_a: None),
        )
        assert t_mixed.queue is None
        assert t_mixed.activity_live is True
        assert t_mixed.turn_active is False

        reader._stop.set()
        await sockets[1].incoming.put(None)
        await ws2

        # Part 2: Ownerless true -> false & stub negative.
        reader2 = await backend._session_reader("ownerless", "s_ownerless", "a_ownerless")
        socket_created.clear()
        ws3 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[2].connected.wait()
        await sockets[2].incoming.put({"t": "session.bound", "agentId": "a_ownerless", "sessionId": "s_ownerless"})
        await sockets[2].incoming.put({
            "t": "queue.snapshot",
            "target": "ownerless",
            "sessionId": "s_ownerless",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 1,
            "revision": 1,
            "commands": [],
        })
        while not sockets[2].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        assert reader2.turn_active is True
        assert reader2.activity_live is True

        await sockets[2].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws3

        socket_created.clear()
        ws4 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[3].connected.wait()
        await sockets[3].incoming.put({"t": "session.bound", "agentId": "a_ownerless", "sessionId": "s_ownerless"})
        # Ownerless stub missing turnActive -> NOT proof!
        await sockets[3].incoming.put({
            "t": "queue.snapshot",
            "target": "ownerless",
            "sessionId": "s_ownerless",
            "steerCapability": "none",
            "seq": 2,
            "revision": 2,
            "commands": [],
        })
        while not sockets[3].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        assert reader2.activity_live is False
        assert reader2.turn_active is True

        # Ownerless fresh snapshot with explicit turnActive=False -> transitions true -> false and certifies activity!
        await sockets[3].incoming.put({
            "t": "queue.snapshot",
            "target": "ownerless",
            "sessionId": "s_ownerless",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 3,
            "revision": 3,
            "commands": [],
        })
        while not sockets[3].incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)
        assert reader2.turn_active is False
        assert reader2.activity_live is True
        t_ownerless = await backend.observe_tail(
            NexusObserveArgs(name="ownerless", agentId="a_ownerless", sessionId="s_ownerless"),
            SimpleNamespace(emit=lambda *_a: None),
        )
        assert t_ownerless.activity_live is True
        assert t_ownerless.turn_active is False

        reader2._stop.set()
        await sockets[3].incoming.put(None)
        await ws4

    try:
        asyncio.run(asyncio.wait_for(scenario(), timeout=5))
    finally:
        registry.stop_all()


def test_mixed_clock_native_activity_ownership_and_raw_queue_validation(monkeypatch, tmp_path) -> None:
    """Reviewer's R6 controls:
    1. Mixed-clock rev6 verifiedIdle (queue_live=False, activity_live=True) keeps native
       ownership across unseen old RUN_STARTED and CUSTOM nexus.activity(active=True), and
       never emits rejected stale commands on the side path.
    2. Mixed-clock rev6 nativeOpen (queue_live=False, activity_live=True) keeps native
       ownership across owed duplicate terminal C13 (settles owed pre-C13 rows only, never
       idles rev6 nativeOpen).
    3. Raw queue.snapshot strict membership validation rejects invalid commands types and
       negative/bool revision or seq even with explicit turnActive=False."""
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id
    from lens_nexus_plugin.tests.test_observe_recorder import _opaque_cursor

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    class _PacedSocket:
        def __init__(self) -> None:
            self.incoming: asyncio.Queue[dict | None] = asyncio.Queue()
            self.connected = asyncio.Event()

        async def send_json(self, _payload) -> None:
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            item = await self.incoming.get()
            if item is None:
                raise StopAsyncIteration
            return SimpleNamespace(
                type=observe.aiohttp.WSMsgType.TEXT,
                data=json.dumps(item),
            )

    sockets: list[_PacedSocket] = []
    socket_created: asyncio.Event | None = None

    class _Connect:
        def __init__(self, socket: _PacedSocket) -> None:
            self._socket = socket

        async def __aenter__(self):
            self._socket.connected.set()
            return self._socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            sock = _PacedSocket()
            sockets.append(sock)
            if socket_created is not None:
                socket_created.set()
            return _Connect(sock)

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _Session)

    host = SimpleNamespace(
        storage_dir=tmp_path,
        storage=SimpleNamespace(get=lambda k, d=None: "tok" if k == "bearer" else ("http://localhost:19999" if k == "bearerGatewayUrl" else d)),
    )
    backend = NexusBackend(host)
    registry = observe.ObserveRegistry()
    backend._observers = registry
    monkeypatch.setattr(backend, "_resolve_gateway", lambda *_a, **_kw: ("http://localhost:19999", "test"))
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_a: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_a: None)
    monkeypatch.setattr(backend, "_scoped_pair", lambda _u: (None, None))
    monkeypatch.setattr(backend, "_scoped_bearer", lambda _u: "tok")

    async def _noop_check(*_a, **_kw):
        return None

    monkeypatch.setattr(backend, "_check_captured_source", _noop_check)

    async def portable():
        return SimpleNamespace(
            configured_gateway="http://localhost:19999",
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    cmd_a = {
        "commandId": "cmd-a",
        "clientMessageId": "client-a",
        "sessionId": "s_organizer",
        "commandKind": "harness.prompt",
        "text": "A",
        "state": "queued",
        "seq": 10,
        "revision": 10,
        "createdAt": 1,
        "updatedAt": 1,
    }
    cmd_b = {
        "commandId": "cmd-b",
        "clientMessageId": "client-b",
        "sessionId": "s_organizer",
        "commandKind": "harness.prompt",
        "text": "B",
        "state": "queued",
        "seq": 9,
        "revision": 9,
        "createdAt": 2,
        "updatedAt": 2,
    }

    async def flush_socket(sock: _PacedSocket) -> None:
        while not sock.incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

    async def scenario():
        nonlocal socket_created
        socket_created = asyncio.Event()

        # Part 1: Mixed-clock rev6 verifiedIdle refuses old RUN_STARTED & nexus.activity(active=True)
        # and does NOT emit rejected stale commands=[B] on side path.
        emitted: list[dict] = []
        reader = await backend._session_reader("organizer", "s_organizer", "a_organizer")
        reader.set_on_mutation(emitted.append)
        socket_created.clear()
        ws1 = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[0].connected.wait()
        await sockets[0].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 10,
            "observation": {
                "sessionId": "s_organizer",
                "state": "nativeOpen",
                "owner": "boot-1",
                "revision": 5,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [cmd_a],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is True

        await sockets[0].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws1

        emitted.clear()
        socket_created.clear()
        ws2 = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[1].connected.wait()
        await sockets[1].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[1].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "boot-1",
                "revision": 6,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [cmd_b],
        })
        await flush_socket(sockets[1])
        assert reader.queue_live is False
        assert reader.activity_live is True
        assert reader.turn_active is False
        assert all("commands" not in m for m in emitted if m.get("op") == "queue_snapshot")

        emitted.clear()
        await sockets[1].incoming.put({
            "type": "RUN_STARTED",
            "streamEventId": 99,
            "cursor": _opaque_cursor("boot-1", 99),
            "epoch": "boot-1",
            "timestamp": 500,
        })
        await sockets[1].incoming.put({
            "type": "CUSTOM",
            "name": "nexus.activity",
            "value": {"active": True},
        })
        await flush_socket(sockets[1])
        assert reader.turn_active is False
        assert not any(m.get("op") == "turn_active" for m in emitted)

        reader._stop.set()
        await sockets[1].incoming.put(None)
        await ws2

        # Part 2: Mixed-clock rev6 nativeOpen keeps turn_active=True across owed duplicate terminal C13.
        c10 = _opaque_cursor("boot-A", 10)
        c11 = _opaque_cursor("boot-A", 11)
        c12 = _opaque_cursor("boot-A", 12)
        c13 = _opaque_cursor("boot-A", 13)
        c14 = _opaque_cursor("boot-A", 14)
        source = ("http://localhost:19999", "a_owed", "s_owed")
        occ_a = tool_occurrence_id(source, "exec-a", ("boot-A", 11))

        emitted2: list[dict] = []
        reader2 = await backend._session_reader("owed", "s_owed", "a_owed")
        reader2._seed_resume_cursor = c10
        reader2._initial_seed_resume_cursor = c10
        reader2.set_on_mutation(emitted2.append)

        socket_created.clear()
        ws3 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[2].connected.wait()
        await sockets[2].incoming.put({"t": "session.bound", "agentId": "a_owed", "sessionId": "s_owed"})
        await sockets[2].incoming.put({
            "t": "queue.snapshot",
            "target": "owed",
            "sessionId": "s_owed",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 10,
            "observation": {
                "sessionId": "s_owed",
                "state": "verifiedIdle",
                "owner": "boot-A",
                "revision": 5,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [{**cmd_a, "sessionId": "s_owed"}],
        })
        for frame in (
            {"type": "TOOL_CALL_ARGS", "toolCallId": "exec-a", "delta": '{"cmd":"ls"}', "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 120},
            {"type": "RUN_FINISHED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 130},
            {"type": "CUSTOM_NOTE", "text": "after-term", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 140},
            {"type": "TOOL_CALL_START", "toolCallId": "exec-a", "toolCallName": "shell", "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 110},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "exec-a", "delta": '{"cmd":"ls"}', "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 120},
        ):
            await sockets[2].incoming.put(frame)
        await flush_socket(sockets[2])
        assert reader2._is_unprojectable_fenced_locked() is False
        assert occ_a not in reader2._settled_tools

        await sockets[2].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws3

        emitted2.clear()
        socket_created.clear()
        ws4 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[3].connected.wait()
        await sockets[3].incoming.put({"t": "session.bound", "agentId": "a_owed", "sessionId": "s_owed"})
        await sockets[3].incoming.put({
            "t": "queue.snapshot",
            "target": "owed",
            "sessionId": "s_owed",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_owed",
                "state": "nativeOpen",
                "owner": "boot-A",
                "revision": 6,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [{**cmd_b, "sessionId": "s_owed"}],
        })
        await flush_socket(sockets[3])
        assert reader2.queue_live is False
        assert reader2.activity_live is True
        assert reader2.turn_active is True

        emitted2.clear()
        await sockets[3].incoming.put({"type": "RUN_FINISHED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 130})
        await flush_socket(sockets[3])
        assert occ_a in reader2._settled_tools
        assert reader2.turn_active is True
        assert not any(m.get("op") == "turn_active" for m in emitted2)

        reader2._stop.set()
        await sockets[3].incoming.put(None)
        await ws4

        # Part 3: Raw queue.snapshot strict membership validation rejects invalid commands & negative revision.
        emitted3: list[dict] = []
        reader3 = await backend._session_reader("strictq", "s_strict", "a_strict")
        reader3.turn_active = True
        reader3.set_on_mutation(emitted3.append)
        socket_created.clear()
        ws5 = asyncio.create_task(reader3._run_ws_once())
        await socket_created.wait()
        await sockets[4].connected.wait()
        await sockets[4].incoming.put({"t": "session.bound", "agentId": "a_strict", "sessionId": "s_strict"})

        for bad_payload in (
            {
                "t": "queue.snapshot",
                "target": "strictq",
                "sessionId": "s_strict",
                "turnActive": False,
                "steerCapability": "none",
                "seq": 5,
                "revision": 5,
                "commands": "bad",
            },
            {
                "t": "queue.snapshot",
                "target": "strictq",
                "sessionId": "s_strict",
                "turnActive": False,
                "steerCapability": "none",
                "seq": 5,
                "revision": 5,
                "commands": {"a": 1},
            },
            {
                "t": "queue.snapshot",
                "target": "strictq",
                "sessionId": "s_strict",
                "turnActive": False,
                "steerCapability": "none",
                "seq": 5,
                "revision": 5,
                "commands": [123],
            },
            {
                "t": "queue.snapshot",
                "target": "strictq",
                "sessionId": "s_strict",
                "turnActive": False,
                "steerCapability": "none",
                "seq": 5,
                "revision": -1,
                "commands": [],
            },
            {
                "t": "queue.snapshot",
                "target": "strictq",
                "sessionId": "s_strict",
                "turnActive": False,
                "steerCapability": "none",
                "seq": -1,
                "revision": 5,
                "commands": [],
            },
        ):
            await sockets[4].incoming.put(bad_payload)
        await flush_socket(sockets[4])
        assert reader3.queue_live is False
        assert reader3.activity_live is False
        assert reader3.turn_active is True
        assert reader3.queue_snapshot()["seq"] == 0
        assert reader3.queue_snapshot()["revision"] == 0
        assert emitted3 == []

        # Valid snapshot caches cmd_strict, then invalid payload leaves cached queue untouched.
        cmd_strict = {**cmd_a, "commandId": "cmd-strict", "sessionId": "s_strict", "seq": 5, "revision": 5}
        await sockets[4].incoming.put({
            "t": "queue.snapshot",
            "target": "strictq",
            "sessionId": "s_strict",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 5,
            "revision": 5,
            "commands": [cmd_strict],
        })
        await flush_socket(sockets[4])
        assert reader3.queue_live is True
        assert reader3.activity_live is True
        assert [c["commandId"] for c in reader3.queue_snapshot()["commands"]] == ["cmd-strict"]
        emitted3.clear()
        await sockets[4].incoming.put({
            "t": "queue.snapshot",
            "target": "strictq",
            "sessionId": "s_strict",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 6,
            "revision": -1,
            "commands": "bad",
        })
        await flush_socket(sockets[4])
        assert reader3.turn_active is True
        assert reader3.queue_snapshot()["seq"] == 5
        assert reader3.queue_snapshot()["revision"] == 5
        assert [c["commandId"] for c in reader3.queue_snapshot()["commands"]] == ["cmd-strict"]
        assert emitted3 == []

        reader3._stop.set()
        await sockets[4].incoming.put(None)
        await ws5

    try:
        asyncio.run(asyncio.wait_for(scenario(), timeout=5))
    finally:
        registry.stop_all()


def test_stamped_unknown_unavailable_retains_native_owner_and_clears_definite_activity(monkeypatch, tmp_path) -> None:
    """Reviewer's R7 residual 2:
    1. Stamped verifiedIdle/nativeOpen -> turn_active updated, activity_live=True, native-owned.
    2. Newer stamped unknown / unavailable (normal AND mixed-clock) -> retains native owner
       while clearing activity_live=False (activity no longer definite).
    3. Bare RUN_STARTED / RUN_FINISHED / nexus.activity / ownerless snapshot / owed C13
       after stamped loss CANNOT rewrite turn_active or re-witness activity_live.
    4. Fresh stamped recovery (nativeOpen or verifiedIdle) updates turn_active and restores
       activity_live=True."""
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id
    from lens_nexus_plugin.tests.test_observe_recorder import _opaque_cursor

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    class _PacedSocket:
        def __init__(self) -> None:
            self.incoming: asyncio.Queue[dict | None] = asyncio.Queue()
            self.connected = asyncio.Event()

        async def send_json(self, _payload) -> None:
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            item = await self.incoming.get()
            if item is None:
                raise StopAsyncIteration
            return SimpleNamespace(
                type=observe.aiohttp.WSMsgType.TEXT,
                data=json.dumps(item),
            )

    sockets: list[_PacedSocket] = []
    socket_created: asyncio.Event | None = None

    class _Connect:
        def __init__(self, socket: _PacedSocket) -> None:
            self._socket = socket

        async def __aenter__(self):
            self._socket.connected.set()
            return self._socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            sock = _PacedSocket()
            sockets.append(sock)
            if socket_created is not None:
                socket_created.set()
            return _Connect(sock)

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _Session)

    host = SimpleNamespace(
        storage_dir=tmp_path,
        storage=SimpleNamespace(get=lambda k, d=None: "tok" if k == "bearer" else ("http://localhost:19999" if k == "bearerGatewayUrl" else d)),
    )
    backend = NexusBackend(host)
    registry = observe.ObserveRegistry()
    backend._observers = registry
    monkeypatch.setattr(backend, "_resolve_gateway", lambda *_a, **_kw: ("http://localhost:19999", "test"))
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_a: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_a: None)
    monkeypatch.setattr(backend, "_scoped_pair", lambda _u: (None, None))
    monkeypatch.setattr(backend, "_scoped_bearer", lambda _u: "tok")

    async def _noop_check(*_a, **_kw):
        return None

    monkeypatch.setattr(backend, "_check_captured_source", _noop_check)

    async def portable():
        return SimpleNamespace(
            configured_gateway="http://localhost:19999",
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    async def flush_socket(sock: _PacedSocket) -> None:
        while not sock.incoming.empty():
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.02)

    async def scenario():
        nonlocal socket_created
        socket_created = asyncio.Event()

        # Part 1: Normal clock verifiedIdle -> stamped unknown -> bare replay -> fresh nativeOpen recovery -> stamped unavailable -> recovery.
        emitted: list[dict] = []
        reader = await backend._session_reader("organizer", "s_organizer", "a_organizer")
        reader.set_on_mutation(emitted.append)
        ws1 = asyncio.create_task(reader._run_ws_once())
        await socket_created.wait()
        await sockets[0].connected.wait()
        await sockets[0].incoming.put({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 5,
            "revision": 5,
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "boot-1",
                "revision": 5,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is False
        assert reader.activity_live is True
        with reader._lock:
            assert reader._has_accepted_native_observation_locked() is True

        # Newer stamped unknown (rev 6) clears definite activity but retains native owner.
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 6,
            "revision": 6,
            "observation": {
                "sessionId": "s_organizer",
                "state": "unknown",
                "owner": "boot-1",
                "revision": 6,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.activity_live is False
        assert reader.turn_active is False
        with reader._lock:
            assert reader._has_accepted_native_observation_locked() is True

        # Bare RUN_STARTED, nexus.activity(active=True), and ownerless snapshot cannot rewrite Working or activity_live.
        emitted.clear()
        await sockets[0].incoming.put({
            "type": "RUN_STARTED",
            "streamEventId": 20,
            "cursor": _opaque_cursor("boot-1", 20),
            "epoch": "boot-1",
            "timestamp": 200,
        })
        await sockets[0].incoming.put({
            "type": "CUSTOM",
            "name": "nexus.activity",
            "value": {"active": True},
        })
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 7,
            "revision": 7,
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is False
        assert reader.activity_live is False
        assert not any(m.get("op") == "turn_active" for m in emitted)

        # Fresh stamped recovery (rev 7 nativeOpen) updates turn_active and restores activity_live.
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 8,
            "revision": 8,
            "observation": {
                "sessionId": "s_organizer",
                "state": "nativeOpen",
                "owner": "boot-1",
                "revision": 7,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is True
        assert reader.activity_live is True

        # Stamped unavailable (rev 8) also retains native owner and clears activity_live.
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_organizer",
                "state": "unavailable",
                "owner": "boot-1",
                "revision": 8,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is True
        assert reader.activity_live is False
        with reader._lock:
            assert reader._has_accepted_native_observation_locked() is True

        emitted.clear()
        await sockets[0].incoming.put({
            "type": "RUN_FINISHED",
            "streamEventId": 21,
            "cursor": _opaque_cursor("boot-1", 21),
            "epoch": "boot-1",
            "timestamp": 210,
        })
        await sockets[0].incoming.put({
            "type": "CUSTOM",
            "name": "nexus.activity",
            "value": {"active": False},
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is True
        assert reader.activity_live is False
        assert not any(m.get("op") == "turn_active" for m in emitted)

        # Fresh stamped recovery (rev 9 verifiedIdle) settles turn_active=False and restores activity_live=True.
        await sockets[0].incoming.put({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 10,
            "observation": {
                "sessionId": "s_organizer",
                "state": "verifiedIdle",
                "owner": "boot-1",
                "revision": 9,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[0])
        assert reader.turn_active is False
        assert reader.activity_live is True

        reader._stop.set()
        await sockets[0].incoming.put(None)
        await ws1

        # Part 2: Mixed-clock stamped loss (old seq=10/obs rev=5 nativeOpen -> new seq=9/obs rev=6 unavailable)
        # refuses bare RUN_FINISHED, bare nexus.activity(active=False), and owed C13 turn flip, then recovers.
        c10 = _opaque_cursor("boot-A", 10)
        c11 = _opaque_cursor("boot-A", 11)
        c12 = _opaque_cursor("boot-A", 12)
        c13 = _opaque_cursor("boot-A", 13)
        c14 = _opaque_cursor("boot-A", 14)
        source = ("http://localhost:19999", "a_mixed", "s_mixed")
        occ_a = tool_occurrence_id(source, "exec-mixed", ("boot-A", 11))

        emitted2: list[dict] = []
        reader2 = await backend._session_reader("mixedloss", "s_mixed", "a_mixed")
        reader2._seed_resume_cursor = c10
        reader2._initial_seed_resume_cursor = c10
        reader2.set_on_mutation(emitted2.append)
        socket_created.clear()
        ws2 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[1].connected.wait()
        await sockets[1].incoming.put({"t": "session.bound", "agentId": "a_mixed", "sessionId": "s_mixed"})
        await sockets[1].incoming.put({
            "t": "queue.snapshot",
            "target": "mixedloss",
            "sessionId": "s_mixed",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 10,
            "revision": 10,
            "observation": {
                "sessionId": "s_mixed",
                "state": "nativeOpen",
                "owner": "boot-A",
                "revision": 5,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        for frame in (
            {"type": "TOOL_CALL_ARGS", "toolCallId": "exec-mixed", "delta": '{"cmd":"ls"}', "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 120},
            {"type": "RUN_FINISHED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 130},
            {"type": "CUSTOM_NOTE", "text": "after-term", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 140},
            {"type": "TOOL_CALL_START", "toolCallId": "exec-mixed", "toolCallName": "shell", "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 110},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "exec-mixed", "delta": '{"cmd":"ls"}', "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 120},
        ):
            await sockets[1].incoming.put(frame)
        await flush_socket(sockets[1])
        assert reader2.turn_active is True
        assert reader2.activity_live is True
        assert occ_a not in reader2._settled_tools

        await sockets[1].incoming.put(None)
        with pytest.raises(RuntimeError, match="observe websocket ended"):
            await ws2

        emitted2.clear()
        socket_created.clear()
        ws3 = asyncio.create_task(reader2._run_ws_once())
        await socket_created.wait()
        await sockets[2].connected.wait()
        await sockets[2].incoming.put({"t": "session.bound", "agentId": "a_mixed", "sessionId": "s_mixed"})
        await sockets[2].incoming.put({
            "t": "queue.snapshot",
            "target": "mixedloss",
            "sessionId": "s_mixed",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_mixed",
                "state": "unavailable",
                "owner": "boot-A",
                "revision": 6,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[2])
        assert reader2.queue_live is False
        assert reader2.activity_live is False
        assert reader2.turn_active is True
        with reader2._lock:
            assert reader2._has_accepted_native_observation_locked() is True

        emitted2.clear()
        await sockets[2].incoming.put({"type": "RUN_FINISHED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 130})
        await sockets[2].incoming.put({
            "type": "CUSTOM",
            "name": "nexus.activity",
            "value": {"active": False},
        })
        await flush_socket(sockets[2])
        assert occ_a in reader2._settled_tools
        assert reader2.turn_active is True
        assert reader2.activity_live is False
        assert not any(m.get("op") == "turn_active" for m in emitted2)

        # Mixed-clock fresh stamped recovery rev 7 verifiedIdle restores activity_live=True and settles turn_active=False.
        await sockets[2].incoming.put({
            "t": "queue.snapshot",
            "target": "mixedloss",
            "sessionId": "s_mixed",
            "turnActive": False,
            "steerCapability": "interrupt_and_send",
            "seq": 9,
            "revision": 9,
            "observation": {
                "sessionId": "s_mixed",
                "state": "verifiedIdle",
                "owner": "boot-A",
                "revision": 7,
                "steerCapability": "interrupt_and_send",
            },
            "commands": [],
        })
        await flush_socket(sockets[2])
        assert reader2.turn_active is False
        assert reader2.activity_live is True

        reader2._stop.set()
        await sockets[2].incoming.put(None)
        await ws3

    try:
        asyncio.run(asyncio.wait_for(scenario(), timeout=5))
    finally:
        registry.stop_all()

def test_preserves_queue_snapshot_wire_frames_and_dedupes_exact_turn_active_replays() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_organizer"

    # Valid socket queue_snapshot frames must continue reaching the wire
    # (even when identical) so the reducer can advance activityRevision.
    frame = _queue_snapshot_frame(1)
    _feed(reader, frame)
    _feed(reader, frame)
    _feed(reader, frame)
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert len(snapshots) == 3

    # Updated queue.snapshot also emits normally.
    _feed(reader, _queue_snapshot_frame(2))
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert len(snapshots) == 4
    assert snapshots[-1]["queueSequence"] == 2

    # Distinct RUN_STARTED / RUN_FINISHED IDs must NOT collapse by value so the
    # reducer can retire in-flight activity reads; only exact replays dedupe.
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "201"})
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "202"})
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "202"})  # exact replay -> deduped
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "203"})
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "204"})
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "204"})  # exact replay -> deduped
    # Legacy unbracketed RUN_ERROR (lacking replay identity) also reaches reducer.
    _feed(reader, {"type": "RUN_ERROR", "message": "legacy error 1"})
    _feed(reader, {"type": "RUN_ERROR", "message": "legacy error 2"})
    turn_events = [m["turnActive"] for m in mutations if m.get("op") == "turn_active"]
    assert turn_events == [True, True, False, False, False, False]


def test_ownerless_steer_refusal_does_not_suppress_terminal_turn_active() -> None:
    for terminal_type in ("RUN_FINISHED", "RUN_ERROR"):
        mutations: list[dict] = []
        reader = _reader(mutations)
        reader.expected_session_id = "s_organizer"
        reader._pending_inputs = {
            "steer-1": {"t": "steer", "clientMessageId": "steer-1"},
        }

        _feed(reader, {"type": "RUN_STARTED", "streamEventId": "101"})
        _feed(
            reader,
            {
                "t": "steer.err",
                "clientMessageId": "steer-1",
                "status": 409,
                "error": "no active turn to steer",
            },
        )
        _feed(reader, {"type": terminal_type, "streamEventId": "102"})
        _feed(reader, {"type": terminal_type, "streamEventId": "102"})  # exact replay -> deduped
        _feed(reader, {"type": terminal_type, "streamEventId": "103"})

        turn_events = [
            {k: m[k] for k in ("turnActive", "turnEndObserved") if k in m}
            for m in mutations
            if m.get("op") == "turn_active"
        ]
        assert turn_events == [
            {"turnActive": True},
            {"turnActive": False, "turnEndObserved": False},
            {"turnActive": False},
            {"turnActive": False},
        ]
        assert reader.turn_active is False


def test_queue_snapshot_and_live_native_queue_state_and_send_now_frames() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_agy"
    reader.live = True

    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "agy",
            "sessionId": "s_agy",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 3,
            "revision": 3,
            "commands": [],
            "observation": {
                "sessionId": "s_agy",
                "state": "nativeOpen",
                "owner": "owner-1",
                "revision": 1,
                "steerCapability": "none",
            },
            "nativeQueue": {
                "sessionId": "s_agy",
                "owner": "owner-1",
                "revision": 1,
                "trayObservable": True,
                "trayCount": 3,
                "trayMessageCount": 3,
                "trayCapacity": 16,
                "autoSendNowThreshold": 10,
                "sendNowAvailable": True,
                "sending": False,
                "tray": [
                    {"index": 0, "preview": "first", "truncated": False, "sendNow": False, "origin": "operator", "messageCount": 1, "commandId": "cmd_1", "clientMessageId": "cm_1"},
                    {"index": 1, "preview": "bus msg", "truncated": False, "sendNow": False, "origin": "bus", "messageCount": 1, "messageIds": ["m_2"]},
                    {"index": 2, "preview": "third", "truncated": False, "sendNow": True, "origin": "terminal", "messageCount": 1},
                ],
                "overflowCount": 1,
                "overflow": [
                    {"index": 0, "origin": "bus", "id": "m_17", "from": "coordinator", "preview": "overflow item", "createdAt": 1700},
                ],
            },
        },
    )

    snaps = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert len(snaps) == 1
    assert snaps[0]["nativeQueue"]["trayCount"] == 3
    assert snaps[0]["nativeQueue"]["overflowCount"] == 1
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 3

    # Stale owner queue.state and regressed revision must be ignored.
    _feed(
        reader,
        {
            "t": "queue.state",
            "sessionId": "s_agy",
            "owner": "owner-stale",
            "revision": 99,
            "trayObservable": True,
            "trayCount": 0,
            "trayMessageCount": 0,
            "trayCapacity": 16,
            "autoSendNowThreshold": 10,
            "sendNowAvailable": False,
            "sending": False,
            "tray": [],
            "overflowCount": 0,
            "overflow": [],
        },
    )
    _feed(
        reader,
        {
            "t": "queue.state",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "revision": 0,
            "trayObservable": True,
            "trayCount": 0,
            "trayMessageCount": 0,
            "trayCapacity": 16,
            "autoSendNowThreshold": 10,
            "sendNowAvailable": False,
            "sending": False,
            "tray": [],
            "overflowCount": 0,
            "overflow": [],
        },
    )
    assert [m for m in mutations if m.get("op") == "native_queue_state"] == []

    # Live queue.send_now + advancing queue.state propagate cleanly.
    _feed(
        reader,
        {
            "t": "queue.send_now",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "event": {
                "seq": 1,
                "trigger": "manual",
                "trayCount": 3,
                "messageCount": 3,
                "triggeredAt": 1800,
            },
        },
    )
    _feed(
        reader,
        {
            "t": "queue.state",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "revision": 2,
            "trayObservable": True,
            "trayCount": 0,
            "trayMessageCount": 0,
            "trayCapacity": 16,
            "autoSendNowThreshold": 10,
            "sendNowAvailable": False,
            "sending": False,
            "tray": [],
            "overflowCount": 0,
            "overflow": [],
            "lastSendNow": {
                "seq": 1,
                "trigger": "manual",
                "trayCount": 3,
                "messageCount": 3,
                "triggeredAt": 1800,
            },
        },
    )
    send_now_muts = [m for m in mutations if m.get("op") == "native_queue_send_now"]
    assert len(send_now_muts) == 1
    assert send_now_muts[0]["sendNowEvent"]["trigger"] == "manual"
    state_muts = [m for m in mutations if m.get("op") == "native_queue_state"]
    assert len(state_muts) == 1
    assert state_muts[0]["nativeQueue"]["trayCount"] == 0
    assert reader.queue_snapshot()["nativeQueue"]["revision"] == 2

    # Duplicate queue.send_now for already-observed seq must not re-flip sending=True.
    _feed(
        reader,
        {
            "t": "queue.send_now",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "event": {
                "seq": 1,
                "trigger": "manual",
                "trayCount": 3,
                "messageCount": 3,
                "triggeredAt": 1800,
            },
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is False
    assert len([m for m in mutations if m.get("op") == "native_queue_send_now"]) == 1

    # Respawn / owner change (owner-1 -> owner-2) with no nativeQueue clears stale owner-1 tray.
    _feed(
        reader,
        {
            "t": "queue.state",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "revision": 3,
            "trayObservable": True,
            "trayCount": 1,
            "trayMessageCount": 1,
            "trayCapacity": 16,
            "autoSendNowThreshold": 10,
            "sendNowAvailable": True,
            "sending": False,
            "tray": [{"index": 0, "preview": "before respawn", "truncated": False, "sendNow": True, "origin": "terminal", "messageCount": 1}],
            "overflowCount": 0,
            "overflow": [],
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 1
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "agy",
            "sessionId": "s_agy",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 4,
            "revision": 4,
            "commands": [],
            "observation": {
                "sessionId": "s_agy",
                "state": "nativeOpen",
                "owner": "owner-2",
                "revision": 1,
                "steerCapability": "none",
            },
        },
    )
    assert "nativeQueue" not in reader.queue_snapshot()


def test_held_stale_snapshot_preserves_newer_live_queue_state_across_observer_and_sdk() -> None:
    """Finding 2: live revision 5 arriving during an in-flight snapshot read returning rev 4
    with valid durable membership must stay at rev 5 in BOTH ObserveReader and SDK SessionStream."""
    from lens_nexus.transport.websocket import SessionStream, SessionTarget

    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_agy"
    reader.live = True

    sdk = SessionStream(
        SessionTarget(
            gateway="http://localhost:4100",
            name="agy",
            agent_id="a_agy",
            session_id="s_agy",
        ),
        connect=False,
    )

    def nq(rev: int, count: int, preview: str) -> dict:
        return {
            "sessionId": "s_agy",
            "owner": "owner-1",
            "revision": rev,
            "trayObservable": True,
            "trayCount": count,
            "trayMessageCount": count,
            "trayCapacity": 16,
            "autoSendNowThreshold": 10,
            "sendNowAvailable": count > 0,
            "sending": False,
            "tray": [
                {
                    "index": 0,
                    "preview": preview,
                    "truncated": False,
                    "sendNow": True,
                    "origin": "terminal",
                    "messageCount": 1,
                }
            ]
            if count > 0
            else [],
            "overflowCount": 0,
            "overflow": [],
        }

    initial_snap = {
        "t": "queue.snapshot",
        "target": "agy",
        "sessionId": "s_agy",
        "turnActive": True,
        "steerCapability": "none",
        "seq": 3,
        "revision": 3,
        "commands": [],
        "observation": {
            "sessionId": "s_agy",
            "state": "nativeOpen",
            "owner": "owner-1",
            "revision": 1,
            "steerCapability": "none",
        },
        "nativeQueue": nq(3, 1, "rev3"),
    }
    _feed(reader, initial_snap)
    sdk.feed_frame(initial_snap)

    # Live queue.state revision 5 arrives while snapshot read (returning rev 4) is in flight.
    newer_live_queue_state = {"t": "queue.state", **nq(5, 1, "rev5-live")}
    _feed(reader, newer_live_queue_state)
    sdk.feed_frame(newer_live_queue_state)
    assert reader.queue_snapshot()["nativeQueue"]["revision"] == 5
    assert sdk._queue_snapshot["nativeQueue"]["revision"] == 5

    # Held snapshot returns valid newer durable membership (seq 10) + stale nativeQueue rev 4.
    held_stale_snapshot = {
        "t": "queue.snapshot",
        "target": "agy",
        "sessionId": "s_agy",
        "turnActive": True,
        "steerCapability": "none",
        "seq": 10,
        "revision": 4,
        "commands": [
            {
                "commandId": "cmd_durable",
                "clientMessageId": "cm_durable",
                "sessionId": "s_agy",
                "text": "durable follow-up",
                "state": "queued",
                "mode": "queue",
                "createdAt": 1900,
                "revision": 1,
                "seq": 10,
                "correlationOwned": True,
            }
        ],
        "observation": {
            "sessionId": "s_agy",
            "state": "nativeOpen",
            "owner": "owner-1",
            "revision": 1,
            "steerCapability": "none",
        },
        "nativeQueue": nq(4, 1, "rev4-stale"),
    }
    _feed(reader, held_stale_snapshot)
    sdk.feed_frame(held_stale_snapshot)

    # Observer tail, emitted Lens mutation, and SDK cache ALL stay at rev 5 while applying cmd_durable.
    tail_snap = reader.queue_snapshot()
    assert tail_snap["seq"] == 10
    assert [c["commandId"] for c in tail_snap["commands"]] == ["cmd_durable"]
    assert tail_snap["nativeQueue"]["revision"] == 5
    assert tail_snap["nativeQueue"]["tray"][0]["preview"] == "rev5-live"

    lens_snaps = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert lens_snaps[-1]["queueSequence"] == 10
    assert [c["commandId"] for c in lens_snaps[-1]["commands"]] == ["cmd_durable"]
    assert lens_snaps[-1]["nativeQueue"]["revision"] == 5

    assert sdk._queue_snapshot["seq"] == 10
    assert [c["commandId"] for c in sdk._queue_snapshot["commands"]] == ["cmd_durable"]
    assert sdk._queue_snapshot["nativeQueue"]["revision"] == 5
    assert sdk._queue_snapshot["nativeQueue"]["tray"][0]["preview"] == "rev5-live"


def test_binding_loss_revokes_tray_on_mounted_and_reconnect_but_not_delayed_omission() -> None:
    """Finding 2 extra control (Gateway 34bab7c7): delayed/partial omission alone must NOT
    drain nativeQueue, while positive binding-loss/unsupported-state witnesses revoke it on
    both mounted (runtime_watch stopped / unavailable obs) and reconnect (ownerless unavailable) paths."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    from lens_nexus.config import NexusAuth
    from lens_nexus.transport.websocket import SessionStream, SessionTarget
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.runtime_watches import RuntimeWatchArgs

    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._base_url = "http://localhost:4100"
    reader.expected_agent_id = "a_agy"
    reader.expected_session_id = "s_agy"
    reader.live = True
    _feed(reader, {"t": "session.bound", "agentId": "a_agy", "sessionId": "s_agy"})
    reader._queue_snapshot_fresh_on_socket = True

    sdk = SessionStream(
        SessionTarget(
            gateway="http://localhost:4100",
            name="agy",
            agent_id="a_agy",
            session_id="s_agy",
        ),
        connect=False,
    )

    live_nq = {
        "sessionId": "s_agy",
        "owner": "owner-1",
        "revision": 5,
        "trayObservable": True,
        "trayCount": 2,
        "trayMessageCount": 2,
        "trayCapacity": 16,
        "autoSendNowThreshold": 10,
        "sendNowAvailable": True,
        "sending": False,
        "tray": [
            {"index": 0, "preview": "one", "truncated": False, "sendNow": False, "origin": "terminal", "messageCount": 1},
            {"index": 1, "preview": "two", "truncated": False, "sendNow": True, "origin": "terminal", "messageCount": 1},
        ],
        "overflowCount": 0,
        "overflow": [],
    }
    hydrated = {
        "t": "queue.snapshot",
        "target": "agy",
        "sessionId": "s_agy",
        "turnActive": True,
        "steerCapability": "none",
        "seq": 5,
        "revision": 5,
        "commands": [],
        "observation": {
            "sessionId": "s_agy",
            "state": "nativeOpen",
            "owner": "owner-1",
            "revision": 1,
            "steerCapability": "none",
        },
        "nativeQueue": live_nq,
    }
    _feed(reader, hydrated)
    sdk.feed_frame(hydrated)
    assert reader.queue_snapshot()["nativeQueue"]["sendNowAvailable"] is True
    assert sdk._queue_snapshot["nativeQueue"]["sendNowAvailable"] is True

    # Negative control: delayed/partial omission while binding is live retains nativeQueue.
    omitted_while_live = {
        "t": "queue.snapshot",
        "target": "agy",
        "sessionId": "s_agy",
        "turnActive": True,
        "steerCapability": "none",
        "seq": 6,
        "revision": 5,
        "commands": [],
        "observation": {
            "sessionId": "s_agy",
            "state": "nativeOpen",
            "owner": "owner-1",
            "revision": 1,
            "steerCapability": "none",
        },
    }
    _feed(reader, omitted_while_live)
    sdk.feed_frame(omitted_while_live)
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 2
    assert reader.queue_snapshot()["nativeQueue"]["sendNowAvailable"] is True
    assert sdk._queue_snapshot["nativeQueue"]["trayCount"] == 2

    # Mounted path (Gateway 34bab7c7 retains observationFence, daemon stops headed binding):
    # positive runtime.snapshot stopped witness via backend.runtime_watch revokes reader nativeQueue.
    backend = NexusBackend.__new__(NexusBackend)
    backend._host = SimpleNamespace(require_capability=Mock())
    backend._runtime_watches = SimpleNamespace(start=Mock(), stop=Mock(), invalidate_all=Mock())
    backend._observers = SimpleNamespace(
        lookup=lambda gw, aid, sid, node=None: reader if (aid == "a_agy" and sid == "s_agy") else None
    )
    auth = NexusAuth(bearer="tok", gateway="http://localhost:4100")
    backend._nexus = AsyncMock(return_value=SimpleNamespace(configured_gateway=auth.gateway, auth=auth))
    app = SimpleNamespace(emit=Mock())
    asyncio.run(
        backend.runtime_watch(
            RuntimeWatchArgs(watchId="w1", agentId="a_agy", gatewayUrl=auth.gateway),
            app,
        )
    )
    emit_cb = backend._runtime_watches.start.call_args.args[4]
    emit_cb(
        {
            "kind": "frame",
            "frame": {
                "t": "runtime.snapshot",
                "agentId": "a_agy",
                "runtimes": [
                    {
                        "agentId": "a_agy",
                        "runtimeId": "s_agy",
                        "active": False,
                        "stoppedAt": 5000,
                        "presence": "offline",
                    }
                ],
            },
        }
    )
    assert "nativeQueue" not in reader.queue_snapshot()
    assert any(
        m.get("op") == "native_queue_revoked" and m.get("runtimeSessionId") == "s_agy"
        for m in mutations
    )

    # Re-hydrate, then test mounted unavailable observation witness without nativeQueue.
    _feed(reader, {**hydrated, "seq": 7})
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 2
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "agy",
            "sessionId": "s_agy",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 8,
            "revision": 6,
            "commands": [],
            "observation": {
                "sessionId": "s_agy",
                "state": "unavailable",
                "owner": "owner-1",
                "revision": 2,
                "steerCapability": "none",
            },
        },
    )
    assert "nativeQueue" not in reader.queue_snapshot()
    assert any(
        m.get("op") == "queue_snapshot" and m.get("nativeQueueRevoked") is True
        for m in mutations
    )

    # Reconnect path (Gateway 34bab7c7): headed binding stopped/reaped while disconnected.
    # Reader still caches pre-disconnect owner-1 observation + nativeQueue, then reconnects
    # (fresh socket: _queue_snapshot_fresh_on_socket=False, _accepted_native_observation_owner=None)
    # and Gateway hydrates with ownerless observation.state="unavailable" and omitted nativeQueue.
    _feed(reader, {**hydrated, "seq": 9, "observation": {**hydrated["observation"], "revision": 3}})
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 2
    mutations.clear()
    reader._queue_snapshot_fresh_on_socket = False
    reader._accepted_native_observation_owner = None

    # Negative reconnect control: fresh reconnect omitting nativeQueue while observation is still
    # nativeOpen does NOT revoke nativeQueue.
    _feed(reader, {**omitted_while_live, "seq": 9, "observation": {**omitted_while_live["observation"], "revision": 3}})
    assert reader.queue_snapshot()["nativeQueue"]["trayCount"] == 2

    # Now fresh reconnect arrives with ownerless unavailable observation + omitted nativeQueue.
    reader._queue_snapshot_fresh_on_socket = False
    reader._accepted_native_observation_owner = None
    ownerless_unavailable = {
        "t": "queue.snapshot",
        "target": "agy",
        "sessionId": "s_agy",
        "turnActive": False,
        "steerCapability": "none",
        "seq": 10,
        "revision": 6,
        "commands": [],
        "observation": {
            "sessionId": "s_agy",
            "state": "unavailable",
            "steerCapability": "none",
        },
    }
    _feed(reader, ownerless_unavailable)
    sdk.feed_frame(ownerless_unavailable)
    assert "nativeQueue" not in reader.queue_snapshot()
    assert "nativeQueue" not in sdk._queue_snapshot
    assert any(
        m.get("op") == "native_queue_revoked" and m.get("runtimeSessionId") == "s_agy"
        for m in mutations
    )


def test_actual_gateway_send_now_ordering_arms_sending_and_never_rearms_after_drain() -> None:
    """Finding 5: Gateway ws.mjs:1298-1300 & 1594-1598 sends queue.state/queue.snapshot
    carrying lastSendNow BEFORE companion queue.send_now. ObserveReader must accept the
    companion event even when TUI sending readback is still False, and must NEVER re-arm
    sending on a historical/duplicate trigger after drain."""
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_agy"
    reader.live = True

    send_now_ev = {
        "seq": 1,
        "trigger": "manual",
        "trayCount": 3,
        "messageCount": 3,
        "triggeredAt": 2000,
    }
    state_with_last_send_now = {
        "t": "queue.state",
        "sessionId": "s_agy",
        "owner": "owner-1",
        "revision": 2,
        "trayObservable": True,
        "trayCount": 3,
        "trayMessageCount": 3,
        "trayCapacity": 16,
        "autoSendNowThreshold": 10,
        "sendNowAvailable": False,
        "sending": False,  # TUI readback has not flipped to Sending yet!
        "tray": [
            {"index": 0, "preview": "a", "truncated": False, "sendNow": False, "origin": "operator", "messageCount": 1},
            {"index": 1, "preview": "b", "truncated": False, "sendNow": False, "origin": "bus", "messageCount": 1},
            {"index": 2, "preview": "c", "truncated": False, "sendNow": True, "origin": "terminal", "messageCount": 1},
        ],
        "overflowCount": 0,
        "overflow": [],
        "lastSendNow": send_now_ev,
    }
    # 1. Gateway sends queue.state carrying lastSendNow(seq=1) BEFORE queue.send_now(seq=1).
    _feed(reader, state_with_last_send_now)
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is False

    # 2. Companion queue.send_now(seq=1) arrives immediately after -> MUST arm sending=True!
    _feed(
        reader,
        {
            "t": "queue.send_now",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "event": send_now_ev,
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is True
    assert reader.queue_snapshot()["nativeQueue"]["sendNowAvailable"] is False
    assert len([m for m in mutations if m.get("op") == "native_queue_send_now"]) == 1

    # 3. Same-revision refresh snapshot (still sending=False while TUI repaints) keeps sending=True.
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "agy",
            "sessionId": "s_agy",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 4,
            "revision": 4,
            "commands": [],
            "observation": {
                "sessionId": "s_agy",
                "state": "nativeOpen",
                "owner": "owner-1",
                "revision": 1,
                "steerCapability": "none",
            },
            "nativeQueue": {k: v for k, v in state_with_last_send_now.items() if k != "t"},
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is True

    # 4. Tray drains at revision 3 -> sending clears to False.
    _feed(
        reader,
        {
            **state_with_last_send_now,
            "revision": 3,
            "trayCount": 0,
            "trayMessageCount": 0,
            "sending": False,
            "tray": [],
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is False

    # 5. Duplicate/historical queue.send_now(seq=1) after drain NEVER re-arms sending=True.
    _feed(
        reader,
        {
            "t": "queue.send_now",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "event": send_now_ev,
        },
    )
    assert reader.queue_snapshot()["nativeQueue"]["sending"] is False
    assert len([m for m in mutations if m.get("op") == "native_queue_send_now"]) == 1

    # 6. Separate fresh reader receiving a drained snapshot carrying historical lastSendNow(seq=1)
    # followed by historical queue.send_now(seq=1) must NEVER arm sending=True either.
    fresh_mutations: list[dict] = []
    fresh_reader = _reader(fresh_mutations)
    fresh_reader.expected_session_id = "s_agy"
    fresh_reader.live = True
    _feed(
        fresh_reader,
        {
            "t": "queue.snapshot",
            "target": "agy",
            "sessionId": "s_agy",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 5,
            "revision": 5,
            "commands": [],
            "observation": {
                "sessionId": "s_agy",
                "state": "nativeOpen",
                "owner": "owner-1",
                "revision": 1,
                "steerCapability": "none",
            },
            "nativeQueue": {
                "sessionId": "s_agy",
                "owner": "owner-1",
                "revision": 3,
                "trayObservable": True,
                "trayCount": 0,
                "trayMessageCount": 0,
                "trayCapacity": 16,
                "autoSendNowThreshold": 10,
                "sendNowAvailable": False,
                "sending": False,
                "tray": [],
                "overflowCount": 0,
                "overflow": [],
                "lastSendNow": send_now_ev,
            },
        },
    )
    _feed(
        fresh_reader,
        {
            "t": "queue.send_now",
            "sessionId": "s_agy",
            "owner": "owner-1",
            "event": send_now_ev,
        },
    )
    assert fresh_reader.queue_snapshot()["nativeQueue"]["sending"] is False
    assert [m for m in fresh_mutations if m.get("op") == "native_queue_send_now"] == []


def test_command_attempt_callback_fires_before_send_and_external_state_survives_release_buffers(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    external_attempted: list[str] = []

    reader.register_command_attempt_callback("cid-pre-cancel", external_attempted.append)
    reader.send_command("compact", client_command_id="cid-pre-cancel")
    assert reader.cancel_pending_command("cid-pre-cancel") is False
    assert "cid-pre-cancel" not in reader._command_attempt_callbacks
    assert external_attempted == []

    sent_before_cb: list[bool] = []

    class _RecordingWs:
        async def send_json(self, payload):
            if payload.get("clientCommandId") == "cid-live-attempt":
                sent_before_cb.append("cid-live-attempt" in external_attempted)

    reader.register_command_attempt_callback("cid-live-attempt", external_attempted.append)
    reader.send_command("compact", client_command_id="cid-live-attempt")
    reader._input_queue.put(None)
    asyncio.run(reader._send_inputs(_RecordingWs()))

    assert sent_before_cb == [True]
    assert external_attempted == ["cid-live-attempt"]
    assert reader.command_write_attempted("cid-live-attempt") is True

    # Eviction / release_buffers clears reader-internal buffers, never external state.
    reader.release_buffers()
    assert reader._buffers_released is True
    assert reader.command_write_attempted("cid-live-attempt") is False
    assert external_attempted == ["cid-live-attempt"]

    # Registering after write-attempt already occurred fires immediately when buffers remain.
    reader2 = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader2.send_command("compact", client_command_id="cid-already")
    reader2._input_queue.put(None)
    asyncio.run(reader2._send_inputs(_RecordingWs()))
    late_attempted: list[str] = []
    reader2.register_command_attempt_callback("cid-already", late_attempted.append)
    assert late_attempted == ["cid-already"]


def test_evicted_degraded_reader_recreation_restores_queue_authority_on_fresh_snapshot(
    monkeypatch,
) -> None:
    """reopened: if a lane emits queue_authority(available=False) and its
    parked ObserveReader is later evicted, recreating a fresh ObserveReader on
    the same lane must emit queue_authority(available=True) once the replacement
    reader hydrates with a healthy queue.snapshot."""
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    registry = ObserveRegistry(max_readers=1)
    mutations: list[dict] = []
    registry.set_on_mutation(mutations.append)

    base_url = "http://127.0.0.1:4100"
    reader1 = registry.ensure(
        base_url,
        {"Authorization": "Bearer tok-1"},
        "Designer",
        expected_session_id="s_designer",
        expected_agent_id="a_designer",
        acquire_active=True,
        mount_epoch=1,
    )
    snap1 = {**_queue_snapshot_frame(1), "target": "Designer", "sessionId": "s_designer"}
    _feed(reader1, snap1)
    _feed(
        reader1,
        {
            "t": "queue.err",
            "error": "invalid bearer token",
            "phase": "events",
            "fatal": False,
        },
    )
    target_auth_updates = [
        m for m in mutations if m.get("op") == "queue_authority" and m.get("session") == "Designer"
    ]
    assert [m["available"] for m in target_auth_updates] == [False]

    # Park Author and open another chat so ObserveRegistry evicts reader1.
    assert registry.park(
        "Designer",
        expected_session_id="s_designer",
        expected_agent_id="a_designer",
        base_url=base_url,
    )
    registry.ensure(
        base_url,
        {"Authorization": "Bearer tok-2"},
        "Courier",
        expected_session_id="s_courier",
        expected_agent_id="a_courier",
        acquire_active=True,
        mount_epoch=1,
    )
    assert reader1._stop.is_set()

    # Reopen Author on a healthy Gateway: fresh ObserveReader receives only queue.snapshot.
    reader2 = registry.ensure(
        base_url,
        {"Authorization": "Bearer tok-2"},
        "Designer",
        expected_session_id="s_designer",
        expected_agent_id="a_designer",
        acquire_active=True,
        mount_epoch=2,
    )
    assert reader2 is not reader1
    snap2 = {**_queue_snapshot_frame(2), "target": "Designer", "sessionId": "s_designer"}
    _feed(reader2, snap2)

    target_auth_updates = [
        m for m in mutations if m.get("op") == "queue_authority" and m.get("session") == "Designer"
    ]
    assert [m["available"] for m in target_auth_updates] == [False, True]

    # Negative control: if a replacement reader fails pre-hydration, it must still raise
    # and must NOT emit available=True.
    _feed(
        reader2,
        {
            "t": "queue.err",
            "error": "upstream unavailable",
            "phase": "events",
            "fatal": False,
        },
    )
    assert registry.park(
        "Designer",
        expected_session_id="s_designer",
        expected_agent_id="a_designer",
        base_url=base_url,
    )
    registry.ensure(
        base_url,
        {"Authorization": "Bearer tok-2"},
        "coordinator",
        expected_session_id="s_coordinator",
        expected_agent_id="a_coordinator",
        acquire_active=True,
        mount_epoch=1,
    )
    reader3 = registry.ensure(
        base_url,
        {"Authorization": "Bearer tok-2"},
        "Designer",
        expected_session_id="s_designer",
        expected_agent_id="a_designer",
        acquire_active=True,
        mount_epoch=3,
    )
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        _feed(reader3, {"t": "queue.err", "error": "invalid bearer token", "phase": "events", "fatal": True})
    target_auth_updates_after = [
        m for m in mutations if m.get("op") == "queue_authority" and m.get("session") == "Designer"
    ]
    assert [m["available"] for m in target_auth_updates_after] == [False, True, False]


def test_replaced_leased_reader_cannot_degrade_healthy_queue(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    registry = ObserveRegistry(max_readers=2)
    mutations: list[dict] = []
    registry.set_on_mutation(mutations.append)
    lane = {
        "expected_session_id": "s_designer",
        "expected_agent_id": "a_designer",
        "acquire_active": True,
    }
    gateway = "http://127.0.0.1:4199"
    original = registry.ensure(gateway, {}, "Designer", mount_epoch=1, **lane)
    _feed(original, {**_queue_snapshot_frame(1), "target": "Designer", "sessionId": "s_designer"})

    with original.lease():
        assert registry.stop_reader(original)
        replacement = registry.ensure(gateway, {}, "Designer", mount_epoch=2, **lane)
        assert replacement is not original
        _feed(replacement, {**_queue_snapshot_frame(2), "target": "Designer", "sessionId": "s_designer"})
        _feed(original, {"t": "queue.err", "phase": "events",
                         "error": "upstream unavailable", "fatal": False})
        _feed(replacement, {**_queue_snapshot_frame(3), "target": "Designer", "sessionId": "s_designer"})

    availability = [m["available"] for m in mutations if m.get("op") == "queue_authority"]
    assert availability == []


def test_observe_reader_fatal_auth_drop_invokes_auth_refresh_before_reconnect(
    monkeypatch,
) -> None:
    """When an active ObserveReader drops due to fatal auth rejection (queue.err
    fatal:true invalid bearer token or WS 401 handshake), it must invoke its
    on_auth_error callback with the rejected bearer so the next reconnect uses
    the rotated bearer even when no unrelated HTTP call ran."""
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.01)
    monkeypatch.setattr(observe, "_RECORDING_RETRY_S", 0.01)

    seen_auth_headers: list[str | None] = []
    refreshed_tokens: list[str | None] = []
    sockets = [
        _ScriptedSocket(
            [
                _queue_snapshot_frame(1),
                {
                    "t": "queue.err",
                    "error": "invalid bearer token",
                    "phase": "events",
                    "fatal": True,
                },
            ]
        ),
        _ScriptedSocket([_queue_snapshot_frame(2), {"t": "pong"}]),
    ]

    reader_holder: list[ObserveReader] = []

    def on_serve2(frames_remaining: int) -> None:
        if frames_remaining == 1 and reader_holder:
            reader_holder[0]._stop.set()

    sockets[1].on_serve = on_serve2

    class _MultiConnect:
        def __init__(self, socket):
            self._socket = socket

        async def __aenter__(self):
            return self._socket

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _MultiSession:
        def __init__(self, headers=None, **_kwargs):
            seen_auth_headers.append((headers or {}).get("Authorization"))

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            return _MultiConnect(sockets.pop(0))

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _MultiSession)

    def on_auth_error(rejected_bearer: str | None) -> None:
        refreshed_tokens.append(rejected_bearer)
        if reader_holder:
            reader_holder[0].update_headers({"Authorization": "Bearer tok-2"})

    reader = ObserveReader(
        "http://localhost:19999",
        {"Authorization": "Bearer tok-1"},
        "organizer",
        on_auth_error=on_auth_error,
    )
    reader_holder.append(reader)

    asyncio.run(asyncio.wait_for(reader._run_live_connections(), timeout=2))

    assert refreshed_tokens == ["tok-1"]
    assert seen_auth_headers == ["Bearer tok-1", "Bearer tok-2"]


def test_observe_reader_ws_401_invokes_auth_refresh_and_403_does_not(
    monkeypatch,
) -> None:
    """WS 401 handshake invokes on_auth_error with the connect-time bearer so
    reconnect rotates; WS 403 handshake is a permission refusal and must NOT
    invoke on_auth_error."""
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.01)
    monkeypatch.setattr(observe, "_RECORDING_RETRY_S", 0.01)

    seen_auth_headers: list[str | None] = []
    refreshed_tokens: list[str | None] = []
    reader_holder: list[ObserveReader] = []

    req_info = observe.aiohttp.RequestInfo(
        url=observe.aiohttp.client.URL("http://localhost:19999/api/agui/ws"),
        method="GET",
        headers={},
        real_url=observe.aiohttp.client.URL("http://localhost:19999/api/agui/ws"),
    )
    outcomes: list[object] = [
        observe.aiohttp.WSServerHandshakeError(req_info, (), status=403, message="Forbidden"),
        observe.aiohttp.WSServerHandshakeError(req_info, (), status=401, message="Unauthorized"),
        _ScriptedSocket([_queue_snapshot_frame(1), {"t": "pong"}]),
    ]

    def on_serve_final(frames_remaining: int) -> None:
        if frames_remaining == 1 and reader_holder:
            reader_holder[0]._stop.set()

    outcomes[2].on_serve = on_serve_final

    class _Connect:
        def __init__(self, outcome):
            self._outcome = outcome

        async def __aenter__(self):
            if isinstance(self._outcome, Exception):
                raise self._outcome
            return self._outcome

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class _Session:
        def __init__(self, headers=None, **_kwargs):
            seen_auth_headers.append((headers or {}).get("Authorization"))

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            return _Connect(outcomes.pop(0))

    monkeypatch.setattr(observe.aiohttp, "ClientSession", _Session)

    def on_auth_error(rejected_bearer: str | None) -> None:
        refreshed_tokens.append(rejected_bearer)
        if reader_holder:
            reader_holder[0].update_headers({"Authorization": "Bearer tok-2"})

    reader = ObserveReader(
        "http://localhost:19999",
        {"Authorization": "Bearer tok-1"},
        "organizer",
        on_auth_error=on_auth_error,
    )
    reader_holder.append(reader)

    asyncio.run(asyncio.wait_for(reader._run_live_connections(), timeout=2))

    # 403 did not trigger refresh; 401 did, and the 3rd attempt connected with tok-2.
    assert refreshed_tokens == ["tok-1"]
    assert seen_auth_headers == ["Bearer tok-1", "Bearer tok-1", "Bearer tok-2"]


def _owned_turn_reader(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    emitted = []
    reader = ObserveReader("http://localhost:19999", {}, "organizer", expected_agent_id="a_organizer",
                           expected_session_id="s_organizer", on_mutation=emitted.append)
    reader.live = True
    reader._live_source_bound = observe._occurrence_source_tuple(
        reader._base_url, reader.expected_agent_id, reader.expected_session_id, None)

    def feed(*steps):
        for rev, step in enumerate(steps, 1):
            kind, _, name = step.partition(":")
            if kind in ("start", "finish"):
                _feed(reader, {"type": "RUN_STARTED" if kind == "start" else "RUN_FINISHED", "runId": name, "streamEventId": str(rev)})
            else:
                _feed(reader, {**_queue_snapshot_frame(rev), "turnActive": kind == "nativeOpen", "observation": {
                    "sessionId": "s_organizer", "state": kind, "owner": name or "A", "revision": rev, "steerCapability": "native_steer"}})
        return reader.turn_active, [event for event in emitted if event.get("turnOver")]

    return feed


@pytest.mark.parametrize("steps,running", [
    (["nativeOpen", "start:one", "unknown", "finish:one"], False),
    (["nativeOpen", "start:one", "finish:one", "unknown"], False),
    (["nativeOpen", "start:one", "finish:one", "unknown:B"], False),        # the program came back
    (["nativeOpen", "start:one", "finish:one"], True),                      # its owner still vouches for it
    (["nativeOpen", "start:one", "unknown"], True),                         # "unknown" alone ends nothing
    (["nativeOpen", "unknown", "finish:one"], True),                        # a finish without its start
    (["nativeOpen", "start:one", "unknown", "finish:zero"], True),          # another run's finish
    (["nativeOpen", "start:one", "nativeOpen", "unknown", "finish:one"], True),               # an older turn's finish
    (["nativeOpen", "start:one", "finish:one", "nativeOpen", "unknown"], True),
    (["nativeOpen", "start:one", "nativeOpen", "start:two", "unknown", "finish:one"], True),
    (["nativeOpen", "start:one", "nativeOpen", "start:two", "unknown", "finish:one", "finish:two"], False),
])
def test_a_turn_its_owner_lost_ends_with_its_own_run_only(monkeypatch, steps, running):
    active, over = _owned_turn_reader(monkeypatch)(*steps)
    assert active is running
    assert len(over) == (0 if running else 1)


def test_timeless_agui_events_stamp_zero_instead_of_receive_time() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(reader, {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-timeless", "delta": "hello"})
    _feed(reader, {"type": "TOOL_CALL_START", "toolCallId": "tc-timeless", "toolCallName": "Bash"})
    upserts = [m["row"] for m in mutations if m.get("op") == "upsert" and m.get("row")]
    text_row = next(r for r in upserts if r.get("messageId") == "m-timeless")
    tool_row = next(r for r in upserts if (r.get("tool") or {}).get("id") == "tc-timeless")
    assert text_row["when"] == 0
    assert tool_row["when"] == 0

    fallback_row = observe._normalize(
        {"type": "custom_message", "streamEventId": "ev-timeless", "text": "fallback"}
    )
    assert fallback_row is not None
    assert fallback_row["when"] == 0
