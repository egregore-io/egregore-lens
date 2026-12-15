"""Real temporary repositories for the C44 document reader commands."""
from pathlib import Path

import pytest
from pydantic import ValidationError

from lens.domains.projects import repo_commits as reader
from lens.domains.projects.service import ProjectsService
from lens.runtime.command import _REGISTRY
from lens.schemas.projects import ProjectReadCommitArgs, ProjectResolveCommitsArgs

from .test_repo_branches import _commit, _git, _link, _project, _repo, events  # noqa: F401


def resolve(pid, *prefixes):
    return reader.resolve_commits(ProjectResolveCommitsArgs(project_id=pid, prefixes=prefixes)).commits


def preview(pid, rid, oid):
    return reader.read_commit(ProjectReadCommitArgs(project_id=pid, resource_id=rid, oid=oid))


def test_strict_wires():
    ProjectsService()
    assert {"projects.resolve_commits", "projects.read_commit"} <= set(_REGISTRY)
    for prefixes in (["abc123"], ["HEAD~1"], ["deadbeef^"], ["a" * 41], ["a" * 7] * 65):
        with pytest.raises(ValidationError):
            ProjectResolveCommitsArgs(project_id="p", prefixes=prefixes)
    for oid in ("deadbeef", "HEAD", "--all"):
        with pytest.raises(ValidationError):
            ProjectReadCommitArgs(project_id="p", resource_id="r", oid=oid)
    with pytest.raises(ValidationError):
        ProjectReadCommitArgs(project_id="p", resource_id="r", oid="a" * 40, path="/tmp")


def test_batch_identity_and_preview(events, tmp_path: Path, monkeypatch):
    pid, other = _project(), _project("Other")
    repo = _repo(tmp_path)
    rid = _link(pid, repo)
    first = _git(repo, "rev-parse", "HEAD")
    _commit(repo, "new")
    last = _git(repo, "rev-parse", "HEAD")
    _git(repo, "tag", "-a", "-m", "v1", "v1")
    tag = _git(repo, "rev-parse", "refs/tags/v1")
    blob = _git(repo, "rev-parse", "HEAD:new.txt")
    monkeypatch.setenv("GIT_DIR", "/missing")
    calls = []
    original = reader._Git.run

    def count(self, path, *args, **kwargs):
        calls.append(args[1])
        return original(self, path, *args, **kwargs)

    monkeypatch.setattr(reader._Git, "run", count)
    rows = resolve(pid, first[:7].upper(), first[:7], last, blob, tag, "aaabbbb")
    assert [row.oid for row in rows] == [first, last]
    assert [row.subject for row in rows] == ["root", "new"]
    assert rows[-1].repo == repo.name
    assert rows[-1].resource_id == rid
    assert calls == ["rev-parse", "rev-list"]
    assert resolve(pid, last)[0] == rows[-1]
    assert calls == ["rev-parse", "rev-list", "rev-parse"]
    assert not resolve(other, first)
    with pytest.raises(ValueError):
        preview(other, rid, first)
    with pytest.raises(ValueError):
        preview(pid, rid, blob)
    with pytest.raises(ValueError):
        preview(pid, rid, tag)
    detail = preview(pid, rid, last)
    assert detail.oid == last
    assert detail.files[0].model_dump() == {"path": "new.txt", "additions": 1, "deletions": 0}
    assert not detail.truncated and "+new" in detail.diff
    assert "+root" in preview(pid, rid, first).diff
    repo.rename(tmp_path / "moved")
    assert not resolve(pid, first)
    with pytest.raises(ValueError):
        preview(pid, rid, first)


def test_ambiguity_is_rechecked_and_identical_worktrees_count_once(events, tmp_path: Path, monkeypatch):
    repo = _repo(tmp_path)
    pid = _project()
    _link(pid, repo)
    wt = tmp_path / "second"
    _git(repo, "worktree", "add", "-q", "-b", "also", str(wt))
    _link(pid, wt)
    oid = _git(repo, "rev-parse", "HEAD")
    assert len(resolve(pid, oid[:8])) == 1
    original = reader._objects

    def conflict(git, target, prefixes):
        objects = original(git, target, prefixes)
        if target.real == str(wt):
            objects.add(oid[:8] + ("0" if oid[8] != "0" else "1") + oid[9:])
        return objects

    monkeypatch.setattr(reader, "_objects", conflict)
    assert not resolve(pid, oid[:8])
    assert resolve(pid, oid)[0].oid == oid


def test_bounds_and_binary(events, tmp_path: Path):
    repo = _repo(tmp_path)
    pid = _project()
    rid = _link(pid, repo)
    (repo / "binary").write_bytes(b"\0abc")
    for i in range(64):
        (repo / f"text-{i}").write_text("abc\n" * 500)
    _commit(repo, "bulk")
    detail = preview(pid, rid, _git(repo, "rev-parse", "HEAD"))
    assert detail.truncated
    assert len(detail.files) == 60
    assert detail.files[0].path == "binary" and detail.files[0].additions is None
    assert len(detail.diff) == 12288
