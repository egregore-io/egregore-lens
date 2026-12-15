"""Real Board links, Git main and independent C45 history on a disposable project."""
from copy import deepcopy
import json

import pytest

from lens.domains.board import store
from lens.domains.projects import docs, guide_pipeline as pipeline
from lens.domains.projects.guide_replay import replay_requests
from lens.domains.projects.guide_updates import read_artifact
from lens.domains.projects.tests.test_guide_replay import replay_case  # noqa: F401
from lens.domains.projects.tests.test_nerve_pages import _ok, _write, project  # noqa: F401
from lens.domains.projects.tests.test_coverage_sources import _git
from lens.domains.projects.tests.test_page_coverage import _read, guides  # noqa: F401


@pytest.fixture
def job(project, replay_case, guides):
    root, merge, _, rule = replay_case
    user = rule["guides"][0]
    user["verification_ref"] = "verified-123"
    rule["guides"].append(dict(user, audience="developer", slug="developer"))
    rule.update(commit=merge["toRef"], policy="generated")
    delivery, = replay_requests(project, [rule])
    assert delivery["state"] == "verified"
    return delivery["request"]


def test_preview_proposal_pause_and_recovery(project, job, monkeypatch):
    events = store.list_events(job["ticket_id"])
    trial = dict(job, policy="preview", operation_id="preview")
    preview = pipeline.run_update(**trial)
    assert preview["state"] == "preview"
    assert "Implementation" in preview["plans"][0]["content"]
    assert "Start a session" in preview["plans"][1]["content"]
    proposal = deepcopy(job)
    proposal["guides"][0]["proposal"] = "This is inferred."
    proposal["operation_id"] = "proposal"
    assert pipeline.run_update(**proposal)["state"] == "pending_review"
    assert not pipeline._current(project, "developer")[0]
    pipeline.pause_generation(project, True)
    assert pipeline.run_update(**job)["state"] == "paused"
    assert not _read(project)["rows"]
    assert {r["state"] for r in pipeline.outstanding_runs(project)} == {"paused", "pending_review"}
    assert "This is inferred." not in json.dumps(pipeline.outstanding_runs(project))
    pipeline.pause_generation(project, False)
    writer = docs._write_document
    saves = []

    def interrupt(body, handle):
        saves.append(body.slug)
        writer(body, handle)
        raise InterruptedError

    monkeypatch.setattr(docs, "_write_document", interrupt)
    with pytest.raises(InterruptedError):
        pipeline.run_update(**job)
    assert saves == ["developer"] and not _read(project)["rows"]
    _, first, _ = pipeline._current(project, "developer")
    monkeypatch.setattr(docs, "_write_document", writer)
    result = pipeline.run_update(**job)
    assert result["state"] == "published", result.get("reason")
    assert pipeline._current(project, "developer")[1] == first
    assert pipeline.run_update(**job) == result
    row, = _read(project)["rows"]
    assert row["state"] == "covered" and all(g["changed"] for g in row["guides"])
    assert store.list_events(job["ticket_id"]) == events
    assert store.get_item(job["ticket_id"])["status"] == "done"
    with pytest.raises(ValueError, match="changed"):
        pipeline.run_update(**dict(job, feature="Different"))


def test_missing_links_and_verification_never_write(project, job, replay_case):
    no_pass = deepcopy(job)
    no_pass["guides"][-1]["verification_ref"] = None
    assert pipeline.run_update(**dict(no_pass, operation_id="bad"))["state"] == "failed_verification"
    store.remove_link(item_id=job["ticket_id"], link_id=replay_case[2]["id"])
    assert pipeline.run_update(**job)["state"] == "missing_evidence"
    assert not pipeline._current(project, "developer")[0] and not _read(project)["rows"]


def test_manual_paragraph_old_delivery_and_compare_before_write(project, job, replay_case):
    job["guides"] = job["guides"][1:]
    result = pipeline.run_update(**job)
    assert result["state"] == "published", result.get("reason")
    spec, = job["guides"]
    digest, _, text = pipeline._current(project, "identity")
    spec.update(base_sha256=digest, expected_block_sha256=result["guides"][0]["block"]["sha256"])
    stale = dict(job, operation_id="stale", release="2")
    _write(project, "docs", "identity", text + "\nKeep this human paragraph.\n")
    assert pipeline.run_update(**stale)["state"] == "conflict"
    root = replay_case[0]
    later = _git(root, "rev-parse", "HEAD")
    store.add_link(from_id=job["ticket_id"], kind="implemented_in", to_type="merge_commit",
                   to_ref=later, expected_project_id=project)
    updated = deepcopy(job)
    updated.update(commit=later, release="2", operation_id="new")
    target = updated["guides"][0]
    target["base_sha256"] = pipeline._current(project, "identity")[0]
    for i, a in enumerate(target["artifacts"]):
        if a["role"] != "design":
            target["artifacts"][i] = read_artifact(root, path=a["ref"], commit=later, role=a["role"],
                excerpt="Later and unrelated main work" if a["role"] == "source" else a["excerpt"])
    published = pipeline.run_update(**updated)
    assert published["state"] == "published", published.get("reason")
    digest, revision, text = pipeline._current(project, "identity")
    assert "Later and unrelated main work" in text and text.endswith("Keep this human paragraph.\n")
    for g in (spec, target):
        g.update(base_sha256=digest, expected_block_sha256=published["guides"][0]["block"]["sha256"])
    assert pipeline.run_update(**dict(job, operation_id="old", release="3"))["state"] == "conflict"
    assert pipeline.run_update(**dict(updated, operation_id="same", release="3"))["state"] == "unchanged"
    assert pipeline._current(project, "identity")[1] == revision


def test_interruption_after_coverage_commit_and_pausing_preserve_published_guide(project, job, monkeypatch):
    record = pipeline.record_assessment

    def commit_then_interrupt(**args):
        result = record(**args)
        if args.get("preflight"):
            return result
        raise InterruptedError

    monkeypatch.setattr(pipeline, "record_assessment", commit_then_interrupt)
    with pytest.raises(InterruptedError):
        pipeline.run_update(**job)
    row, = _read(project)["rows"]
    original = pipeline._current(project, "identity")
    monkeypatch.setattr(pipeline, "record_assessment", record)
    assert pipeline.run_update(**job)["state"] == "published"
    pipeline.pause_generation(project, True)
    assert pipeline.run_update(**dict(job, operation_id="next", release="2"))["state"] == "paused"
    assert pipeline._current(project, "identity") == original
    assert _read(project)["rows"] == [row]
    assert [r["operation_id"] for r in pipeline.outstanding_runs(project)] == ["next"]


def test_real_event_to_preview_then_published_reconciliation(project, replay_case, guides):
    _, merge, _, rule = replay_case
    rule["commit"] = merge["toRef"]
    rule["guides"][0]["verification_ref"] = "verified-345"
    preview, = pipeline.process_guide_event(project, [rule], event=merge["event"])
    assert preview["state"] == "preview" and not _read(project)["rows"]
    rule["policy"] = "generated"
    published, = pipeline.process_guide_event(project, [rule], event=merge["event"])
    assert published["state"] == "published" and published["operation_id"] != preview["operation_id"]
    assert "Start a session" not in json.dumps(published)
    after = pipeline._current(project, "identity")
    replay, = pipeline.process_guide_event(project, [rule])
    assert published["operation_id"] == replay["operation_id"]
    assert replay["state"] == "published" and pipeline._current(project, "identity") == after
    assert len(_read(project)["rows"]) == 1
