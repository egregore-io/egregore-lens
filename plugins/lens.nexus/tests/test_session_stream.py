from __future__ import annotations

import asyncio

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.errors import NexusProtocolError
from lens_nexus.transport.websocket import SessionStream, SessionTarget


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
