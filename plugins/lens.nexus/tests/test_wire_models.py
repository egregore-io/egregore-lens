from __future__ import annotations

import pytest
from pydantic import ValidationError

from lens_nexus.models import (
    AgentEnvelope,
    CommandCatalog,
    HistoryPage,
    Member,
    QueueSnapshot,
    Status,
)

def test_queue_observation_carrier_is_preserved_at_both_python_boundaries():
    from lens_nexus_plugin.bridge_models import NexusQueueSnapshotResult
    observation = {"sessionId":"s_organizer", "state":"nativeOpen", "owner":"A", "revision":2, "steerCapability":"none"}
    for model in (QueueSnapshot, NexusQueueSnapshotResult):
        assert model.model_validate({"target":"organizer", "sessionId":"s_organizer", "observation":observation}).model_dump(by_alias=True)["observation"] == observation
        for changed in ({"owner":None}, {"revision":None}, {"revision":True}, {"revision":-1}, {"revision":9007199254740992}, {"state":"idle"}, {"owner":" "}):
            with pytest.raises(ValidationError):
                model.model_validate({"target":"organizer", "sessionId":"s_organizer", "observation":{**observation, **changed}})
        with pytest.raises(ValidationError):
            model.model_validate({"target":"organizer", "sessionId":"S2", "observation":observation})


def test_queue_evidence_fields_are_strict_and_preserved():
    from lens_nexus.models.sessions import QueueCommand
    wire = {"commandId":"cmd", "state":"failed", "errorCode":-32602, "correlationOwned":True}
    assert QueueCommand.model_validate(wire).model_dump(by_alias=True)["errorCode"] == -32602
    for key, invalid in [("errorCode", "1"), ("errorCode", True), ("errorCode", 2147483648), ("errorCode", -2147483649), ("correlationOwned", "true"), ("correlationOwned", 1)]:
        with pytest.raises(ValidationError):
            QueueCommand.model_validate({**wire, key:invalid})


def test_queue_cursor_fields_remain_strict_at_both_python_boundaries():
    from lens_nexus.models.sessions import QueueCommand
    from lens_nexus_plugin.bridge_models import NexusQueueCommand, NexusQueueSnapshotResult
    for model, wire in [(QueueSnapshot,{"target":"Courier"}), (NexusQueueSnapshotResult,{"target":"Courier"}), (QueueCommand,{"commandId":"cmd","state":"failed"}), (NexusQueueCommand,{"commandId":"cmd","state":"failed"})]:
        for field in ("seq", "revision"):
            for invalid in (True, "1", -1, 2**53):
                with pytest.raises(ValidationError):
                    model.model_validate({**wire, field:invalid})


def test_portable_models_parse_real_gateway_envelopes_and_dump_wire_aliases() -> None:
    status = Status(
        configured=True,
        connected=True,
        gatewayUrl="http://127.0.0.1:4551",
        capabilitiesVersion=1,
        writeAuthenticated=True,
    )
    member = Member.model_validate(
        {
            "agentId": "a_courier",
            "kind": "local.agent",
            "name": "Courier",
            "sessionId": "s_courier",
            "presence": "online",
        }
    )
    envelope = AgentEnvelope.model_validate(
        {
            "agent": {"agentId": "a_courier", "name": "Courier", "disabled": False},
            "runtimes": [
                {
                    "runtimeId": "r_courier",
                    "agentId": "a_courier",
                    "presence": "online",
                    "harness": "codex",
                }
            ],
        }
    )
    history = HistoryPage.model_validate(
        {"entries": [{"messageId": "m_1", "from": "Courier", "when": 1, "body": "hi"}]}
    )
    queue = QueueSnapshot.model_validate(
        {
            "target": "Courier",
            "sessionId": "s_courier",
            "turnActive": False,
            "steerCapability": "native_steer",
            "commands": [],
        }
    )
    catalog = CommandCatalog.model_validate(
        {
            "harness": "codex",
            "catalogVersion": "1",
            "commands": [
                {"name": "compact", "class": "harness", "invocation": "structured"}
            ],
        }
    )

    assert status.model_dump(by_alias=True)["gatewayUrl"].endswith(":4551")
    assert member.session_id == "s_courier"
    assert envelope.runtimes[0].runtime_id == "r_courier"
    assert history.entries[0].message_id == "m_1"
    assert queue.steer_capability == "native_steer"
    assert catalog.commands[0].command_class == "harness"


def test_portable_agent_envelope_refuses_the_old_flat_shape() -> None:
    with pytest.raises(ValidationError):
        AgentEnvelope.model_validate(
            {"agentId": "a_courier", "name": "Courier", "disabled": False}
        )


def test_native_queued_is_preserved_at_both_python_boundaries() -> None:
    from lens_nexus_plugin.bridge_models import NexusQueueCommand, NexusQueueSnapshotResult

    wire_command = {
        "commandId": "cmd-native",
        "clientMessageId": "client-native",
        "sessionId": "s_courier",
        "text": "queued in agy",
        "state": "completed",
        "nativeQueued": True,
        "mode": "queue",
        "seq": 4,
        "revision": 4,
        "createdAt": 100,
        "correlationOwned": True,
    }
    wire_snapshot = {
        "target": "Courier",
        "sessionId": "s_courier",
        "turnActive": True,
        "steerCapability": "none",
        "seq": 4,
        "revision": 4,
        "commands": [wire_command],
    }

    portable = QueueSnapshot.model_validate(wire_snapshot)
    dumped = portable.model_dump(by_alias=True)
    bridged = NexusQueueSnapshotResult.model_validate(
        {**dumped, "sourceGeneration": "gen-1"}
    )
    bridged_dump = bridged.model_dump(by_alias=True)
    assert bridged_dump["commands"][0]["nativeQueued"] is True

    without_flag = NexusQueueCommand.model_validate(
        {k: v for k, v in wire_command.items() if k != "nativeQueued"}
    )
    assert "nativeQueued" not in without_flag.model_dump(by_alias=True)

    for invalid in ("true", 1):
        with pytest.raises(ValidationError):
            NexusQueueCommand.model_validate({**wire_command, "nativeQueued": invalid})


def test_queue_command_error_reason_passes_through_and_malformed_is_dropped():
    from lens_nexus.models.sessions import QueueCommand
    from lens_nexus_plugin.bridge_models import NexusQueueCommand

    wire = {
        "commandId": "cmd-a", "clientMessageId": "lens:nexus:coordinator:a", "sessionId": "s_coordinator",
        "state": "cancelled", "error": "prompt interrupted before reply", "errorCode": -32004,
        "errorReason": "interrupted", "correlationOwned": True,
    }
    for model in (QueueCommand, NexusQueueCommand):
        assert model.model_validate(wire).model_dump(by_alias=True)["errorReason"] == "interrupted"
        bare = {key: value for key, value in wire.items() if key != "errorReason"}
        assert "errorReason" not in model.model_validate(bare).model_dump(by_alias=True)
        for invalid in ("", "x" * 65, "inter\nrupted", "ïnterrupted", 1, True, {"code": 1}):
            dumped = model.model_validate({**wire, "errorReason": invalid}).model_dump(by_alias=True)
            assert "errorReason" not in dumped
            assert dumped["state"] == "cancelled"
