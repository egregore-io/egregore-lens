import hashlib
import json
import sys
from pathlib import Path

import pytest
from pydantic import ValidationError
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lens_build_queue.backend import Query, attribute_route_tickets, latest_chip, list_runs
sys.path.pop(0)


def record(path: Path, **fields):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(fields))


def test_exact_multiple_refs_and_host_receipt(tmp_path):
    run = "a" * 32
    record(tmp_path / "routes" / run / "route.json", tickets=["T-12", "T-97"], runId=run,
           state="CLOUD_COMPLETE", exitCode=1, label="renderer", source={"sourceSha": "a"*40},
           cwd="/private", commandDigest="never exposed")
    record(tmp_path / "buildbox" / "runs" / run / "receipt.json",
           attemptId=run, createdAt=10, updatedAt=23)
    assert list_runs(tmp_path, "T-1").runs == []
    snapshot = list_runs(tmp_path, "T-97")
    assert snapshot == list_runs(tmp_path, "T-12")
    row, = snapshot.runs
    assert (row.label, row.status, row.seconds) == ("renderer", "failed", 13)
    assert "private" not in snapshot.model_dump_json()
    assert "never exposed" not in snapshot.model_dump_json()


def test_running_colab_then_failure(tmp_path):
    run = "b" * 32
    job = hashlib.sha256(b"Builder\x00test").hexdigest()[:32]
    record(tmp_path / "routes" / run / "route.json", tickets=["T-1"], runId=run,
           state="COLAB_SEND_ARMED", actor={"name": "Builder"}, colabRequest={"requestId": "test"})
    path = tmp_path / "colab" / "jobs" / job / "job.json"
    record(path, jobId=job, owner="Builder", state="running")
    assert list_runs(tmp_path, "T-1").runs[0].status == "running"
    record(path, jobId=job, owner="Builder", state="failed", result={"testTotals": {"passed": 7, "failed": 1}})
    row, = list_runs(tmp_path, "T-1").runs
    assert (row.status, row.passed, row.failed) == ("failed", 7, 1)


def test_bad_input_and_symlinks(tmp_path):
    with pytest.raises(ValidationError):
        Query(ticket="../secret")
    run = "c" * 32
    record(tmp_path / "other", runId=run, tickets=["T-1"], state="REJECTED")
    folder = tmp_path / "routes" / run
    folder.mkdir(parents=True)
    (folder / "route.json").symlink_to(tmp_path / "other")
    assert list_runs(tmp_path, "T-1").runs == []


def test_section10_bq_attribution_precedence_and_latest_chip(tmp_path):
    # Branch fallback when explicit tickets missing
    run_branch = "d" * 32
    record(
        tmp_path / "routes" / run_branch / "route.json",
        runId=run_branch,
        state="CLOUD_COMPLETE",
        exitCode=0,
        branch="fix/t42-slug-validator",
        source={"sourceSha": "1" * 40},
    )
    assert list_runs(tmp_path, "T-42").runs[0].status == "passed"
    chip = latest_chip(tmp_path, "T-42")
    assert chip is not None
    assert chip["kind"] == "build_run"
    assert chip["origin"] == "auto"
    assert "PASSED" in chip["label"]

    # Active ticket fallback when neither tickets nor branch ref present
    tickets, rule = attribute_route_tickets(
        {"runId": "e" * 32, "actor": {"name": "validator"}, "createdAt": 1000},
        active_ticket_resolver=lambda agent, ts_ms: "T-77" if agent == "validator" else None,
    )
    assert tickets == ["T-77"]
    assert rule == "active_ticket"
