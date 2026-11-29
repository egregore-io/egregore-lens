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
ACP = json.loads((FIXTURES / "session-model-catalog-acp.json").read_text())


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


@pytest.mark.asyncio
async def test_only_direct_headed_receipt_supplies_this_call_native_request_id():
    _, bound, _ = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {
            "bindingId": "binding-owner", "requested": {"bindingId": "binding-owner", "requestId": 7, "modelId": "opus", "observedAt": 123, "private": "not forwarded"},
        }},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.native_request.model_dump(by_alias=True) == {"bindingId": "binding-owner", "requestId": 7, "modelId": "opus"}
    assert result.configured is None
    assert "private" not in result.model_dump_json()
    from lens_nexus_plugin.bridge_models import NexusConfigureModelResult
    wire = NexusConfigureModelResult.model_validate(result.model_dump(by_alias=True, exclude_unset=True)).model_dump(by_alias=True)
    assert wire["nativeRequest"] == {"bindingId": "binding-owner", "requestId": 7, "modelId": "opus"}
    assert "configured" not in wire


@pytest.mark.asyncio
async def test_shared_same_choice_request_and_confirmation_never_supply_own_correlation():
    after = copy.deepcopy(HEADED)
    after["modelSwitch"] = {"requested": {"bindingId": "binding-owner", "requestId": 99, "modelId": "opus"},
                            "confirmed": {"bindingId": "binding-owner", "requestId": 99, "modelId": "opus"}}
    _, bound, _ = client_for(HEADED, after=after)
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.catalog.model_switch["confirmed"]["requestId"] == 99
    assert result.native_request is None
    assert "nativeRequest" not in result.model_dump(by_alias=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("receipt", [
    {}, None, [], {"bindingId": "binding-owner", "requestId": 0, "modelId": "opus"},
    {"bindingId": "binding-owner", "requestId": -1, "modelId": "opus"}, {"bindingId": "binding-owner", "requestId": True, "modelId": "opus"},
    {"bindingId": "binding-owner", "requestId": "7", "modelId": "opus"}, {"bindingId": "binding-owner", "requestId": 7.0, "modelId": "opus"},
    {"bindingId": "binding-owner", "requestId": 9007199254740992, "modelId": "opus"},
    {"bindingId": "binding-owner", "requestId": 7, "modelId": "sonnet"}, {"bindingId": "binding-owner", "requestId": 7, "modelId": ""},
    {"bindingId": "binding-owner", "requestId": 7, "modelId": "opus", "effort": "high"},
    {"bindingId": "binding-owner", "requestId": 7, "modelId": "opus", "effort": None},
])
async def test_malformed_or_different_direct_request_does_not_grant_correlation(receipt):
    _, bound, _ = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {"bindingId": "binding-owner", "requested": receipt}},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "acknowledged"
    assert result.native_request is None


@pytest.mark.asyncio
@pytest.mark.parametrize("receipt_effort,expected", [("high", True), ("low", False), (None, False)])
async def test_direct_request_effort_must_match_the_explicit_choice(receipt_effort, expected):
    catalog = copy.deepcopy(HEADED)
    catalog["modelCatalog"]["options"][0]["efforts"] = ["high"]
    receipt = {"bindingId": "binding-owner", "requestId": 8, "modelId": "opus"}
    if receipt_effort is not None:
        receipt["effort"] = receipt_effort
    _, bound, _ = client_for(catalog, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {"bindingId": "binding-owner", "requested": receipt}},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus", effort="high")
    assert (result.native_request is not None) is expected


@pytest.mark.asyncio
async def test_configured_model_proof_comes_from_direct_acp_setter_result_only():
    option = {**ACP["selectors"][0], "currentValue": "m/b"}
    _, bound, _ = client_for(ACP, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"configOptions": [option]},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b", config_id="provider-model")
    assert result.configured.model_dump(by_alias=True) == {"configId": "provider-model", "value": "m/b"}
    assert result.native_request is None
    assert result.catalog.configured[0].value == "m/a"
    from lens_nexus_plugin.bridge_models import NexusConfigureModelResult
    wire = NexusConfigureModelResult.model_validate(result.model_dump(by_alias=True, exclude_unset=True)).model_dump(by_alias=True)
    assert wire["configured"] == {"configId": "provider-model", "value": "m/b"}
    assert "nativeRequest" not in wire


@pytest.mark.asyncio
async def test_shared_configured_value_does_not_prove_this_acp_setter_acknowledgement():
    after = {**ACP, "configured": [{"configId": "provider-model", "value": "m/b"}]}
    _, bound, _ = client_for(ACP, after=after)
    result = await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b")
    assert result.catalog.configured[0].value == "m/b"
    assert result.configured is None


@pytest.mark.asyncio
@pytest.mark.parametrize("changes", [
    {"id": "other"}, {"currentValue": "m/a"}, {"currentValue": True},
    {"category": "other"}, {"type": "boolean"}, {"options": None},
    {"options": [{"value": 1, "name": "Invalid"}]},
])
async def test_malformed_or_foreign_direct_acp_result_does_not_grant_configured_proof(changes):
    option = {**ACP["selectors"][0], "currentValue": "m/b", **changes}
    _, bound, _ = client_for(ACP, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"configOptions": [option]},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b")
    assert result.configured is None


@pytest.mark.asyncio
async def test_duplicate_direct_acp_selector_does_not_grant_configured_proof():
    option = {**ACP["selectors"][0], "currentValue": "m/b"}
    _, bound, _ = client_for(ACP, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"configOptions": [option, option]},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b")
    assert result.configured is None


@pytest.mark.asyncio
@pytest.mark.parametrize("binding", [None, "", " ", 7, "a" * 257, "é" * 129])
async def test_malformed_direct_binding_never_grants_native_request_ownership(binding):
    _, bound, _ = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {
            "bindingId": "binding-owner", "requested": {"bindingId": binding, "requestId": 7, "modelId": "opus"},
        }},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.native_request is None


@pytest.mark.asyncio
async def test_legacy_receipt_without_binding_id_never_grants_own_correlation():
    _, bound, _ = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {
            "bindingId": "binding-owner", "requested": dict(requestId=7, modelId="opus"),
        }},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.status == "acknowledged"
    assert result.native_request is None
    assert "nativeRequest" not in result.model_dump(by_alias=True)


@pytest.mark.asyncio
async def test_direct_receipt_cannot_borrow_requested_fact_from_another_owner():
    _, bound, _ = client_for(HEADED, reply=lambda body: {
        "jsonrpc": "2.0", "id": body["id"], "result": {"modelSwitch": {
            "bindingId": "revived-owner", "requested": {
                "bindingId": "old-owner", "requestId": 1, "modelId": "opus",
            },
        }},
    })
    result = await bound.configure_model(runtime_id="r_target", revision=4, model_id="opus")
    assert result.native_request is None


@pytest.mark.asyncio
@pytest.mark.parametrize('current_binding', [None, 'revived-owner'])
async def test_displayed_native_owner_mismatch_refuses_before_post(current_binding):
    catalog = copy.deepcopy(HEADED)
    catalog['modelSwitch']['bindingId'] = current_binding
    _, bound, calls = client_for(catalog)
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id='displayed-owner')
    assert [call.method for call in calls] == ['GET']


@pytest.mark.asyncio
async def test_changed_owner_in_direct_receipt_is_unknown_without_adopting_its_id():
    catalog = copy.deepcopy(HEADED)
    catalog['modelSwitch']['bindingId'] = 'displayed-owner'
    _, bound, calls = client_for(catalog, reply=lambda body: {
        'jsonrpc': '2.0', 'id': body['id'], 'result': {'modelSwitch': {
            'bindingId': 'replacement-owner', 'requested': {
                'bindingId': 'replacement-owner', 'requestId': 1, 'modelId': 'opus',
            },
        }},
    })
    result = await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id='displayed-owner')
    assert result.status == 'unknown'
    assert result.native_request is None
    assert 'nativeRequest' not in result.model_dump(by_alias=True)
    assert [call.method for call in calls] == ['GET', 'POST', 'GET']
    assert 'nativeBindingId' not in json.loads(calls[1].content)['params']


@pytest.mark.asyncio
async def test_same_displayed_owner_direct_receipt_retains_own_correlation():
    catalog = copy.deepcopy(HEADED)
    catalog['modelSwitch']['bindingId'] = 'displayed-owner'
    _, bound, _ = client_for(catalog, reply=lambda body: {
        'jsonrpc': '2.0', 'id': body['id'], 'result': {'modelSwitch': {
            'bindingId': 'displayed-owner', 'requested': {
                'bindingId': 'displayed-owner', 'requestId': 1, 'modelId': 'opus',
            },
        }},
    })
    result = await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id='displayed-owner')
    assert result.status == 'acknowledged'
    assert result.native_request.binding_id == 'displayed-owner'


@pytest.mark.asyncio
@pytest.mark.parametrize('binding', ['', ' ', 7, 'a' * 257, 'é' * 129])
async def test_invalid_displayed_binding_refuses_without_catalog_or_mutation(binding):
    _, bound, calls = client_for(HEADED)
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id=binding)
    assert calls == []


@pytest.mark.asyncio
async def test_displayed_binding_limit_is_256_utf8_bytes():
    binding = 'é' * 128
    catalog = copy.deepcopy(HEADED)
    catalog['modelSwitch']['bindingId'] = binding
    _, bound, calls = client_for(catalog)
    await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id=binding)
    assert [call.method for call in calls] == ['GET', 'POST', 'GET']


@pytest.mark.asyncio
async def test_captured_owner_cannot_adopt_mixed_owner_direct_requested_fact():
    catalog = copy.deepcopy(HEADED)
    catalog['modelSwitch']['bindingId'] = 'displayed-owner'
    _, bound, _ = client_for(catalog, reply=lambda body: {
        'jsonrpc': '2.0', 'id': body['id'], 'result': {'modelSwitch': {
            'bindingId': 'displayed-owner', 'requested': {
                'bindingId': 'other-owner', 'requestId': 1, 'modelId': 'opus',
            },
        }},
    })
    result = await bound.configure_model(runtime_id='r_target', revision=4, model_id='opus', native_binding_id='displayed-owner')
    assert result.status == 'unknown'
    assert result.native_request is None


def _acp_with_options():
    catalog = copy.deepcopy(ACP)
    catalog["configOptions"] = [
        catalog["configOptions"][0],
        {"id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select",
         "currentValue": "high", "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]},
        {"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "default",
         "options": [{"value": "default", "name": "Default"}, {"value": "plan", "name": "Plan"}]},
    ]
    return catalog


@pytest.mark.asyncio
@pytest.mark.parametrize("config_id,value", [("thought_level", "low"), ("mode", "plan")])
async def test_acp_option_is_one_set_config_option_rpc(config_id, value):
    _, bound, calls = client_for(_acp_with_options())
    result = await bound.configure_option(runtime_id="r_target", revision=1, config_id=config_id, value=value)
    assert result.status == "acknowledged"
    assert result.method == "session/set_config_option"
    assert [request.method for request in calls] == ["GET", "POST", "GET"]
    assert json.loads(calls[1].content)["params"] == {
        "sessionId": "s_target", "configId": config_id, "value": value, "type": "select",
    }
    assert "private" not in result.model_dump_json()


@pytest.mark.asyncio
@pytest.mark.parametrize("change,kwargs", [
    ({}, {"runtime_id": "foreign"}), ({}, {"revision": 3}),
    ({}, {"config_id": "provider-model", "value": "m/b"}),  # model selectors stay on configure_model
    ({}, {"config_id": "missing"}), ({}, {"value": "xhigh"}),
    ({"methods": ["session/cancel"]}, {}), ({"availability": "unavailable"}, {}),
    ({"backend": "headed"}, {}),
])
async def test_unoffered_or_stale_options_never_dispatch(change, kwargs):
    _, bound, calls = client_for({**_acp_with_options(), **change})
    args = {"runtime_id": "r_target", "revision": 1, "config_id": "thought_level", "value": "low", **kwargs}
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_option(**args)
    assert [request.method for request in calls] == ["GET"]


@pytest.mark.asyncio
async def test_option_rejection_and_uncertain_delivery_never_retry():
    def rejected(body):
        return {"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32602, "message": "no"}}
    _, bound, calls = client_for(_acp_with_options(), reply=rejected)
    result = await bound.configure_option(runtime_id="r_target", revision=1, config_id="mode", value="plan")
    assert (result.status, result.error_code) == ("rejected", -32602)
    assert [request.method for request in calls].count("POST") == 1
    _, bound, calls = client_for(_acp_with_options(), reply=httpx.ConnectError("down"))
    result = await bound.configure_option(runtime_id="r_target", revision=1, config_id="mode", value="plan")
    assert result.status == "unknown"
    assert [request.method for request in calls].count("POST") == 1


@pytest.mark.asyncio
async def test_model_only_gate_still_allows_an_advertised_option():
    catalog = {**_acp_with_options(), "availability": "unavailable",
               "reason": "native_model_configuration_unverified"}
    _, bound, calls = client_for(catalog)
    result = await bound.configure_option(runtime_id="r_target", revision=1, config_id="mode", value="plan")
    assert result.status == "acknowledged"
    assert [request.method for request in calls] == ["GET", "POST", "GET"]
    # The model door stays shut under the same gate.
    _, bound, calls = client_for(catalog)
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_model(runtime_id="r_target", revision=1, model_id="m/b", config_id="provider-model")
    assert [request.method for request in calls] == ["GET"]


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [
    {"availability": "unavailable", "reason": "native_session_offline"},
    {"availability": "unsupported", "reason": None},
    {"availability": "unavailable", "reason": "native_model_configuration_unverified", "methods": ["session/cancel"]},
])
async def test_unproven_or_offline_options_never_dispatch(change):
    _, bound, calls = client_for({**_acp_with_options(), **change})
    with pytest.raises(NexusModelConfigureRefused):
        await bound.configure_option(runtime_id="r_target", revision=1, config_id="mode", value="plan")
    assert [request.method for request in calls] == ["GET"]
