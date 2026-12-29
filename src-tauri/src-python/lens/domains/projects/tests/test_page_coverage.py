"""Phase 3.4. Real Board/projects, C45 Git history and the public read wire."""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json

import pytest

from lens.domains.board import store
from lens.domains.projects import coverage_sources
from lens.domains.projects.page_coverage import record_assessment
from lens.domains.projects.tests.test_nerve_pages import _bridge, _ok, _write, project  # noqa: F401

_READ = "projects.project_page_coverage"
_SOURCE = "a" * 40


def _read(project_id, **filters):
    return _ok(_READ, {"project_id": project_id, **filters})


@pytest.fixture
def ledger(project, monkeypatch, tmp_path):
    detail = _ok("projects.add_project_resource", {
        "project_id": project, "kind": "repo", "label": "Source", "path": str(tmp_path),
        "uri": tmp_path.as_uri(),
    })
    repo = next(r["id"] for r in detail["resources"] if r["label"] == "Source")
    tickets = [store.create_item(title=title, project_id=project) for title in (
        "Preserve identity", "Display the author", "Improve logging", "Add account details")]
    reverted = {}

    # Only the external source repository is substituted in this suite.
    # test_coverage_sources exercises that boundary with actual Git and Board rows.
    def verify(conn, *, project_id, ticket_id, repository_id, commit):
        ticket = next((t for t in tickets if t["id"] == ticket_id), None)
        if project_id != project or not ticket or repository_id != repo or commit != _SOURCE:
            raise ValueError("No verified source")
        return {
            "ticket_ref": ticket["ref"], "title": ticket["title"],
            "evidence": [{"kind": "commit", "ref": commit}],
            "reverted_by": reverted.get(ticket_id),
        }

    monkeypatch.setattr(coverage_sources, "verify_source", verify)

    def write(index, op, guides=(), **changes):
        options = dict(project_id=project, ticket_id=tickets[index]["id"], repository_id=repo,
                       release="1", feature="Identity", operation_id=op, commit=_SOURCE, guides=list(guides))
        return record_assessment(**{**options, **changes})

    return write, tickets, repo, reverted


@pytest.fixture
def guides(project):
    # Both guides share a real, enrolled page history. The input source
    # repository has independent commits.
    pages = []
    for slug, audience in (("authors", "user"), ("identity-ids", "developer")):
        text = "Track the author." if audience == "user" else "Keep the identity ID."
        _write(project, "docs", slug, "# Guide\n\n" + text + "\n")
        pages.append((slug, audience, text))
    import shutil
    from lens.domains.projects._helpers import _project_internal_workspace_dir
    dot_git = _project_internal_workspace_dir(project) / ".git"
    if dot_git.exists():
        shutil.rmtree(dot_git)
    inventory = _ok("projects.project_page_inventory", {"project_id": project})
    enrolled = _ok("projects.project_page_enroll", {
        "project_id": project, "digest": inventory["digest"], "confirmed": True,
    })
    assert enrolled["status"] == "enrolled"
    return [_guide(project, slug, audience, text) for slug, audience, text in pages]


def _guide(project, slug, audience, text):
    key = dict(project_id=project, kind="docs", slug=slug)
    commit = _ok("projects.project_page_history", key)["entries"][0]["commit"]
    page = _ok("projects.project_page_diff", {**key, "commit": commit})
    assert page["content"].splitlines()[2] == text
    return {
        "kind": "docs", "slug": slug, "audience": audience,
        "sha256": hashlib.sha256(page["content"].encode()).hexdigest(), "commit": commit,
        "state": "verified", "changed": True, "verification_ref": "proof-1", "agent": "reviewer",
        "blocks": [{
            "block_id": "author", "start_line": 3, "end_line": 3,
            "sha256": hashlib.sha256(text.encode()).hexdigest(),
            "evidence": [{"kind": "commit", "ref": _SOURCE}],
        }],
    }


def test_two_guides_two_tickets_and_a_revert_keep_prior_release_provenance(project, ledger, guides):
    write, tickets, _, reverted = ledger
    user, developer = guides
    pending = {**developer, "state": "pending_review", "verification_ref": None}
    write(0, "both", [user, pending])
    write(1, "shared", [{**user, "changed": False}])
    write(2, "exempt", exemption_reason="Internal logging only")
    write(3, "unassessed", feature="Accounts")
    baseline = _read(project)
    assert baseline["counts"] == dict(merged=4, covered=1, outstanding=1, unassessed=1, exempt=1)
    assert set(baseline["features"]) == {"Identity", "Accounts"}
    assert set(baseline["audiences"]) == {"developer", "user"}
    filtered = _read(project, audience="user", feature="Identity")
    assert filtered["counts"] == dict(merged=3, covered=2, outstanding=0, unassessed=0, exempt=1)
    assert _read(project, audience="developer", feature="Identity")["counts"]["outstanding"] == 1
    first = _read(project, limit=2)
    last = _read(project, limit=2, offset=2)
    assert first["has_more"] and not last["has_more"]
    assert first["rows"] + last["rows"] == baseline["rows"]
    assert last["counts"] == first["counts"] == baseline["counts"]
    for state, number in (("covered", 1), ("outstanding", 1), ("exempt", 1), ("unassessed", 1)):
        drill = _read(project, state=state)
        assert drill["counts"] == baseline["counts"] and not drill["has_more"]
        assert len(drill["rows"]) == number
        assert all(row["state"] == state for row in drill["rows"])

    write(0, "passed", guides, previous_id="both")
    assert write(0, "both", [user, pending]) == "both"
    old = _read(project, release="1")
    assert old["counts"] == dict(merged=4, covered=2, outstanding=0, unassessed=1, exempt=1)
    ticket, = _read(project, ticket_id=tickets[0]["id"])["rows"]
    assert {g["slug"] for g in ticket["guides"]} == {"authors", "identity-ids"}
    page_rows = _read(project, kind="docs", slug="authors", commit=user["commit"])["rows"]
    assert {r["ticket_id"] for r in page_rows} == {t["id"] for t in tickets[:2]}
    unchanged = next(r for r in page_rows if r["ticket_id"] == tickets[1]["id"])
    assert unchanged["commit"] == _SOURCE and unchanged["guides"][0]["changed"] is False
    assert unchanged["guides"][0]["blocks"][0]["evidence"] == unchanged["evidence"]

    reverted[tickets[0]["id"]] = "d" * 40
    write(0, "revert", release="2", exemption_reason="Reverted")
    write(1, "carried", [{**user, "changed": False}], release="2")
    latest = _read(project)
    assert latest["release"] == "2"
    assert latest["counts"] == dict(merged=2, covered=1, outstanding=0, unassessed=0, exempt=1)
    assert {"kind": "reverted_by", "ref": "d" * 40} in [
        {"kind": e["kind"], "ref": e["ref"]} for row in latest["rows"] for e in row["evidence"]
    ]
    assert _read(project, release="1")["rows"] == old["rows"]
    assert _read(project, release="1")["counts"] == old["counts"]
    with pytest.raises(ValueError, match="past release"):
        write(3, "late", feature="Accounts", previous_id="unassessed")
    with pytest.raises(ValueError, match="reverted merge"):
        write(0, "wrong", guides, release="2", previous_id="revert")


def test_revision_lookups_do_not_relabel_an_earlier_passage(project, ledger, guides):
    write, _, _, _ = ledger
    old, _ = guides
    write(0, "old", [old])
    _write(project, "docs", "authors", "# Guide\n\nA new passage.\n")
    new = _guide(project, "authors", "user", "A new passage.")
    write(0, "new", [new], previous_id="old")
    for key in ("sha256", "commit"):
        earlier, = _read(project, kind="docs", slug="authors", **{key: old[key]})["rows"]
        assert earlier["guides"][0]["sha256"] == old["sha256"]
    latest, = _read(project, kind="docs", slug="authors")["rows"]
    assert latest["guides"][0]["sha256"] == new["sha256"]
    assert not _read(project, kind="docs", slug="authors", commit=new["commit"], sha256=old["sha256"])["rows"]
    # Retire the guide altogether in this same release. Unpinned navigation
    # must drop it while historical drill-down retains the original citations.
    write(0, "retired", exemption_reason="Feature withdrawn", previous_id="new")
    assert not _read(project, kind="docs", slug="authors")["rows"]
    previous, = _read(project, kind="docs", slug="authors", commit=old["commit"])["rows"]
    assert previous["guides"][0]["blocks"][0]["sha256"] == old["blocks"][0]["sha256"]
    assert _read(project)["counts"] == dict(merged=1, unassessed=0, exempt=1, outstanding=0, covered=0)


def test_escaped_snapshot_budget_and_filtered_paging_preserve_full_counts(project, ledger):
    write, _, _, _ = ledger
    target = dict(kind="docs", audience="user", changed=False, state="pending_generation",
                  generation_ref="📘" * 120)
    batch = [dict(target, slug=f"guide-{number}") for number in range(14)]
    # Fewer than 24 KiB in UTF-8 can still overflow the escaped wire budget.
    with pytest.raises(ValueError, match="per-ticket limit"):
        write(0, "too-large", batch + [dict(target, slug="extra")])
    for number in range(51):
        write(0, f"operation-{number}", batch, feature=f"Feature {number}")
    write(1, "last", exemption_reason="No visible impact")
    page = _read(project, state="outstanding")
    assert page["counts"]["merged"] == 52 and page["counts"]["exempt"] == 1
    assert page["has_more"] and len(page["rows"]) == 50
    assert len(json.dumps(page, separators=(",", ":"))) < 2 * 1024 * 1024
    assert all(len(row["guides"]) == len(batch) for row in page["rows"])
    tail = _read(project, state="outstanding", offset=50)
    assert not tail["has_more"] and len(tail["rows"]) == 1
    assert tail["counts"] == page["counts"]
    assert not _read(project, state="covered")["has_more"]


def test_pending_and_failed_reasons_are_distinct_and_retries_are_guarded(project, ledger):
    write, _, _, _ = ledger
    states = ("missing_evidence", "pending_generation", "failed_verification", "pending_review")
    for n, state in enumerate(states):
        write(n, state, [dict(kind="docs", slug="users", audience="user", state=state, changed=False)])
    report = _read(project)
    assert {r["guides"][0]["state"] for r in report["rows"]} == set(states)
    assert report["counts"]["outstanding"] == 4
    with pytest.raises(ValueError, match="changed on replay"):
        write(0, "missing_evidence", exemption_reason="New reason")
    with pytest.raises(ValueError, match="assessment changed"):
        write(0, "stale", previous_id="wrong")
    with pytest.raises(ValueError, match="exemption"):
        write(0, "empty", exemption_reason=" ")
    assert _read(project) == report


def test_no_unverified_sources_or_public_writes_and_no_cross_project_reads(project, ledger, guides):
    write, tickets, repo, _ = ledger
    assert not _read(project)["rows"]
    for fields in ({"repository_id": "wrong"}, {"ticket_id": "wrong"}, {"commit": "f" * 40}):
        with pytest.raises(ValueError, match="No verified source"):
            write(0, "untrusted", **fields)
    for key, value in (("sha256", "0" * 64), ("verification_ref", None), ("blocks", [])):
        with pytest.raises(ValueError):
            write(0, "untrusted", [{**guides[0], key: value}])
    for key, value in (("sha256", "1" * 64), ("end_line", 999), ("evidence", [{"kind": "commit", "ref": "bad"}])):
        bad = deepcopy(guides[0])
        bad["blocks"][0][key] = value
        with pytest.raises(ValueError):
            write(0, "untrusted", [bad])
    assert not _read(project)["rows"]
    for invalid in ({"limit": 51}, {"state": "unknown"}, {"slug": "../bad"}, {"commit": _SOURCE}, {"guides": guides},
                    {"kind": "docs", "slug": "authors", "commit": "HEAD"}):
        assert not _bridge(_READ, {"project_id": project, **invalid})["ok"]
    write(0, "original", guides)
    other = _ok("projects.create_project", {"name": "Separate library"})["id"]
    assert not _read(other, ticket_id=tickets[0]["id"])["rows"]
    _ok("projects.update_project_resource", {"resource_id": repo, "path": "/an-unrelated-repository"})
    assert not _read(project)["rows"] and not _read(project)["releases"]
    _ok("projects.remove_project_resource", {"resource_id": repo})
    private = _read(project)
    assert not private["rows"] and not private["releases"] and private["counts"]["merged"] == 0
