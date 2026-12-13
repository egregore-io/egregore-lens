"""Isolated composer timing; all transports are in-process fakes."""
import asyncio
import hashlib
import json
import logging
import threading
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus import send_timing
from lens_nexus.transport.websocket import SessionStream, SessionTarget
from lens_nexus_plugin.bridge_models import NexusDmArgs, NexusPostArgs, NexusSteerArgs
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client
from lens_nexus_plugin.tests.test_comment_dm import _args
from lens_nexus_plugin.tests.test_submission_recovery_backend import make_backend, prompt_args


@pytest.fixture
def events(caplog):
    caplog.set_level(logging.INFO, logger="lens_nexus.send_timing")

    def read():
        send_timing._events.join()
        lines = [rec.getMessage() for rec in caplog.records if rec.name == "lens_nexus.send_timing"]
        assert lines
        for line in lines:
            assert "secret" not in line and "original" not in line and "localhost" not in line
        return [json.loads(line.removeprefix("nexus_send ")) for line in lines]

    return read


@pytest.mark.asyncio
async def test_bus_receipt_links_client_hash_to_message_id_only_for_safe_ids(monkeypatch, events):
    backend = _backend(monkeypatch)
    receipt = "m_" + "a" * 32
    replies = iter([receipt, "m_secret", receipt])
    _mock_async_client(monkeypatch, lambda _: httpx.Response(201, json={"messageId": next(replies)}))
    args = _args(message="secret", idempotencyKey="dm:secret")
    assert (await backend.dm_agent(args, None)).message_id == receipt
    await backend.post(NexusPostArgs(thread="secret", message="secret", clientMessageId="secret",
                                    expectedGatewayUrl=args.expected_gateway_url), None)
    await backend.dm(NexusDmArgs(name="secret", message="secret"), None)
    rows = events()
    for command in ("dm_agent", "post", "dm"):
        sent = [row for row in rows if row["command"] == "nexus." + command]
        assert [row["stage"] for row in sent] == ["start", "submit", "accepted"]
        assert sent[0]["atMs"] <= sent[1]["atMs"] <= sent[2]["atMs"]
        assert sent[-1]["elapsedMs"] >= 0
    assert rows[2]["clientHash"] == hashlib.sha256(b"dm:secret").hexdigest()[:16]
    assert rows[2]["messageId"] == receipt
    assert rows[-1]["messageId"] == receipt
    assert "messageId" not in rows[5]


@pytest.mark.asyncio
async def test_refusal_separate_from_transport_uncertainty(monkeypatch, events):
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, lambda _: httpx.Response(503, text="secret"))
    await backend.dm_agent(_args(expectedGatewayUrl="http://localhost:17777"), None)
    await backend.dm_agent(_args(), None)
    assert [row["stage"] for row in events()] == ["start", "rejected", "start", "submit", "unknown"]


@pytest.mark.asyncio
async def test_prompt_wire_wait_receipt_and_duplicate_without_dispatch(tmp_path, monkeypatch, events):
    from lens_nexus.resources.sessions import BoundSession

    backend, _ = make_backend(tmp_path)
    command_id = "cmd_12345678-1234-4234-8234-123456789abc"
    args = prompt_args()

    async def prompt(self, text, *, client_message_id, **kwargs):
        stream = SessionStream(SessionTarget("http://localhost:19999", "a", "s"), connect=False)
        stream.enqueue_input(text, client_message_id=client_message_id)
        stream._binding_ready.set()

        async def send(frame):
            assert frame["text"] == text and frame["clientMessageId"] == client_message_id
            stream.invalidate()

        await stream._send(SimpleNamespace(send_json=send))
        return dict(disposition="acknowledged", sessionId="s", clientMessageId=client_message_id,
                    receipt=dict(commandId=command_id, sessionId="s", clientMessageId=client_message_id,
                                 state="queued", revision=1, seq=1))

    monkeypatch.setattr(BoundSession, "prompt", prompt)
    assert (await backend.prompt(args, None)).disposition == "acknowledged"
    assert (await backend.prompt(args, None)).disposition == "ack_pending_uncertain"
    rows = events()
    assert [row["stage"] for row in rows] == ["start", "submit", "accepted", "start", "retry_suppressed", "unknown"]
    assert rows[1]["queueWaitMs"] >= 0
    assert rows[2]["commandId"] == command_id
    assert all(row["clientHash"] == hashlib.sha256(b"original").hexdigest()[:16] for row in rows)


@pytest.mark.asyncio
async def test_cancelled_steer_never_logs_exception_or_swallows_cancel(tmp_path, monkeypatch, events):
    backend, _ = make_backend(tmp_path)

    async def reader(*args, **kwargs):
        raise asyncio.CancelledError("secret")

    monkeypatch.setattr(backend, "_session_reader", reader)
    with pytest.raises(asyncio.CancelledError):
        await backend.steer(NexusSteerArgs(name="secret", agentId="a", sessionId="s",
                                           message="secret", clientMessageId="original"), None)
    assert [row["stage"] for row in events()] == ["start", "unknown"]


@pytest.mark.asyncio
async def test_steer_queue_wait_measured_at_socket_not_renderer(tmp_path, monkeypatch, events):
    backend, _ = make_backend(tmp_path)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "secret",
                           expected_agent_id="a", expected_session_id="s")
    replies = {}

    async def lookup(*args, **kwargs):
        return reader

    async def send(frame):
        assert frame["clientMessageId"] == "original"
        assert "queued" not in frame and "clientHash" not in frame
        replies["original"] = dict(t="steer.ack", sessionId="s", accepted=True,
                                   clientMessageId="original", delivery="interrupt_and_send")
        reader._input_queue.put(None)

    monkeypatch.setattr(backend, "_session_reader", lookup)
    monkeypatch.setattr(reader, "steer_result", replies.get)
    sender = asyncio.create_task(reader._send_inputs(SimpleNamespace(send_json=send)))
    args = NexusSteerArgs(name="secret", agentId="a", sessionId="s", message="secret", clientMessageId="original")
    result = await asyncio.wait_for(backend.steer(args, None), 2)
    await asyncio.wait_for(sender, 1)
    assert result.accepted
    rows = events()
    assert [row["stage"] for row in rows] == ["start", "submit", "accepted"]
    assert rows[1]["queueWaitMs"] >= 0


@pytest.mark.asyncio
async def test_logging_failure_does_not_change_send_result(monkeypatch, events):
    backend = _backend(monkeypatch)
    calls = []
    release = threading.Event()
    stalls = []

    def fail(*args, **kwargs):
        if not release.wait(0.5):
            stalls.append("logging blocked submission")
        raise OSError("simulated unavailable logger")

    monkeypatch.setattr(logging.getLogger("lens_nexus.send_timing"), "info", fail)
    _mock_async_client(monkeypatch, lambda req: calls.append(req) or httpx.Response(201, json={"messageId": "m_42"}))
    assert (await backend.dm_agent(_args(), None)).status == "accepted"
    release.set()
    send_timing._events.join()
    assert not stalls
    assert len(calls) == 1
