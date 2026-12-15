"""Phase 6. Real isolated Projects, Board and coverage snapshots via operator wires."""
from __future__ import annotations

import asyncio

import pytest
from pydantic import ValidationError

from lens.domains.board import store
from lens.domains.projects import coverage_sources, knowledge, passage_search
from lens.domains.projects.tests.test_nerve_pages import _ok, _write, project  # noqa: F401
from lens.domains.projects.tests.test_page_coverage import guides, ledger  # noqa: F401
from lens.electron_bridge import ElectronAppHandle
from lens.runtime.command import dispatch


def _call(wire, args, host=None):
    return asyncio.run(dispatch("projects." + wire, args, host if host is not None else ElectronAppHandle()))


def _view(project, feature=None, release=None):
    return _call("project_knowledge", {"project_id": project, "feature": feature, "release": release})


def _review(view, edge, action, host=None, **options):
    return _call("project_knowledge_review", {
        "project_id": view.project_id, "feature": view.feature, "release": view.release,
        "expected_revision": view.revision, "candidate_id": edge.id,
        "action": action, "confirmed": True, **options,
    }, host)


def _dependency(view, target):
    return next(edge for edge in view.candidates if edge.target == target and edge.state == "pending")


def test_candidates_cannot_become_facts_without_review_and_stale_writes_fail(project, ledger, guides):
    write, tickets, _, _ = ledger
    assert not _view(project).features
    write(0, "first", guides)
    write(1, "shared", guides, feature="Profiles")
    original = _view(project, "Identity")
    assert original.editable and not original.truncated
    assert all(link.origin == "coverage" and link.state == "verified" for link in original.links)
    assert {link.kind for link in original.links} == {"release", "ticket", "document"}
    assert all(link.origin == "inferred" and link.state == "pending" for link in original.candidates)
    assert len(original.candidates) == 3
    first, second, last = original.candidates
    with pytest.raises(ValueError, match="accepted"):
        _review(original, second, "merge", merge_into=first.id)
    approved = _review(original, first, "accept")
    assert approved.revision != original.revision
    assert any(link.id == first.id and link.origin == "reviewed" for link in approved.links)
    assert approved.links[0].ticket_ref == tickets[0]["ref"]
    with pytest.raises(ValueError, match="changed"):
        _review(original, second, "reject")
    merged = _review(approved, second, "merge", merge_into=first.id)
    assert next(link for link in merged.candidates if link.id == second.id).merged_into == first.id
    rejected = _review(merged, last, "reject")
    assert [link.state for link in rejected.candidates] == ["accepted", "merged", "rejected"]
    assert sum(link.kind == "feature" for link in rejected.links) == 1
    with pytest.raises(ValueError, match="unavailable"):
        _review(rejected, last, "accept")
    retired = _review(rejected, first, "retire")
    assert not any(link.kind == "feature" for link in retired.links)
    assert _view(project, "Identity") == retired


def test_impact_follows_only_accepted_dependencies_and_stops_at_cycles(project, ledger):
    write, _, _, _ = ledger
    for index, name in enumerate(("Identity", "Accounts", "Profiles", "Logging")):
        write(index, "fact-" + name, feature=name)
    for start, target in (("Identity", "Accounts"), ("Accounts", "Profiles"), ("Profiles", "Identity")):
        view = _view(project, start)
        _review(view, _dependency(view, target), "accept")
    view = _view(project, "Identity")
    outbound = {edge.target: edge for edge in view.links if edge.relation == "depends on"}
    assert set(outbound) == {"Accounts", "Profiles"}
    assert outbound["Accounts"].via == [] and outbound["Profiles"].via == ["Accounts"]
    assert "merge" in outbound["Profiles"].reason and outbound["Profiles"].commit == "a" * 40
    assert any(edge.relation == "required by" and edge.target == "Profiles" for edge in view.links)
    assert not any(edge.target == "Logging" for edge in view.links)


def test_rename_rejection_and_supersession_survive_search_rebuild(project, ledger, monkeypatch):
    write, tickets, _, _ = ledger
    # Source proof stays isolated. Read actual active decision links from Board.
    verify = coverage_sources.verify_source

    def with_decisions(conn, **args):
        proof = verify(conn, **args)
        proof["evidence"].extend(coverage_sources._linked_evidence(conn, project, args["ticket_id"]))
        return proof

    monkeypatch.setattr(coverage_sources, "verify_source", with_decisions)

    def decide(label):
        return store.create_item(title=label, item_type="decision", project_id=project,
                                 decides_item_ids=[tickets[0]["id"]])

    older = decide("First ruling")
    write(0, "v1")
    write(1, "v1-related", feature="Profiles")
    first = _view(project, "Identity")
    assert older["ref"] in {link.target for link in first.links if link.kind == "decision"}
    rejected = _review(first, _dependency(first, "Profiles"), "reject")
    link = next(edge for edge in store.list_links(older["id"]) if edge["kind"] == "decides")
    store.remove_link(item_id=older["id"], link_id=link["id"])
    assert not any(edge.kind == "decision" for edge in _view(project, "Identity").links)
    newer = decide("Replacement ruling")
    write(0, "v2", release="2", feature="Agent identity")
    write(1, "v2-related", release="2", feature="Profiles")
    current = _view(project, "Agent identity")
    assert not current.aliases
    rename = dict(project_id=project, release="2", old_name="Identity", new_name="Agent identity",
                  expected_revision=current.revision)
    with pytest.raises(ValueError):
        knowledge.record_feature_rename(**rename, ticket_id=tickets[1]["id"])
    knowledge.record_feature_rename(**rename, ticket_id=tickets[0]["id"])
    current = _view(project, "Identity")
    assert current.feature == "Agent identity" and current.aliases == ["Identity"]
    assert {edge.target for edge in current.links if edge.kind == "decision"} == {newer["ref"]}
    historical = _view(project, "Identity", "1")
    assert not historical.editable and historical.feature == "Identity" and not historical.aliases
    assert historical.links == rejected.links and historical.candidates == rejected.candidates
    with pytest.raises(ValueError, match="changed"):
        _review(historical, historical.candidates[0], "accept")

    _write(project, "docs", "reader", "# Reader\n\nIdentity")
    args = {"project_id": project, "query": "Identity", "mode": "passages"}
    assert _call("project_docs_search", args).results
    passage_search.cache_path(project).unlink()
    assert _call("project_docs_search", args).results
    assert _view(project, "Identity", "1") == historical
    assert _view(project, "Identity") == current


def test_review_host_scope_consent_and_repository_admission(project, ledger):
    write, _, repo, _ = ledger
    write(0, "one")
    write(1, "two", feature="Accounts")
    view = _view(project, "Identity")
    candidate = view.candidates[0]
    other = _ok("projects.create_project", {"name": "Other home"})["id"]
    assert not _view(other).links and not _view(other).features
    with pytest.raises(ValueError):
        _call("project_knowledge", {"project_id": project}, object())
    for options in (dict(host=object()), dict(confirmed=False), dict(project_id=other),
                    dict(feature="Accounts"), dict(expected_revision="0" * 64), dict(merge_into=candidate.id)):
        with pytest.raises(ValueError):
            _review(view, candidate, "accept", **options)
    with pytest.raises(ValidationError):
        _review(view, candidate, "accept", reviewer="operator")
    assert _view(project, "Identity") == view
    _ok("projects.update_project_resource", {"resource_id": repo, "path": "/an-unrelated-repository"})
    unavailable = _view(project)
    assert not unavailable.releases and not unavailable.features and not unavailable.candidates
    with pytest.raises(ValueError):
        _review(view, candidate, "accept")


def test_new_evidence_does_not_inherit_an_approval(project, ledger):
    write, tickets, _, reverted = ledger
    write(0, "a")
    write(1, "b", feature="Accounts")
    view = _view(project, "Identity")
    accepted = _review(view, view.candidates[0], "accept")
    write(0, "corrected", previous_id="a")
    changed = _view(project, "Identity")
    assert changed.revision != accepted.revision
    assert all(link.state == "pending" for link in changed.candidates)
    assert not any(link.kind == "feature" for link in changed.links)
    with pytest.raises(ValueError):
        _review(accepted, accepted.candidates[0], "retire")
    reverted[tickets[1]["id"]] = "b" * 40
    write(1, "revert", feature="Accounts", previous_id="b")
    assert not _view(project, "Identity").candidates


def test_vocabulary_uses_verified_types_and_never_guesses_from_names(project, ledger, monkeypatch):
    write, _, _, _ = ledger
    verify = coverage_sources.verify_source

    def typed_proof(conn, **args):
        proof = verify(conn, **args)
        proof["evidence"].extend([
            {"kind": "api", "ref": "identity.read", "version": "3"},
            {"kind": "component", "ref": "IdentityRegistry"},
            {"kind": "test_case", "ref": "identity-lifecycle"},
            {"kind": "file", "ref": "possible-api.md"},
        ])
        return proof

    monkeypatch.setattr(coverage_sources, "verify_source", typed_proof)
    write(0, "typed")
    view = _view(project)
    targets = {link.kind: link.target for link in view.links}
    assert targets["component"] == "IdentityRegistry" and targets["api"] == "identity.read"
    assert targets["test"] == "identity-lifecycle" and "possible-api.md" not in targets.values()
    assert all(link.ticket_ref and link.commit and link.reason for link in view.links)
