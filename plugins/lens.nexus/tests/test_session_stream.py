from __future__ import annotations

import asyncio
from typing import Any, cast

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.errors import NexusProtocolError
from lens_nexus.models import FrozenSessionModelSelection
from lens_nexus.transport.websocket import SessionStream, SessionTarget


def _stream(agent_id: str, session_id: str) -> SessionStream:
    return SessionStream(
        SessionTarget(
            gateway="http://127.0.0.1:4551",
            name="Bob",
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
    stream = _stream("a_bob", "s_bob")

    assert stream.ws_url == (
        "ws://127.0.0.1:4551/api/agui/ws?session=Bob&agentId=a_bob&historyTurns=0"
    )
    assert stream.protocols == ("nexus-csrf.csrf",)
    assert stream.headers == {
        "Cookie": "nexus_human=human; nexus_csrf=csrf",
    }


@pytest.mark.asyncio
async def test_sent_input_requeues_same_envelope_exactly_once_after_drop() -> None:
    stream = _stream("a_bob", "s_bob")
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
            "sessionId": "s_bob",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
    )
    assert stream.input_result("input_1")["commandId"] == "cmd_1"
    assert stream.pending_ids == ()


@pytest.mark.asyncio
async def test_configured_input_requeues_the_exact_frozen_gateway_envelope() -> None:
    stream = _stream("a_bob", "s_bob")
    selection = FrozenSessionModelSelection(
        catalogRevision="rev-1",
        modelId="target-model",
        expectedSessionId="s_bob",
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
        "agentId": "a_bob",
        "modelSelection": {
            "catalogRevision": "rev-1",
            "modelId": "target-model",
            "expectedSessionId": "s_bob",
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
async def test_ordinary_input_frame_remains_byte_shape_compatible() -> None:
    stream = _stream("a_bob", "s_bob")

    envelope = stream.enqueue_input(
        "ordinary",
        client_message_id="input_ordinary",
    )

    assert envelope == {
        "t": "input",
        "text": "ordinary",
        "clientMessageId": "input_ordinary",
        "agentId": "a_bob",
    }
    assert "modelSelection" not in envelope


def test_configured_input_rejects_invalid_or_foreign_selection() -> None:
    stream = _stream("a_bob", "s_bob")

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
            agent_id="a_bob",
            session_id="s_bob",
        ),
        connect=False,
    )

    assert stream.ws_url == (
        "ws://127.0.0.1:4551/api/agui/ws?agentId=a_bob&historyTurns=0"
    )
    stream.enqueue_steer("redirect", client_message_id="steer-id-only")
    assert await stream.next_outbound() == {
        "t": "steer",
        "target": {"agentId": "a_bob"},
        "text": "redirect",
        "clientMessageId": "steer-id-only",
    }
    stream.enqueue_commands_list()
    assert await stream.next_outbound() == {"t": "commands.list"}


def test_two_bound_streams_cannot_consume_each_others_frames() -> None:
    bob = _stream("a_bob", "s_bob")
    paul = _stream("a_paul", "s_paul")
    bob.enqueue_input("one", client_message_id="same")
    paul.enqueue_input("two", client_message_id="same")

    bob.feed_frame(
        {
            "t": "input.ack",
            "clientMessageId": "same",
            "commandId": "cmd_bob",
            "sessionId": "s_bob",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }
    )

    assert bob.input_result("same")["commandId"] == "cmd_bob"
    assert paul.input_result("same") is None
    assert paul.pending_ids == ("same",)


def test_queue_snapshot_refuses_a_different_runtime_session() -> None:
    stream = _stream("a_bob", "s_bob")

    with pytest.raises(NexusProtocolError, match="expected s_bob"):
        stream.feed_frame(
            {
                "t": "queue.snapshot",
                "target": "Bob",
                "sessionId": "s_replacement",
                "turnActive": False,
                "steerCapability": "none",
                "commands": [],
            }
        )


@pytest.mark.asyncio
async def test_command_and_catalog_correlation_are_stream_local() -> None:
    stream = _stream("a_bob", "s_bob")
    stream.enqueue_commands_list()
    catalog_frame = await stream.next_outbound()
    assert catalog_frame == {"t": "commands.list", "target": "Bob"}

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
