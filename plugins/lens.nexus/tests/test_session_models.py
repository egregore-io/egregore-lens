from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import ValidationError

from lens_nexus import Nexus
from lens_nexus.errors import NexusModelConfigureRefused, NexusProtocolError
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

# Installed Gateway gateway/src/server/acp/session.ts:47-61, projected from
# the native state in gateway/src/routes/api/v1/sessionAcp.test.ts:10-20,77-82.
ACP_CATALOG = json.loads(
    (Path(__file__).parent / "fixtures/session-model-catalog-v1.json").read_text()
)


# Source-shaped projection from Nexus d91b89e3 gateway/src/server/acp/session.ts
# and gateway/src/routes/api/v1/sessionAcp.test.ts (headed catalog/native report).
R8A_CATALOG = json.loads(
    (Path(__file__).parent / "fixtures/session-model-catalog-r8a.json").read_text()
)


def _nexus(
    handler: Callable[[httpx.Request], httpx.Response],
) -> Nexus:
    return Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )


async def _read_catalog(payload: dict[str, Any]):
    client = _nexus(lambda request: httpx.Response(200, json=payload))
    return await client.sessions.bind(agent_id="a_target", session_id="s_target").models()


@pytest.mark.asyncio
async def test_acp_projection_preserves_grouped_options_and_configured_value() -> None:
    catalog = await _read_catalog({**ACP_CATALOG, "futureField": 1})
    assert catalog.model_dump(by_alias=True, exclude_unset=True) == ACP_CATALOG
    assert catalog.configured[0].config_id == "provider-model"
    assert catalog.configured[0].value == "m/a"
    assert catalog.reported_active is None


@pytest.mark.asyncio
async def test_r8a_headed_catalog_preserves_native_report_and_catalog() -> None:
    catalog = await _read_catalog(R8A_CATALOG)
    assert catalog.model_dump(by_alias=True, exclude_unset=True) == R8A_CATALOG
    assert catalog.reported_active.kind == "responseReported"
    assert catalog.reported_active.model_id == "claude-opus-4-1"
    assert catalog.model_catalog.options[0].model_id == "opus"


def test_r8a_catalog_bridge_roundtrip_preserves_claude_global_default_caveat() -> None:
    from lens_nexus_plugin.bridge_models import NexusSessionModelCatalogResult

    wire = NexusSessionModelCatalogResult.model_validate(R8A_CATALOG).model_dump(by_alias=True)
    assert wire["modelCatalog"] == R8A_CATALOG["modelCatalog"]
    assert wire["modelCatalog"]["globalDefaultRisk"] is True
    assert "/model may also update the user's global default" in wire["modelCatalog"]["note"]


@pytest.mark.asyncio
async def test_t817_review_preserves_effort_and_resolved_fields_through_portable_and_ipc() -> None:
    from lens_nexus_plugin.bridge_models import NexusSessionModelCatalogResult

    option = {
        **R8A_CATALOG["modelCatalog"]["options"][0],
        "effortAvailability": "unavailable",
        "resolvedModelId": "claude-opus-4-1",
        "description": "Exact version from the harness",
    }
    headed = {
        **R8A_CATALOG["modelCatalog"],
        "effortAvailability": "unavailable",
        "effortReason": "Probe failed",
        "options": [option],
    }
    reported = {
        **R8A_CATALOG["reportedActive"],
        "choiceId": "opus",
        "effort": "high",
    }
    payload = {
        **R8A_CATALOG,
        "effortAvailability": "unavailable",
        "modelCatalog": headed,
        "reportedActive": reported,
    }
    catalog = await _read_catalog(payload)
    wire = NexusSessionModelCatalogResult.model_validate(catalog).model_dump(by_alias=True)
    assert wire == payload

    # Omitted optional fields remain absent through portable validation and IPC serialization.
    omitted_catalog = await _read_catalog(R8A_CATALOG)
    omitted_wire = NexusSessionModelCatalogResult.model_validate(omitted_catalog).model_dump(by_alias=True)
    assert omitted_wire == R8A_CATALOG
    assert "effortAvailability" not in omitted_wire
    assert "effortReason" not in omitted_wire["modelCatalog"]
    assert "resolvedModelId" not in omitted_wire["modelCatalog"]["options"][0]
    assert "choiceId" not in omitted_wire["reportedActive"]


@pytest.mark.asyncio
async def test_t817_r2_configure_model_refuses_effort_when_unavailable_or_unsupported() -> None:
    option = {
        **R8A_CATALOG["modelCatalog"]["options"][0],
        "efforts": ["low", "high"],
        "effortAvailability": "unavailable",
    }
    payload = {
        **R8A_CATALOG,
        "modelCatalog": {**R8A_CATALOG["modelCatalog"], "options": [option]},
    }
    client = _nexus(lambda request: httpx.Response(200, json=payload))
    session = client.sessions.bind(agent_id="a_target", session_id="s_target")
    with pytest.raises(NexusModelConfigureRefused):
        await session.configure_model(
            runtime_id=R8A_CATALOG["binding"]["runtimeId"],
            revision=R8A_CATALOG["revision"],
            model_id="opus",
            effort="high",
        )


@pytest.mark.asyncio
async def test_r8a_unavailable_catalog_retains_configured_observation() -> None:
    payload = {
        **R8A_CATALOG, "availability": "unavailable", "reason": "model_list_unavailable",
        "methods": [], "reportedActive": {
            "kind": "configured", "modelId": "gpt-astra", "effort": "high",
            "source": "codex.appserver.thread", "observedAt": -1234,
        },
        "reportedActiveReason": "invalid_stored_model_report",
    }
    catalog = await _read_catalog(payload)
    assert catalog.model_dump(by_alias=True, exclude_unset=True) == payload
    assert catalog.reported_active.kind == "configured"


@pytest.mark.asyncio
@pytest.mark.parametrize("report", [
    {}, [], "model", {**R8A_CATALOG["reportedActive"], "kind": "requested"},
    {**R8A_CATALOG["reportedActive"], "modelId": ""},
    {**R8A_CATALOG["reportedActive"], "source": ""},
    {**R8A_CATALOG["reportedActive"], "observedAt": True},
    {**R8A_CATALOG["reportedActive"], "observedAt": 9007199254740992},
    {**R8A_CATALOG["reportedActive"], "observedAt": "1234"},
])
async def test_r8a_catalog_rejects_malformed_native_observation(report) -> None:
    with pytest.raises(NexusProtocolError):
        await _read_catalog({**R8A_CATALOG, "reportedActive": report})


@pytest.mark.asyncio
@pytest.mark.parametrize("catalog", [
    {"source": "", "options": []},
    {"source": "native", "options": [{"modelId": "opus", "name": "Opus", "efforts": [1]}]},
    {"source": "native", "options": [{"modelId": "opus", "name": "Opus", "efforts": [], "alias": 1}]},
])
async def test_r8a_catalog_rejects_malformed_headed_choices(catalog) -> None:
    with pytest.raises(NexusProtocolError):
        await _read_catalog({**R8A_CATALOG, "modelCatalog": catalog})


@pytest.mark.asyncio
async def test_acp_headed_projection_with_no_state_is_a_valid_catalog() -> None:
    # gateway/src/routes/api/v1/sessionAcp.test.ts:124-130 exercises this
    # headed config state (null native session); projectSessionModels has no model.
    payload = {
        **ACP_CATALOG,
        "backend": "headed", "revision": 0, "availability": "unsupported",
        "reason": "headed_config_unsupported", "methods": [],
        "configOptions": [], "configured": [], "selectors": [],
    }
    catalog = await _read_catalog(payload)
    assert catalog.model_dump(by_alias=True, exclude_unset=True) == payload


@pytest.mark.asyncio
async def test_acp_native_legacy_model_is_readable_without_a_setter() -> None:
    # core/crates/nexus/tests/fixtures/model_reporting/native.json:157-164.
    models = {
        "currentModelId": "fixture-provider:gpt-astra",
        "availableModels": [{
            "modelId": "fixture-provider:gpt-astra", "name": "gpt-astra",
            "description": "Provider: fixture-provider • current",
        }],
    }
    catalog = await _read_catalog({
        **ACP_CATALOG, "models": models, "configOptions": [], "configured": [],
        "selectors": [], "methods": ["session/cancel"],
    })
    assert catalog.runtime_id == "r_target"
    assert catalog.models == models
    assert catalog.methods == ["session/cancel"]


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_models", [None, [], {"vendorState": [True]}, "opaque"])
async def test_acp_projection_preserves_raw_native_values_and_omissions(legacy_models) -> None:
    selectors = [{"category": "model"}, {"category": "model", "id": None, "currentValue": None}]
    payload = {
        **ACP_CATALOG, "models": legacy_models, "configOptions": selectors, "selectors": selectors,
        "configured": [{}, {"configId": None, "value": None}],
    }
    catalog = await _read_catalog(payload)
    assert catalog.model_dump(by_alias=True, exclude_unset=True) == payload


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    {**ACP_CATALOG, "binding": {**ACP_CATALOG["binding"], "sessionId": "foreign"}},
    {**ACP_CATALOG, "binding": {**ACP_CATALOG["binding"], "agentId": "foreign"}},
    {**ACP_CATALOG, "revision": True},
    {key: value for key, value in ACP_CATALOG.items() if key != "methods"},
    {**CATALOG_FIXTURE, "version": 2},
    {**CATALOG_FIXTURE, "version": 1},
    {**ACP_CATALOG, "version": True},
])
async def test_acp_projection_rejects_malformed_foreign_or_unknown_versions(payload) -> None:
    with pytest.raises(NexusProtocolError):
        await _read_catalog(payload)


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
