"""projects.repo_branches and projects.set_workspace_owner (C44).

Every repository is created in tmp_path by the test itself (git init, a few
branches, linked and detached worktrees, clones). The read runs read-only
git with a scrubbed environment; the assignment is a user statement stored
on the linked resource. Nothing touches a real data home.
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from lens.runtime.command import _REGISTRY

GW = "http://127.0.0.1:7777"


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture()
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    import lens.appspace as appspace_mod

    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path / "data")
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "data" / "cache")
    import lens.domains.projects._helpers as helpers_mod

    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path / "data")
    recorded: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.domains.projects.workspace_owner.emit_change",
        lambda _handle, name, payload: recorded.append((name, payload)),
    )
    return recorded


# --- git fixtures (the TEST's own git, with its own identity and dates) -----

_clock = [1_700_000_000]


def _git(cwd: Path, *args: str) -> str:
    _clock[0] += 60
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(cwd),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Analyst Lovelace",
        "GIT_AUTHOR_EMAIL": "analyst@example.invalid",
        "GIT_COMMITTER_NAME": "Analyst Lovelace",
        "GIT_COMMITTER_EMAIL": "analyst@example.invalid",
        "GIT_AUTHOR_DATE": f"{_clock[0]} +0000",
        "GIT_COMMITTER_DATE": f"{_clock[0]} +0000",
    }
    done = subprocess.run(["git", *args], cwd=cwd, env=env, capture_output=True, text=True, check=True)
    return done.stdout.strip()


def _commit(repo: Path, message: str, author: str | None = None) -> None:
    (repo / f"{message}.txt").write_text(message)
    _git(repo, "add", "-A")
    args = ["commit", "-q", "-m", message]
    if author:
        args += ["--author", f"{author} <{author.lower()}@example.invalid>"]
    _git(repo, *args)


def _repo(tmp_path: Path, name: str = "lens", branch: str = "main") -> Path:
    repo = tmp_path / name
    repo.mkdir()
    _git(repo, "init", "-q", "-b", branch)
    _commit(repo, "root")
    return repo


# --- project helpers ----------------------------------------------------------


def _project(name: str = "Repos") -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _link(project_id: str, path: Path) -> str:
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas.projects import LinkProjectFolderArgs

    result = _run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=str(path)), _FakeHandle()))
    return result.resource.id


def _agent(project_id: str, target: str = "a_analyst", label: str | None = "analyst") -> str:
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    detail = _run(
        add_project_runtime_link_impl(
            AddProjectRuntimeLinkArgs(
                project_id=project_id,
                kind="nexus-agent",
                source=GW,
                target_id=target,
                metadata={"label": label} if label else None,
            ),
            _FakeHandle(),
        )
    )
    return next(link.id for link in detail.runtime_links if link.target_id == target)


def _unlink_agent(project_id: str, link_id: str) -> None:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    _run(remove_project_runtime_link_impl(RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id), _FakeHandle()))


def _read(project_id: str, resource_id: str):
    from lens.domains.projects.repo_branches import repo_branches_impl
    from lens.schemas.projects import ProjectRepoBranchesArgs

    return _run(repo_branches_impl(ProjectRepoBranchesArgs(project_id=project_id, resource_id=resource_id), _FakeHandle()))


def _assign(project_id: str, resource_id: str, link_id: str | None, name: str | None = None):
    from lens.domains.projects.workspace_owner import set_workspace_owner_impl
    from lens.schemas.projects import ProjectWorkspaceOwnerSetArgs

    return _run(
        set_workspace_owner_impl(
            ProjectWorkspaceOwnerSetArgs(project_id=project_id, resource_id=resource_id, link_id=link_id, name=name),
            _FakeHandle(),
        )
    )


def _refusal(message: str):
    return pytest.raises(RuntimeError, match="^" + re.escape(message) + "$")


# --- registration and arguments -----------------------------------------------


def test_registers_the_wire_names():
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert {"projects.repo_branches", "projects.set_workspace_owner"} <= set(_REGISTRY)


def test_wire_arguments_are_strict():
    from lens.schemas.projects import ProjectRepoBranchesArgs, ProjectWorkspaceOwnerSetArgs

    with pytest.raises(ValidationError):
        ProjectRepoBranchesArgs(project_id="p", resource_id="r", path="/tmp")
    with pytest.raises(ValidationError):
        ProjectRepoBranchesArgs(project_id="p", resource_id=7)
    with pytest.raises(ValidationError):
        ProjectWorkspaceOwnerSetArgs(project_id="p", resource_id="r")  # link_id is required (null clears)
    with pytest.raises(ValidationError):
        ProjectWorkspaceOwnerSetArgs(project_id="p", resource_id="r", link_id="l", target_id="x")


# --- branches -------------------------------------------------------------------


def test_lists_local_branches_most_recent_first(events, tmp_path: Path):
    repo = _repo(tmp_path)
    _git(repo, "checkout", "-q", "-b", "feature/old")
    _commit(repo, "old", author="Grace Hopper")
    _git(repo, "checkout", "-q", "main")
    _git(repo, "checkout", "-q", "-b", "feature/new")
    _commit(repo, "new", author="Linus")
    _git(repo, "checkout", "-q", "main")
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    assert [b.name for b in result.branches] == ["feature/new", "feature/old", "main"]
    new = result.branches[0]
    assert new.author_name == "Linus"
    assert "@" not in new.author_name
    assert re.fullmatch(r"[0-9a-f]{7,}", new.commit)
    assert new.committed_at > result.branches[1].committed_at > 0
    assert [b.is_head for b in result.branches] == [False, False, True]
    assert result.head_branch == "main"
    assert result.default_branch == "main"
    assert result.truncated is False
    assert result.branch_limit == 500
    assert result.path == str(repo)


def test_counts_ahead_and_behind_against_a_default_branch_that_is_not_main(events, tmp_path: Path):
    repo = _repo(tmp_path, branch="trunk")
    _git(repo, "checkout", "-q", "-b", "topic")
    _commit(repo, "t1")
    _commit(repo, "t2")
    _git(repo, "checkout", "-q", "trunk")
    _commit(repo, "trunk-only")
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    assert result.default_branch == "trunk"
    rows = {b.name: b for b in result.branches}
    assert (rows["topic"].ahead, rows["topic"].behind) == (2, 1)
    assert (rows["trunk"].ahead, rows["trunk"].behind) == (0, 0)
    assert result.ahead_behind_partial is False


def test_caps_the_branch_count_and_keeps_the_most_recent(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.domains.projects.repo_branches as mod

    repo = _repo(tmp_path)
    for index in range(5):
        _git(repo, "checkout", "-q", "-b", f"b{index}", "main")
        _commit(repo, f"c{index}")
    _git(repo, "checkout", "-q", "main")
    monkeypatch.setattr(mod, "BRANCH_LIMIT", 3)
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    assert [b.name for b in result.branches] == ["b4", "b3", "b2"]
    assert result.truncated is True
    assert result.branch_limit == 3


def test_bounds_ahead_behind_work(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.domains.projects.repo_branches as mod

    repo = _repo(tmp_path)
    for index in range(4):
        _git(repo, "checkout", "-q", "-b", f"b{index}", "main")
        _commit(repo, f"c{index}")
    _git(repo, "checkout", "-q", "main")
    monkeypatch.setattr(mod, "AHEAD_BEHIND_LIMIT", 2)
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    counted = [b.name for b in result.branches if b.ahead is not None and b.name != "main"]
    assert counted == ["b3", "b2"]
    assert result.ahead_behind_partial is True


def test_hostile_branch_names_are_listed_verbatim_and_never_read_as_options(events, tmp_path: Path):
    repo = _repo(tmp_path)
    head = _git(repo, "rev-parse", "HEAD")
    _git(repo, "branch", "feature/ünïcødé-✓")
    _git(repo, "update-ref", "refs/heads/-leading-dash", head)
    _git(repo, "update-ref", "refs/heads/--output=pwned", head)
    # A loose ref with a space is not a valid ref name: git ignores it.
    (repo / ".git" / "refs" / "heads" / "with space").write_text(head + "\n")
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    names = {b.name for b in result.branches}
    assert {"feature/ünïcødé-✓", "-leading-dash", "--output=pwned", "main"} <= names
    assert "with space" not in names
    rows = {b.name: b for b in result.branches}
    assert (rows["-leading-dash"].ahead, rows["-leading-dash"].behind) == (0, 0)
    assert not (repo / "pwned").exists()
    assert not any(path.name == "pwned" for path in tmp_path.rglob("pwned"))


# --- worktrees and ownership facts --------------------------------------------


def test_worktrees_show_without_being_linked_and_a_linked_one_is_the_same_row(events, tmp_path: Path):
    repo = _repo(tmp_path)
    _git(repo, "branch", "agent/editor")
    feature = tmp_path / "lens-editor"
    _git(repo, "worktree", "add", "-q", str(feature), "agent/editor")
    detached = tmp_path / "lens-detached"
    _git(repo, "worktree", "add", "-q", "--detach", str(detached), "main")
    project_id = _project()
    repo_id = _link(project_id, repo)

    def by_path(result) -> dict[str, Any]:
        return {os.path.realpath(w.path): w for w in result.worktrees}

    first = _read(project_id, repo_id)
    assert os.path.realpath(first.worktrees[0].path) == os.path.realpath(repo)
    assert set(by_path(first)) == {os.path.realpath(p) for p in (repo, feature, detached)}
    main = by_path(first)[os.path.realpath(repo)]
    peer_worktree = by_path(first)[os.path.realpath(feature)]
    loose = by_path(first)[os.path.realpath(detached)]
    assert (main.is_main, main.is_self, main.branch, main.resource_id) == (True, True, "main", repo_id)
    assert (peer_worktree.is_main, peer_worktree.branch, peer_worktree.name, peer_worktree.detached, peer_worktree.resource_id) == (
        False, "agent/editor", "lens-editor", False, None,
    )
    assert loose.branch is None and loose.detached is True and loose.commit
    assert first.worktree_of is None

    feature_id = _link(project_id, feature)
    second = _read(project_id, repo_id)
    assert len(second.worktrees) == 3  # no duplicate
    assert by_path(second)[os.path.realpath(feature)].resource_id == feature_id
    assert second.clones == []

    # The linked worktree's own read points at the repo its list lives under.
    own = _read(project_id, feature_id)
    assert own.worktree_of is not None
    assert (own.worktree_of.resource_id, own.worktree_of.label) == (repo_id, "lens")
    assert own.head_branch == "agent/editor"
    assert [p for p, w in by_path(own).items() if w.is_self] == [os.path.realpath(feature)]


def test_a_removed_worktree_directory_is_marked_missing(events, tmp_path: Path):
    repo = _repo(tmp_path)
    gone = tmp_path / "gone"
    _git(repo, "worktree", "add", "-q", "-b", "gone", str(gone))
    shutil.rmtree(gone)
    project_id = _project()
    result = _read(project_id, _link(project_id, repo))
    entry = next(w for w in result.worktrees if os.path.realpath(w.path) == os.path.realpath(gone))
    assert entry.missing is True
    assert entry.branch == "gone"


def test_a_linked_separate_clone_is_shown_with_its_checked_out_branch(events, tmp_path: Path):
    repo = _repo(tmp_path)
    clone = tmp_path / "lens-clone"
    _git(tmp_path, "clone", "-q", str(repo), str(clone))
    _git(clone, "checkout", "-q", "-b", "agent/recorder")
    unrelated = _repo(tmp_path, name="other")
    project_id = _project()
    repo_id = _link(project_id, repo)
    assert _read(project_id, repo_id).clones == []  # not linked: not shown
    clone_id = _link(project_id, clone)
    _link(project_id, unrelated)
    result = _read(project_id, repo_id)
    assert [(c.resource_id, c.name, c.branch) for c in result.clones] == [(clone_id, "lens-clone", "agent/recorder")]
    # The clone's own read sees the repo it was cloned from.
    assert [c.name for c in _read(project_id, clone_id).clones] == ["lens"]


# --- refusals ---------------------------------------------------------------------


def test_refuses_unknown_project_resource_and_a_folder(events, tmp_path: Path):
    project_id = _project()
    with _refusal("project not found: nope"):
        _read("nope", "r")
    with _refusal("project resource not found: missing"):
        _read(project_id, "missing")
    folder = tmp_path / "notes"
    folder.mkdir()
    folder_id = _link(project_id, folder)
    with _refusal(f"resource is not a repo: {folder_id}"):
        _read(project_id, folder_id)
    other = _project("Other")
    repo_id = _link(other, _repo(tmp_path))
    with _refusal(f"project resource not found: {repo_id}"):
        _read(project_id, repo_id)


def test_missing_repo_skips_sibling_resolution_and_git(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.domains.projects.repo_branches as reader

    project_id = _project()
    repo = _repo(tmp_path)
    repo_id = _link(project_id, repo)
    shutil.rmtree(repo)

    def unexpected(*args, **kwargs):
        pytest.fail("a missing target must not enumerate siblings or run git")

    monkeypatch.setattr(reader, "linked_workspaces", unexpected)
    monkeypatch.setattr(reader._Git, "run", unexpected)
    with _refusal(f"path does not exist: {repo}"):
        _read(project_id, repo_id)


def test_refuses_a_path_that_stopped_being_a_repo(events, tmp_path: Path):
    repo = _repo(tmp_path)
    project_id = _project()
    repo_id = _link(project_id, repo)
    shutil.rmtree(repo / ".git")
    with _refusal(f"not a git repository: {repo}"):
        _read(project_id, repo_id)
    # A broken .git inside a PARENT repository: git must not walk up into it.
    (repo / ".git").mkdir()
    parent = tmp_path
    _git(parent, "init", "-q")
    with _refusal(f"not a git repository: {repo}"):
        _read(project_id, repo_id)
    shutil.rmtree(repo)
    with _refusal(f"path does not exist: {repo}"):
        _read(project_id, repo_id)


def test_refuses_when_git_is_not_available(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    repo = _repo(tmp_path)
    project_id = _project()
    repo_id = _link(project_id, repo)
    empty = tmp_path / "empty-bin"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))
    with _refusal("git is not available"):
        _read(project_id, repo_id)
    # A relative PATH entry never resolves to a git planted in the repo.
    planted = repo / "git"
    planted.write_text("#!/bin/sh\ntouch planted-ran\n")
    planted.chmod(0o755)
    monkeypatch.chdir(repo)
    monkeypatch.setenv("PATH", ".")
    with _refusal("git is not available"):
        _read(project_id, repo_id)
    assert not (repo / "planted-ran").exists()


def test_refuses_on_timeout(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.domains.projects.repo_branches as mod

    repo = _repo(tmp_path)
    project_id = _project()
    repo_id = _link(project_id, repo)

    def slow(argv: list[str], **kwargs: Any):
        raise subprocess.TimeoutExpired(argv, kwargs.get("timeout") or 0)

    monkeypatch.setattr(mod.subprocess, "run", slow)
    with _refusal("git timed out"):
        _read(project_id, repo_id)


# --- the fence: read-only, fixed argv, scrubbed environment ------------------------


def _tree_fingerprint(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for path in sorted(root.rglob("*")):
        if path.is_file():
            out[str(path.relative_to(root))] = hashlib.sha256(path.read_bytes()).hexdigest()
    return out


def test_runs_only_read_only_git_with_a_scrubbed_environment_and_writes_nothing(
    events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import lens.domains.projects.repo_branches as mod

    repo = _repo(tmp_path)
    _git(repo, "worktree", "add", "-q", "-b", "wt", str(tmp_path / "wt"))
    decoy = _repo(tmp_path, name="decoy")
    project_id = _project()
    repo_id = _link(project_id, repo)
    _link(project_id, _repo(tmp_path, name="sibling"))
    before = _tree_fingerprint(repo / ".git")
    monkeypatch.setenv("GIT_DIR", str(decoy / ".git"))
    monkeypatch.setenv("GIT_WORK_TREE", str(decoy))
    monkeypatch.setenv("GIT_CONFIG_PARAMETERS", "'core.fsmonitor'='touch fsmonitor-ran'")
    calls: list[dict[str, Any]] = []
    real_run = subprocess.run

    def spy(argv: list[str], **kwargs: Any):
        calls.append({"argv": list(argv), **kwargs})
        return real_run(argv, **kwargs)

    monkeypatch.setattr(mod.subprocess, "run", spy)
    result = _read(project_id, repo_id)
    assert result.head_branch == "main"  # the linked repo, not the decoy
    assert calls
    allowed = {"rev-parse", "for-each-ref", "worktree", "symbolic-ref", "config", "rev-list"}
    for call in calls:
        argv = call["argv"]
        assert os.path.isabs(argv[0]) and os.path.basename(argv[0]) == "git"
        assert argv[1:7] == ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never"]
        assert argv[7] in allowed
        if argv[7] == "worktree":
            assert argv[8:] == ["list", "--porcelain"]
        if argv[7] == "config":
            assert argv[8] == "--get"
        assert call["shell"] is False
        assert call["stdin"] is subprocess.DEVNULL
        assert call["timeout"] and call["timeout"] <= mod.GIT_TIMEOUT_S
        env = call["env"]
        assert not {"GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_PARAMETERS"} & set(env)
        assert env["GIT_TERMINAL_PROMPT"] == "0"
        assert env["GIT_OPTIONAL_LOCKS"] == "0"
        assert env["GIT_CEILING_DIRECTORIES"] == os.path.dirname(call["cwd"])
    assert _tree_fingerprint(repo / ".git") == before
    assert not list(tmp_path.rglob("fsmonitor-ran"))


# --- assignments ---------------------------------------------------------------------


def test_assigning_an_agent_shows_it_on_the_worktree_and_survives_a_reload(events, tmp_path: Path):
    repo = _repo(tmp_path)
    feature = tmp_path / "lens-analyst"
    _git(repo, "worktree", "add", "-q", "-b", "agent/analyst", str(feature))
    project_id = _project()
    repo_id = _link(project_id, repo)
    feature_id = _link(project_id, feature)
    link_id = _agent(project_id)

    result = _assign(project_id, feature_id, link_id, name="Analyst")
    assert result.status == "assigned"
    assert result.assigned is not None
    assert (result.assigned.name, result.assigned.target_id, result.assigned.link_id) == ("Analyst", "a_analyst", link_id)
    assert result.resource.metadata["assigned_agent"]["link_kind"] == "nexus-agent"
    assert events == [("projects_changed", {"id": project_id, "resource_updated": feature_id})]

    for _ in range(2):  # a fresh read each time: it is stored, not cached
        entry = next(w for w in _read(project_id, repo_id).worktrees if os.path.realpath(w.path) == os.path.realpath(feature))
        assert entry.assigned is not None and entry.assigned.link_id == link_id
        assert entry.assigned.name == "Analyst"

    events.clear()
    assert _assign(project_id, feature_id, link_id, name="Analyst").status == "unchanged"
    assert events == []

    cleared = _assign(project_id, feature_id, None)
    assert (cleared.status, cleared.assigned) == ("cleared", None)
    assert "assigned_agent" not in cleared.resource.metadata
    entry = next(w for w in _read(project_id, repo_id).worktrees if os.path.realpath(w.path) == os.path.realpath(feature))
    assert entry.assigned is None
    events.clear()
    assert _assign(project_id, feature_id, None).status == "unchanged"
    assert events == []


def test_an_assignment_whose_agent_is_no_longer_linked_reads_as_stale(events, tmp_path: Path):
    repo = _repo(tmp_path)
    project_id = _project()
    repo_id = _link(project_id, repo)
    link_id = _agent(project_id)
    _assign(project_id, repo_id, link_id)
    assert _read(project_id, repo_id).assigned.link_id == link_id
    _unlink_agent(project_id, link_id)
    stale = _read(project_id, repo_id).assigned
    assert stale is not None and stale.link_id is None and stale.name == "analyst"
    # Linking the same agent again revives it under the new link id.
    again = _agent(project_id)
    assert _read(project_id, repo_id).assigned.link_id == again


def test_assignment_name_defaults_and_bounds_and_keeps_other_metadata(events, tmp_path: Path):
    from lens.domains.projects.crud import update_project_resource_impl
    from lens.schemas import UpdateProjectResourceArgs

    folder = tmp_path / "notes"
    folder.mkdir()
    project_id = _project()
    folder_id = _link(project_id, folder)
    _run(update_project_resource_impl(UpdateProjectResourceArgs(resource_id=folder_id, metadata={"keep": 1}), _FakeHandle()))
    labelled = _agent(project_id, target="a_builder", label="builder")
    unlabelled = _agent(project_id, target="a_" + "x" * 120, label=None)
    assert _assign(project_id, folder_id, labelled).assigned.name == "builder"
    result = _assign(project_id, folder_id, unlabelled)
    assert result.assigned.name == ("a_" + "x" * 120)[:80]
    assert result.resource.metadata["keep"] == 1
    assert _assign(project_id, folder_id, labelled, name="  " + "n" * 200 + "  ").assigned.name == "n" * 80
    with _refusal("agent name contains control characters"):
        _assign(project_id, folder_id, labelled, name="bad\nname")


def test_assignment_refusals_before_any_write(events, tmp_path: Path):
    project_id = _project()
    folder = tmp_path / "notes"
    folder.mkdir()
    folder_id = _link(project_id, folder)
    other = _project("Other")
    foreign_link = _agent(other)
    with _refusal("project not found: nope"):
        _assign("nope", folder_id, None)
    with _refusal("project resource not found: missing"):
        _assign(project_id, "missing", None)
    with _refusal(f"runtime link not found: {foreign_link}"):
        _assign(project_id, folder_id, foreign_link)
    with _refusal("runtime link id cannot be empty"):
        _assign(project_id, folder_id, "  ")
    from lens.domains.projects.crud import _read_project_detail

    internal = next(r for r in _read_project_detail(project_id).resources if r.role in {"internal", "session_internal"})
    with pytest.raises(RuntimeError, match="^(project resource not found|resource is not a repo or folder): "):
        _assign(project_id, internal.id, None)
    assert events == []
