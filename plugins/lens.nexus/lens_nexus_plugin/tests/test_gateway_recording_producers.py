"""Frozen producer documents stay neutral at the Gateway history page boundary."""

import copy
import hashlib
import json
from pathlib import Path

import pytest

from lens_nexus_plugin.gateway_recording import project_history


# Exact generic contract c61d407849225b6345a680ad43b34febdecf326e; no mutable checkout dependency.
FIXTURE = Path(__file__).with_name("fixtures") / "processing.producers.v1.json"
FIXTURE_SHA256 = "27502f6f928576ff226be0c7b807237daaf01a7cc0e96297ce68a7350f034c33"
CASES = json.loads(FIXTURE.read_bytes())
REPLACEMENTS = [case for case in CASES["valid"] if "replacement" in case]
BINDING = {"gateway": "http://localhost:19999", "agentId": "agent-a", "sessionId": "session-a"}


def producer_handoff(document, replacement=None, *, handler_applied=False):
    lane = {"agentId": BINDING["agentId"], "runtimeId": "runtime-a", "sessionId": BINDING["sessionId"]}
    prepared = {"protocol": "nexus.processing/v1", "invocationId": "producer-work",
                "generation": "program-v1", "event": "agent.output", "binding": copy.deepcopy(lane),
                "originalDocument": copy.deepcopy(document), "handlerApplied": handler_applied,
                "resolution": {"action": "continue", "document": copy.deepcopy(
                    document if replacement is None else replacement)}, "preparedDigest": "a" * 64}
    return {"protocol": "nexus.processing.handoff/v1", "handoffId": "producer-handoff",
            "invocationId": prepared["invocationId"], "generation": prepared["generation"],
            "event": prepared["event"], "binding": lane, "preparedDigest": prepared["preparedDigest"],
            "prepared": prepared, "core": {"kind": "stored", "receipt": {"workId": "producer-work"}},
            "destination": {"identity": "pact-recorder", "generation": "destination-v1"}}


def producer_page(handoff, *, expanded=False):
    payload = {"version": 1, "binding": copy.deepcopy(BINDING)}
    entry = {"revision": 7, "ordinal": 3, "branch_id": "main", "record": {
        "schema": "nexus.recording.processing.v1", "kind": "nexus.recording.processing.v1",
        "record_id": "processing-producer", "content_refs": [], "external_refs": [],
        "index_keys": ["source"], "payload": payload}}
    if expanded:
        # Model the checked Gateway expansion; Lens does not reconstruct/read native chunks.
        raw = (json.dumps(handoff, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode()
        payload.update(encoding="json-text", byteLength=len(raw), sha256=hashlib.sha256(raw).hexdigest(),
                       chunkIds=["processing-producer_0"])
        entry["processing"] = copy.deepcopy(handoff)
    else:
        payload["handoff"] = copy.deepcopy(handoff)
    return {"version": 1, "binding": copy.deepcopy(BINDING), "recordingId": "recording-producer",
            "nativeVersion": {"fileIdentity": "file-producer", "branchId": "main", "revision": 7},
            "records": [entry], "before": "opaque-before", "after": "opaque-after",
            "has_before": True, "has_after": False}


def assert_neutral_projection(handoff, *, expanded=False):
    page = producer_page(handoff, expanded=expanded)
    before = copy.deepcopy(page)
    result = project_history(page, BINDING)
    row, = result["events"]
    assert page == before
    assert row["evidence"]["entry"] == before["records"][0]
    assert row["evidence"]["label"] == "processing observation; outcome not inferred"
    assert row["role"] == "evidence" and row["tool"] is None and row["messageId"] is None
    assert row["id"].startswith("nexus-processing:v1:")
    assert not {"turnActive", "queue", "sourceSeq", "epoch", "cursor", "envelope"}.intersection(row)
    assert json.loads(row["text"].split("\n", 1)[1]) == handoff
    assert result["head"] == {"root_id": "file-producer", "revision": 7}
    assert result["cursors"] == {"before": {"row_id": "opaque-before"}, "after": {"row_id": "opaque-after"}}


def test_frozen_fixture_hash_and_inventory():
    assert hashlib.sha256(FIXTURE.read_bytes()).hexdigest() == FIXTURE_SHA256
    assert CASES["protocol"] == "nexus.processing/v1"
    assert len(CASES["valid"]) == 13 and len(REPLACEMENTS) == 5
    assert len(CASES["invalidDocuments"]) == 10 and len(CASES["invalidReplacements"]) == 19


@pytest.mark.parametrize("case", CASES["valid"], ids=lambda case: case["name"])
@pytest.mark.parametrize("handler_applied", [False, True])
@pytest.mark.parametrize("expanded", [False, True])
def test_every_producer_document_projects_without_outcome_inference(case, handler_applied, expanded):
    assert_neutral_projection(producer_handoff(case["document"], handler_applied=handler_applied), expanded=expanded)


@pytest.mark.parametrize("case", REPLACEMENTS, ids=lambda case: case["name"])
@pytest.mark.parametrize("expanded", [False, True])
def test_every_permitted_replacement_preserves_original_and_resolved(case, expanded):
    assert_neutral_projection(producer_handoff(case["document"], case["replacement"], handler_applied=True),
                              expanded=expanded)


@pytest.mark.parametrize("document", CASES["invalidDocuments"])
@pytest.mark.parametrize("side", ["original", "resolved", "both"])
def test_each_invalid_document_is_rejected_independently(document, side):
    valid = {"kind": "text", "data": {"text": ""}}
    handoff = producer_handoff(document if side != "resolved" else valid,
                               document if side != "original" else valid, handler_applied=True)
    with pytest.raises(ValueError):
        project_history(producer_page(handoff), BINDING)


@pytest.mark.parametrize("case", CASES["invalidReplacements"])
@pytest.mark.parametrize("expanded", [False, True])
def test_each_readonly_or_presence_changing_replacement_is_rejected(case, expanded):
    handoff = producer_handoff(case["original"], case["replacement"], handler_applied=True)
    with pytest.raises(ValueError):
        project_history(producer_page(handoff, expanded=expanded), BINDING)


@pytest.mark.parametrize("case", REPLACEMENTS, ids=lambda case: case["name"])
def test_no_handler_requires_unchanged_original_and_resolved(case):
    with pytest.raises(ValueError):
        project_history(producer_page(producer_handoff(case["document"], case["replacement"])), BINDING)


@pytest.mark.parametrize("value", ["", " \n\t\x00\x7f\u0085", "x" * 4097], ids=["empty", "control", "long"])
def test_tool_provider_strings_are_not_authority_tokens(value):
    assert_neutral_projection(producer_handoff({"kind": "tool_call", "data": {"id": value, "tool": value}}))


@pytest.mark.parametrize("key", ["title", "input", "output"])
@pytest.mark.parametrize("remove", [False, True])
def test_tool_editable_field_presence_is_immutable(key, remove):
    before = {"kind": "tool_call", "data": {"id": ""}}
    after = copy.deepcopy(before)
    after["data"][key] = None
    original, replacement = (after, before) if remove else (before, after)
    with pytest.raises(ValueError):
        project_history(producer_page(producer_handoff(original, replacement, handler_applied=True)), BINDING)


@pytest.mark.parametrize("document", [
    {"kind": "plan", "data": {"text": "", "entries": []}},
    {"kind": "tool_call", "data": {"id": ""}},
    {"kind": "turn_end", "data": {"reason": None}},
])
@pytest.mark.parametrize("before,after", [({}, {"metadata": None}), ({"metadata": None}, {}),
                                        ({"metadata": True}, {"metadata": 1})])
def test_other_metadata_remains_readonly(document, before, after):
    original, replacement = copy.deepcopy(document), copy.deepcopy(document)
    original["data"].update(before)
    replacement["data"].update(after)
    with pytest.raises(ValueError):
        project_history(producer_page(producer_handoff(original, replacement, handler_applied=True)), BINDING)


@pytest.mark.parametrize("path", [("handoffId",), ("invocationId",), ("generation",),
    ("binding", "agentId"), ("binding", "runtimeId"), ("binding", "sessionId"),
    ("destination", "identity"), ("destination", "generation")])
@pytest.mark.parametrize("invalid", ["", " ", "source\n", True])
def test_nexus_authority_tokens_remain_strict(path, invalid):
    handoff = producer_handoff({"kind": "plan", "data": {"text": ""}})
    target = handoff
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = invalid
    if path[0] in ("invocationId", "generation", "binding"):
        handoff["prepared"][path[0]] = copy.deepcopy(handoff[path[0]])
    with pytest.raises(ValueError):
        project_history(producer_page(handoff), BINDING)


@pytest.mark.parametrize("field", ["agentId", "sessionId"])
def test_foreign_exact_binding_is_rejected(field):
    handoff = producer_handoff({"kind": "turn_end", "data": {"reason": None}})
    handoff["binding"][field] = handoff["prepared"]["binding"][field] = "foreign"
    with pytest.raises(ValueError):
        project_history(producer_page(handoff), BINDING)


@pytest.mark.parametrize("invalid", [0, 1, "false", None])
def test_handler_applied_requires_boolean(invalid):
    handoff = producer_handoff({"kind": "plan", "data": {"text": ""}}, handler_applied=invalid)
    with pytest.raises(ValueError):
        project_history(producer_page(handoff), BINDING)


@pytest.mark.parametrize("invalid", [float("nan"), float("inf"), -float("inf"), -0.0, 2**53, -(2**53), "\ud800"])
def test_portable_numbers_and_unicode_remain_gated(invalid):
    handoff = producer_handoff({"kind": "turn_end", "data": {"metadata": invalid}})
    with pytest.raises(ValueError):
        project_history(producer_page(handoff), BINDING)


@pytest.mark.parametrize("levels", [61, 62])
def test_depth_boundary_remains_66(levels):
    # resolution.document.data.metadata starts at depth 5 (one below the original).
    nested = None
    for _ in range(levels):
        nested = [nested]
    handoff = producer_handoff({"kind": "turn_end", "data": {"metadata": nested}})
    if levels == 61:
        assert_neutral_projection(handoff, expanded=True)
    else:
        with pytest.raises(ValueError):
            project_history(producer_page(handoff, expanded=True), BINDING)
