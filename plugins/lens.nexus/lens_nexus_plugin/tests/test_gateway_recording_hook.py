"""Plain agent-hook evidence is read-only, exact-bound and never a Core receipt."""

import copy
import json

import pytest

from lens_nexus_plugin.gateway_recording import _recording_warning, project_history


BINDING = {"gateway": "http://gateway", "agentId": "agent-one", "sessionId": "session-one"}
SCHEMA = "nexus.recording.hook.v1"
DOCUMENTS = [
    {"kind": "text", "data": {"text": "", "image": {"data": "AA=="}, "optional": None}},
    {"kind": "thinking", "data": {"text": "🦀"}},
    {"kind": "thinking", "data": {"text": "", "status": "compaction", "phase": "pre"}},
    {"kind": "compaction", "data": {"operationId": "cmp-test", "phase": "cleared", "source": "claude-hook"}},
    {"kind": "user_input", "data": {"text": "source input"}},
    {"kind": "tool_call", "data": {"id": "\n", "status": "failed", "output": "", "content": []}},
    {"kind": "plan", "data": {"text": "delta"}},
    {"kind": "plan", "data": {"text": "", "entries": []}},
    {"kind": "commands", "data": {"commands": []}},
    {"kind": "turn_end", "data": {"reason": "source ended"}},
    {"kind": "turn_end", "data": {"status": "failed", "error": "source error", "errorDetails": None}},
]


def hook_page(document=None, *, chunked=False):
    event = {"protocol": "nexus.agent-hook/v1", "invocationId": "hook-one",
             "binding": {"agentId": BINDING["agentId"], "runtimeId": "runtime-one", "sessionId": BINDING["sessionId"]},
             "document": copy.deepcopy(DOCUMENTS[0] if document is None else document)}
    payload = {"version": 1, "binding": copy.deepcopy(BINDING), "generation": "callback-one"}
    entry = {"revision": 7, "ordinal": 2 if chunked else 0, "branch_id": "main", "record": {
        "schema": SCHEMA, "kind": SCHEMA, "record_id": "hook-record-one", "payload": payload,
        "content_refs": [], "external_refs": [], "index_keys": ["hook-source"]}}
    if chunked:
        # Gateway has verified native fragments; Lens never fetches or decodes them.
        payload.update(encoding="json-text", byteLength=1024, sha256="a" * 64, chunkIds=["hook-part-0", "hook-part-1"])
        entry["hook"] = event
    else:
        payload["event"] = event
    return {"version": 1, "binding": copy.deepcopy(BINDING), "recordingId": "hook-recording",
            "nativeVersion": {"fileIdentity": "hook-file", "branchId": "main", "revision": 7},
            "records": [entry], "before": "opaque-before", "after": "opaque-after",
            "has_before": True, "has_after": False}


@pytest.mark.parametrize("document", DOCUMENTS)
@pytest.mark.parametrize("chunked", [False, True])
def test_hook_documents_preserve_exact_evidence_without_control_effects(document, chunked):
    page = hook_page(document, chunked=chunked)
    before = copy.deepcopy(page)
    result = project_history(page, BINDING)
    row, = result["events"]
    assert page == before
    assert row["evidence"]["entry"] == before["records"][0]
    assert row["evidence"]["label"] == "agent hook observation; Core storage and outcome not inferred"
    assert row["id"].startswith("nexus-hook:v1:") and row["id"] == row["occurrenceId"]
    assert row["role"] == "evidence" and row["tool"] is None and row["messageId"] is None
    event = json.loads(row["text"].split("\n", 1)[1])
    assert event["document"] == document
    assert not {"core", "preparedDigest", "sourceSeq", "epoch", "cursor", "envelope", "turnActive", "queue"}.intersection(event)
    assert not {"turnActive", "queue", "sourceSeq", "epoch", "cursor", "envelope"}.intersection(row)
    assert result["cursors"] == {"before": {"row_id": "opaque-before"}, "after": {"row_id": "opaque-after"}}
    assert result["head"] == {"root_id": "hook-file", "revision": 7}
    assert result["recording_mode"] == "gateway"


def test_inline_hook_optional_expansion_is_exact_not_a_second_authority():
    page = hook_page()
    entry = page["records"][0]
    entry["hook"] = copy.deepcopy(entry["record"]["payload"]["event"])
    assert project_history(page, BINDING)["events"][0]["evidence"]["entry"] == entry
    entry["hook"]["document"]["data"]["optional"] = False
    with pytest.raises(ValueError):
        project_history(page, BINDING)


@pytest.mark.parametrize("chunked", [False, True])
def test_review_dedicated_compaction_must_have_its_native_key(chunked):
    with pytest.raises(ValueError):
        project_history(hook_page({"kind": "compaction", "data": {"phase": "started"}}, chunked=chunked), BINDING)


@pytest.mark.parametrize("data", [
    {"operationId": "", "phase": "started"},
    {"operationId": 1, "phase": "started"},
    {"operation_id": "cmp-test", "phase": "started"},
    {"operationId": "cmp-test"},
    {"operationId": "cmp-test", "phase": "pre"},
    {"operationId": "cmp-test", "phase": " STARTED "},
])
@pytest.mark.parametrize("chunked", [False, True])
def test_dedicated_compaction_requires_exact_gateway_fields(data, chunked):
    with pytest.raises(ValueError):
        project_history(hook_page({"kind": "compaction", "data": data}, chunked=chunked), BINDING)


@pytest.mark.parametrize("path,value", [
    (("protocol",), "nexus.processing.handoff/v1"),
    (("invocationId",), ""), (("invocationId",), "bad\nidentity"),
    (("binding", "agentId"), "other"), (("binding", "sessionId"), "other"),
    (("binding", "runtimeId"), ""), (("binding", "runtimeId"), True),
    (("document", "kind"), "unknown"), (("document", "data"), []),
    (("document", "data", "text"), None),
    (("core",), {"kind": "stored", "receipt": {"invented": True}}),
    (("preparedDigest",), "a" * 64), (("document", "purpose"), "prompt"),
])
@pytest.mark.parametrize("chunked", [False, True])
def test_hook_rejects_invalid_or_invented_event_authority(path, value, chunked):
    page = hook_page(chunked=chunked)
    entry = page["records"][0]
    target = entry["hook"] if chunked else entry["record"]["payload"]["event"]
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(ValueError):
        project_history(page, BINDING)


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -0.0, 2**53, "\ud800", {1: "non-string key"}])
def test_hook_rejects_nonportable_json(value):
    page = hook_page()
    page["records"][0]["record"]["payload"]["event"]["document"]["data"]["optional"] = value
    with pytest.raises(ValueError):
        project_history(page, BINDING)


def test_hook_depth_bound_matches_the_live_event_not_the_old_handoff():
    page = hook_page()
    data = page["records"][0]["record"]["payload"]["event"]["document"]["data"]
    nested = 0
    for _ in range(61):
        nested = [nested]
    data["nested"] = nested  # event -> document -> data -> nested = depth 64.
    project_history(page, BINDING)
    data["nested"] = [nested]
    with pytest.raises(ValueError):
        project_history(page, BINDING)


@pytest.mark.parametrize("field,value", [
    ("generation", ""), ("generation", "bad\nidentity"), ("version", True),
    ("binding", {**BINDING, "agentId": "other"}), ("preparedDigest", "a" * 64),
])
def test_hook_rejects_invalid_payload(field, value):
    page = hook_page()
    page["records"][0]["record"]["payload"][field] = value
    with pytest.raises(ValueError):
        project_history(page, BINDING)


@pytest.mark.parametrize("field,value", [
    ("encoding", "bytes"), ("byteLength", True), ("byteLength", 0), ("byteLength", 8 * 1024 * 1024 + 1),
    ("sha256", "not-a-digest"), ("chunkIds", []), ("chunkIds", ["same", "same"]),
    ("chunkIds", ["bad\nid"]), ("chunkIds", [f"part-{index}" for index in range(65)]),
])
def test_hook_rejects_invalid_chunk_manifest(field, value):
    page = hook_page(chunked=True)
    page["records"][0]["record"]["payload"][field] = value
    with pytest.raises(ValueError):
        project_history(page, BINDING)


def test_hook_manifest_requires_gateway_expansion_and_does_not_accept_fragment_rows():
    page = hook_page(chunked=True)
    del page["records"][0]["hook"]
    with pytest.raises(ValueError):
        project_history(page, BINDING)
    page = hook_page()
    page["records"][0]["record"].update(schema="nexus.recording.hook.chunk.v1", kind="nexus.recording.hook.chunk.v1")
    with pytest.raises(ValueError):
        project_history(page, BINDING)


@pytest.mark.parametrize("schema", ["nexus.recording.processing.v1", "nexus.recording.evidence.v1"])
def test_hook_cannot_be_relabelled_as_old_evidence(schema):
    page = hook_page()
    page["records"][0]["record"].update(schema=schema, kind=schema)
    with pytest.raises(ValueError):
        project_history(page, BINDING)


def hook_status(state="waiting", error=None):
    return {"version": 1, "mode": "hook", "binding": copy.deepcopy(BINDING), "state": state, "error": error}


@pytest.mark.parametrize("state", ["configured", "waiting", "active", "stopped"])
def test_hook_health_without_destination_is_not_commit_or_subscriber_evidence(state):
    assert _recording_warning(hook_status(state), BINDING) == ("Gateway recording stopped" if state == "stopped" else None)


@pytest.mark.parametrize("state", ["retryable", "terminal", "unavailable"])
def test_hook_failure_health_is_visible(state):
    assert _recording_warning(hook_status(state, "hook_unavailable"), BINDING) == f"Gateway recording {state}: hook_unavailable"


@pytest.mark.parametrize("change", [
    {"destination": {"identity": "pact", "generation": "not-hook-authority"}},
    {"binding": {**BINDING, "sessionId": "other"}}, {"version": True}, {"state": "recording"},
    {"error": "failure_on_ready_state"}, {"state": "terminal"},
    {"state": "unavailable", "error": "secret/detail"}, {"state": "retryable", "error": "x" * 81},
])
def test_hook_health_rejects_invalid_fields_and_binding(change):
    with pytest.raises(ValueError):
        _recording_warning({**hook_status(), **change}, BINDING)
