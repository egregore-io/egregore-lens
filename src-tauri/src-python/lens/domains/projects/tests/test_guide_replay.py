"""Board deliveries and restarts reconcile against the same scoped Git facts."""
from copy import deepcopy
from hashlib import sha256

import pytest

from lens.bus.envelope import Envelope
from lens.domains.board import store
from lens.domains.projects.guide_replay import replay_requests
from lens.domains.projects.guide_updates import read_artifact
from lens.domains.projects.tests.test_coverage_sources import _git, _commit
from lens.domains.projects.tests.test_nerve_pages import _ok, project  # noqa: F401


@pytest.fixture
def replay_case(project, tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _commit(root, "base", "base")
    _git(root, "checkout", "-qb", "identity")
    _commit(root, "name.ts", "Your identity remains the same.")
    _commit(root, "name.test.ts", "Your sessions have a shared identity.")
    _git(root, "checkout", "-q", "main")
    _git(root, "merge", "-q", "--no-ff", "identity", "-m", "Identity")
    oid = _git(root, "rev-parse", "HEAD")
    _commit(root, "name.ts", "Later and unrelated main work")
    detail = _ok("projects.add_project_resource", {
        "project_id": project, "kind": "repo", "label": "Source", "path": str(root), "uri": root.as_uri(),
    })
    repository = next(row["id"] for row in detail["resources"] if row["label"] == "Source")
    ticket = store.create_item(title="Identity", status="done", project_id=project)["id"]
    merge = store.add_link(from_id=ticket, kind="implemented_in", to_type="merge_commit",
                           to_ref=oid, expected_project_id=project)
    raw = b"<button>Start a session</button>"
    digest = sha256(raw).hexdigest()
    approval = store.add_link(from_id=ticket, kind="documented_by", to_type="document",
                              to_ref="/private/design.html", to_version="v1", expected_project_id=project,
                              metadata={"docKind": "mockup", "sourceHash": digest, "approved": True})
    artifacts = [
        read_artifact(root, commit=oid, role="source", path="name.ts", excerpt="Your identity remains the same."),
        read_artifact(root, commit=oid, role="test", path="name.test.ts", excerpt="shared identity"),
        dict(ref=f"link:{approval['id']}", version="v1", role="design", excerpt="Start a session",
             raw=raw, sha256=digest),
    ]
    binding = dict(repository_id=repository, ticket_id=ticket, release="1", feature="Identity",
                   guides=[dict(slug="identity", audience="user", title="Your identity", agent="reviewer",
                                artifacts=artifacts, base_sha256=None, expected_block_sha256=None)])
    return root, merge, approval, binding


def test_real_event_hook_and_missed_delivery_produce_one_deterministic_request(project, replay_case):
    root, merge, approval, binding = replay_case
    ticket = binding["ticket_id"]
    events = store.list_events(ticket)
    untrusted = dict(merge["event"], type="item.created", key="wrong", payload={"commit": "0" * 40,
                                                                                "policy": "generated"})
    rows = [replay_requests(project, [binding], event=e)[0]
            for e in (untrusted, Envelope.from_wire(approval["event"]), {"eventId": merge["event"]["id"]}, None)]
    assert len({r["request"]["operation_id"] for r in rows}) == 1
    assert [r["event_id"] for r in rows] == [merge["event"]["id"], approval["event"]["id"],
                                             merge["event"]["id"], None]
    request = rows[0]["request"]
    assert request["commit"] == merge["toRef"] != _git(root, "rev-parse", "HEAD")
    assert request["policy"] == "preview" and request["ticket_id"] == ticket
    assert all(r["state"] == "verified" and r["request"] == request for r in rows)
    assert all("raw" not in a for a in request["guides"][0]["artifacts"] if a["role"] != "design")
    assert store.list_events(ticket) == events


def test_ignore_bogus_other_project_or_page_events(project, replay_case):
    _, merge, _, binding = replay_case
    event = merge["event"]
    page = store.add_link(from_id=binding["ticket_id"], kind="documented_by", to_type="document",
                          to_ref="docs/identity.md", expected_project_id=project)
    assert not replay_requests("other-project", [binding], event=event)
    for candidate in (dict(event, id="not-found"), {}, page["event"]):
        assert not replay_requests(project, [binding], event=candidate)
    assert not replay_requests(project, [dict(binding, ticket_id="not-this-ticket")], event=event)
    assert not replay_requests("other-project", [binding])[0]["request"]


def test_no_automatic_publication_or_exemption_without_explicit_active_pin(project, replay_case):
    _, merge, _, binding = replay_case
    automatic = dict(binding, policy="generated")
    automatic["guides"][0]["verification_ref"] = "check:1"
    assert replay_requests(project, [automatic])[0]["state"] == "pin_required"
    exempt = dict(binding, guides=[], exemption_reason="Internal change only")
    assert replay_requests(project, [exempt])[0]["state"] == "pin_required"
    automatic.update(commit=merge["toRef"], previous_id="previous")
    request = replay_requests(project, [automatic])[0]["request"]
    assert request["previous_id"] == "previous" and request["policy"] == "generated"
    exemption = replay_requests(project, [dict(exempt, commit=merge["toRef"])])[0]["request"]
    assert exemption["exemption_reason"] == "Internal change only" and not exemption["guides"]
    assert exemption["operation_id"] != request["operation_id"]
    store.remove_link(item_id=binding["ticket_id"], link_id=merge["id"])
    row, = replay_requests(project, [automatic], event=merge["event"])
    assert row["state"] == "removed_link" and row["request"] is None


def test_discover_ambiguous_merge_and_skip_documentation_only_commits(project, replay_case):
    repo, merge, _, binding = replay_case
    docs = _commit(repo, "guide.md", "Documentation only")
    store.add_link(from_id=binding["ticket_id"], kind="implemented_in", to_type="merge_commit",
                   to_ref=docs, expected_project_id=project)
    rows = replay_requests(project, [binding, dict(binding, commit=docs), dict(binding, commit=merge["toRef"])])
    assert [row["state"] for row in rows] == ["ambiguous_merge", "documentation_only", "verified"]
    assert not rows[0]["request"] and not rows[1]["request"]


def test_exempt_receipt_survives_missed_delivery_and_replay(project, replay_case):
    from lens.domains.projects.guide_pipeline import run_update

    _, merge, _, binding = replay_case
    rule = dict(binding, commit=merge["toRef"], guides=[], policy="generated",
                exemption_reason="No interface impact.")
    before = store.list_events(rule["ticket_id"])
    delivered, = replay_requests(project, [rule], event=merge["event"])
    assert run_update(**delivered["request"])["state"] == "exempt"
    restarted, = replay_requests(project, [rule])
    assert restarted["request"] == delivered["request"]
    assert run_update(**restarted["request"])["state"] == "exempt"
    coverage = _ok("projects.project_page_coverage", {"project_id": project, "release": "1"})
    row, = coverage["rows"]
    assert row["state"] == "exempt" and row["reason"] == rule["exemption_reason"]
    assert row["ticket_id"] == rule["ticket_id"] and row["commit"] == merge["toRef"]
    assert not row["guides"] and store.list_events(rule["ticket_id"]) == before


def test_each_mapping_must_prove_its_own_artifacts(project, replay_case):
    _, merge, approval, binding = replay_case
    wrong_source, wrong_design, missing_test = (deepcopy(binding) for _ in range(3))
    wrong_source["guides"][0]["artifacts"][0]["sha256"] = "a" * 64
    wrong_design["guides"][0]["artifacts"][-1]["raw"] = b"later design"
    missing_test["guides"][0]["artifacts"].pop(1)
    rows = replay_requests(project, [wrong_source, wrong_design, missing_test, binding])
    assert [r["state"] for r in rows] == ["failed_verification", "failed_verification",
                                           "missing_evidence", "verified"]
    store.remove_link(item_id=binding["ticket_id"], link_id=approval["id"])
    row, = replay_requests(project, [binding], event=merge["event"])
    assert row["state"] == "missing_evidence" and row["request"] is None
