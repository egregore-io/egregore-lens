"""Isolated tests for project-level Git repository initialization and takeover."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import time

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
    project_git.reset_commit_queues()
    project_git.reset_initialized_cache()
    prev_debounce = project_git.set_project_git_debounce_seconds(project_git.DEFAULT_COMMIT_DEBOUNCE_SECONDS)
    yield
    project_git.reset_commit_queues()
    project_git.set_project_git_debounce_seconds(prev_debounce)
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


def _log_entries(repo: Path) -> list[tuple[str, str, str, str]]:
    """Return [(oid, author_name, committer_email, subject), ...] oldest-first."""
    out = _git(repo, "log", "--reverse", "--format=%H%x00%an%x00%ce%x00%s")
    entries: list[tuple[str, str, str, str]] = []
    for line in out.splitlines():
        if not line:
            continue
        oid, author, committer_email, subject = line.split("\x00", 3)
        entries.append((oid, author, committer_email, subject))
    return entries


def test_same_author_rapid_saves_coalesce_after_debounce_with_no_extra_git_state(tmp_path: Path):
    home = tmp_path / "coalesce-project"
    (home / "plans").mkdir(parents=True)
    (home / "docs").mkdir(parents=True)
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    # Wait briefly before the debounce expires to confirm commits are debounced, not synchronous.
    debounce = 0.25
    plan_path = home / "plans" / "spec.md"
    guide_path = home / "docs" / "guide.md"

    first_plan = b"# Spec\n\nFirst draft\n"
    second_plan = b"# Spec\n\nRefined draft\n"
    guide_bytes = b"# Guide\n\nReady\n"

    plan_path.write_bytes(first_plan)
    assert project_git.schedule_project_git_commit(
        home,
        {"plans/spec.md": first_plan},
        author="author-one",
        summary="Save plans/spec.md",
        debounce_seconds=debounce,
    )
    time.sleep(0.05)
    # Still within debounce window -> no commit yet (unborn HEAD).
    head_probe = subprocess.run(
        ["git", "-C", str(home), "rev-parse", "--verify", "HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert head_probe.returncode != 0

    plan_path.write_bytes(second_plan)
    assert project_git.schedule_project_git_commit(
        home,
        {"plans/spec.md": second_plan},
        author="author-one",
        summary="Save plans/spec.md",
        debounce_seconds=debounce,
    )
    guide_path.write_bytes(guide_bytes)
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/guide.md": guide_bytes},
        author="author-one",
        summary="Save docs/guide.md",
        debounce_seconds=debounce,
    )

    # Wait for the natural debounce timer to fire (no manual flush).
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        probe = subprocess.run(
            ["git", "-C", str(home), "rev-parse", "--verify", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        if probe.returncode == 0 and project_git.flush_project_git_commits(home, timeout=0.01):
            break
        time.sleep(0.05)

    entries = _log_entries(home)
    assert len(entries) == 1
    oid, author, committer_email, _subject = entries[0]
    assert author == "author-one"
    assert committer_email == project_git.LENS_AUTHOR_EMAIL
    assert _git(home, "show", f"{oid}:plans/spec.md") == "# Spec\n\nRefined draft\n"
    assert _git(home, "show", f"{oid}:docs/guide.md") == "# Guide\n\nReady\n"
    assert _git(home, "status", "--porcelain") == ""

    # No custom diary directory or metadata files beside standard git internals.
    assert not (home / ".git" / "lens").exists()
    assert not any(p.name.startswith("lens-") for p in (home / ".git").iterdir())

    # Plain history reader treats a root Lens save commit as a save, not a generic baseline.
    hist = project_git.read_page_history(home, "plans/spec.md")
    assert hist.state == "ok" and len(hist.entries) == 1
    assert hist.entries[0].source == "save"
    assert hist.entries[0].recorded_by_lens is True
    assert hist.entries[0].writer_label == "author-one"
    assert hist.entries[0].saved_at is not None


def test_two_authors_editing_same_file_within_debounce_preserve_separate_captured_commits(tmp_path: Path):
    home = tmp_path / "two-authors"
    (home / "plans").mkdir(parents=True)
    spec = home / "plans" / "spec.md"
    spec.write_text("# Spec\n\nBaseline\n", encoding="utf-8")
    init_res = project_git.ensure_project_git_repo(home)
    assert init_res.status == "initialized" and init_res.commit is not None

    # Long debounce guarantees the timer never fires between the three rapid saves.
    first_bytes = b"# Spec\n\nEdited by first author\n"
    second_bytes = b"# Spec\n\nEdited by second author\n"
    third_bytes = b"# Spec\n\nFollow-up by first author\n"

    spec.write_bytes(first_bytes)
    project_git.schedule_project_git_commit(
        home,
        {"plans/spec.md": first_bytes},
        author="author-one",
        summary="Save plans/spec.md",
        debounce_seconds=30.0,
    )
    spec.write_bytes(second_bytes)
    project_git.schedule_project_git_commit(
        home,
        {"plans/spec.md": second_bytes},
        author="author-two",
        summary="Save plans/spec.md",
        debounce_seconds=30.0,
    )
    spec.write_bytes(third_bytes)
    project_git.schedule_project_git_commit(
        home,
        {"plans/spec.md": third_bytes},
        author="author-one",
        summary="Save plans/spec.md",
        debounce_seconds=30.0,
    )

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert len(entries) == 4
    assert [e[1] for e in entries] == [
        project_git.LENS_AUTHOR_NAME,
        "author-one",
        "author-two",
        "author-one",
    ]
    assert _git(home, "show", f"{entries[0][0]}:plans/spec.md") == "# Spec\n\nBaseline\n"
    assert _git(home, "show", f"{entries[1][0]}:plans/spec.md") == "# Spec\n\nEdited by first author\n"
    assert _git(home, "show", f"{entries[2][0]}:plans/spec.md") == "# Spec\n\nEdited by second author\n"
    assert _git(home, "show", f"{entries[3][0]}:plans/spec.md") == "# Spec\n\nFollow-up by first author\n"
    assert _git(home, "status", "--porcelain") == ""

    hist = project_git.read_page_history(home, "plans/spec.md")
    assert hist.state == "ok" and len(hist.entries) == 4
    assert [(e.writer_label, e.source, e.recorded_by_lens) for e in hist.entries] == [
        ("author-one", "save", True),
        ("author-two", "save", True),
        ("author-one", "save", True),
        (project_git.LENS_AUTHOR_NAME, "baseline", True),
    ]


def test_unadopted_existing_repo_does_not_steal_queued_author_bytes(tmp_path: Path):
    home = tmp_path / "unadopted-race"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "existing.md").write_text("# Preexisting\n", encoding="utf-8")

    # Simulate two saves scheduled before one-time takeover ran on the existing repo.
    target = home / "docs" / "notes.md"
    first = b"# Notes\n\nFirst author\n"
    second = b"# Notes\n\nSecond author\n"
    target.write_bytes(first)
    project_git.schedule_project_git_commit(
        home,
        {"docs/notes.md": first},
        author="author-one",
        debounce_seconds=30.0,
    )
    target.write_bytes(second)
    project_git.schedule_project_git_commit(
        home,
        {"docs/notes.md": second},
        author="author-two",
        debounce_seconds=30.0,
    )

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert [e[1] for e in entries] == [
        project_git.LENS_AUTHOR_NAME,
        "author-one",
        "author-two",
    ]
    assert _commit_files(home, entries[0][0]) == {"docs/existing.md"}
    assert _git(home, "show", f"{entries[1][0]}:docs/notes.md") == "# Notes\n\nFirst author\n"
    assert _git(home, "show", f"{entries[2][0]}:docs/notes.md") == "# Notes\n\nSecond author\n"
    assert _git(home, "status", "--porcelain") == ""


def test_nerve_center_page_writers_commit_create_write_rename_and_promote():
    ProjectsService()
    project_git.set_project_git_debounce_seconds(0.05)

    created_proj = _bridge("projects.create_project", {"name": "Page Writers Project"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    # 1. Create page via template
    created_page = _bridge(
        "projects.project_page_create",
        {"project_id": pid, "section": "documents", "title": "Launch Checklist", "created_by": "author-one"},
    )
    assert created_page["ok"], created_page
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 2. Write page with a different author
    written = _bridge(
        "projects.project_doc_write",
        {
            "project_id": pid,
            "kind": "docs",
            "slug": "launch-checklist",
            "content": "# Launch Checklist\n\nUpdated body\n",
            "author": "author-two",
        },
    )
    assert written["ok"], written
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 3. Rename page explicitly
    renamed = _bridge(
        "projects.project_doc_rename",
        {
            "project_id": pid,
            "kind": "docs",
            "slug": "launch-checklist",
            "new_title": "Release Checklist",
            "author": "author-one",
        },
    )
    assert renamed["ok"], renamed
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 3b. Auto-rename via heading change on project_doc_write
    auto_renamed = _bridge(
        "projects.project_doc_write",
        {
            "project_id": pid,
            "kind": "docs",
            "slug": "release-checklist",
            "content": "# Final Checklist\n\nUpdated body\n",
            "author": "author-two",
        },
    )
    assert auto_renamed["ok"] and auto_renamed["result"]["slug"] == "final-checklist", auto_renamed
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 4. Write inbox draft (untracked -> never committed), then promote to reports (tracked -> committed)
    inbox_write = _bridge(
        "projects.project_doc_write",
        {
            "project_id": pid,
            "kind": "inbox",
            "slug": "weekly-summary",
            "content": "# Weekly Summary\n\nEverything shipped\n",
            "author": "author-two",
        },
    )
    assert inbox_write["ok"], inbox_write
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert all(not p.startswith("inbox/") for p in _commit_files(home))

    promoted = _bridge(
        "projects.project_doc_promote",
        {"project_id": pid, "slug": "weekly-summary", "target_kind": "reports"},
    )
    assert promoted["ok"], promoted
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    head_files = _commit_files(home)
    assert "docs/final-checklist.md" in head_files
    assert "docs/release-checklist.md" not in head_files
    assert "docs/launch-checklist.md" not in head_files
    assert "reports/weekly-summary.md" in head_files
    assert "docs/index.md" not in head_files
    assert "reports/index.md" not in head_files
    assert _git(home, "status", "--porcelain", "--untracked-files=no") == ""
    porcelain = _git(home, "status", "--porcelain")
    assert "docs/final-checklist.md" not in porcelain
    assert "reports/weekly-summary.md" not in porcelain
    assert ".links.json" not in porcelain
    assert ".redirects.json" not in porcelain
    assert "plans/" not in porcelain

    authors = [e[1] for e in _log_entries(home)]
    assert authors == ["author-one", "author-two", "author-one", "author-two", project_git.LENS_AUTHOR_NAME]


def test_files_tab_save_commits_as_local_user_on_ordinary_project_repo():
    from lens.domains.workspace.service import WorkspaceService

    ProjectsService()
    WorkspaceService()
    project_git.set_project_git_debounce_seconds(0.05)

    created_proj = _bridge("projects.create_project", {"name": "Files Tab Commit"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    doc_res = _bridge(
        "projects.project_doc_write",
        {"project_id": pid, "kind": "docs", "slug": "handbook", "content": "# Handbook\n\nInitial\n", "author": "author-one"},
    )
    assert doc_res["ok"], doc_res
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    doc_path = doc_res["result"]["path"]
    assert _bridge("workspace.read_workspace_file", {"path": doc_path, "visit_id": "visit-files-one"})["ok"]
    grant = _bridge("workspace.begin_file_edit", {"path": doc_path, "visit_id": "visit-files-one"})
    assert grant["ok"] and grant["result"]["editable"], grant
    file_save = _bridge(
        "workspace.save_file_edit",
        {
            "grant_id": grant["result"]["grant_id"],
            "path": doc_path,
            "content": "# Handbook\n\nEdited from files tab\n",
            "action_id": "files-edit-one",
            "confirmed": True,
            "visit_id": "visit-files-one",
        },
    )
    assert file_save["ok"] and file_save["result"]["status"] == "saved", file_save
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    hist = project_git.read_page_history(home, "docs/handbook.md")
    assert hist.state == "ok" and len(hist.entries) == 2
    assert hist.entries[0].writer_label == "Local user"
    assert hist.entries[0].writer_kind == "local_user"
    assert hist.entries[0].source == "save"
    assert hist.entries[0].recorded_by_lens is True
    assert hist.entries[1].writer_label == "author-one"
    assert _git(home, "show", "HEAD:docs/handbook.md") == "# Handbook\n\nEdited from files tab\n"
    assert _git(home, "status", "--porcelain") == ""


def test_roles_skills_and_onboarding_saves_commit_to_project_git():
    from lens.domains.projects import project_roles, role_skills, team_roles

    ProjectsService()
    project_git.set_project_git_debounce_seconds(0.05)

    created_proj = _bridge("projects.create_project", {"name": "Roles And Onboarding"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    # 1. team-roles.json save + take out + put back + reset
    saved_team = team_roles.save_team_roles(
        team_roles.TeamRolesSaveArgs(
            projectId=pid,
            uses=["pm", "reviewer"],
            changes=[
                {
                    "id": "chg-one",
                    "agentId": "agent-one",
                    "agentName": "Agent One",
                    "fromRoleId": None,
                    "fromLabel": "No role",
                    "toRoleId": "reviewer",
                    "toLabel": "Reviewer",
                    "at": 1700000000000,
                    "by": "role-admin",
                }
            ],
        )
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    taken = team_roles.take_out_team_role(
        team_roles.TeamRoleToggleArgs(projectId=pid, roleId="reviewer", expectedRevision=saved_team.revision)
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    restored = team_roles.put_back_team_role(
        team_roles.TeamRoleToggleArgs(projectId=pid, roleId="reviewer", expectedRevision=taken.revision)
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    team_roles.reset_team_role_to_library(
        team_roles.TeamRoleResetArgs(projectId=pid, roleId="reviewer", expectedRevision=restored.revision)
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 2. roles.json save
    project_roles.save_project_roles(
        pid,
        base_skills=["lens-projects"],
        roles={},
        jobs=[],
        changes=[],
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 3. role skill file save (SKILL.md tracked, .versions/ excluded)
    role_skills.save_skill_file(pid, "role-reviewer", "# Reviewer Skill\n\nCheck diffs\n", base_version=None, by="skill-author")
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    # 4. onboarding files via schedule_project_git_commit
    (home / "onboarding").mkdir(parents=True, exist_ok=True)
    onboard_root = b"# Onboarding\n\nWelcome\n"
    onboard_guide = b"# First Day\n\nSetup steps\n"
    (home / "onboarding.md").write_bytes(onboard_root)
    (home / "onboarding" / "first-day.md").write_bytes(onboard_guide)
    assert project_git.schedule_project_git_commit(
        home,
        {"onboarding.md": onboard_root, "onboarding/first-day.md": onboard_guide},
        author="onboarding-editor",
        summary="Update onboarding docs",
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)

    head_files = _commit_files(home)
    assert {
        "team-roles.json",
        "roles.json",
        "skills/role-reviewer/SKILL.md",
        "onboarding.md",
        "onboarding/first-day.md",
    } <= head_files
    assert all("/.versions/" not in p for p in head_files)
    assert _git(home, "status", "--porcelain") == ""

    entries = _log_entries(home)
    authors = [e[1] for e in entries]
    assert "role-admin" in authors
    assert "Local user" in authors
    assert "skill-author" in authors
    assert "onboarding-editor" in authors


def test_git_failures_locks_detached_head_and_user_staged_conflicts_never_block_saves(tmp_path: Path, monkeypatch):
    home = tmp_path / "safety-project"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    (home / ".gitignore").write_text("docs/ignored.md\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"
    base_head = _git(home, "rev-parse", "HEAD").strip()

    # 1. Held index.lock defers cleanly without raising or removing the lock
    lock_path = home / ".git" / "index.lock"
    lock_path.write_bytes(b"busy")
    (home / "docs" / "locked.md").write_text("# Locked\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/locked.md": b"# Locked\n"},
        author="author-one",
        debounce_seconds=0.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "HEAD").strip() == base_head
    assert lock_path.is_file()
    lock_path.unlink()

    # 2. Detached HEAD defers cleanly
    _git(home, "checkout", "--detach", base_head)
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/locked.md": b"# Locked\n"},
        author="author-one",
        debounce_seconds=0.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "HEAD").strip() == base_head
    _git(home, "checkout", "main")

    # 3. User-staged conflict on docs/base.md is deferred while docs/clean.md still commits
    (home / "docs" / "base.md").write_text("# User staged\n", encoding="utf-8")
    _git(home, "add", "docs/base.md")
    (home / "docs" / "clean.md").write_text("# Clean\n", encoding="utf-8")
    (home / "docs" / "ignored.md").write_text("# Ignored\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {
            "docs/base.md": b"# Lens save attempt\n",
            "docs/clean.md": b"# Clean\n",
            "docs/ignored.md": b"# Ignored\n",
            ".env": b"SECRET=1\n",
            "plans/index.md": b"# Generated\n",
            "docs/bin.md": b"bad\x00bytes",
        },
        author="author-two",
        debounce_seconds=0.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _commit_files(home) == {"docs/base.md", "docs/clean.md"}
    assert _git(home, "show", "HEAD:docs/base.md") == "# Base\n"
    assert _git(home, "show", ":docs/base.md") == "# User staged\n"
    assert _git(home, "show", "HEAD:docs/clean.md") == "# Clean\n"

    # 4. Missing git never blocks a real Nerve Center page write
    ProjectsService()
    created_proj = _bridge("projects.create_project", {"name": "No Git Save"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    monkeypatch.setattr(project_git, "_find_git", lambda path_env=None: None)
    write_res = _bridge(
        "projects.project_doc_write",
        {"project_id": pid, "kind": "docs", "slug": "offline", "content": "# Saved Without Git\n", "author": "author-one"},
    )
    assert write_res["ok"], write_res
    assert Path(write_res["result"]["path"]).read_text(encoding="utf-8") == "# Saved Without Git\n"
    assert project_git.flush_project_git_commits(_project_internal_workspace_dir(pid), timeout=5.0)


def test_flush_all_drains_pending_debounced_commits_across_projects(tmp_path: Path):
    p1 = tmp_path / "proj-one"
    p2 = tmp_path / "proj-two"
    for p in (p1, p2):
        (p / "docs").mkdir(parents=True)
        assert project_git.ensure_project_git_repo(p).status == "initialized"

    (p1 / "docs" / "a.md").write_text("# A\n", encoding="utf-8")
    (p2 / "docs" / "b.md").write_text("# B\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(p1, {"docs/a.md": b"# A\n"}, author="author-one", debounce_seconds=30.0)
    assert project_git.schedule_project_git_commit(p2, {"docs/b.md": b"# B\n"}, author="author-two", debounce_seconds=30.0)

    project_git.flush_all_project_git_commits(timeout=10.0)
    assert _git(p1, "show", "HEAD:docs/a.md") == "# A\n"
    assert _git(p2, "show", "HEAD:docs/b.md") == "# B\n"
    assert _git(p1, "status", "--porcelain") == ""
    assert _git(p2, "status", "--porcelain") == ""


def test_legacy_enrolled_repo_is_skipped_by_debounced_project_git_queue(tmp_path: Path):
    home = tmp_path / "legacy-enrolled"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "a.md").write_text("# Baseline\n", encoding="utf-8")
    _git(home, "add", "docs/a.md")
    _git(home, "commit", "-m", "Baseline")
    head_before = _git(home, "rev-parse", "HEAD").strip()

    # Mark repo as legacy enrolled.
    (home / ".git" / "lens").mkdir(parents=True)
    (home / ".git" / "lens" / "format").write_text("1\n", encoding="utf-8")
    exclude_path = home / ".git" / "info" / "exclude"
    exclude_path.write_text("# lens-nerve-center:begin\n/*\n# lens-nerve-center:end\n", encoding="utf-8")

    (home / "docs" / "a.md").write_text("# Updated\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Updated\n"},
        author="author-one",
        debounce_seconds=0.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "HEAD").strip() == head_before
    assert "# lens-nerve-center:begin" in exclude_path.read_text(encoding="utf-8")


def test_branch_switch_or_repo_replacement_before_flush_defers_commit(tmp_path: Path):
    import shutil

    home = tmp_path / "branch-switch"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "a.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"
    base_oid = _git(home, "rev-parse", "HEAD").strip()

    # 1. Save on main, switch to other before flush -> deferred, never committed to other.
    (home / "docs" / "a.md").write_text("# Saved on main\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Saved on main\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    _git(home, "checkout", "-b", "other")
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "HEAD").strip() == base_oid
    assert _git(home, "rev-parse", "main").strip() == base_oid
    assert _git(home, "show", "HEAD:docs/a.md") == "# Base\n"

    # 2. Same author saves on main, switches to other, saves on other before flush ->
    #    main batch is sealed & deferred; other batch commits cleanly on other.
    _git(home, "checkout", "main")
    (home / "docs" / "a.md").write_text("# Main draft\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Main draft\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    _git(home, "checkout", "other")
    (home / "docs" / "b.md").write_text("# Other branch doc\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/b.md": b"# Other branch doc\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "main").strip() == base_oid
    assert _commit_files(home, "other") == {"docs/a.md", "docs/b.md"}
    assert _git(home, "show", "other:docs/a.md") == "# Base\n"
    assert _git(home, "show", "other:docs/b.md") == "# Other branch doc\n"

    # 3. Replacing .git at the same path with a fresh repo before flush defers the old batch.
    (home / "docs" / "c.md").write_text("# Pre-replacement\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/c.md": b"# Pre-replacement\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    shutil.rmtree(home / ".git")
    _git(home, "init", "-b", "other")
    (home / "docs" / "seed.md").write_text("# Fresh repo\n", encoding="utf-8")
    _git(home, "add", "docs/seed.md")
    _git(home, "commit", "-m", "Fresh seed")
    fresh_head = _git(home, "rev-parse", "HEAD").strip()
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "rev-parse", "HEAD").strip() == fresh_head
    assert _commit_files(home) == {"docs/seed.md"}


def test_unadopted_repo_excludes_all_queued_and_concurrent_save_paths_from_adoption(tmp_path: Path, monkeypatch):
    home = tmp_path / "unadopted-multi-author"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-b", "main")
    (home / "docs" / "existing.md").write_text("# Existing\n", encoding="utf-8")

    # Queue author-one (docs/a.md) and author-two (docs/b.md) before first drain.
    # Use a short gate on worker startup or long debounce + two authors on distinct files.
    (home / "docs" / "a.md").write_text("# Author one\n", encoding="utf-8")
    (home / "docs" / "b.md").write_text("# Author two\n", encoding="utf-8")
    (home / "docs" / "concurrent.md").write_text("# Concurrent save\n", encoding="utf-8")

    # Intercept adoption hashing so author-three queues docs/concurrent.md mid-adoption
    # right before index.lock, proving locked re-exclusion protects concurrent saves too.
    real_run_git = project_git._run_git
    concurrent_queued = {"done": False}

    def racing_run_git(git_bin, project_dir, args, **kwargs):
        res = real_run_git(git_bin, project_dir, args, **kwargs)
        if (
            not concurrent_queued["done"]
            and args
            and args[0] == "hash-object"
            and kwargs.get("stdin_bytes") == b"# Concurrent save\n"
        ):
            concurrent_queued["done"] = True
            project_git.schedule_project_git_commit(
                home,
                {"docs/concurrent.md": b"# Concurrent save\n"},
                author="author-three",
                debounce_seconds=30.0,
            )
        return res

    monkeypatch.setattr(project_git, "_run_git", racing_run_git)

    # Queue author-one and author-two BEFORE the first drain runs.
    queue = project_git._get_or_create_queue(home)
    with queue._lock:
        exp_dir, exp_id, exp_branch, exp_head = project_git._capture_repo_branch(home)
        queue._ready.append(
            project_git._PendingBatch(
                author=project_git.resolve_commit_author("author-one"),
                changes={"docs/a.md": b"# Author one\n"},
                expected_git_dir=exp_dir,
                expected_git_dir_id=exp_id,
                expected_branch_ref=exp_branch,
                expected_head_oid=exp_head,
            )
        )
        queue._ready.append(
            project_git._PendingBatch(
                author=project_git.resolve_commit_author("author-two"),
                changes={"docs/b.md": b"# Author two\n"},
                expected_git_dir=exp_dir,
                expected_git_dir_id=exp_id,
                expected_branch_ref=exp_branch,
                expected_head_oid=exp_head,
            )
        )

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert concurrent_queued["done"]

    entries = _log_entries(home)
    assert [e[1] for e in entries] == [
        project_git.LENS_AUTHOR_NAME,
        "author-one",
        "author-two",
        "author-three",
    ]
    assert _commit_files(home, entries[0][0]) == {"docs/existing.md"}
    assert _commit_files(home, entries[1][0]) == {"docs/existing.md", "docs/a.md"}
    assert _commit_files(home, entries[2][0]) == {"docs/existing.md", "docs/a.md", "docs/b.md"}
    assert _commit_files(home, entries[3][0]) == {"docs/existing.md", "docs/a.md", "docs/b.md", "docs/concurrent.md"}
    assert _git(home, "status", "--porcelain") == ""


def test_files_tab_replay_never_recommits_old_body_over_newer_save():
    from lens.domains.workspace import file_edit
    from lens.domains.workspace.service import WorkspaceService

    file_edit.reset_for_tests()
    ProjectsService()
    WorkspaceService()
    project_git.set_project_git_debounce_seconds(30.0)

    created_proj = _bridge("projects.create_project", {"name": "Files Replay Guard"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    seed = _bridge(
        "projects.project_doc_write",
        {"project_id": pid, "kind": "docs", "slug": "shared", "content": "# Shared\n\nBaseline\n", "author": "author-one"},
    )
    assert seed["ok"], seed
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    doc_path = seed["result"]["path"]

    # 1. Local user saves body A via Files with action_id="replay-action-a".
    assert _bridge("workspace.read_workspace_file", {"path": doc_path, "visit_id": "visit-replay"})["ok"]
    grant = _bridge("workspace.begin_file_edit", {"path": doc_path, "visit_id": "visit-replay"})
    assert grant["ok"] and grant["result"]["editable"], grant
    save_a_args = {
        "grant_id": grant["result"]["grant_id"],
        "path": doc_path,
        "content": "# Shared\n\nBody A from files\n",
        "action_id": "replay-action-a",
        "confirmed": True,
        "visit_id": "visit-replay",
    }
    first = _bridge("workspace.save_file_edit", save_a_args)
    assert first["ok"] and first["result"]["status"] == "saved" and not first["result"]["replayed"], first

    # 2. author-two saves body B via Nerve Center docs writer.
    save_b = _bridge(
        "projects.project_doc_write",
        {"project_id": pid, "kind": "docs", "slug": "shared", "content": "# Shared\n\nBody B from docs\n", "author": "author-two"},
    )
    assert save_b["ok"], save_b

    # 3. Client replays save A with the same action_id -> returns replayed receipt, disk stays B.
    replayed = _bridge("workspace.save_file_edit", save_a_args)
    assert replayed["ok"] and replayed["result"]["status"] == "saved" and replayed["result"]["replayed"] is True, replayed
    assert Path(doc_path).read_text(encoding="utf-8") == "# Shared\n\nBody B from docs\n"

    # 4. Flush commits -> Git HEAD must be B, never overwritten by replayed A.
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert [e[1] for e in entries] == ["author-one", "Local user", "author-two"]
    assert _git(home, "show", f"{entries[1][0]}:docs/shared.md") == "# Shared\n\nBody A from files\n"
    assert _git(home, "show", f"{entries[2][0]}:docs/shared.md") == "# Shared\n\nBody B from docs\n"
    assert _git(home, "show", "HEAD:docs/shared.md") == "# Shared\n\nBody B from docs\n"
    assert _git(home, "status", "--porcelain") == ""


def test_files_tab_save_serializes_publication_and_enqueue_with_doc_write(monkeypatch):
    import threading
    from lens.domains.projects import page_history
    from lens.domains.workspace import file_edit
    from lens.domains.workspace.service import WorkspaceService

    file_edit.reset_for_tests()
    ProjectsService()
    WorkspaceService()
    project_git.set_project_git_debounce_seconds(30.0)

    created_proj = _bridge("projects.create_project", {"name": "Files Docs Serialize"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    seed = _bridge(
        "projects.project_doc_write",
        {"project_id": pid, "kind": "docs", "slug": "raced", "content": "# Raced\n\nSeed\n", "author": "author-one"},
    )
    assert seed["ok"], seed
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    doc_path = seed["result"]["path"]

    assert _bridge("workspace.read_workspace_file", {"path": doc_path, "visit_id": "visit-race"})["ok"]
    grant = _bridge("workspace.begin_file_edit", {"path": doc_path, "visit_id": "visit-race"})
    assert grant["ok"] and grant["result"]["editable"], grant

    # While Files is between disk publish and finish_files_save enqueue, start a concurrent
    # project_doc_write on another thread; serialization via _PAGE_WRITE_LOCK must keep
    # Files (A) ahead of docs (B) in both disk state and Git commit order.
    real_finish = page_history.finish_files_save
    doc_started = threading.Event()
    doc_finished = threading.Event()
    doc_result: list[dict] = []

    def run_concurrent_doc_write() -> None:
        import asyncio
        from lens import electron_bridge

        doc_started.set()
        res = asyncio.run(
            electron_bridge._invoke_response(
                {
                    "type": "invoke",
                    "id": 1,
                    "command": "projects.project_doc_write",
                    "args": {
                        "project_id": pid,
                        "kind": "docs",
                        "slug": "raced",
                        "content": "# Raced\n\nBody B\n",
                        "author": "author-two",
                    },
                },
                object(),
            )
        )
        doc_result.append(res)
        doc_finished.set()

    worker_thread = threading.Thread(target=run_concurrent_doc_write, daemon=True)

    def paused_finish(*args, **kwargs):
        worker_thread.start()
        assert doc_started.wait(timeout=5.0)
        # Give the docs thread time to block on _PAGE_WRITE_LOCK; it must NOT finish ahead of Files.
        assert not doc_finished.wait(timeout=0.15)
        return real_finish(*args, **kwargs)

    monkeypatch.setattr(page_history, "finish_files_save", paused_finish)

    saved_files = _bridge(
        "workspace.save_file_edit",
        {
            "grant_id": grant["result"]["grant_id"],
            "path": doc_path,
            "content": "# Raced\n\nBody A\n",
            "action_id": "race-files-a",
            "confirmed": True,
            "visit_id": "visit-race",
        },
    )
    assert saved_files["ok"] and saved_files["result"]["status"] == "saved", saved_files
    worker_thread.join(timeout=10.0)
    assert doc_finished.is_set() and doc_result and doc_result[0]["ok"], doc_result

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert Path(doc_path).read_text(encoding="utf-8") == "# Raced\n\nBody B\n"
    entries = _log_entries(home)
    assert [e[1] for e in entries] == ["author-one", "Local user", "author-two"]
    assert _git(home, "show", f"{entries[1][0]}:docs/raced.md") == "# Raced\n\nBody A\n"
    assert _git(home, "show", f"{entries[2][0]}:docs/raced.md") == "# Raced\n\nBody B\n"
    assert _git(home, "status", "--porcelain") == ""


def test_role_skill_save_without_explicit_by_uses_resolved_version_author():
    from lens.domains.projects import role_skills

    ProjectsService()
    project_git.set_project_git_debounce_seconds(0.05)

    created_proj = _bridge("projects.create_project", {"name": "Skill Default Author"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    saved = role_skills.save_skill_file(
        pid,
        "role-reviewer",
        "# Reviewer Skill\n\nDefault author check\n",
        base_version=None,
    )
    assert saved.versions, saved
    expected_author = project_git.resolve_commit_author(saved.versions[-1].by).name
    assert expected_author != project_git.LENS_AUTHOR_NAME

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert len(entries) == 1
    assert entries[0][1] == expected_author
    assert _git(home, "show", "HEAD:skills/role-reviewer/SKILL.md") == "# Reviewer Skill\n\nDefault author check\n"
    assert _git(home, "status", "--porcelain") == ""


def test_manual_commit_before_flush_defers_conflicting_queued_path_while_allowing_queue_chain(tmp_path: Path):
    home = tmp_path / "manual-commit-conflict"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "a.md").write_text("# A base\n", encoding="utf-8")
    (home / "docs" / "c.md").write_text("# C base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    # 1. Queue author-one saving docs/a.md (will conflict) and docs/b.md (clean).
    (home / "docs" / "a.md").write_text("# Stale queued A\n", encoding="utf-8")
    (home / "docs" / "b.md").write_text("# Clean queued B\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Stale queued A\n", "docs/b.md": b"# Clean queued B\n"},
        author="author-one",
        debounce_seconds=30.0,
    )

    # 2. Before flush, operator manually commits newer docs/a.md on main.
    (home / "docs" / "a.md").write_text("# Manual newer A\n", encoding="utf-8")
    _git(home, "add", "docs/a.md")
    _git(home, "commit", "-m", "Manual edit to A")

    # 3. Flush -> conflicting docs/a.md is deferred (manual commit stays HEAD, disk clean),
    #    while non-conflicting docs/b.md still commits authored by author-one.
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "show", "HEAD:docs/a.md") == "# Manual newer A\n"
    assert _git(home, "show", "HEAD:docs/b.md") == "# Clean queued B\n"
    assert _git(home, "status", "--porcelain") == ""

    # 4. Prior queue commits on the same path still chain cleanly when no external commit intervened.
    (home / "docs" / "c.md").write_text("# Queue first C\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/c.md": b"# Queue first C\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    (home / "docs" / "c.md").write_text("# Queue second C\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/c.md": b"# Queue second C\n"},
        author="author-two",
        debounce_seconds=30.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert [e[1] for e in entries[-2:]] == ["author-one", "author-two"]
    assert _git(home, "show", f"{entries[-2][0]}:docs/c.md") == "# Queue first C\n"
    assert _git(home, "show", f"{entries[-1][0]}:docs/c.md") == "# Queue second C\n"
    assert _git(home, "status", "--porcelain") == ""


def test_same_author_save_after_branch_reset_splits_from_stale_batch_and_commits_fresh_save(tmp_path: Path):
    home = tmp_path / "reset-split"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "a.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"
    head_zero = _git(home, "rev-parse", "HEAD").strip()

    (home / "docs" / "a.md").write_text("# Second commit\n", encoding="utf-8")
    _git(home, "add", "docs/a.md")
    _git(home, "commit", "-m", "Advance main")

    # Save before reset (at advanced tip) with long debounce.
    (home / "docs" / "a.md").write_text("# Stale pre-reset\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Stale pre-reset\n"},
        author="author-one",
        debounce_seconds=30.0,
    )

    # Reset main back to ancestor, then same author saves fresh content before flush.
    _git(home, "reset", "--hard", head_zero)
    (home / "docs" / "a.md").write_text("# Fresh post-reset\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/a.md": b"# Fresh post-reset\n"},
        author="author-one",
        debounce_seconds=30.0,
    )

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert len(entries) == 2
    assert entries[0][0] == head_zero
    assert entries[1][1] == "author-one"
    assert _git(home, "show", "HEAD:docs/a.md") == "# Fresh post-reset\n"
    assert _git(home, "status", "--porcelain") == ""


def test_create_project_page_suffixed_slug_reserves_actual_candidate_before_publish(monkeypatch):
    from lens.domains.projects import page_templates

    ProjectsService()
    project_git.set_project_git_debounce_seconds(30.0)

    created_proj = _bridge("projects.create_project", {"name": "Suffixed Reserve"})
    assert created_proj["ok"], created_proj
    pid = created_proj["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    # Pre-seed docs/foo.md on disk and clear adoption marker so adoption can race on foo-2.md.
    (home / "docs").mkdir(parents=True, exist_ok=True)
    (home / "docs" / "foo.md").write_text("# Foo\n\nExisting\n", encoding="utf-8")
    _git(home, "config", "--local", "--unset", project_git._ADOPTED_CONFIG_KEY)
    project_git.reset_initialized_cache()

    real_open = page_templates.os.open
    adoption_result: list[project_git.ProjectGitInitResult] = []

    def racing_open(path, flags, mode=0o777, *args, **kwargs):
        fd = real_open(path, flags, mode, *args, **kwargs)
        if Path(path).name == "foo-2.md" and not adoption_result:
            # Trigger adoption RIGHT AFTER O_EXCL created foo-2.md and BEFORE enqueue runs.
            adoption_result.append(project_git.ensure_project_git_repo(home))
        return fd

    monkeypatch.setattr(page_templates.os, "open", racing_open)

    created_page = _bridge(
        "projects.project_page_create",
        {"project_id": pid, "section": "documents", "title": "Foo", "created_by": "author-one"},
    )
    assert created_page["ok"], created_page
    assert created_page["result"]["page"]["slug"] == "foo-2"
    assert adoption_result and adoption_result[0].status == "taken_over", adoption_result
    assert adoption_result[0].committed_paths == ("docs/foo.md",)

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    entries = _log_entries(home)
    assert [e[1] for e in entries] == [project_git.LENS_AUTHOR_NAME, "author-one"]
    assert _commit_files(home, entries[0][0]) == {"docs/foo.md"}
    assert _commit_files(home, entries[1][0]) == {"docs/foo.md", "docs/foo-2.md"}
    assert _git(home, "status", "--porcelain", "--untracked-files=no") == ""


def test_external_merge_commit_before_flush_defers_conflicting_and_renamed_paths(tmp_path: Path):
    home = tmp_path / "merge-conflict"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "a.md").write_text("# A base\n", encoding="utf-8")
    (home / "docs" / "old.md").write_text("# Rename source\n", encoding="utf-8")
    (home / "docs" / "keep.md").write_text("# Keep base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    # Build an incoming branch that modifies docs/a.md and renames docs/old.md -> docs/new.md.
    _git(home, "checkout", "-b", "incoming")
    (home / "docs" / "a.md").write_text("# Merged A\n", encoding="utf-8")
    _git(home, "mv", "docs/old.md", "docs/new.md")
    _git(home, "add", "docs/a.md")
    _git(home, "commit", "-m", "Incoming edit and rename")
    _git(home, "checkout", "main")
    (home / "docs" / "main-only.md").write_text("# Main side\n", encoding="utf-8")
    _git(home, "add", "docs/main-only.md")
    _git(home, "commit", "-m", "Advance main so merge is non-ff")

    # Queue author-one saving docs/a.md, docs/old.md (rename source), and unrelated docs/keep.md.
    (home / "docs" / "keep.md").write_text("# Updated keep\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {
            "docs/a.md": b"# Stale A\n",
            "docs/old.md": b"# Stale old\n",
            "docs/keep.md": b"# Updated keep\n",
        },
        author="author-one",
        debounce_seconds=30.0,
    )

    # Restore working tree and perform a real --no-ff merge before flush.
    _git(home, "checkout", "--", "docs/a.md", "docs/old.md")
    _git(home, "merge", "--no-ff", "incoming", "-m", "Merge incoming")

    assert project_git.flush_project_git_commits(home, timeout=10.0)
    # Conflicting merged docs/a.md and renamed docs/old.md are deferred; non-conflicting docs/keep.md commits.
    assert _git(home, "show", "HEAD:docs/a.md") == "# Merged A\n"
    assert "docs/old.md" not in _commit_files(home)
    assert "docs/new.md" in _commit_files(home)
    assert _git(home, "show", "HEAD:docs/keep.md") == "# Updated keep\n"
    assert _git(home, "status", "--porcelain") == ""


def test_linked_worktree_commits_with_loose_and_packed_refs_and_defers_unavailable_tip(tmp_path: Path):
    main_repo = tmp_path / "main-repo"
    linked_repo = tmp_path / "linked-worktree"
    (main_repo / "docs").mkdir(parents=True)
    (main_repo / "docs" / "a.md").write_text("# Initial\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(main_repo).status == "initialized"

    # Create a linked worktree on branch side (refs live in main_repo/.git, not worktree gitdir).
    _git(main_repo, "worktree", "add", "-b", "side", str(linked_repo))
    assert project_git.ensure_project_git_repo(linked_repo).status in ("taken_over", "already_ready")

    # 1. Loose ref in commondir: save and flush must commit cleanly on side.
    (linked_repo / "docs" / "a.md").write_text("# Loose edit in linked\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        linked_repo,
        {"docs/a.md": b"# Loose edit in linked\n"},
        author="author-one",
        debounce_seconds=30.0,
    )
    assert project_git.flush_project_git_commits(linked_repo, timeout=10.0)
    assert _git(linked_repo, "show", "HEAD:docs/a.md") == "# Loose edit in linked\n"
    assert _log_entries(linked_repo)[-1][1] == "author-one"
    assert _git(linked_repo, "status", "--porcelain") == ""

    # 2. Packed refs in commondir: pack all refs, save again, and verify clean commit.
    _git(main_repo, "pack-refs", "--all")
    (linked_repo / "docs" / "a.md").write_text("# Packed edit in linked\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        linked_repo,
        {"docs/a.md": b"# Packed edit in linked\n"},
        author="author-two",
        debounce_seconds=30.0,
    )
    assert project_git.flush_project_git_commits(linked_repo, timeout=10.0)
    assert _git(linked_repo, "show", "HEAD:docs/a.md") == "# Packed edit in linked\n"
    assert _log_entries(linked_repo)[-1][1] == "author-two"
    assert _git(linked_repo, "status", "--porcelain") == ""

    # 3. Unavailable tip (e.g. reftable marker) is distinguished from unborn branch and defers cleanly.
    head_before = _git(linked_repo, "rev-parse", "HEAD").strip()
    reftable_marker = main_repo / ".git" / "reftable"
    reftable_marker.mkdir()
    try:
        (linked_repo / "docs" / "a.md").write_text("# Should defer\n", encoding="utf-8")
        assert project_git.schedule_project_git_commit(
            linked_repo,
            {"docs/a.md": b"# Should defer\n"},
            author="author-one",
            debounce_seconds=0.0,
        )
        assert project_git.flush_project_git_commits(linked_repo, timeout=10.0)
    finally:
        reftable_marker.rmdir()
    assert _git(linked_repo, "rev-parse", "HEAD").strip() == head_before


def _make_aged_empty_lock(git_dir: Path, age_seconds: float = 600.0) -> Path:
    lock_path = git_dir / "index.lock"
    lock_path.write_bytes(b"")
    old_ts = time.time() - age_seconds
    os.utime(lock_path, (old_ts, old_ts))
    return lock_path


def test_stale_empty_index_lock_is_moved_aside_and_missed_saves_recovered_with_known_authors(tmp_path: Path, monkeypatch):
    # Isolate recovery tests from unreadable ancestor /proc entries inside user-namespace sandboxes.
    monkeypatch.setattr(project_git, "_is_file_open_by_any_process", lambda _p, _id: False)
    monkeypatch.setattr(project_git, "_has_active_git_process_for_repo", lambda _p, _g: False)
    home = tmp_path / "stale-lock-recovery"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    # Keep a user-staged unrelated file untouched across recovery.
    (home / "user-staged.txt").write_text("Keep staged\n", encoding="utf-8")
    _git(home, "add", "user-staged.txt")

    # Simulate missed saves while an orphaned 0-byte index.lock sat in .git.
    (home / "docs" / "alpha.md").write_text("---\nauthor: Alice\n---\n# Alpha\n", encoding="utf-8")
    (home / "docs" / "plain.md").write_text("# Plain\n", encoding="utf-8")
    skill_dir = home / "skills" / "role-reviewer"
    versions_dir = skill_dir / ".versions"
    versions_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("# Reviewer Skill\n", encoding="utf-8")
    (versions_dir / "log.jsonl").write_text(
        '{"seq":1,"id":"v1","time":1,"by":"Bob","size":17}\n',
        encoding="utf-8",
    )

    lock_path = _make_aged_empty_lock(home / ".git", age_seconds=900.0)

    status_before = project_git.get_project_git_status(home)
    assert status_before.enabled is True
    assert status_before.working is False
    assert status_before.code == "index_locked"
    assert status_before.reason and "leftover" in status_before.reason.lower()
    assert status_before.action

    result = project_git.ensure_project_git_repo(home)
    assert result.recovered_lock is not None
    assert not lock_path.exists()
    assert (home / ".git" / result.recovered_lock).is_file()
    assert set(result.committed_paths) == {
        "docs/alpha.md",
        "docs/plain.md",
        "skills/role-reviewer/SKILL.md",
    }

    entries = _log_entries(home)
    authors_by_file: dict[str, str] = {}
    for oid, author, _committer_email, _subject in entries[1:]:
        for path in _commit_files(home, oid):
            if path in result.committed_paths and path not in authors_by_file:
                authors_by_file[path] = author
    assert authors_by_file == {
        "docs/alpha.md": "Alice",
        "skills/role-reviewer/SKILL.md": "Bob",
        "docs/plain.md": project_git.LENS_AUTHOR_NAME,
    }

    staged = set(_git(home, "diff", "--cached", "--name-only").splitlines())
    assert staged == {"user-staged.txt"}
    status_after = project_git.get_project_git_status(home)
    assert status_after.enabled is True
    assert status_after.working is True
    assert status_after.code == "ok"


def test_fresh_or_open_or_git_process_index_lock_is_respected(tmp_path: Path, monkeypatch):
    home = tmp_path / "held-lock"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    # 1. Recent lock must never be moved aside.
    lock_path = _make_aged_empty_lock(home / ".git", age_seconds=5.0)
    res_fresh = project_git.ensure_project_git_repo(home)
    assert res_fresh.status == "deferred_git_operation"
    assert lock_path.exists()
    assert list((home / ".git").glob("index.lock.stale-*")) == []

    # 2. Aged lock held open by a live file descriptor must be respected.
    old_ts = time.time() - 900.0
    os.utime(lock_path, (old_ts, old_ts))
    fd = os.open(lock_path, os.O_RDONLY)
    try:
        res_open = project_git.ensure_project_git_repo(home)
        assert res_open.status == "deferred_git_operation"
        assert lock_path.exists()
        assert list((home / ".git").glob("index.lock.stale-*")) == []
    finally:
        os.close(fd)

    # 3. Aged lock with a running git process (or unknown check) must be respected.
    # Isolate the FD probe so the Git-process check itself is always exercised.
    monkeypatch.setattr(project_git, "_is_file_open_by_any_process", lambda _p, _id: False)
    for fake_state in (True, None):
        monkeypatch.setattr(project_git, "_has_active_git_process_for_repo", lambda _p, _g, s=fake_state: s)
        res_proc = project_git.ensure_project_git_repo(home)
        assert res_proc.status == "deferred_git_operation"
        assert lock_path.exists()
        assert list((home / ".git").glob("index.lock.stale-*")) == []

    status = project_git.get_project_git_status(home)
    assert status.working is False
    assert status.code == "index_locked"
    assert status.reason and status.action


def test_stale_index_lock_cleared_on_queued_save(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(project_git, "_is_file_open_by_any_process", lambda _p, _id: False)
    monkeypatch.setattr(project_git, "_has_active_git_process_for_repo", lambda _p, _g: False)
    home = tmp_path / "stale-lock-queued"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    (home / "docs" / "missed.md").write_text("---\nauthor: Carol\n---\n# Missed\n", encoding="utf-8")
    lock_path = _make_aged_empty_lock(home / ".git", age_seconds=900.0)

    (home / "docs" / "saved.md").write_text("# Saved\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/saved.md": b"# Saved\n"},
        author="Dave",
        debounce_seconds=0.0,
    )
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert not lock_path.exists()
    assert list((home / ".git").glob("index.lock.stale-*"))
    assert _git(home, "show", "HEAD:docs/saved.md") == "# Saved\n"
    assert _git(home, "show", "HEAD:docs/missed.md") == "---\nauthor: Carol\n---\n# Missed\n"
    authors = {author for _oid, author, _committer_email, _subj in _log_entries(home)}
    assert "Carol" in authors
    assert "Dave" in authors
    assert project_git.get_project_git_status(home).working is True


def test_unborn_repo_marked_initialized_gets_initial_snapshot_when_files_exist(tmp_path: Path):
    empty_home = tmp_path / "empty-unborn"
    empty_home.mkdir()
    res_empty = project_git.ensure_project_git_repo(empty_home)
    assert res_empty.status == "initialized"
    assert res_empty.commit is None
    assert project_git.get_project_git_status(empty_home).has_commits is False

    # Even though lens.projectGitInitialized is already true, adding tracked files
    # to an unborn repo causes the next ensure_project_git_repo call to create its first commit.
    (empty_home / "docs").mkdir()
    (empty_home / "docs" / "seeded.md").write_text("# Seeded\n", encoding="utf-8")
    res_seeded = project_git.ensure_project_git_repo(empty_home)
    assert res_seeded.commit is not None
    assert res_seeded.committed_paths == ("docs/seeded.md",)
    assert _git(empty_home, "show", "HEAD:docs/seeded.md") == "# Seeded\n"
    assert project_git.get_project_git_status(empty_home).has_commits is True


def test_history_disabled_skips_init_and_commits_and_reports_disabled_status():
    ProjectsService()
    created = _bridge("projects.create_project", {"name": "Toggle History Project"})
    assert created["ok"], created
    pid = created["result"]["id"]
    home = _project_internal_workspace_dir(pid)

    updated = _bridge(
        "projects.update_project",
        {"project_id": pid, "metadata": {"historyEnabled": False}},
    )
    assert updated["ok"], updated

    status_off = _bridge("projects.project_git_status", {"project_id": pid})
    assert status_off["ok"], status_off
    assert status_off["result"]["enabled"] is False
    assert status_off["result"]["working"] is True
    assert status_off["result"]["code"] == "disabled"

    assert project_git.ensure_project_git_repo(home).status == "disabled"
    (home / "docs").mkdir(exist_ok=True)
    (home / "docs" / "ignored-while-off.md").write_text("# Off\n", encoding="utf-8")
    assert project_git.schedule_project_git_commit(
        home,
        {"docs/ignored-while-off.md": b"# Off\n"},
        author="Eve",
        debounce_seconds=0.0,
    ) is False
    assert project_git.get_project_git_status(home).has_commits is False

    re_enabled = _bridge(
        "projects.update_project",
        {"project_id": pid, "metadata": {"historyEnabled": True}},
    )
    assert re_enabled["ok"], re_enabled
    status_on = _bridge("projects.project_git_status", {"project_id": pid})
    assert status_on["ok"], status_on
    assert status_on["result"]["enabled"] is True
    assert status_on["result"]["working"] is True
    assert status_on["result"]["code"] == "ok"

    assert project_git.schedule_project_git_commit(
        home,
        {"docs/ignored-while-off.md": b"# Off\n"},
        author="Eve",
        debounce_seconds=0.0,
    ) is True
    assert project_git.flush_project_git_commits(home, timeout=10.0)
    assert _git(home, "show", "HEAD:docs/ignored-while-off.md") == "# Off\n"


def test_release_active_index_locks_only_unlinks_matching_identity(tmp_path: Path):
    lock_own = tmp_path / "own.lock"
    lock_own.write_bytes(b"")
    st_own = os.lstat(lock_own)
    project_git._register_active_index_lock(lock_own, (st_own.st_dev, st_own.st_ino))

    lock_other = tmp_path / "other.lock"
    lock_other.write_bytes(b"")
    st_other = os.lstat(lock_other)
    # Register a bogus inode for lock_other so cleanup must leave the file alone.
    project_git._register_active_index_lock(lock_other, (st_other.st_dev, st_other.st_ino + 999999))

    project_git._release_active_index_locks()
    assert not lock_own.exists()
    assert lock_other.exists()


def test_unreadable_same_user_proc_fd_fails_closed_and_keeps_live_lock(tmp_path: Path, monkeypatch):
    home = tmp_path / "unreadable-proc-fd"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    lock_path = _make_aged_empty_lock(home / ".git", age_seconds=900.0)
    my_pid = str(os.getpid())
    real_listdir = os.listdir

    def fake_listdir(path):
        text = os.fspath(path)
        if text == f"/proc/{my_pid}/fd":
            raise PermissionError("simulated unreadable same-user fd directory")
        return real_listdir(path)

    # First verify self/fd check itself fails closed.
    monkeypatch.setattr(project_git.os, "listdir", fake_listdir)
    res_self = project_git.ensure_project_git_repo(home)
    assert res_self.status == "deferred_git_operation"
    assert lock_path.exists()
    assert list((home / ".git").glob("index.lock.stale-*")) == []

    # Now simulate a DIFFERENT same-user PID whose /proc/<pid>/fd raises PermissionError.
    other_pid = "999999"
    real_scandir = os.scandir
    real_stat = os.stat
    my_uid = os.getuid()

    class _FakeEntry:
        def __init__(self, name: str):
            self.name = name

    def fake_scandir(path):
        if os.fspath(path) == "/proc":
            return [_FakeEntry(other_pid)]
        return real_scandir(path)

    def fake_stat(path, *args, **kwargs):
        if os.fspath(path) == f"/proc/{other_pid}":
            return type("Stat", (), {"st_uid": my_uid})()
        return real_stat(path, *args, **kwargs)

    def fake_listdir_other(path):
        if os.fspath(path) == f"/proc/{other_pid}/fd":
            raise PermissionError("simulated unreadable same-user holder")
        return real_listdir(path)

    monkeypatch.setattr(project_git.os, "scandir", fake_scandir)
    monkeypatch.setattr(project_git.os, "stat", fake_stat)
    monkeypatch.setattr(project_git.os, "listdir", fake_listdir_other)
    res_other = project_git.ensure_project_git_repo(home)
    assert res_other.status == "deferred_git_operation"
    assert lock_path.exists()
    assert list((home / ".git").glob("index.lock.stale-*")) == []


def test_competing_recoverers_never_delete_new_writers_lock_at_handoff(tmp_path: Path, monkeypatch):
    import threading

    monkeypatch.setattr(project_git, "_is_file_open_by_any_process", lambda _p, _id: False)
    monkeypatch.setattr(project_git, "_has_active_git_process_for_repo", lambda _p, _g: False)
    home = tmp_path / "competing-recoverers"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    git_dir = home / ".git"
    lock_path = _make_aged_empty_lock(git_dir, age_seconds=900.0)
    stale_id = (os.lstat(lock_path).st_dev, os.lstat(lock_path).st_ino)

    first_in_mutex = threading.Event()
    second_tried = threading.Event()
    new_writer_ready = threading.Event()
    real_move = project_git._move_aside_stale_lock

    def slow_move(target_git_dir: Path, lock_id: tuple[int, int]) -> str | None:
        first_in_mutex.set()
        assert second_tried.wait(timeout=5.0)
        return real_move(target_git_dir, lock_id)

    monkeypatch.setattr(project_git, "_move_aside_stale_lock", slow_move)

    results: dict[str, tuple[bool, str | None]] = {}

    def recover_one():
        cleared, backup, _ = project_git._maybe_recover_stale_index_lock(home, git_dir)
        results["one"] = (cleared, backup)

    def recover_two():
        assert first_in_mutex.wait(timeout=5.0)
        # Try to recover while recoverer one holds the mutex -> must defer.
        cleared, backup, _ = project_git._maybe_recover_stale_index_lock(home, git_dir)
        results["two_during"] = (cleared, backup)
        second_tried.set()
        # Wait until recoverer one finishes and a new git writer acquires a fresh lock.
        assert new_writer_ready.wait(timeout=5.0)
        cleared_after, backup_after, _ = project_git._maybe_recover_stale_index_lock(home, git_dir)
        results["two_after"] = (cleared_after, backup_after)

    t1 = threading.Thread(target=recover_one)
    t2 = threading.Thread(target=recover_two)
    t1.start()
    t2.start()
    t1.join(timeout=5.0)

    # New writer acquires a fresh index.lock immediately after recoverer one finishes.
    assert results["one"][0] is True
    assert results["two_during"] == (False, None)
    assert not lock_path.exists()
    lock_path.write_bytes(b"live-writer-lock")
    new_writer_id = (os.lstat(lock_path).st_dev, os.lstat(lock_path).st_ino)
    assert new_writer_id != stale_id
    new_writer_ready.set()
    t2.join(timeout=5.0)

    assert results["two_after"] == (False, None)
    assert lock_path.exists()
    assert (os.lstat(lock_path).st_dev, os.lstat(lock_path).st_ino) == new_writer_id
    assert lock_path.read_bytes() == b"live-writer-lock"


def test_recovery_mutex_released_by_os_after_process_kill_and_restart(tmp_path: Path, monkeypatch):
    import sys

    monkeypatch.setattr(project_git, "_is_file_open_by_any_process", lambda _p, _id: False)
    monkeypatch.setattr(project_git, "_has_active_git_process_for_repo", lambda _p, _g: False)
    home = tmp_path / "kill-recovery"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "base.md").write_text("# Base\n", encoding="utf-8")
    assert project_git.ensure_project_git_repo(home).status == "initialized"

    git_dir = home / ".git"
    lock_path = _make_aged_empty_lock(git_dir, age_seconds=900.0)
    (home / "docs" / "missed.md").write_text("---\nauthor: reviewer\n---\n# Missed\n", encoding="utf-8")

    # Spawn a subprocess that acquires the OS-held recovery mutex and waits until killed.
    pythonpath = str(Path(project_git.__file__).resolve().parents[3])
    env = {**os.environ, "PYTHONPATH": pythonpath}
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import sys, time; from pathlib import Path; "
                "from lens.domains.projects import project_git; "
                "cm = project_git._index_lock_recovery_mutex(Path(sys.argv[1])); "
                "acquired = cm.__enter__(); "
                "print('ACQUIRED' if acquired else 'BUSY', flush=True); "
                "time.sleep(60)"
            ),
            str(git_dir),
        ],
        env=env,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "ACQUIRED"

        # While the subprocess is alive holding the mutex, recovery must defer.
        during = project_git.ensure_project_git_repo(home)
        assert during.status == "deferred_git_operation"
        assert lock_path.exists()

        # Hard-kill the holder (no Python finally block runs).
        holder.kill()
        holder.wait(timeout=5.0)
    finally:
        if holder.poll() is None:
            holder.kill()
            holder.wait(timeout=5.0)

    # Even though `.lens-index-recovery.lock` still exists on disk, the OS released
    # the lock on process exit so the restarted recoverer succeeds immediately.
    assert (git_dir / ".lens-index-recovery.lock").exists()
    after = project_git.ensure_project_git_repo(home)
    assert after.recovered_lock is not None
    assert not lock_path.exists()
    assert (git_dir / after.recovered_lock).is_file()
    assert after.committed_paths == ("docs/missed.md",)
    assert _git(home, "show", "HEAD:docs/missed.md") == "---\nauthor: reviewer\n---\n# Missed\n"
    assert _log_entries(home)[-1][1] == "reviewer"
