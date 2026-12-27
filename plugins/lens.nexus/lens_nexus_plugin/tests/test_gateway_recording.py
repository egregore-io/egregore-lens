"""Gateway mode never takes local storage authority; fake HTTP, no services."""
import asyncio
import copy
import json
import os
import subprocess
import sys
from types import SimpleNamespace
from pathlib import Path

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.tests import require_history_sdk
from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs, NexusSessionArtifactsArgs


BINDING = {"gateway": "http://localhost:19999", "agentId": "a_exact", "sessionId": "s_exact"}
REAL_HTTP_CLIENT = httpx.AsyncClient


@pytest.mark.parametrize("modern", [True, False])
def test_history_sdk_prefers_current_package_and_supports_legacy(monkeypatch, modern):
    from lens_nexus_plugin.gateway_recording import _history_sdk

    def sdk():
        return SimpleNamespace(BufferLimitError=BufferError, Client=object(), GatewayError=ValueError)

    current, legacy = sdk(), sdk()
    monkeypatch.setitem(sys.modules, "egregore.nexus", current if modern else None)
    monkeypatch.setitem(sys.modules, "egregore_nexus", legacy)
    assert _history_sdk()[1] is (current if modern else legacy).Client


def test_legacy_history_does_not_initialize_the_framework(tmp_path, monkeypatch):
    from lens_nexus_plugin.gateway_recording import _history_sdk

    parent = tmp_path / "egregore"
    parent.mkdir()
    (parent / "__init__.py").write_text("raise AssertionError('framework initialized')")
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.delitem(sys.modules, "egregore", raising=False)
    monkeypatch.delitem(sys.modules, "egregore.nexus", raising=False)
    legacy = SimpleNamespace(BufferLimitError=BufferError, Client=object(), GatewayError=ValueError)
    monkeypatch.setitem(sys.modules, "egregore_nexus", legacy)
    assert _history_sdk()[1] is legacy.Client
    assert "egregore" not in sys.modules


@pytest.fixture(autouse=True)
def isolate_http_and_auth_config(monkeypatch, tmp_path):
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    def forbidden(*_args, **_kwargs):
        raise AssertionError("unconfigured HTTP is forbidden in recording tests")
    monkeypatch.setattr(httpx, "AsyncClient", forbidden)


def mock_http(monkeypatch, handler):
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: REAL_HTTP_CLIENT(
        **{**kwargs, "transport": httpx.MockTransport(handler)}))


def page(kinds=("text", "text", "thinking", "tool_call", "plan", "commands", "user_input", "turn_end")):
    records = []
    for index, kind in enumerate(kinds, 1):
        records.append({"revision": index, "ordinal": 0, "branch_id": "main", "record": {
            "schema": "nexus.recording.evidence.v1", "kind": "nexus.recording.evidence.v1",
            "record_id": f"event_{index}", "content_refs": [], "external_refs": [], "index_keys": ["source"],
            "payload": {"version": 1, "binding": BINDING, "ordinal": index, "type": "occurrence",
                "source": {"type": "CUSTOM", "name": "nexus.recording.source", "value": {"daemonBootId": "boot"}},
                "envelope": {"epoch": "boot", "cursor": f"cursor-{index}", "event": {
                    "type": "agent.update", "kind": kind, "sessionId": "s_exact",
                    "data": {"streamEventId": index, "text": "equal", "output": "", "optional": None}}}}}})
    return {"version": 1, "binding": BINDING, "recordingId": "recording", "nativeVersion": {
        "fileIdentity": "file-1", "branchId": "main", "revision": len(records)}, "records": records,
        "before": "opaque-before", "after": "opaque-after", "has_before": True, "has_after": False}


def processing_handoff(event="agent.output", document=None):
    document = copy.deepcopy(document or {"kind": "text", "data": {
        "text": "", "optional": None, "image": {"mimeType": "image/png", "data": "AA=="}}})
    if event == "agent.input":
        document["purpose"] = "initial_prompt"
    resolved = copy.deepcopy(document)
    if document["kind"] == "text":
        resolved["data"]["text"] = "processed:🦀"
    lane = {"agentId": BINDING["agentId"], "runtimeId": "r_exact", "sessionId": BINDING["sessionId"]}
    prepared = {"protocol": "nexus.processing/v1", "invocationId": "work_1", "generation": "program_1",
        "event": event, "binding": copy.deepcopy(lane), "originalDocument": document,
        "resolution": {"action": "continue", "document": resolved}, "handlerApplied": True,
        "preparedDigest": "a" * 64}
    return {"protocol": "nexus.processing.handoff/v1", "handoffId": "handoff_1", "invocationId": "work_1",
        "generation": "program_1", "event": event, "binding": lane, "preparedDigest": "a" * 64,
        "prepared": prepared, "core": {"kind": "stored" if event == "agent.output" else "native_accepted",
            "receipt": {"workId": "work_1", "checkpoint": None}},
        "destination": {"identity": "pact", "generation": "destination_2"}}


def processing_page(*, event="agent.output", document=None, chunked=False):
    raw = page(("text",))
    raw["nativeVersion"]["revision"] = 7
    handoff = processing_handoff(event, document)
    payload = {"version": 1, "binding": copy.deepcopy(BINDING)}
    if chunked:
        payload.update(encoding="json-text", byteLength=1024, sha256="b" * 64, chunkIds=["chunk_0", "chunk_1"])
    else:
        payload["handoff"] = handoff
    entry = {"revision": 7, "ordinal": 3, "branch_id": "main", "record": {
        "schema": "nexus.recording.processing.v1", "kind": "nexus.recording.processing.v1",
        "record_id": "processing_1", "content_refs": [], "external_refs": [], "index_keys": ["source"],
        "payload": payload}}
    if chunked:
        entry["processing"] = handoff
    raw["records"] = [entry]
    return raw


@pytest.mark.parametrize("event", ["agent.input", "agent.output"])
@pytest.mark.parametrize("chunked", [False, True])
def test_direct_processing_preserves_full_handoff_without_source_fabrication(event, chunked):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page(event=event, chunked=chunked)
    before = copy.deepcopy(raw)
    result = project_history(raw, BINDING)
    assert raw == before
    row, = result["events"]
    assert row["id"].startswith("nexus-processing:v1:") and row["id"] == row["occurrenceId"]
    assert row["role"] == "evidence" and row["tool"] is None and row["messageId"] is None
    assert row["evidence"]["entry"] == before["records"][0]
    assert row["evidence"]["entry"]["ordinal"] == 3
    assert "ordinal" not in row["evidence"]["entry"]["record"]["payload"]
    assert not {"sourceSeq", "epoch", "cursor", "envelope"}.intersection(row)
    assert '"text": ""' in row["text"] and "processed:🦀" in row["text"]
    assert '"optional": null' in row["text"] and '"data": "AA=="' in row["text"]
    assert result["head"] == {"root_id": "file-1", "revision": 7}
    assert result["cursors"]["after"] == {"row_id": "opaque-after"}


@pytest.mark.parametrize("document", [
    {"kind": "tool_call", "data": {"id": "t1", "tool": "read", "status": "failed", "input": {}, "output": "", "locations": None}},
    {"kind": "plan", "data": {"entries": []}},
    {"kind": "commands", "data": {"commands": []}},
    {"kind": "thinking", "data": {"text": "", "optional": None}},
    {"kind": "user_input", "data": {"text": "🦀"}},
    {"kind": "turn_end", "data": {}},
])
def test_direct_processing_keeps_structured_documents_opaque_and_neutral(document):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page(document=document)
    row, = project_history(raw, BINDING)["events"]
    assert row["evidence"]["entry"] == raw["records"][0]
    assert row["role"] == "evidence" and row["tool"] is None


def test_processing_small_expansion_and_native_order_are_preserved():
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page()
    entry = raw["records"][0]
    entry["processing"] = copy.deepcopy(entry["record"]["payload"]["handoff"])
    second = copy.deepcopy(entry)
    second["ordinal"] = 4
    second["record"]["record_id"] = "processing_2"
    raw["records"].append(second)
    rows = project_history(raw, BINDING)["events"]
    assert [row["evidence"]["entry"]["ordinal"] for row in rows] == [3, 4]
    assert rows[0]["id"] != rows[1]["id"]
    baseline = rows[0]["id"]
    raw["records"].pop()
    raw["nativeVersion"]["fileIdentity"] = "replacement-file"
    assert project_history(raw, BINDING)["events"][0]["id"] != baseline
    raw["records"].append(second)
    raw["records"].reverse()
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("rejected", [False, True])
def test_processing_identity_and_rejected_input_remain_neutral(rejected):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page(event="agent.input")
    handoff = raw["records"][0]["record"]["payload"]["handoff"]
    prepared = handoff["prepared"]
    prepared["resolution"]["document"] = copy.deepcopy(prepared["originalDocument"])
    prepared["handlerApplied"] = rejected
    if rejected:
        prepared["resolution"].update(action="reject_input", rejectionReason="not permitted")
        handoff["core"]["kind"] = "rejected"
    row, = project_history(raw, BINDING)["events"]
    assert row["evidence"]["entry"] == raw["records"][0]
    assert row["role"] == "evidence" and row["tool"] is None
    assert "turnActive" not in row and "queue" not in row


@pytest.mark.parametrize("value", [True, 0, "", [], None])
def test_processing_optional_values_and_types_cannot_alias_source_metadata(value):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page()
    prepared = raw["records"][0]["record"]["payload"]["handoff"]["prepared"]
    prepared["originalDocument"]["data"]["optional"] = 1
    prepared["resolution"]["document"]["data"]["optional"] = value
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("mutate", [
    lambda handoff: handoff["prepared"]["resolution"]["document"]["data"].pop("output"),
    lambda handoff: handoff["prepared"]["resolution"]["document"]["data"].update(status="completed"),
    lambda handoff: handoff["prepared"].update(handlerApplied=False),
    lambda handoff: handoff["prepared"]["resolution"]["document"].update(purpose=None),
])
def test_processing_cannot_drop_empty_tool_output_or_forge_lifecycle(mutate):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page(document={"kind": "tool_call", "data": {"id": "t", "tool": "read", "output": "", "status": "failed"}})
    handoff = raw["records"][0]["record"]["payload"]["handoff"]
    handoff["prepared"]["resolution"]["document"]["data"]["output"] = "transformed"
    mutate(handoff)
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("number", [float("nan"), float("inf"), -0.0, 2**53])
def test_processing_rejects_nonportable_json_numbers(number):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page()
    raw["records"][0]["record"]["payload"]["handoff"]["core"]["receipt"]["counter"] = number
    with pytest.raises(ValueError): project_history(raw, BINDING)


def test_processing_rows_are_bound_to_exact_lane_and_separate_from_legacy_ids():
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page()
    baseline = project_history(raw, BINDING)["events"][0]["id"]
    changed = {**BINDING, "gateway": "http://other"}
    raw["binding"] = changed
    raw["records"][0]["record"]["payload"]["binding"] = changed
    assert project_history(raw, changed)["events"][0]["id"] != baseline
    legacy = page(("text",))
    legacy["records"][0]["record"]["record_id"] = "processing_1"
    assert project_history(legacy, BINDING)["events"][0]["id"] != baseline


@pytest.mark.parametrize("path,value", [
    (("protocol",), "wrong"), (("handoffId",), ""), (("invocationId",), "other"),
    (("generation",), "other"), (("event",), "agent.input"), (("preparedDigest",), "b" * 64),
    (("binding", "agentId"), "foreign"), (("binding", "runtimeId"), "foreign"),
    (("prepared", "binding", "sessionId"), "foreign"), (("prepared", "protocol"), "wrong"),
    (("prepared", "generation"), "other"), (("prepared", "handlerApplied"), 1),
    (("prepared", "originalDocument", "data", "text"), None),
    (("prepared", "resolution", "action"), "reject_input"),
    (("prepared", "resolution", "rejectionReason"), None),
    (("prepared", "resolution", "document", "kind"), "thinking"),
    (("core", "kind"), "native_accepted"), (("core", "receipt"), {}), (("core", "receipt"), []),
    (("destination", "generation"), 1), (("destination", "identity"), ""),
    (("unexpected",), True),
])
def test_processing_rejects_malformed_or_cross_identity_handoffs(path, value):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page()
    target = raw["records"][0]["record"]["payload"]["handoff"]
    for key in path[:-1]: target = target[key]
    target[path[-1]] = value
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("mutation", ["schema", "binding", "version", "ordinal", "missing_expansion",
    "wrong_expansion", "encoding", "length_bool", "length_float", "length_zero", "sha", "chunks_duplicate", "chunks_empty"])
def test_processing_manifest_and_expansion_fail_closed(mutation):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = processing_page(chunked=mutation != "wrong_expansion")
    entry = raw["records"][0]
    payload = entry["record"]["payload"]
    if mutation == "schema": entry["record"]["schema"] = "nexus.recording.evidence.v1"
    if mutation == "binding": payload["binding"]["sessionId"] = "foreign"
    if mutation == "version": payload["version"] = True
    if mutation == "ordinal": payload["ordinal"] = 7
    if mutation == "missing_expansion": del entry["processing"]
    if mutation == "wrong_expansion":
        entry["processing"] = copy.deepcopy(payload["handoff"])
        entry["processing"]["handoffId"] = "other"
    if mutation == "encoding": payload["encoding"] = "base64"
    if mutation == "length_bool": payload["byteLength"] = True
    if mutation == "length_float": payload["byteLength"] = 1024.0
    if mutation == "length_zero": payload["byteLength"] = 0
    if mutation == "sha": payload["sha256"] = "not-a-digest"
    if mutation == "chunks_duplicate": payload["chunkIds"] = ["chunk_0", "chunk_0"]
    if mutation == "chunks_empty": payload["chunkIds"] = []
    with pytest.raises(ValueError): project_history(raw, BINDING)


def test_legacy_schema_cannot_be_relabelled_as_direct_processing():
    from lens_nexus_plugin.gateway_recording import project_history
    raw = page(("text",))
    raw["records"][0]["record"].update(schema="nexus.recording.processing.v1", kind="nexus.recording.processing.v1")
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("event", ["agent.input", "agent.output"])
@pytest.mark.parametrize("chunked", [False, True])
def test_sdk_reads_direct_processing_only_through_bound_gateway(monkeypatch, event, chunked):
    require_history_sdk()
    instance = backend(monkeypatch)
    raw = processing_page(event=event, chunked=chunked)
    calls = []
    def request(request):
        calls.append(request)
        assert request.headers["authorization"] == "Bearer isolated-read-token"
        assert "cookie" not in request.headers
        assert request.url.params["agentId"] == BINDING["agentId"]
        assert request.url.params["expectedSessionId"] == BINDING["sessionId"]
        value = raw if request.url.path.endswith("/history") else {
            "version": 1, "binding": BINDING, "recordingId": "recording", "state": "stopped", "error": None, "receipt": None}
        return httpx.Response(200, json=value, headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    result = asyncio.run(instance.session_transcript(args(), None))
    assert result["events"][0]["evidence"]["entry"] == raw["records"][0]
    assert result["recording_warning"] == "Gateway recording stopped"
    assert {call.url.path for call in calls} == {
        "/api/v1/agent-sessions/s_exact/history", "/api/v1/agent-sessions/s_exact/recording"}
    assert len(calls) == 2 and all(call.method == "GET" for call in calls)
    assert instance._observers._recorder is None


def backend(monkeypatch):
    def forbidden(*_args, **_kwargs):
        raise AssertionError("Gateway mode touched local recorder/storage")
    monkeypatch.setattr(backend_module, "_make_pact_recorder", forbidden, raising=False)
    host = SimpleNamespace(storage=SimpleNamespace(get=lambda *_args: None), space=forbidden)
    result = backend_module.NexusBackend(host)
    async def resolve():
        return BINDING["gateway"], "storage"
    monkeypatch.setattr(result, "_resolve_gateway", resolve)
    monkeypatch.setattr(result, "_configured_bearer", lambda _url: "captured-token")
    # These are SDK/projection tests; actual auth exchange is exercised in
    # test_recording_auth.py. Never substitute a broad credential as fallback.
    async def acquire(_scope, is_current):
        assert await is_current()
        return SimpleNamespace(access_token="isolated-read-token")
    monkeypatch.setattr(result._recording_auth, "acquire", acquire)
    return result


def args(**extra):
    return NexusSessionTranscriptArgs(name="display-only", agentId="a_exact", sessionId="s_exact",
        expectedGatewayUrl=BINDING["gateway"], **extra)


@pytest.mark.parametrize("retired_mode", [None, "local", "gateway", "invalid"])
def test_gateway_startup_never_constructs_local_recorder_and_never_reads_local_artifacts(monkeypatch, retired_mode):
    if retired_mode is None:
        monkeypatch.delenv("LENS_NEXUS_RECORDING_MODE", raising=False)
    else:
        monkeypatch.setenv("LENS_NEXUS_RECORDING_MODE", retired_mode)
    instance = backend(monkeypatch)
    assert instance._observers._recorder is None
    from lens_nexus_plugin.bridge_models import NexusEmptyArgs
    from lens.plugin import PluginCommandError
    async def unavailable():
        raise PluginCommandError("Gateway unavailable", kind="config")
    monkeypatch.setattr(instance, "_resolve_gateway", unavailable)
    status = asyncio.run(instance.status(NexusEmptyArgs(), None))
    assert status.recording_mode == "gateway"
    with pytest.raises(Exception, match="unavailable.*Gateway|Gateway.*unavailable"):
        asyncio.run(instance.session_artifacts(NexusSessionArtifactsArgs(name="display-only"), None))


def test_manifest_does_not_grant_local_recording_authority():
    manifest = json.loads((Path(__file__).parents[2] / "lens-plugin.json").read_text())
    assert "pact" not in manifest.get("uses", [])
    assert "events:pact" not in manifest["capabilities"]
    assert not any(space["slug"] == "sessions" for space in manifest.get("dataSpaces", []))
    assert {"storage", "events:session-stream", "events:runtime-snapshot"} <= set(manifest["capabilities"])


@pytest.mark.parametrize("retired_mode", [None, "local", "gateway", "invalid"])
def test_new_reader_and_backend_start_without_any_native_package(retired_mode):
    script = '''
import importlib.abc, os, sys
class NoNative(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, *args):
        if fullname.split('.')[0] in {'pact', 'pactree', 'pact_native', '_pact_native'}:
            raise AssertionError('native import: ' + fullname)
sys.meta_path.insert(0, NoNative())
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.gateway_recording import project_history
class Host:
    def __getattr__(self, name): raise AssertionError('host access: ' + name)
assert NexusBackend(Host())._observers._recorder is None
assert 'lens_nexus_plugin.pact.pact_recorder' not in sys.modules
assert 'lens_nexus_plugin.pact.artifact_reader' not in sys.modules
'''
    env = os.environ.copy()
    env.pop("LENS_NEXUS_RECORDING_MODE", None)
    if retired_mode is not None:
        env["LENS_NEXUS_RECORDING_MODE"] = retired_mode
    # The plugin root, not the caller's cwd, puts lens_nexus_plugin on the
    # child's sys.path, so this passes from any working directory.
    plugin_root = Path(__file__).resolve().parents[2]
    result = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, env=env, timeout=10, cwd=plugin_root
    )
    assert result.returncode == 0, result.stderr


def test_gateway_projection_preserves_every_occurrence_and_exact_neutral_payload():
    from lens_nexus_plugin.gateway_recording import project_history
    raw = page()
    before = copy.deepcopy(raw)
    result = project_history(raw, BINDING)
    assert raw == before
    assert len(result["events"]) == 8
    assert len({row["occurrenceId"] for row in result["events"]}) == 8
    for row, record in zip(result["events"], raw["records"]):
        assert row["role"] == "evidence" and row["messageId"] is None and row["tool"] is None
        assert row["evidence"]["entry"] == record
        assert "sourceSeq" not in row
    assert "assembly unknown" in result["events"][0]["text"]
    assert '"output": ""' in result["events"][3]["text"]
    assert result["cursors"]["after"] == {"row_id": "opaque-after"}
    assert result["head"] == {"root_id": "file-1", "revision": 8}


@pytest.mark.parametrize("mutation", ["binding", "duplicate", "order"])
def test_corrupt_history_is_rejected_not_silently_deduplicated(mutation):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = page()
    if mutation == "binding": raw["binding"] = {**BINDING, "sessionId": "replacement"}
    if mutation == "duplicate": raw["records"][1]["record"]["record_id"] = "event_1"
    if mutation == "order": raw["records"].reverse()
    with pytest.raises(ValueError): project_history(raw, BINDING)


@pytest.mark.parametrize("field", ["page_version", "payload_version", "payload_ordinal"])
@pytest.mark.parametrize("value", [True, 1.0])
def test_evidence_protocol_integer_fields_reject_bool_and_float(field, value):
    from lens_nexus_plugin.gateway_recording import project_history
    raw = page(("text",))
    if field == "page_version": raw["version"] = value
    else: raw["records"][0]["record"]["payload"][field.removeprefix("payload_")] = value
    with pytest.raises(ValueError): project_history(raw, BINDING)


def test_gap_and_absent_output_are_preserved_without_invented_success():
    from lens_nexus_plugin.gateway_recording import project_history
    raw = page(("tool_call", "tool_call", "text"))
    del raw["records"][1]["record"]["payload"]["envelope"]["event"]["data"]["output"]
    raw["records"][2]["record"]["payload"].update(type="gap", source=None,
        predecessor=None, envelope={"event": {"type": "resync", "reason": "epoch_changed"}})
    result = project_history(raw, BINDING)
    assert result["events"][0]["evidence"]["entry"] == raw["records"][0]
    assert '"output": ""' in result["events"][0]["text"]
    assert '"output"' not in result["events"][1]["text"]
    assert "history incomplete" in result["events"][2]["text"]


def test_recording_status_failure_does_not_hide_committed_history(monkeypatch):
    require_history_sdk()
    instance = backend(monkeypatch)
    def request(request):
        if request.url.path.endswith("/recording"):
            return httpx.Response(503)
        return httpx.Response(200, json=page(), headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    result = asyncio.run(instance.session_transcript(args(), None))
    assert len(result["events"]) == 8
    assert "status unavailable" in result["recording_warning"]


@pytest.mark.parametrize("state,error,warning", [
    ("configured", None, None), ("waiting", None, None), ("active", None, None),
    ("retryable", "unavailable", "Gateway recording retryable: unavailable"),
    ("terminal", "integrity_failure", "Gateway recording terminal: integrity_failure"),
    ("unavailable", "configuration_unavailable", "Gateway recording unavailable: configuration_unavailable"),
    ("stopped", None, "Gateway recording stopped"),
])
def test_direct_hook_health_is_not_a_subscriber_pause(monkeypatch, state, error, warning):
    require_history_sdk()
    instance = backend(monkeypatch)
    raw = processing_page()
    status = {"version": 1, "mode": "direct", "binding": BINDING,
              "destination": {"identity": "pact", "generation": "v1"}, "state": state, "error": error}
    def request(request):
        return httpx.Response(200, json=raw if request.url.path.endswith("/history") else status,
            headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    result = asyncio.run(instance.session_transcript(args(), None))
    assert result["recording_warning"] == warning
    assert result["recording_status"] == status
    assert result["events"][0]["evidence"]["entry"] == raw["records"][0]


@pytest.mark.parametrize("mutation", ["version_bool", "foreign", "missing_destination", "bad_error", "false_healthy", "unknown_state"])
def test_invalid_direct_health_cannot_hide_saved_history_or_claim_healthy(monkeypatch, mutation):
    require_history_sdk()
    instance = backend(monkeypatch)
    status = {"version": 1, "mode": "direct", "binding": dict(BINDING),
              "destination": {"identity": "pact", "generation": "v1"}, "state": "active", "error": None}
    if mutation == "version_bool": status["version"] = True
    if mutation == "foreign": status["binding"]["sessionId"] = "foreign"
    if mutation == "missing_destination": del status["destination"]
    if mutation == "bad_error": status.update(state="terminal", error="private diagnostic should not appear")
    if mutation == "false_healthy": status.update(state="waiting", error="unavailable")
    if mutation == "unknown_state": status["state"] = "gap"
    def request(request):
        return httpx.Response(200, json=processing_page() if request.url.path.endswith("/history") else status,
            headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    result = asyncio.run(instance.session_transcript(args(), None))
    assert len(result["events"]) == 1
    # Generic SDK independently rejects version/binding before Lens sees them.
    expected = ("Gateway recording status unavailable: ProtocolError" if mutation in ("version_bool", "foreign")
                else "Gateway recording status invalid")
    assert result["recording_warning"] == expected
    assert result["recording_status"] is None


def test_real_generic_sdk_reads_exact_history_and_status_with_bound_bearer(monkeypatch):
    # The optional SDK is supplied via PYTHONPATH by this test invocation, not installed.
    require_history_sdk()
    instance = backend(monkeypatch)
    calls = []
    def request(request):
        calls.append(request)
        assert request.headers["authorization"] == "Bearer isolated-read-token"
        assert "cookie" not in request.headers
        assert request.url.params["agentId"] == "a_exact"
        assert request.url.params["expectedSessionId"] == "s_exact"
        value = page() if request.url.path.endswith("/history") else {
            "version": 1, "binding": BINDING, "recordingId": "recording", "state": "gap", "error": "source_gap", "receipt": None}
        return httpx.Response(200, json=value, headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    result = asyncio.run(instance.session_transcript(args(anchorRowId="opaque-after", direction="after"), None))
    assert len(result["events"]) == 8
    assert result["recording_warning"] == "Gateway recording gap: source_gap"
    assert {call.url.path for call in calls} == {"/api/v1/agent-sessions/s_exact/history", "/api/v1/agent-sessions/s_exact/recording"}
    history = next(call for call in calls if call.url.path.endswith("/history"))
    assert history.url.params["cursor"] == "opaque-after"


def test_scope_change_during_read_discards_old_result(monkeypatch):
    require_history_sdk()
    instance = backend(monkeypatch)
    def request(request):
        monkeypatch.setattr(instance, "_configured_bearer", lambda _url: "replacement-token")
        return httpx.Response(200, json=page(), headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})
    mock_http(monkeypatch, request)
    with pytest.raises(Exception, match="scope changed"):
        asyncio.run(instance.session_transcript(args(), None))


@pytest.mark.parametrize("failure", ["missing_sdk", "auth_unavailable", "missing_scope"])
def test_unavailable_never_falls_back_to_local_reader(monkeypatch, failure):
    instance = backend(monkeypatch)
    body = args()
    if failure == "missing_sdk":
        import sys
        monkeypatch.setitem(sys.modules, "egregore.nexus", None)
        monkeypatch.setitem(sys.modules, "egregore_nexus", None)
    if failure == "auth_unavailable":
        from lens_nexus_plugin.recording_auth import RecordingAuthError
        async def unavailable(*_args):
            raise RecordingAuthError("Gateway recording authentication unavailable")
        monkeypatch.setattr(instance._recording_auth, "acquire", unavailable)
    if failure == "missing_scope": body = NexusSessionTranscriptArgs(name="display-only")
    with pytest.raises(Exception, match="unavailable|exact"):
        asyncio.run(instance.session_transcript(body, None))


def test_gateway_503_recording_unavailable_preserves_status_and_code(monkeypatch):
    require_history_sdk()
    instance = backend(monkeypatch)

    def request_503(_request):
        return httpx.Response(
            503,
            json={"error": {"code": "recording_unavailable", "message": "recording service is unavailable"}},
        )

    mock_http(monkeypatch, request_503)
    with pytest.raises(Exception) as exc_info:
        asyncio.run(instance.session_transcript(args(), None))
    msg = str(exc_info.value)
    assert "503" in msg and "recording_unavailable" in msg, f"expected 503 + recording_unavailable, got: {msg}"

    def request_403(_request):
        return httpx.Response(
            403,
            json={"error": {"code": "forbidden", "message": "forbidden"}},
        )

    mock_http(monkeypatch, request_403)
    with pytest.raises(Exception) as exc_403:
        asyncio.run(instance.session_transcript(args(), None))
    msg_403 = str(exc_403.value)
    assert "403" in msg_403 and "503" not in msg_403 and "recording_unavailable" not in msg_403


def test_remote_node_binding_strips_node_for_wire_validation(monkeypatch):
    require_history_sdk()
    from lens_nexus_plugin.gateway_recording import read_history

    seen_nodes: list[str | None] = []

    def request_remote(request: httpx.Request) -> httpx.Response:
        seen_nodes.append(request.url.params.get("node"))
        if str(request.url.path).endswith("/recording"):
            return httpx.Response(
                200,
                json={
                    "version": 1,
                    "mode": "hook",
                    "binding": dict(BINDING),
                    "state": "active",
                    "error": None,
                },
                headers={"x-nexus-agent-id": BINDING["agentId"], "x-nexus-session-id": BINDING["sessionId"]},
            )
        return httpx.Response(
            200,
            json=page(),
            headers={"x-nexus-agent-id": BINDING["agentId"], "x-nexus-session-id": BINDING["sessionId"]},
        )

    mock_http(monkeypatch, request_remote)
    remote_binding = {**BINDING, "node": "other-computer"}
    res = asyncio.run(read_history(remote_binding, "tok", cursor=None, direction="before", limit=50))
    assert seen_nodes == ["other-computer", "other-computer"]
    assert res["recording_mode"] == "gateway"
    assert res["recording_warning"] is None


def test_project_history_carries_pact_created_at_ns_and_explicit_source():
    from lens_nexus_plugin.gateway_recording import project_history

    def hook_entry(rev: int, kind: str, data: dict, *, created_at_ns: int | None = None, on_record: bool = False):
        record = {
            "schema": "nexus.recording.hook.v1",
            "kind": "nexus.recording.hook.v1",
            "record_id": f"hook_{rev}",
            "content_refs": [],
            "external_refs": [],
            "index_keys": ["nexus-hook:test"],
            "payload": {
                "version": 1,
                "binding": copy.deepcopy(BINDING),
                "generation": "gen-1",
                "event": {
                    "protocol": "nexus.agent-hook/v1",
                    "invocationId": f"inv_{rev}",
                    "binding": {
                        "agentId": BINDING["agentId"],
                        "runtimeId": BINDING["sessionId"],
                        "sessionId": BINDING["sessionId"],
                    },
                    "document": {"kind": kind, "data": data},
                },
            },
        }
        entry = {"revision": rev, "ordinal": 0, "branch_id": "main", "record": record}
        if created_at_ns is not None:
            if on_record:
                record["created_at_ns"] = created_at_ns
            else:
                entry["created_at_ns"] = created_at_ns
        return entry

    # 1. Records stamped with PACT created_at_ns carry real epoch ms (never 0) and explicit source="pact".
    raw = {
        "version": 1,
        "binding": copy.deepcopy(BINDING),
        "recordingId": "rec_saved",
        "nativeVersion": {"fileIdentity": "pact_file_saved", "branchId": "main", "revision": 5},
        "records": [
            hook_entry(1, "user_input", {"clientMessageId": "cm_1", "text": "hello"}, created_at_ns=1_797_523_185_357_000_000),
            hook_entry(2, "text", {"itemId": "item_1", "text": "world"}, created_at_ns=1_797_523_186_123_456_789, on_record=True),
            # 2. Legacy record without created_at_ns correlates delivery_status ts/nativePosition.tsMs by clientMessageId.
            hook_entry(3, "user_input", {"clientMessageId": "cm_legacy", "text": "old question"}),
            hook_entry(4, "delivery_status", {
                "clientMessageId": "cm_legacy",
                "kind": "transcript_seen",
                "ts": 1_797_523_100_000,
                "nativePosition": {"index": 42, "tsMs": 1_797_523_100_500},
            }),
            # 3. Truly legacy record with neither created_at_ns nor delivery_status never hardcodes 0 (emits None) and still sets source="pact".
            hook_entry(5, "text", {"itemId": "item_legacy", "text": "ancient reply"}),
        ],
        "before": None,
        "after": None,
        "has_before": False,
        "has_after": False,
    }
    projected = project_history(raw, BINDING)
    events = projected["events"]
    assert len(events) == 5
    for ev in events:
        assert ev["source"] == "pact", f"missing explicit source='pact' on {ev['id']}"
        assert ev["when"] != 0, f"PACT projection must never hardcode when=0 on {ev['id']}"
    assert events[0]["when"] == 1_797_523_185_357
    assert events[1]["when"] == 1_797_523_186_123
    assert events[2]["when"] == 1_797_523_100_500
    assert events[3]["when"] == 1_797_523_100_500
    assert events[4]["when"] is None


def test_8353_1_project_history_reads_wire_safe_created_at_ms_and_string_ns():
    from lens_nexus_plugin.gateway_recording import project_history

    def hook_entry(rev: int, *, rec_extra: dict):
        record = {
            "schema": "nexus.recording.hook.v1",
            "kind": "nexus.recording.hook.v1",
            "record_id": f"hook_wire_{rev}",
            "content_refs": [],
            "external_refs": [],
            "index_keys": ["nexus-hook:test"],
            "payload": {
                "version": 1,
                "binding": copy.deepcopy(BINDING),
                "generation": "gen-1",
                "event": {
                    "protocol": "nexus.agent-hook/v1",
                    "invocationId": f"inv_wire_{rev}",
                    "binding": {
                        "agentId": BINDING["agentId"],
                        "runtimeId": BINDING["sessionId"],
                        "sessionId": BINDING["sessionId"],
                    },
                    "document": {"kind": "text", "data": {"text": f"msg {rev}"}},
                },
            },
            **rec_extra,
        }
        return {"revision": rev, "ordinal": 0, "branch_id": "main", "record": record}

    raw = {
        "version": 1,
        "binding": copy.deepcopy(BINDING),
        "recordingId": "rec_8353_1",
        "nativeVersion": {"fileIdentity": "pact_file_8353_1", "branchId": "main", "revision": 3},
        "records": [
            # Recorder 8.3.53.1 wire shape: decimal string created_at_ns + safe int created_at_ms.
            hook_entry(1, rec_extra={"created_at_ns": "1797552352586952924", "created_at_ms": 1_797_552_352_586}),
            # String created_at_ns alone (without created_at_ms) still converts cleanly.
            hook_entry(2, rec_extra={"created_at_ns": "1797552353999123456"}),
            # Explicit created_at_ns=None (pre-timestamp .pact file) yields None, never 0.
            hook_entry(3, rec_extra={"created_at_ns": None}),
        ],
        "before": None,
        "after": None,
        "has_before": False,
        "has_after": False,
    }
    projected = project_history(raw, BINDING)
    events = projected["events"]
    assert [ev["when"] for ev in events] == [1_797_552_352_586, 1_797_552_353_999, None]
    assert all(ev["source"] == "pact" for ev in events)
