import copy
import json
from pathlib import Path

import pytest

from lens_nexus.models.runtime_snapshot import parse_runtime_snapshot

FIXTURES = Path(__file__).parent / "fixtures"
WIRE = json.loads((FIXTURES / "runtime.snapshot.json").read_text())
RUNTIME = json.loads((FIXTURES / "runtime.telemetry.json").read_text())


def snapshot():
    row = copy.deepcopy(RUNTIME)
    row["agentId"] = "a_current"
    return {**WIRE[2], "runtimes": [row]}


def test_actual_server_fixtures_and_report_survive():
    for frame in [*WIRE[2:], snapshot()]:
        assert parse_runtime_snapshot(frame) == frame


@pytest.mark.parametrize("frame", WIRE[:2])
def test_client_frames_not_server_snapshots(frame):
    with pytest.raises(ValueError):
        parse_runtime_snapshot(frame)


@pytest.mark.parametrize("sequence", [0, -1, .5, True, "1", 2**53, None])
def test_sequence_strict_safe_positive(sequence):
    with pytest.raises(ValueError):
        parse_runtime_snapshot({**WIRE[2], "sequence": sequence})


@pytest.mark.parametrize("subscription", ["", "\u0085", "x\ny", "é" * 65, "\ud800"])
def test_invalid_subscription(subscription):
    with pytest.raises(ValueError):
        parse_runtime_snapshot({**WIRE[2], "subscriptionId": subscription})


def test_preserve_feff_utf8_max_and_unavailable_categories():
    for subscription in ["\ufeff", "é" * 64]:
        frame = {**WIRE[2], "subscriptionId": subscription, "sequence": 2**53 - 1}
        assert parse_runtime_snapshot(frame) == frame
    for reason in ["unauthorized", "notFound", "unavailable", "invalidSnapshot"]:
        frame = {**WIRE[3], "reason": reason}
        assert parse_runtime_snapshot(frame) == frame


@pytest.mark.parametrize("delta", [{"afterSeq": 1}, {"runtimes": None}, {"reason": "unavailable"}])
def test_snapshot_shape_strict(delta):
    with pytest.raises(ValueError):
        parse_runtime_snapshot({**WIRE[2], **delta})


def test_foreign_duplicate_and_bad_report_reject_entire_snapshot():
    frame = snapshot()
    row = frame["runtimes"][0]
    for rows in [[row, row], [{**row, "agentId": "foreign"}], [{**row, "modelReport": {**row["modelReport"], "reportRevision": 0}}]]:
        with pytest.raises(ValueError):
            parse_runtime_snapshot({**frame, "runtimes": rows})


def test_unknown_error_reason_and_detail_reject():
    for delta in [{"reason": "sql-secret"}, {"detail": "secret"}]:
        with pytest.raises(ValueError):
            parse_runtime_snapshot({**WIRE[3], **delta})


@pytest.mark.parametrize("presence", ["needs_setup", "not_responding"])
def test_health_presence_states_survive(presence):
    frame = snapshot()
    frame["runtimes"][0]["presence"] = presence
    assert parse_runtime_snapshot(frame) == frame
