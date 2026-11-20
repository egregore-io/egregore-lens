import copy
import json
from pathlib import Path

import pytest
from pydantic import ValidationError
from lens_nexus.models.agents import Runtime
from lens_nexus_plugin.bridge_models import NexusRuntime

FIXTURE = json.loads((Path(__file__).parent / "fixtures/runtime.telemetry.json").read_text())
LAST_RESPONSE = json.loads((Path(__file__).parent / "fixtures/runtime.last-response-usage.json").read_text())
LAST_PROMPT = json.loads((Path(__file__).parent / "fixtures/runtime.last-prompt-usage.json").read_text())
RAW_CASES = json.loads((Path(__file__).parent / "fixtures/model-report-validation.json").read_text())["observations"]

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
@pytest.mark.parametrize("case", RAW_CASES, ids=lambda case: case["name"])
def test_shared_raw_model_observation_cases(model, case):
    observation = json.loads(case["raw"])
    wire = copy.deepcopy(FIXTURE)
    wire["modelReport"]["configured"] = {"status": "observed", "capability": "supported", "observation": observation}
    if case["valid"]:
        parsed = model.model_validate(wire).model_dump(by_alias=True, exclude_none=True)
        assert parsed["modelReport"]["configured"]["observation"] == case.get("canonical", observation)
    else:
        with pytest.raises(ValidationError):
            model.model_validate(wire)

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
def test_runtime_report_survives_sdk_and_bridge(model):
    result = model.model_validate(FIXTURE).model_dump(by_alias=True, exclude_none=True)
    assert result["modelReport"] == FIXTURE["modelReport"]


@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
@pytest.mark.parametrize("fixture", [LAST_RESPONSE, LAST_PROMPT], ids=["lastResponse", "lastPrompt"])
def test_latest_usage_preserves_exact_report_without_fabricated_turn_or_reset(model, fixture):
    result = model.model_validate(fixture).model_dump(by_alias=True, exclude_none=True)
    assert result["modelReport"] == fixture["modelReport"]
    usage = result["modelReport"]["telemetry"]["usage"]["observation"]
    assert usage["scope"] == fixture["modelReport"]["telemetry"]["usage"]["observation"]["scope"]
    assert not {"nativeTurnId", "resetId", "model"}.intersection(usage)
    assert [usage[key] for key in ("inputTokens", "cacheReadTokens", "outputTokens", "totalTokens")] == [120, 80, 30, 230]
    assert usage.get("reasoningTokens") == (12 if fixture is LAST_RESPONSE else None)
    assert usage.get("cacheWriteTokens") == (0 if fixture is LAST_PROMPT else None)


@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
@pytest.mark.parametrize("fixture", [LAST_RESPONSE, LAST_PROMPT], ids=["lastResponse", "lastPrompt"])
def test_latest_usage_zero_is_observed_but_missing_counters_are_not_zero(model, fixture):
    wire = copy.deepcopy(fixture)
    usage = wire["modelReport"]["telemetry"]["usage"]["observation"]
    counters = [key for key in usage if key.endswith("Tokens")]
    for key in counters:
        usage[key] = 0
    assert model.model_validate(wire).model_dump(by_alias=True, exclude_none=True)["modelReport"] == wire["modelReport"]
    for key in counters:
        del usage[key]
    with pytest.raises(ValidationError):
        model.model_validate(wire)


@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
def test_unknown_usage_scope_is_not_cumulative_fallback(model):
    wire = copy.deepcopy(LAST_RESPONSE)
    wire["modelReport"]["telemetry"]["usage"]["observation"]["scope"] = "futureUnknownScope"
    with pytest.raises(ValidationError):
        model.model_validate(wire)

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
@pytest.mark.parametrize("bad", [True, "7", -1, 0.5, 2**53, float("nan"), float("inf")])
def test_native_counters_are_not_coerced(model, bad):
    wire = copy.deepcopy(FIXTURE)
    wire["modelReport"]["telemetry"]["usage"]["observation"]["inputTokens"] = bad
    with pytest.raises(ValidationError):
        model.model_validate(wire)

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
def test_legacy_runtime_remains_valid_without_telemetry(model):
    wire = {"harness": "codex", "presence": "online", "model": "legacy"}
    assert model.model_validate(wire).model_dump(exclude_none=True) == wire

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
def test_telemetry_states_provenance_windows_and_tombstone_are_checked(model):
    for mutate in (
        lambda r: r["telemetry"]["context"]["observation"]["usedTokens"].pop("basis"),
        lambda r: r["telemetry"]["usage"]["observation"].update(scope="turn"),
        lambda r: r["telemetry"]["usage"].update(status="unknown"),
        lambda r: r["telemetry"]["usage"].update(capability="unsupported"),
        lambda r: r["telemetry"]["quota"]["observation"]["windows"].append(r["telemetry"]["quota"]["observation"]["windows"][0]),
        lambda r: r.update(reportRevision=True),
        lambda r: r.update(observerActive=1),
        lambda r: r.update(backend="unknown"),
    ):
        wire = copy.deepcopy(FIXTURE)
        mutate(wire["modelReport"])
        with pytest.raises(ValidationError):
            model.model_validate(wire)

@pytest.mark.parametrize("model", [Runtime, NexusRuntime])
def test_rust_unicode_and_signed_time_are_preserved(model):
    for valid in ["\ufeff", "🦀" * 256, " native/root "]:
        wire = copy.deepcopy(FIXTURE)
        metadata = wire["modelReport"]["telemetry"]["usage"]["observation"]["metadata"]
        metadata.update(nativeSessionId=valid, observedAt=-(2**53-1))
        assert model.model_validate(wire).model_dump(by_alias=True, exclude_none=True)["modelReport"] == wire["modelReport"]
    for invalid in ["\u0085", "\ud800", " ", "🦀" * 257]:
        wire = copy.deepcopy(FIXTURE)
        wire["modelReport"]["telemetry"]["usage"]["observation"]["metadata"]["nativeSessionId"] = invalid
        with pytest.raises(ValidationError):
            model.model_validate(wire)
