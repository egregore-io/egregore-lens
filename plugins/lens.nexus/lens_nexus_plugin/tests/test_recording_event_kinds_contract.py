"""T-1657 shared recording event-kind contract tests for Lens gateway_recording."""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path

import pytest

from lens_nexus_plugin import gateway_recording
from lens_nexus_plugin.gateway_recording import RECORDING_EVENT_KINDS, project_history
from lens_nexus_plugin.tests.test_gateway_recording import BINDING, page as evidence_page, processing_handoff, processing_page
from lens_nexus_plugin.tests.test_gateway_recording_hook import BINDING as HOOK_BINDING, hook_page

CONTRACT_PATH = Path(gateway_recording.__file__).with_name("recording_event_kinds.json")
CONTRACT_SHA256 = "fc554175ed802c65ee6af9b9eec2477bbf15edb577911947a0aec515fe3593cd"


def _load_contract() -> dict:
    raw = CONTRACT_PATH.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == CONTRACT_SHA256
    return json.loads(raw.decode("utf-8"))


def test_lens_contract_matches_pinned_digest_and_optional_sibling_nexus_repo() -> None:
    contract = _load_contract()
    assert contract["schema"] == "nexus.recording.event-kinds/v1"
    assert contract["version"] == 1
    assert RECORDING_EVENT_KINDS == frozenset(contract["kinds"].keys())
    assert RECORDING_EVENT_KINDS == frozenset(contract["samples"].keys())

    # When running in a multi-repo workspace where egregore-nexus has the canonical file,
    # assert byte-for-byte parity directly as well.
    repo_root = Path(__file__).resolve().parents[4]
    sibling_contract = (
        repo_root.parent
        / "egregore-nexus"
        / "core"
        / "crates"
        / "nexus-contracts"
        / "contracts"
        / "recording_event_kinds.json"
    )
    if sibling_contract.is_file():
        assert sibling_contract.read_bytes() == CONTRACT_PATH.read_bytes()


def test_every_contract_event_kind_projects_across_hook_processing_and_evidence_records() -> None:
    contract = _load_contract()
    for kind, sample in contract["samples"].items():
        assert sample["kind"] == kind

        # 1. nexus.recording.hook.v1
        h_page = hook_page(copy.deepcopy(sample))
        h_row, = project_history(h_page, HOOK_BINDING)["events"]
        assert h_row["evidence"]["kind"] == kind

        # 2. nexus.recording.processing.v1
        p_page = processing_page(document=copy.deepcopy(sample))
        p_row, = project_history(p_page, BINDING)["events"]
        assert p_row["evidence"]["kind"] == kind

        # 3. nexus.recording.evidence.v1
        e_page = evidence_page(kinds=(kind,))
        e_row, = project_history(e_page, BINDING)["events"]
        assert e_row["evidence"]["kind"] == kind

        # Mutating an undeclared field on any kind (including readonly kinds like delivery_status) fails.
        mutated = copy.deepcopy(sample)
        mutated["data"]["undeclaredContractField"] = "bad"
        handoff = processing_handoff(event="agent.output", document=copy.deepcopy(sample))
        handoff["prepared"]["resolution"]["document"] = mutated
        bad_page = processing_page(document=copy.deepcopy(sample))
        bad_page["records"][0]["record"]["payload"]["handoff"] = handoff
        with pytest.raises(ValueError):
            project_history(bad_page, BINDING)


def test_delivery_status_is_accepted_across_all_three_recording_schemas() -> None:
    """Regression guard for T-1653/T-1657: Lens must not reject saved delivery_status rows."""
    doc = {"kind": "delivery_status", "data": {"state": "in_context", "reason": "pact_recorded"}}
    assert project_history(hook_page(copy.deepcopy(doc)), HOOK_BINDING)["events"][0]["evidence"]["kind"] == "delivery_status"
    assert project_history(processing_page(document=copy.deepcopy(doc)), BINDING)["events"][0]["evidence"]["kind"] == "delivery_status"
    assert project_history(evidence_page(kinds=("delivery_status",)), BINDING)["events"][0]["evidence"]["kind"] == "delivery_status"


def test_unknown_event_kind_is_rejected_across_all_three_recording_schemas() -> None:
    unknown = {"kind": "unregistered_future_kind", "data": {}}
    with pytest.raises(ValueError, match="unknown record kind 'unregistered_future_kind'"):
        project_history(hook_page(copy.deepcopy(unknown)), HOOK_BINDING)
    with pytest.raises(ValueError, match="unknown record kind 'unregistered_future_kind'"):
        project_history(processing_page(document=copy.deepcopy(unknown)), BINDING)
    with pytest.raises(ValueError, match="unknown record kind 'unregistered_future_kind'"):
        project_history(evidence_page(kinds=("unregistered_future_kind",)), BINDING)


def test_validation_errors_report_specific_failure_reasons_instead_of_generic_binding() -> None:
    """Regression guard for T-1679: each _require failure reports its real cause."""
    # 1. Actual binding mismatch reports binding mismatch.
    wrong_binding = {**HOOK_BINDING, "sessionId": "s_other_session"}
    with pytest.raises(ValueError, match="binding mismatch"):
        project_history(hook_page({"kind": "text", "data": {"text": "hi"}}), wrong_binding)

    # 2. Unsupported schema reports the bad schema name, not binding mismatch.
    bad_schema_page = hook_page({"kind": "text", "data": {"text": "hi"}})
    bad_schema_page["records"][0]["record"]["schema"] = "nexus.recording.future.v9"
    with pytest.raises(ValueError, match="unsupported record schema 'nexus.recording.future.v9'"):
        project_history(bad_schema_page, HOOK_BINDING)

    # 3. Invalid compaction phase reports the phase error, not binding mismatch.
    with pytest.raises(ValueError, match="invalid compaction phase 'bogus'"):
        project_history(
            hook_page({"kind": "compaction", "data": {"operationId": "op-1", "phase": "bogus"}}),
            HOOK_BINDING,
        )

    # 4. Unknown kind with control chars is sanitized and still reports unknown record kind.
    with pytest.raises(ValueError, match="unknown record kind 'bad\\?kind'"):
        project_history(hook_page({"kind": "bad\nkind", "data": {}}), HOOK_BINDING)
