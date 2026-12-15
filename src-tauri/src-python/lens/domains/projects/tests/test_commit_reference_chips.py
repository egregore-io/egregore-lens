"""T-1479 regression tests: commit reference URI validation, repo-scoped commit resolution, and page-save checks."""
from __future__ import annotations

import subprocess
from pathlib import Path

from lens.domains.projects.repo_commits import read_commit, resolve_commit_exists, resolve_commits
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_nerve_pages import _bridge, _ok
from lens.project_document_rules import check_page, parse_commit_uri
from lens.schemas.projects import ProjectReadCommitArgs, ProjectResolveCommitsArgs


def _git(repo: Path, *args: str) -> str:
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    proc = subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True, text=True)
    return proc.stdout.strip()


def _init_repo(path: Path, filename: str, content: str, message: str) -> str:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-b", "main")
    (path / filename).write_text(content, encoding="utf-8")
    _git(path, "add", filename)
    _git(path, "commit", "-m", message)
    return _git(path, "rev-parse", "HEAD")


def test_parse_commit_uri_and_check_page_rules():
    assert parse_commit_uri("lens://project/proj_1/commit/9481ab6e") == ("proj_1", None, "9481ab6e")
    assert parse_commit_uri("lens://project/proj_1/commit/egregore-lens/9481AB6E") == (
        "proj_1",
        "egregore-lens",
        "9481ab6e",
    )
    assert parse_commit_uri("lens://project/proj_1/commit/not-a-sha") is None
    assert parse_commit_uri("lens://project/proj_1/commit/../9481ab6e") is None
    assert parse_commit_uri("lens://project/proj_1/plans/spec") is None

    # Malformed commit URI is rejected offline; fenced examples and placeholders are ignored.
    bad = (
        "# Release notes\n\n"
        "Bad link [oops](lens://project/proj_1/commit/not-a-sha).\n\n"
        "Template placeholder `lens://project/<id>/commit/<sha>` is allowed.\n\n"
        "```md\n"
        "lens://project/proj_1/commit/not-a-sha\n"
        "```\n"
    )
    issues = check_page(bad)
    assert len(issues) == 1
    assert issues[0].rule == "commit"
    assert issues[0].line == 3

    # Resolver checks both canonical URIs and commit:[<repo>@]<sha> shorthands.
    good = (
        "# Release notes\n\n"
        "See [fix](lens://project/proj_1/commit/egregore-lens/9481ab6e) and commit:9481ab6e.\n"
    )
    seen: list[tuple[str | None, str, str | None]] = []

    def resolver(pid: str | None, sha: str, repo: str | None) -> bool:
        seen.append((pid, sha, repo))
        return sha == "9481ab6e"

    assert check_page(good, resolve_commit=resolver) == []
    assert seen == [("proj_1", "9481ab6e", "egregore-lens"), (None, "9481ab6e", None)]

    missing = "# Release notes\n\nBroken commit:deadbeef.\n"
    missing_issues = check_page(missing, resolve_commit=resolver)
    assert len(missing_issues) == 1
    assert missing_issues[0].rule == "commit"
    assert "deadbeef" in missing_issues[0].message


def test_repo_scoped_commit_resolution_and_page_save_validation(tmp_path: Path):
    repo_a = tmp_path / "repo-alpha"
    repo_b = tmp_path / "repo-beta"
    oid_a = _init_repo(repo_a, "alpha.txt", "hello alpha\n", "Add alpha file")
    oid_b = _init_repo(repo_b, "beta.txt", "hello beta\n", "Add beta file")
    short_a = oid_a[:8]
    short_b = oid_b[:8]

    ProjectsService()
    proj = _ok("projects.create_project", {"name": "T1479 commit repos"})
    project_id = proj["id"]
    _ok("projects.link_project_folder", {"project_id": project_id, "path": str(repo_a)})
    _ok("projects.link_project_folder", {"project_id": project_id, "path": str(repo_b)})

    # Repo filter isolates commits to the named linked repository.
    only_a = resolve_commits(ProjectResolveCommitsArgs(project_id=project_id, prefixes=[short_a, short_b], repo="repo-alpha"))
    assert [row.oid for row in only_a.commits] == [oid_a]
    assert resolve_commit_exists(project_id, short_a, "repo-alpha") is True
    assert resolve_commit_exists(project_id, short_b, "repo-alpha") is False
    assert resolve_commit_exists(project_id, short_b, "repo-beta") is True

    # Reading the resolved commit returns its changed files and diff excerpt.
    preview = read_commit(
        ProjectReadCommitArgs(project_id=project_id, resource_id=only_a.commits[0].resource_id, oid=oid_a)
    )
    assert preview.subject == "Add alpha file"
    assert [(f.path, f.additions, f.deletions) for f in preview.files] == [("alpha.txt", 1, 0)]
    assert "+hello alpha" in preview.diff

    # Saving a Nerve Center page accepts valid commit links and refuses unresolved ones.
    valid_doc = (
        "# Release summary\n\n"
        f"Landed [alpha](lens://project/{project_id}/commit/repo-alpha/{short_a}) and commit:repo-beta@{short_b}.\n"
    )
    saved = _ok(
        "projects.project_doc_write",
        {"project_id": project_id, "kind": "reports", "slug": "release-summary", "content": valid_doc, "create_only": True},
    )
    assert saved["slug"] == "release-summary"

    wrong_repo = (
        "# Bad release\n\n"
        f"Wrong repo [oops](lens://project/{project_id}/commit/repo-alpha/{short_b}).\n"
    )
    refused = _bridge(
        "projects.project_doc_write",
        {"project_id": project_id, "kind": "reports", "slug": "bad-release", "content": wrong_repo, "create_only": True},
    )
    assert refused["ok"] is False
    assert "commit" in refused["error"]
    assert short_b in refused["error"]
