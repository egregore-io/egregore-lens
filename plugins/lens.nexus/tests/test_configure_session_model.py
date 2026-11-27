from __future__ import annotations

import copy
import json
from pathlib import Path

import httpx
import pytest

from lens_nexus import Nexus
from lens_nexus.errors import NexusModelConfigureRefused, NexusProtocolError


FIXTURES = Path(__file__).parent / "fixtures"
HEADED = json.loads((FIXTURES / "session-model-catalog-r8a.json").read_text())
ACP = json.loads((FIXTURES / "session-model-catalog-v1.json").read_text())


def client_for(catalog, *, reply=None, after=None):
    calls = []

    def receive(request):
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(200, json=after if len(calls) > 2 and after else catalog)
        assert request.url.path == "/api/v1/sessions/s_target/acp"
        assert dict(request.url.params) == {"agentId": "a_target"}
        body = json.loads(request.content)
        if isinstance(reply, Exception):
            raise reply
        if callable(reply):
            return httpx.Response(200, json=reply(body))
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": {"private": "not forwarded"}})

    client = Nexus(gateway="http://localhost:4551", bearer="fixture", client_transport=httpx.MockTransport(receive))
    return client, client.sessions.bind(agent_id="a_target", session_id="s_target"), calls


@pytest.mark.asyncio
async def test_headed_switch_is_one_rpc_without_prompt_or_manufactured_confirmation():
    _, bound, calls = client_for(HEADED)
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "acknowledged"
    assert result.catalog.reported_active.model_id == "claude-opus-4-1"
    assert result.catalog.model_switch["confirmed"] is None
    assert [request.method for request in calls] == ["GET", "POST", "GET"]
    body = json.loads(calls[1].content)
    assert body["method"] == "_nexus/session/queue_model_switch"
    assert body["params"] == {"sessionId": "s_target", "modelId": "opus"}
    assert "private" not in result.model_dump_json()


@pytest.mark.asyncio
async def test_acp_grouped_choice_preserves_native_config_id_and_value():
    _, bound, calls = client_for(ACP)
    result = await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b", config_id="provider-model")
    assert result.status == "acknowledged"
    assert json.loads(calls[1].content)["params"] == {
        "sessionId": "s_target", "configId": "provider-model", "value": "m/b", "type": "select",
    }
    assert result.catalog.configured[0].value == "m/a"


@pytest.mark.asyncio
@pytest.mark.parametrize("change,kwargs", [
    ({}, {"runtime_id": "foreign"}), ({}, {"revision": 3}),
    ({}, {"model_id": "missing"}), ({}, {"effort": "high"}),
    ({}, {"config_id": "foreign"}), ({"methods": []}, {}),
    ({"availability": "unavailable"}, {}),
])
async def test_stale_unoffered_and_unavailable_choices_never_dispatch(change, kwargs):
    _, bound, calls = client_for({**HEADED, **change})
    args = {"runtime_id": "r_target", "revision": 4, "model_id": "opus", **kwargs}
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_model(**args)
    assert [request.method for request in calls] == ["GET"]


@pytest.mark.asyncio
async def test_headed_effort_must_come_from_native_option():
    catalog = copy.deepcopy(HEADED)
    catalog["modelCatalog"]["options"][0]["efforts"] = ["high"]
    _, bound, calls = client_for(catalog)
    await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus", effort="high")
    assert json.loads(calls[1].content)["params"]["effort"] == "high"


@pytest.mark.asyncio
async def test_ambiguous_acp_selector_never_guesses_config_id():
    catalog = copy.deepcopy(ACP)
    catalog["selectors"].append({**catalog["selectors"][0], "id": "other-model"})
    _, bound, calls = client_for(catalog)
    with pytest.raises(NexusProtocolError):
        await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b")
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_acp_effort_cannot_introduce_a_second_mutation():
    _, bound, calls = client_for(ACP)
    with pytest.raises(NexusProtocolError):
        await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b", effort="high")
    assert len(calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [
    httpx.ReadTimeout("private transport detail"),
    lambda body: {"jsonrpc": "2.0", "id": "foreign", "result": {}},
    lambda body: {"jsonrpc": "2.0", "id": body["id"], "result": {}, "error": {}},
    lambda body: {"jsonrpc": "2.0", "id": body["id"], "error": {"code": True, "message": "private"}},
])
async def test_uncertain_rpc_is_unknown_without_retry_or_private_details(reply):
    _, bound, calls = client_for(HEADED, reply=reply)
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "unknown"
    assert result.catalog is None
    assert len(calls) == 2
    assert "private" not in result.model_dump_json()


@pytest.mark.asyncio
async def test_native_rejection_is_distinct_from_ack_and_does_not_retry():
    _, bound, calls = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "error": {"code": -32602, "message": "private native detail"},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "rejected"
    assert result.error_code == -32602
    assert len(calls) == 3
    assert "private" not in result.model_dump_json()


@pytest.mark.asyncio
async def test_post_ack_catalog_from_another_runtime_is_discarded():
    after = {**HEADED, "binding": {**HEADED["binding"], "runtimeId": "new-runtime"}}
    _, bound, _ = client_for(HEADED, after=after)
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "acknowledged"
    assert result.catalog is None


@pytest.mark.asyncio
async def test_invalidated_source_never_dispatches_configuration():
    client, bound, calls = client_for(HEADED)
    client.sessions.invalidate()
    with pytest.raises(NexusProtocolError):
        await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert len(calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_result", [None, True, 1, "model", []])
async def test_non_object_rpc_result_is_unknown_without_retry(invalid_result):
    _, bound, calls = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": invalid_result,
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "unknown"
    assert len(calls) == 2


@pytest.mark.parametrize("status,code", [("acknowledged", None), ("unknown", None), ("rejected", -32004)])
def test_only_proven_local_refusal_can_omit_native_method(status, code):
    from pydantic import ValidationError
    from lens_nexus.models import ConfigureSessionModelResult

    with pytest.raises(ValidationError):
        ConfigureSessionModelResult(status=status, method=None, errorCode=code)
