from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
import pytest
from pydantic import ValidationError

from lens_nexus import Nexus
from lens_nexus.errors import NexusProtocolError
from lens_nexus.models import (
    AppliedSessionModel,
    FrozenSessionModelSelection,
    SessionModelCatalog,
)
from lens_nexus.transport.websocket import SessionStream


CATALOG_FIXTURE = {
    "agentId": "a_target",
    "sessionId": "s_target",
    "runtimeId": "rt-1",
    "adapterGeneration": "gen-1",
    "catalogRevision": "rev-1",
    "availability": "selectable",
    "models": [
        {
            "id": "target-model",
            "displayName": "Target Model",
            "providerId": "target-provider",
            "description": "Target-supplied description",
            "options": [
                {
                    "id": "effort",
                    "displayName": "Effort",
                    "values": ["low", "high"],
                }
            ],
        }
    ],
    "active": {
        "catalogRevision": "rev-1",
        "modelId": "target-model",
        "options": {"effort": "high"},
        "runtimeId": "rt-1",
        "adapterGeneration": "gen-1",
        "nativeAckId": "ack-1",
    },
}

SELECTION_FIXTURE = {
    "catalogRevision": "rev-1",
    "modelId": "target-model",
    "options": {"effort": "high"},
    "expectedSessionId": "s_target",
    "expectedRuntimeId": "rt-1",
    "expectedAdapterGeneration": "gen-1",
}


def _nexus(
    handler: Callable[[httpx.Request], httpx.Response],
) -> Nexus:
    return Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )


@pytest.mark.asyncio
async def test_models_reads_authenticated_exact_session_without_cache() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json=CATALOG_FIXTURE, request=request)

    bound = _nexus(handler).sessions.bind(
        agent_id="a_target",
        session_id="s_target",
    )

    first = await bound.models()
    second = await bound.models()

    assert first is not second
    assert first.model_dump(
        by_alias=True,
        exclude_none=True,
        exclude_defaults=True,
    ) == CATALOG_FIXTURE
    assert len(requests) == 2
    for request in requests:
        assert request.url.path == "/api/v1/sessions/s_target/models"
        assert dict(request.url.params) == {"agentId": "a_target"}
        assert request.headers["authorization"] == "Bearer token"


@pytest.mark.asyncio
async def test_bound_session_models_preserves_honest_unsupported_catalog() -> None:
    unsupported = {
        "agentId": "a_target",
        "sessionId": "s_target",
        "runtimeId": "rt-1",
        "adapterGeneration": "gen-1",
        "catalogRevision": "rev-1",
        "availability": "unsupported",
        "reason": {"code": -32601, "message": "no model control"},
    }

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=unsupported, request=request)

    catalog = await _nexus(handler).sessions.bind(
        agent_id="a_target",
        session_id="s_target",
    ).models()

    assert catalog.availability == "unsupported"
    assert catalog.models == []
    assert catalog.reason is not None
    assert catalog.reason.code == -32601


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {
            **CATALOG_FIXTURE,
            "models": [],
        },
        {
            **CATALOG_FIXTURE,
            "agentId": "a_foreign",
        },
        {
            **CATALOG_FIXTURE,
            "sessionId": "s_foreign",
        },
        {
            **CATALOG_FIXTURE,
            "active": {
                **CATALOG_FIXTURE["active"],
                "adapterGeneration": "gen-foreign",
            },
        },
    ],
)
async def test_bound_session_models_fails_typed_on_malformed_or_foreign_catalog(
    payload: dict[str, Any],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload, request=request)

    bound = _nexus(handler).sessions.bind(
        agent_id="a_target",
        session_id="s_target",
    )

    with pytest.raises(NexusProtocolError):
        await bound.models()


def test_frozen_selection_matches_the_gateway_fixture_and_omits_empty_options() -> None:
    selection = FrozenSessionModelSelection.model_validate(SELECTION_FIXTURE)

    assert selection.model_dump(
        by_alias=True,
        exclude_defaults=True,
    ) == SELECTION_FIXTURE
    assert FrozenSessionModelSelection(
        catalogRevision="rev-1",
        modelId="target-model",
        expectedSessionId="s_target",
        expectedRuntimeId="rt-1",
        expectedAdapterGeneration="gen-1",
    ).model_dump(
        by_alias=True,
        exclude_defaults=True,
    ) == {
        "catalogRevision": "rev-1",
        "modelId": "target-model",
        "expectedSessionId": "s_target",
        "expectedRuntimeId": "rt-1",
        "expectedAdapterGeneration": "gen-1",
    }


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("catalogRevision", ""),
        ("modelId", 7),
        ("expectedSessionId", ""),
        ("expectedRuntimeId", "é" * 129),
        ("expectedAdapterGeneration", None),
    ],
)
def test_frozen_selection_rejects_missing_mistyped_or_oversized_authority(
    field: str,
    value: object,
) -> None:
    payload = {**SELECTION_FIXTURE, field: value}

    with pytest.raises(ValidationError):
        FrozenSessionModelSelection.model_validate(payload)


@pytest.mark.parametrize(
    "options",
    [
        {"": "high"},
        {"effort": ""},
        {"é" * 129: "high"},
        {"effort": "é" * 129},
        {f"key-{index}": "value" for index in range(65)},
        None,
    ],
)
def test_frozen_selection_rejects_malformed_options(
    options: object,
) -> None:
    with pytest.raises(ValidationError):
        FrozenSessionModelSelection.model_validate(
            {**SELECTION_FIXTURE, "options": options}
        )


def test_catalog_and_applied_proof_match_gateway_aliases() -> None:
    catalog = SessionModelCatalog.model_validate(CATALOG_FIXTURE)
    applied = AppliedSessionModel.model_validate(CATALOG_FIXTURE["active"])

    assert catalog.runtime_id == "rt-1"
    assert catalog.adapter_generation == "gen-1"
    assert catalog.models[0].display_name == "Target Model"
    assert applied.native_ack_id == "ack-1"
    assert applied.model_dump(
        by_alias=True,
        exclude_defaults=True,
    ) == CATALOG_FIXTURE["active"]


@pytest.mark.asyncio
async def test_prompt_forwards_one_frozen_selection_with_exact_prompt() -> None:
    bound = _nexus(
        lambda request: httpx.Response(500, request=request)
    ).sessions.bind(
        agent_id="a_target",
        session_id="s_target",
    )
    bound.stream = SessionStream(
        bound.target,
        auth=bound._client.auth,
        connect=False,
    )
    selection = FrozenSessionModelSelection.model_validate(SELECTION_FIXTURE)
    captured: list[dict[str, Any]] = []

    def acknowledge() -> None:
        captured.append(dict(bound.stream._outbound[0]))
        bound.stream.feed_frame(
            {
                "t": "input.ack",
                "clientMessageId": "cm-1",
                "commandId": "cmd-1",
                "sessionId": "s_target",
                "state": "queued",
                "revision": 1,
                "seq": 1,
            }
        )

    bound.stream.start = acknowledge  # type: ignore[method-assign]

    receipt = await bound.prompt(
        "exact prompt",
        client_message_id="cm-1",
        model_selection=selection,
    )

    assert receipt.disposition == "acknowledged"
    assert receipt.session_id == "s_target"
    assert receipt.client_message_id == "cm-1"
    assert receipt.receipt.command_id == "cmd-1"
    assert captured == [{
        "t": "input",
        "text": "exact prompt",
        "clientMessageId": "cm-1",
        "agentId": "a_target",
        "expectedSessionId": "s_target",
        "modelSelection": SELECTION_FIXTURE,
    }]
