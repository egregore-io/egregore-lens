"""Isolated tests for project-level Git repository initialization and takeover."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess

import pytest

from lens.domains.projects import project_git
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_nerve_pages import _bridge


def _git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        env={
            "PATH": os.environ.get("PATH", ""),
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Operator",
            "GIT_AUTHOR_EMAIL": "operator@example.invalid",
            "GIT_COMMITTER_NAME": "Operator",
            "GIT_COMMITTER_EMAIL": "operator@example.invalid",
            "LC_ALL": "C",
        },
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout


def _commit_files(repo: Path, rev: str = "HEAD") -> set[str]:
    out = _git(repo, "ls-tree", "-r", "--name-only", rev)
    return {line for line in out.splitlines() if line}


def _snapshot_tree(root: Path) -> dict[str, bytes]:
    snap: dict[str, bytes] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        cur = Path(dirpath)
        dirnames[:] = sorted(d for d in dirnames if d != ".git" and not (cur / d).is_symlink())
        for fname in sorted(filenames):
            fpath = cur / fname
            if fpath.is_symlink():
                continue
            snap[fpath.relative_to(root).as_posix()] = fpath.read_bytes()
    return snap


@pytest.fixture(autouse=True)
def _reset_cache():
    project_git.reset_initialized_cache()
    yield
    project_git.reset_initialized_cache()


def test_new_project_creation_initializes_ordinary_git_repo_on_main():
    ProjectsService()
    created = _bridge("projects.create_project", {"name": "Auto Git Project"})
    assert created["ok"], created
    project_id = created["result"]["id"]
    home = _project_internal_workspace_dir(project_id)

    assert (home / ".git").is_dir()
    assert not (home / ".gitignore").exists()
    assert not (home / ".git" / "lens").exists()
    assert _git(home, "symbolic-ref", "--short", "HEAD").strip() == "main"

    exclude_text = (home / ".git" / "info" / "exclude").read_text(encoding="utf-8")
    assert project_git.EXCLUDE_BEGIN in exclude_text
    assert project_git.EXCLUDE_END in exclude_text
    assert "\n/*\n" not in exclude_text


def test_existing_project_baseline_includes_pages_roles_onboarding_and_excludes_forbidden(tmp_path: Path):
    home = tmp_path / "existing-project"
    home.mkdir()

    # Included files: pages, roles, onboarding
    included_files = {
        "plans/roadmap.md": b"# Roadmap\n",
        "docs/architecture.md": b"# Architecture\n",
        "reports/summary.md": b"# Summary\n",
        "templates/note.md": b"# {{title}}\n",
        "notes/meeting.md": b"# Meeting\n",
        "roles.json": b'{"roles":[]}\n',
        "team-roles.json": b'{"version":1}\n',
        "skills/lens-projects/SKILL.md": b"# Base Skill\n",
        "skills/role-reviewer/SKILL.md": b"# Reviewer Skill\n",
        "onboarding.md": b"# Project Onboarding\n",
        "onboarding/guides/start.md": b"# Start Here\n",
    }
    for rel, content in included_files.items():
        path = home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    # Excluded files: secrets, DBs, WAL/locks, logs/runtime/caches, generated, mockups, media, binary, oversized
    excluded_files = {
        ".env": b"API_KEY=secret\n",
        ".env.local": b"TOKEN=secret\n",
        "keys.pem": b"PRIVATE KEY\n",
        "service.key": b"KEY\n",
        "auth.json": b'{"cookie":"x"}\n',
        "oauth-session.json": b'{"refresh":"x"}\n',
        "docs/my-token.md": b"secret token doc\n",
        "docs/credential-notes.md": b"credentials\n",
        "docs/secret-plan.md": b"secret\n",
        "id_ed25519": b"SSH KEY\n",
        "ui-cache.sqlite3": b"sqlite bytes\n",
        "ui-cache.sqlite3-wal": b"wal bytes\n",
        "state.db": b"db bytes\n",
        "run.lock": b"lock\n",
        "plans/index.md": b"# Generated Index\n",
        "logs/runtime.log": b"log line\n",
        "inbox/incoming.md": b"# Inbox Draft\n",
        "artifacts/output.md": b"# Artifact\n",
        "skills/role-reviewer/.versions/1.md": b"# Old Version\n",
        "skills/other-tool/SKILL.md": b"# Unrelated Skill\n",
        "docs/.hidden.md": b"# Hidden\n",
        "docs/nested/deep.md": b"# Nested Doc\n",
        "mockups/home/index.html": b"<h1>Mockup</h1>\n",
        "clip.mp4": b"video\n",
        "archive.zip": b"zip\n",
        "docs/binary.md": b"hello\x00world\n",
        "docs/huge.md": b"a" * (project_git.MAX_TEXT_FILE_BYTES + 16),
    }
    for rel, content in excluded_files.items():
        path = home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    # Symlink and nested git repo must never be staged
    outside = tmp_path / "outside.md"
    outside.write_text("# Outside\n", encoding="utf-8")
    (home / "docs" / "symlink.md").symlink_to(outside)

    nested_repo = home / "onboarding" / "nested-repo"
    (nested_repo / ".git").mkdir(parents=True)
    (nested_repo / "inside.md").write_text("# Nested Repo\n", encoding="utf-8")

    before_tree = _snapshot_tree(home)

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "initialized", result
    assert result.commit is not None
    assert set(result.committed_paths) == set(included_files)
    assert _commit_files(home) == set(included_files)

    # Every working-tree file remains byte-for-byte untouched.
    assert _snapshot_tree(home) == before_tree

    # Idempotent on repeated call.
    again = project_git.ensure_project_git_repo(home)
    assert again.status == "already_ready"
    assert again.commit is None

    # Forced re-run with no changes produces no extra commit.
    forced = project_git.ensure_project_git_repo(home, force=True)
    assert forced.status == "taken_over"
    assert forced.commit is None


def test_takeover_preserves_branch_excludes_user_staging_and_respects_gitignore(tmp_path: Path):
    home = tmp_path / "handmade-repo"
    (home / "docs").mkdir(parents=True)

    # Build a hand-made git repo on a custom branch with prior history.
    _git(home, "init", "-b", "custom-work")
    (home / "README.txt").write_text("User readme\n", encoding="utf-8")
    (home / ".gitignore").write_text("docs/ignored.md\n", encoding="utf-8")
    (home / "docs" / "conflict.md").write_text("# Conflict baseline\n", encoding="utf-8")
    _git(home, "add", "README.txt", ".gitignore", "docs/conflict.md")
    _git(home, "commit", "-m", "User initial commit")
    prior_head = _git(home, "rev-parse", "HEAD").strip()

    # Add custom user rules to .git/info/exclude.
    exclude_path = home / ".git" / "info" / "exclude"
    exclude_path.write_text("# User custom excludes\n*.mycustom\n", encoding="utf-8")

    # Stage an unrelated user file.
    (home / "user-staged.txt").write_text("Keep me staged\n", encoding="utf-8")
    _git(home, "add", "user-staged.txt")

    # Create an unrelated unstaged user file (must remain visible in git status!).
    (home / "scratch.txt").write_text("Visible in git status\n", encoding="utf-8")

    # Stage a same-path conflict on docs/conflict.md, plus an unstaged edit on top.
    (home / "docs" / "conflict.md").write_text("# User staged version\n", encoding="utf-8")
    _git(home, "add", "docs/conflict.md")
    (home / "docs" / "conflict.md").write_text("# User working tree version\n", encoding="utf-8")

    # Create a git-ignored page (must NEVER be committed).
    (home / "docs" / "ignored.md").write_text("# Ignored page\n", encoding="utf-8")

    # Create clean new tracked files that SHOULD be adopted.
    (home / "docs" / "adopted.md").write_text("# Adopted page\n", encoding="utf-8")
    (home / "team-roles.json").write_text('{"version":1}\n', encoding="utf-8")

    before_tree = _snapshot_tree(home)

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "taken_over", result
    assert result.commit is not None
    assert set(result.committed_paths) == {"docs/adopted.md", "team-roles.json"}
    assert result.deferred_paths == ("docs/conflict.md",)

    # Custom branch and parent commit preserved.
    assert _git(home, "symbolic-ref", "--short", "HEAD").strip() == "custom-work"
    assert _git(home, "rev-parse", "HEAD^").strip() == prior_head

    # HEAD contains only prior files + adopted files; never user-staged.txt or ignored.md.
    head_files = _commit_files(home)
    assert head_files == {"README.txt", ".gitignore", "docs/conflict.md", "docs/adopted.md", "team-roles.json"}
    assert _git(home, "show", "HEAD:docs/conflict.md") == "# Conflict baseline\n"

    # Both user-staged.txt and docs/conflict.md stay staged verbatim in .git/index.
    staged = set(_git(home, "diff", "--cached", "--name-only").splitlines())
    assert staged == {"user-staged.txt", "docs/conflict.md"}
    assert _git(home, "show", ":docs/conflict.md") == "# User staged version\n"
    assert _git(home, "show", ":user-staged.txt") == "Keep me staged\n"

    # Unrelated unstaged user file remains visible in git status (no `/*` exclude!).
    porcelain = _git(home, "status", "--porcelain")
    assert "?? scratch.txt" in porcelain
    assert "A  user-staged.txt" in porcelain
    assert "MM docs/conflict.md" in porcelain
    assert "docs/adopted.md" not in porcelain
    assert "team-roles.json" not in porcelain

    # User exclude lines preserved alongside Lens's managed denylist block.
    exclude_after = exclude_path.read_text(encoding="utf-8")
    assert "# User custom excludes\n*.mycustom\n" in exclude_after
    assert project_git.EXCLUDE_BEGIN in exclude_after
    assert project_git.EXCLUDE_END in exclude_after
    assert "\n/*\n" not in exclude_after

    # Working tree untouched.
    assert _snapshot_tree(home) == before_tree


def test_takeover_with_unborn_branch_preserves_user_staged_file(tmp_path: Path):
    home = tmp_path / "unborn-repo"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "user-staged.txt").write_text("Staged before first commit\n", encoding="utf-8")
    _git(home, "add", "user-staged.txt")
    (home / "docs" / "first.md").write_text("# First\n", encoding="utf-8")

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "taken_over", result
    assert result.committed_paths == ("docs/first.md",)
    assert _commit_files(home) == {"docs/first.md"}

    staged = set(_git(home, "diff", "--cached", "--name-only").splitlines())
    assert staged == {"user-staged.txt"}


def test_legacy_exclude_block_migrated_in_place_preserving_user_rules(tmp_path: Path):
    home = tmp_path / "legacy-exclude"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    exclude_path = home / ".git" / "info" / "exclude"
    exclude_path.write_text(
        "# Top user rule\n"
        "*.keep-top\n"
        "# lens-nerve-center:begin\n"
        "/*\n"
        "!/docs/\n"
        "/docs/*\n"
        "!/docs/*.md\n"
        "# lens-nerve-center:end\n"
        "# Bottom user rule\n"
        "*.keep-bottom\n",
        encoding="utf-8",
    )
    (home / "unrelated.txt").write_text("Must become visible again\n", encoding="utf-8")

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "taken_over", result

    updated = exclude_path.read_text(encoding="utf-8")
    assert "# Top user rule\n*.keep-top\n" in updated
    assert "# Bottom user rule\n*.keep-bottom\n" in updated
    assert project_git.LEGACY_EXCLUDE_BEGIN not in updated
    assert project_git.LEGACY_EXCLUDE_END not in updated
    assert project_git.EXCLUDE_BEGIN in updated
    assert project_git.EXCLUDE_END in updated
    assert "\n/*\n" not in updated

    # Unrelated user file is now visible in git status.
    assert "?? unrelated.txt" in _git(home, "status", "--porcelain")


def test_active_git_operation_and_detached_head_defer_cleanly(tmp_path: Path):
    home = tmp_path / "busy-repo"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    _git(home, "add", "docs/base.md")
    _git(home, "commit", "-m", "Base")
    base_oid = _git(home, "rev-parse", "HEAD").strip()

    (home / "docs" / "new.md").write_text("# Pending\n", encoding="utf-8")

    # 1. index.lock defers
    lock = home / ".git" / "index.lock"
    lock.write_bytes(b"locked")
    res_lock = project_git.ensure_project_git_repo(home)
    assert res_lock.status == "deferred_git_operation"
    assert _git(home, "rev-parse", "HEAD").strip() == base_oid
    lock.unlink()

    # 2. MERGE_HEAD defers
    merge_head = home / ".git" / "MERGE_HEAD"
    merge_head.write_text(base_oid + "\n", encoding="utf-8")
    res_merge = project_git.ensure_project_git_repo(home)
    assert res_merge.status == "deferred_git_operation"
    assert _git(home, "rev-parse", "HEAD").strip() == base_oid
    merge_head.unlink()

    # 3. Detached HEAD defers
    _git(home, "checkout", "--detach", base_oid)
    res_detached = project_git.ensure_project_git_repo(home)
    assert res_detached.status == "deferred_git_operation"
    assert _git(home, "rev-parse", "HEAD").strip() == base_oid

    # 4. Once back on branch, takeover succeeds cleanly
    _git(home, "checkout", "main")
    res_ok = project_git.ensure_project_git_repo(home)
    assert res_ok.status == "taken_over"
    assert res_ok.committed_paths == ("docs/new.md",)


def test_missing_git_never_blocks_project_creation(monkeypatch):
    ProjectsService()
    monkeypatch.setattr(project_git, "_find_git", lambda path_env=None: None)
    created = _bridge("projects.create_project", {"name": "No Git Host"})
    assert created["ok"], created
    home = _project_internal_workspace_dir(created["result"]["id"])
    assert home.is_dir()
    assert not (home / ".git").exists()

    res = project_git.ensure_project_git_repo(home, path_env="")
    assert res.status == "git_unavailable"


def test_existing_project_sweep_and_plain_git_history_reads(tmp_path: Path):
    projects_root = tmp_path / "projects"
    p1 = projects_root / "proj-alpha"
    p2 = projects_root / "proj-beta"
    (p1 / "docs").mkdir(parents=True)
    (p2 / "onboarding").mkdir(parents=True)
    (p1 / "docs" / "guide.md").write_text("# Guide\n\nLine one\n", encoding="utf-8")
    (p2 / "onboarding" / "intro.md").write_text("# Intro\n", encoding="utf-8")

    # Symlinked folder and dot-directory under projects/ are ignored.
    outside = tmp_path / "outside-proj"
    outside.mkdir()
    (projects_root / "linked").symlink_to(outside)
    (projects_root / ".hidden").mkdir()

    results = project_git.ensure_existing_project_repos(projects_root)
    assert [Path(r.project_dir).name for r in results] == ["proj-alpha", "proj-beta"]
    assert all(r.status == "initialized" for r in results)
    assert not (outside / ".git").exists()
    assert not (projects_root / ".hidden" / ".git").exists()

    # Plain git read helpers return history and diff for committed pages.
    hist = project_git.read_page_history(p1, "docs/guide.md")
    assert hist.state == "ok" and len(hist.entries) == 1
    entry = hist.entries[0]
    diff = project_git.read_page_diff(p1, "docs/guide.md", entry.commit)
    assert diff.content == "# Guide\n\nLine one\n"
    assert diff.added == 3 and diff.removed == 0


def test_reopen_after_cache_reset_does_not_recommit_dirty_working_tree(tmp_path: Path):
    home = tmp_path / "persisted-adoption"
    (home / "docs").mkdir(parents=True)
    doc = home / "docs" / "a.md"
    doc.write_text("# Baseline\n", encoding="utf-8")

    first = project_git.ensure_project_git_repo(home)
    assert first.status == "initialized" and first.commit is not None
    baseline_head = _git(home, "rev-parse", "HEAD").strip()

    # Edit docs/a.md in working tree, then simulate full process restart via cache reset.
    doc.write_text("# Uncommitted local edit\n", encoding="utf-8")
    project_git.reset_initialized_cache()

    reopen = project_git.ensure_project_git_repo(home)
    assert reopen.status == "already_ready"
    assert reopen.commit is None
    assert _git(home, "rev-parse", "HEAD").strip() == baseline_head
    assert _git(home, "show", "HEAD:docs/a.md") == "# Baseline\n"
    assert " M docs/a.md" in _git(home, "status", "--porcelain")
    assert doc.read_text(encoding="utf-8") == "# Uncommitted local edit\n"

    # Also verify startup sweep does not re-commit dirty edits across restarts.
    project_git.reset_initialized_cache()
    swept = project_git.ensure_existing_project_repos(tmp_path)
    assert len(swept) == 1 and swept[0].status == "already_ready"
    assert _git(home, "rev-parse", "HEAD").strip() == baseline_head


def test_concurrent_staging_before_lock_and_during_ref_update_is_preserved(tmp_path: Path, monkeypatch):
    home = tmp_path / "race-stage"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    _git(home, "add", "docs/base.md")
    _git(home, "commit", "-m", "Base")
    base_oid = _git(home, "rev-parse", "HEAD").strip()

    # Two new unstaged files: docs/a.md will be raced by a concurrent `git add`
    # with a distinct blob right after initial blob hashing (before index.lock).
    (home / "docs" / "a.md").write_text("# Working copy A\n", encoding="utf-8")
    (home / "docs" / "b.md").write_text("# Clean B\n", encoding="utf-8")

    real_run_git = project_git._run_git
    raced = {"done": False, "saw_lock_on_update_ref": False}

    def racing_run_git(git_bin, project_dir, args, **kwargs):
        # Verify that during `update-ref`, `.git/index.lock` is exclusively held so no
        # external `git add` can race between ref CAS and index publication.
        if args and args[0] == "update-ref":
            raced["saw_lock_on_update_ref"] = (home / ".git" / "index.lock").is_file()
            blocked = subprocess.run(
                ["git", "add", "docs/b.md"],
                cwd=str(home),
                capture_output=True,
                text=True,
                check=False,
            )
            assert blocked.returncode != 0
        res = real_run_git(git_bin, project_dir, args, **kwargs)
        # Immediately after hashing docs/b.md (just before index.lock acquisition),
        # simulate a concurrent user staging a distinct blob for docs/a.md.
        if args and args[0] == "hash-object" and not raced["done"] and kwargs.get("stdin_bytes") == b"# Clean B\n":
            raced["done"] = True
            (home / "docs" / "a.md").write_text("# Distinct user staged A\n", encoding="utf-8")
            _git(home, "add", "docs/a.md")
            (home / "docs" / "a.md").write_text("# Working copy A\n", encoding="utf-8")
        return res

    monkeypatch.setattr(project_git, "_run_git", racing_run_git)

    result = project_git.ensure_project_git_repo(home)
    assert raced["done"] and raced["saw_lock_on_update_ref"]
    assert result.status == "taken_over", result
    assert result.committed_paths == ("docs/b.md",)
    assert result.deferred_paths == ("docs/a.md",)

    # HEAD advanced for docs/b.md ONLY; docs/a.md is NOT in HEAD and retains the
    # distinct user-staged blob in .git/index!
    assert _git(home, "rev-parse", "HEAD^").strip() == base_oid
    assert _commit_files(home) == {"docs/base.md", "docs/b.md"}
    assert _git(home, "show", ":docs/a.md") == "# Distinct user staged A\n"
    assert (home / "docs" / "a.md").read_text(encoding="utf-8") == "# Working copy A\n"
    assert not (home / ".git" / "index.lock").exists()


def test_partial_failure_reported_when_index_publication_fails_after_ref_cas(tmp_path: Path, monkeypatch):
    home = tmp_path / "partial-fail"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "a.md").write_text("# Partial\n", encoding="utf-8")

    def fail_publish(lock_path: Path, real_index_path: Path) -> None:
        raise OSError("simulated index publish failure")

    monkeypatch.setattr(project_git, "_publish_locked_index", fail_publish)

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "partial_failure", result
    assert result.commit is not None
    assert result.committed_paths == ("docs/a.md",)
    assert result.reason and "real index sync failed" in result.reason
    # Lock file cleaned up; adoption marker NOT persisted so retry is not suppressed.
    assert not (home / ".git" / "index.lock").exists()
    cfg = subprocess.run(
        ["git", "-C", str(home), "config", "--local", "--bool", "--get", project_git._ADOPTED_CONFIG_KEY],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cfg.returncode != 0


def test_staged_rename_with_recreated_source_preserves_status_and_head(tmp_path: Path):
    home = tmp_path / "staged-rename"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "a.md").write_text("# Original A\n", encoding="utf-8")
    _git(home, "add", "docs/a.md")
    _git(home, "commit", "-m", "Add A")
    original_head = _git(home, "rev-parse", "HEAD").strip()

    # Stage a rename (git mv docs/a.md docs/b.md), then recreate docs/a.md untracked.
    _git(home, "mv", "docs/a.md", "docs/b.md")
    (home / "docs" / "a.md").write_text("# Recreated A\n", encoding="utf-8")
    status_before = _git(home, "status", "--porcelain")
    assert "R  docs/a.md -> docs/b.md" in status_before
    assert "?? docs/a.md" in status_before

    result = project_git.ensure_project_git_repo(home)
    assert result.status == "taken_over", result
    assert result.commit is None
    assert result.committed_paths == ()
    assert set(result.deferred_paths) == {"docs/a.md", "docs/b.md"}

    # HEAD and porcelain status (staged rename + untracked recreated source) remain identical.
    assert _git(home, "rev-parse", "HEAD").strip() == original_head
    assert _git(home, "status", "--porcelain") == status_before
    assert _git(home, "show", "HEAD:docs/a.md") == "# Original A\n"
    assert _git(home, "show", ":docs/b.md") == "# Original A\n"
    assert (home / "docs" / "a.md").read_text(encoding="utf-8") == "# Recreated A\n"
