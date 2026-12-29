"""Operator approval through the Projects service, with isolated project homes and store."""
from __future__ import annotations

import hashlib
import sys
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from lens.domains.projects import nerve_history, page_review
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.docs import ProjectPageRefused
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_action_decisions import _dispatch, _project, _race, _rows, _run, events
from lens.electron_bridge import ElectronAppHandle
from lens.runtime.command import dispatch


READ = "projects.project_page_review"
APPROVE = "projects.project_page_approve"
ORIGINAL = b"---\r\nauthor: Someone else\r\n---\r\n# Plan\r\n"


def _make_page(project_id, kind="docs", slug="handoff"):
    target = {"project_id": project_id, "kind": kind, "slug": slug}
    path = _project_internal_workspace_dir(project_id) / kind / f"{slug}.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(ORIGINAL)
    doc = _dispatch("projects.project_doc_read", target)
    assert doc.sha256 == hashlib.sha256(ORIGINAL).hexdigest()
    return {**target, "sha256": doc.sha256}, path


def _approve(scope, **overrides):
    return _run(dispatch(APPROVE, {**scope, "confirmed": True, **overrides}, ElectronAppHandle()))


@pytest.fixture
def review(events, tmp_path, monkeypatch):
    ProjectsService()
    scope, path = _make_page(_project().id)
    changes = []

    def on_change(handle, name, payload):
        # A second connection must already see the receipt when the event arrives.
        changes.append((name, payload, len(_rows(tmp_path, "project_page_approvals"))))

    monkeypatch.setattr(page_review, "emit_change", on_change)
    return scope, path, changes


def test_only_this_page_and_raw_revision_in_this_project_are_approved(review, events):
    scope, path, changes = review
    pending = _dispatch(READ, scope)
    assert pending.model_dump() == {**scope, "approved": False, "approved_at": None, "approved_by": None}
    approved = _approve(scope)
    assert approved.approved and approved.approved_by == "local" and approved.approved_at > 0
    assert approved == _dispatch(READ, scope) == _approve(scope)
    for clone in (
        _make_page(_project("Another home").id),
        _make_page(scope["project_id"], slug="different"),
        _make_page(scope["project_id"], kind="reports"),
    ):
        assert not _dispatch(READ, clone[0]).approved
    assert path.read_bytes() == ORIGINAL
    assert (path.parent.parent / ".git").is_dir()
    # Approval must not create any git commit (HEAD stays unborn on a fresh project).
    import subprocess
    head_check = subprocess.run(
        ["git", "-C", str(path.parent.parent), "rev-parse", "--verify", "--quiet", "HEAD"],
        capture_output=True,
        check=False,
    )
    assert head_check.returncode != 0
    assert not _dispatch("projects.project_page_reads", {"project_id": scope["project_id"]}).reads
    assert changes == [("projects_changed", {"id": scope["project_id"], "page_review": "docs/handoff.md"}, 1)]
    assert events == []


def test_stale_reads_and_approval_cannot_transfer_to_a_save_or_line_ending_change(review):
    scope, path, changes = review
    approved = _approve(scope)
    path.write_bytes(ORIGINAL.replace(b"\r\n", b"\n"))
    with pytest.raises(ProjectPageRefused, match="page_changed"):
        _dispatch(READ, scope)
    with pytest.raises(ProjectPageRefused, match="page_changed"):
        _approve(scope)
    target = {key: scope[key] for key in ("project_id", "kind", "slug")}
    changed = _dispatch("projects.project_doc_read", target)
    assert not _dispatch(READ, {**target, "sha256": changed.sha256}).approved
    saved = _dispatch("projects.project_doc_write", {
        **target, "content": "# Plan\n\nUpdated\n", "expected_sha256": changed.sha256,
    })
    assert not _dispatch(READ, {**target, "sha256": saved.sha256}).approved
    assert len(changes) == 1
    path.write_bytes(ORIGINAL)
    assert _dispatch(READ, scope) == approved


def test_external_replacement_before_commit_rolls_back_the_receipt(review, tmp_path, monkeypatch):
    scope, path, changes = review
    inspect = nerve_history.classify_revision

    def swap(*args):
        result = inspect(*args)
        if result[1] == scope["sha256"]:
            other = path.with_name("other.md")
            other.write_bytes(b"# Replacement\n")
            other.replace(path)
        return result

    monkeypatch.setattr(nerve_history, "classify_revision", swap)
    with pytest.raises(ProjectPageRefused, match="page_changed"):
        _approve(scope)
    assert changes == []
    assert _rows(tmp_path, "project_page_approvals") == []
    assert path.read_bytes() == b"# Replacement\n"


def test_two_simultaneous_approvals_share_one_receipt_and_event(review, tmp_path):
    scope, _, changes = review
    replies = []
    assert not _race(2, lambda _: replies.append(_approve(scope)))
    assert replies[0] == replies[1]
    assert len(changes) == len(_rows(tmp_path, "project_page_approvals")) == 1


def test_operator_handle_and_confirmation_are_mandatory(review):
    scope, _, changes = review
    with pytest.raises(ProjectPageRefused):
        _dispatch(APPROVE, {**scope, "confirmed": True})
    with pytest.raises(ProjectPageRefused):
        _approve(scope, confirmed=False)
    for extra in (
        {"confirmed": 1}, {"approved_by": "local"}, {"app_handle": "host"}, {"actor": "operator"},
        {"kind": "templates"}, {"slug": "../handoff"}, {"slug": "Handoff.md"},
        {"project_id": " ../invalid"}, {"sha256": scope["sha256"].upper()}, {"sha256": "partial"},
    ):
        with pytest.raises(ValidationError):
            _approve(scope, **extra)
    assert not _dispatch(READ, scope).approved and changes == []


def test_electron_module_entrypoint_and_tauri_use_the_host_class(monkeypatch):
    class StandIn:
        pass

    main = SimpleNamespace(__spec__=SimpleNamespace(name="lens.electron_bridge"), ElectronAppHandle=StandIn)
    monkeypatch.setitem(sys.modules, "__main__", main)
    assert page_review._operator_host(StandIn())
    main.__spec__.name = "unrelated"
    assert not page_review._operator_host(StandIn())
    monkeypatch.setitem(sys.modules, "pytauri", SimpleNamespace(AppHandle=StandIn))
    assert page_review._operator_host(StandIn())
    assert not page_review._operator_host(SimpleNamespace(emit=print))


@pytest.mark.parametrize("issue", ["missing", "symlink", "hardlink", "directory", "oversize", "binary", "folder"])
def test_ineligible_paths_are_never_approved(review, issue, tmp_path):
    scope, path, changes = review
    target = tmp_path / "elsewhere.md"
    path.replace(target)
    if issue == "symlink":
        path.symlink_to(target)
    elif issue == "hardlink":
        path.hardlink_to(target)
    elif issue == "directory":
        path.mkdir()
    elif issue == "oversize":
        path.write_bytes(b"x" * (nerve_history.MAX_PAGE_BYTES + 1))
    elif issue == "binary":
        path.write_bytes(b"\x00")
    elif issue == "folder":
        folder = path.parent.rename(path.parent.with_name("detached"))
        path.parent.symlink_to(folder, target_is_directory=True)
        (folder / path.name).write_bytes(ORIGINAL)
    with pytest.raises(ProjectPageRefused, match="not_a_page"):
        _approve(scope)
    assert changes == []


def test_generated_and_external_report_aliases_are_excluded(review):
    scope, path, changes = review
    for kind, slug in (("plans", "index"), ("reports", "impeccable-critique-abc")):
        page = path.parent.parent / kind / f"{slug}.md"
        page.parent.mkdir(parents=True, exist_ok=True)
        page.write_bytes(ORIGINAL)
        with pytest.raises(ProjectPageRefused, match="not_a_page"):
            _approve(scope, kind=kind, slug=slug)
    assert changes == []
