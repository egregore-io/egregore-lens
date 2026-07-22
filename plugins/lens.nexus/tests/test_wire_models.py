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
            "agentId": "a_bravo",
            "kind": "local.agent",
            "name": "Bravo",
            "sessionId": "s_bravo",
            "presence": "online",
        }
    )
    envelope = AgentEnvelope.model_validate(
        {
            "agent": {"agentId": "a_bravo", "name": "Bravo", "disabled": False},
            "runtimes": [
                {
                    "runtimeId": "r_bravo",
                    "agentId": "a_bravo",
                    "presence": "online",
                    "harness": "codex",
                }
            ],
        }
    )
    history = HistoryPage.model_validate(
        {"entries": [{"messageId": "m_1", "from": "Bravo", "when": 1, "body": "hi"}]}
    )
    queue = QueueSnapshot.model_validate(
        {
            "target": "Bravo",
            "sessionId": "s_bravo",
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
    assert member.session_id == "s_bravo"
    assert envelope.runtimes[0].runtime_id == "r_bravo"
    assert history.entries[0].message_id == "m_1"
    assert queue.steer_capability == "native_steer"
    assert catalog.commands[0].command_class == "harness"


def test_portable_agent_envelope_refuses_the_old_flat_shape() -> None:
    with pytest.raises(ValidationError):
        AgentEnvelope.model_validate(
            {"agentId": "a_bravo", "name": "Bravo", "disabled": False}
        )
