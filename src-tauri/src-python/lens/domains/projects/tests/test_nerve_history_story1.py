"""C45 Nerve Center document history, Story 1 (docs/contracts/nerve-center.md).

The history is an ordinary repository, a plain .git at the project folder's
root, that people and agents also use ("no, it should be
A"). After Reviewer's second hold (2fc128fe) the contract makes a smaller
promise: Lens creates the repository only in a folder with no .git, never
removes, publishes or finishes another process's lock or work, and
publishes a save only when its order is proved; otherwise it reports.

Reviewer ratified the contract and these fixtures at 737477d4. The first
implementation pin is the read-only pre-enrollment inventory: classify()
and inventory() with the git availability check they need. Their tests run
as ordinary tests. Every other rule test names the door functions it needs
with needs_door(...): it is skipped, with that reason, exactly while one of
those names is missing from lens.domains.projects.nerve_history, and runs as
an ordinary test once they exist. No broad expected-fail marker remains, so
no exception is swallowed. The fixture self-tests and the C29 guard always
run.

Every repository and folder is made under tmp_path; nothing touches a real
data home or any repository outside the test.
"""
from __future__ import annotations

import ast
import errno
import importlib
import os
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests import nerve_history_fixtures as fx

DOOR = "lens.domains.projects.nerve_history"


def _door_provides(names: tuple[str, ...]) -> bool:
    try:
        module = importlib.import_module(DOOR)
    except ModuleNotFoundError as exc:
        if exc.name != DOOR:
            raise
        return False
    for name in names:
        target: Any = module
        for part in name.split("."):
            if not hasattr(target, part):
                return False
            target = getattr(target, part)
    return True


def needs_door(*names: str) -> Any:
    """Skip, naming the missing door functions, until every one of them exists."""
    wanted = ", ".join(names) if names else "the module itself"
    return pytest.mark.skipif(
        not _door_provides(names),
        reason=f"C45 later slice, not built yet: {DOOR} lacks {wanted}",
    )
SAVED_AT = 1_795_500_000_000
FORBIDDEN = (
    "add", "commit", "status", "checkout", "switch", "restore", "reset", "stash", "rm", "mv",
    "clean", "merge", "rebase", "cherry-pick", "revert", "am", "apply", "branch", "tag", "notes",
    "gc", "prune", "repack", "config", "remote", "fetch", "pull", "push", "clone", "worktree",
    "filter-branch",
)
SRC = fx.REPO_ROOT / "src-tauri" / "src-python" / "lens"
ZERO = "0" * 40
EXTRA_PAGES = {"plans/a2.md": "# Plan A2\n", "docs/b2.md": "# Doc B2\n", "reports/c2.md": "# Report C2\n"}


def door() -> Any:
    try:
        return importlib.import_module(DOOR)
    except ModuleNotFoundError as exc:
        if exc.name != DOOR:
            raise RuntimeError(f"a different module is missing: {exc.name}") from exc
        raise


def enrolled(nh: Any, home: Path) -> Any:
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled", result.reason
    return runner


def save(
    nh: Any, home: Path, rel: str, text: str, action_id: str, runner: Any, writer: Any = None, base: Any = None
) -> Any:
    """What the host does: take the base, publish the file, then capture."""
    base = nh.save_base(home, rel, runner=runner) if base is None else base
    (home / rel).write_text(text, encoding="utf-8")
    return nh.capture_save(
        home,
        rel,
        text.encode("utf-8"),
        action_id=action_id,
        saved_at_ms=SAVED_AT,
        writer=writer or nh.Writer("local_user"),
        base=base,
        runner=runner,
    )


@pytest.fixture()
def home(tmp_path: Path) -> Path:
    return fx.make_home(tmp_path)


# --- fixtures prove themselves now --------------------------------------------


def test_fixture_tracking_cases_are_well_formed(tmp_path: Path) -> None:
    cases = fx.load_tracking_cases()
    paths = [case["path"] for case in cases]
    assert len(paths) == len(set(paths))
    allowed = {"tracked", *fx.EXCLUSION_REASONS}
    assert {case["expect"] for case in cases} == allowed, "every reason has a case"
    home = fx.make_home(tmp_path, pages={})
    fx.build_tracking_tree(home, cases)
    assert (home / "docs" / "linked.md").is_symlink()
    assert os.lstat(home / "docs" / "hard.md").st_nlink == 2
    assert (home / "docs" / "big.md").stat().st_size > 2 * 1024 * 1024
    assert (home / "plans" / "folder.md").is_dir()
    tracked, excluded = fx.expected_inventory(cases)
    assert tracked == {
        "plans/control-center.md", "docs/sessions-reference.md",
        "reports/recap-2026-11-23.md", "templates/brief.md",
    }
    assert excluded["logs/"] == "outside_tracked_folders"
    assert excluded["plans/.comments/"] == "nested"


def test_fixture_parent_repository_has_staged_work(tmp_path: Path) -> None:
    parent = fx.parent_repository_with_staged_work(tmp_path)
    assert fx.raw_git(parent.outer, "diff", "--cached", "--name-only") == parent.staged_path
    assert fx.raw_git(parent.home, "rev-parse", "--show-toplevel") == str(parent.outer)
    assert not (parent.home / fx.GIT_DIR).exists()


def test_fixture_missing_git_hides_git(tmp_path: Path) -> None:
    assert shutil.which("git") is not None
    assert shutil.which("git", path=fx.path_without_git(tmp_path)) is None


def test_fixture_locks_block_git(home: Path) -> None:
    first = fx.init_repository(home)
    index_lock = fx.hold_index_lock(home)
    fx.write_outside(home / "plans" / "a.md", "changed\n")
    with pytest.raises(subprocess.CalledProcessError):
        fx.home_git(home, "add", "--", "plans/a.md")
    index_lock.unlink()
    ref_lock = fx.hold_ref_lock(home)
    with pytest.raises(subprocess.CalledProcessError):
        fx.home_git(home, "update-ref", fx.BRANCH_REF, first, first)
    assert ref_lock.exists()


def test_fixture_staged_change_is_staged(home: Path) -> None:
    tip = fx.init_repository(home)
    fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by hand\n")
    fx.write_outside(home / "plans" / "a.md", "# Plan A\n\nmodified, not staged\n")
    assert fx.staged_names(home) == ["docs/b.md"]
    assert fx.index_entry(home, "docs/b.md") != fx.blob_id_at(home, tip, "docs/b.md")
    assert "plans/a.md" in fx.home_git(home, "diff-files", "--name-only").split()


def test_fixture_outside_commit_is_on_the_branch(home: Path) -> None:
    first = fx.init_repository(home)
    commit = fx.outside_commit(home, "docs/b.md", "outside\n")
    assert fx.branch_tip(home) == commit and fx.parent_of(home, commit) == first
    assert fx.author_name(home, commit) == "moderator"


def test_fixture_branch_switch_and_detach(home: Path) -> None:
    fx.init_repository(home)
    fx.switch_branch(home, "other")
    assert fx.head_ref(home) == "refs/heads/other"
    fx.detach_head(home)
    assert fx.head_ref(home) is None


def test_fixture_merge_and_rebase_in_progress(tmp_path: Path) -> None:
    merging = fx.make_home(tmp_path / "m")
    fx.init_repository(merging)
    merge_head = fx.start_conflicting_merge(merging, "docs/b.md")
    assert merge_head.exists() and fx.index_entry(merging, "docs/b.md") == "conflict"
    rebasing = fx.make_home(tmp_path / "r")
    fx.init_repository(rebasing)
    assert (fx.simulate_rebase_in_progress(rebasing) / "head-name").exists()


def test_fixture_hooks_signing_and_missing_identity_are_live(home: Path, tmp_path: Path) -> None:
    fx.init_repository(home)
    markers = tmp_path / "markers"
    fx.install_failing_hooks(home, markers)
    fx.configure_signing_and_no_identity(home, markers)
    fx.stage(home, "plans/a.md", "# Plan A\n\nby hand\n")
    with pytest.raises(subprocess.CalledProcessError):
        fx.home_git(home, "commit", "-q", "-m", "hooks run", plain=True)
    assert "pre-commit" in (markers / "ran").read_text()
    no_hooks = ("-c", "core.hooksPath=/dev/null")
    with pytest.raises(subprocess.CalledProcessError):
        fx.home_git(home, *no_hooks, "commit", "-q", "-m", "signing runs", plain=True)
    assert "gpg" in (markers / "ran").read_text()
    with pytest.raises(subprocess.CalledProcessError) as missing:
        fx.home_git(home, *no_hooks, "commit", "-q", "--no-gpg-sign", "-m", "x", plain=True, identity=False)
    assert b"name" in missing.value.stderr.lower() or b"identity" in missing.value.stderr.lower()


def test_fixture_runner_wrappers_fail_crash_and_move_the_tip(home: Path) -> None:
    class Dummy:
        available = True
        ran: list[str] = []

        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            self.ran.append(subcommand)
            return b"ok"

    failing = fx.failing_at(Dummy(), "commit-tree", lambda: RuntimeError("injected"))
    assert failing.run("log") == b"ok" and failing.available is True
    with pytest.raises(RuntimeError, match="injected"):
        failing.run("commit-tree", "x")
    dummy = Dummy()
    crashing = fx.crash_after(dummy, "update-ref")
    with pytest.raises(fx.SimulatedCrash):
        crashing.run("update-ref", "x")
    assert dummy.ran[-1] == "update-ref", "the step completed before the crash"
    assert not issubclass(fx.SimulatedCrash, Exception)
    assert crashing.run("update-ref", "x") == b"ok", "crashes once"
    first = fx.init_repository(home)
    mover = fx.moving_tip_at_update_ref(Dummy(), home, "docs/b.md", "competing\n")
    assert mover.runner.run("update-ref", fx.BRANCH_REF, "x", first) == b"ok"
    assert mover.competing_commit is not None and fx.branch_tip(home) == mover.competing_commit
    mover.runner.run("update-ref", fx.BRANCH_REF, "y", "z")
    assert fx.branch_tip(home) == mover.competing_commit, "moves the tip once"
    switching = fx.switch_before(Dummy(), home, "commit-tree")
    switching.run("commit-tree", "x")
    assert fx.head_ref(home) == "refs/heads/other" and fx.head_commit(home) == fx.branch_tip(home)


def test_fixture_executable_page_and_mode_only_staging(tmp_path: Path) -> None:
    executable = fx.make_home(tmp_path / "x")
    fx.init_repository(executable)
    tip = fx.commit_executable_page(executable)
    assert fx.tree_entry(executable, tip, "plans/a.md")[0] == "100755"
    staged = fx.make_home(tmp_path / "s")
    first = fx.init_repository(staged)
    fx.stage_mode_only(staged)
    rows = fx.index_rows(staged, "plans/a.md")
    assert rows == [("0", "100755", fx.tree_entry(staged, first, "plans/a.md")[2])], "same blob, new mode"
    assert fx.staged_names(staged) == ["plans/a.md"]


def test_fixture_copied_trailer_commit(home: Path) -> None:
    fx.init_repository(home)
    commit = fx.copied_trailer_commit(home, "docs/b.md", "copied\n", "act-copied")
    assert "Lens-Action: act-copied" in fx.message_of(home, commit)
    assert fx.author_name(home, commit) == "Local user"


def test_fixture_many_intervening_commits(home: Path) -> None:
    first = fx.init_repository(home)
    tip = fx.many_outside_commits(home, 250)
    assert fx.commit_count(home) == 251 and fx.is_ancestor(home, first, tip)
    assert fx.blob_at(home, tip, "docs/b.md") == b"# outside 249\n"


def test_fixture_linked_kind_directory(home: Path, tmp_path: Path) -> None:
    link = fx.link_kind_directory(home, tmp_path / "elsewhere")
    assert link.is_symlink() and (home / "docs" / "elsewhere.md").exists()


def test_fixture_page_ignored_by_git(home: Path) -> None:
    fx.init_repository(home)
    fx.ignore_page_by_git(home)
    assert fx.home_git(home, "check-ignore", "--", "plans/secret.md") == "plans/secret.md"


def test_fixture_out_of_bounds_history(home: Path) -> None:
    fx.init_repository(home)
    link_commit, big_commit = fx.out_of_bounds_history(home)
    assert fx.tree_entry(home, link_commit, "plans/a.md")[0] == "120000"
    big_blob = fx.tree_entry(home, big_commit, "docs/b.md")[2]
    assert int(fx.home_git(home, "cat-file", "-s", big_blob)) > 2 * 1024 * 1024


def test_fixture_outside_write_sets_its_time(home: Path) -> None:
    page = home / "plans" / "a.md"
    fx.write_outside(page, "outside\n", mtime_ns=SAVED_AT * 1_000_000)
    assert os.lstat(page).st_mtime_ns == SAVED_AT * 1_000_000
    assert page.read_text() == "outside\n"


def test_file_version_recovery_modules_do_not_reference_document_history() -> None:
    """I26, the half that holds today: C29's code never reaches document history."""
    for rel in ("domains/sessions/file_versions.py", "domains/sessions/service.py"):
        source = (SRC / rel).read_text(encoding="utf-8")
        assert "nerve_history" not in source, rel


def test_fixture_crash_before_and_lost_result_wrappers() -> None:
    class Dummy:
        def __init__(self) -> None:
            self.ran: list[str] = []

        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            self.ran.append(subcommand)
            return b"ok"

    dummy = Dummy()
    before = fx.crash_before(dummy, "update-ref")
    with pytest.raises(fx.SimulatedCrash):
        before.run("update-ref", "x")
    assert dummy.ran == [], "the step never ran"
    lost = fx.lost_result_after(dummy, "update-ref", lambda: RuntimeError("result lost"))
    with pytest.raises(RuntimeError, match="result lost"):
        lost.run("update-ref", "x")
    assert dummy.ran == ["update-ref"], "the step ran; only its result was lost"


def test_fixture_paused_publisher_pauses_and_resumes(home: Path, tmp_path: Path) -> None:
    publisher = fx.start_paused_publisher(home, tmp_path / "child", mode="dummy")
    publisher.wait_paused()
    assert publisher.process.poll() is None, "alive and paused"
    assert publisher.resume() == {"state": "dummy"}


# --- I1 the tracking set -------------------------------------------------------


def test_tracking_set_tracks_only_pages_and_templates(tmp_path: Path) -> None:
    cases = fx.load_tracking_cases()
    home = fx.make_home(tmp_path, pages={})
    fx.build_tracking_tree(home, cases)
    nh = door()
    assert tuple(nh.TRACKED_FOLDERS) == fx.TRACKED_FOLDERS
    assert tuple(nh.EXCLUSION_REASONS) == fx.EXCLUSION_REASONS
    for case in cases:
        got = nh.classify(home, case["path"])
        want = (True, None) if case["expect"] == "tracked" else (False, case["expect"])
        assert (got.tracked, got.reason) == want, case["path"]
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    tracked, excluded = fx.expected_inventory(cases)
    assert {path for path, _size, _sha in inventory.tracked} == tracked
    assert dict(inventory.excluded) == excluded
    assert inventory.truncated is False


@needs_door("IGNORED_BY_GIT", "Writer", "capture_save", "enroll", "save_base")
def test_pages_ignored_by_git_are_not_recorded(home: Path) -> None:
    fx.ignore_page_by_git(home)
    nh = door()
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert ("plans/.gitignore", "hidden") in inventory.excluded
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled" and "plans/secret.md" in result.deferred
    assert "plans/secret.md" not in fx.tree_paths(home, fx.branch_tip(home))
    outcome = save(nh, home, "plans/secret.md", "# still private\n", "act-ignored", runner)
    assert (outcome.state, outcome.reason) == ("not_tracked", nh.IGNORED_BY_GIT)
    assert fx.index_entry(home, "plans/secret.md") is None, "never force-added"


@needs_door("IGNORED_BY_GIT", "Writer", "capture_save", "enroll", "save_base")
def test_a_tracked_page_later_ignored_is_not_recorded(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.branch_tip(home)
    fx.write_outside(home / "plans" / ".gitignore", "a.md\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nafter the ignore rule\n", "act-later-ignored", runner)
    assert (outcome.state, outcome.reason) == ("not_tracked", nh.IGNORED_BY_GIT)
    assert fx.branch_tip(home) == tip


@needs_door("enroll", "set_up_new")
def test_a_linked_kind_directory_is_never_recorded_and_enrollment_refuses(home: Path, tmp_path: Path) -> None:
    fx.link_kind_directory(home, tmp_path / "elsewhere")
    nh = door()
    runner = nh.GitRunner(home)
    got = nh.classify(home, "docs/elsewhere.md")
    assert (got.tracked, got.reason) == (False, "link")
    inventory = nh.inventory(home, runner=runner)
    assert "docs/" in inventory.linked_paths
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "refused" and "is a link" in result.reason
    assert nh.set_up_new(home, runner=runner).status == "refused"
    assert not (home / fx.GIT_DIR).exists()


# --- I2 reads act on nothing ----------------------------------------------------


@needs_door("HistoryRefused", "diff", "history", "repository_state", "save_base")
def test_reads_on_unenrolled_home_create_and_change_nothing(home: Path) -> None:
    data_root = home.parent.parent
    before = fx.tree_snapshot(data_root)
    nh = door()
    runner = nh.GitRunner(home)
    assert nh.inventory(home, runner=runner).state == "not_enrolled"
    assert nh.repository_state(home, runner=runner).repository == "absent"
    assert nh.save_base(home, "plans/a.md", runner=runner).repository is None
    page = nh.history(home, "plans/a.md", runner=runner)
    assert (page.state, page.entries, page.pending) == ("not_enrolled", [], [])
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", ZERO, runner=runner)
    assert fx.tree_snapshot(data_root) == before
    assert not (home / fx.GIT_DIR).exists()


@needs_door("Writer", "capture_save", "diff", "enroll", "history", "repository_state", "save_base")
def test_reads_never_retry_recover_or_touch_locks(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.branch_tip(home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert save(nh, home, "plans/a.md", "queued\n", "act-read-1", no_git).state == "pending"
    lock = fx.hold_index_lock(home)
    fingerprint = fx.lock_fingerprint(lock)
    before = fx.tree_snapshot(home)
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [entry.action_id for entry in page.pending] == ["act-read-1"]
    nh.history(home, "plans/a.md", runner=runner, limit=1)
    nh.diff(home, "plans/a.md", tip, runner=runner)
    nh.inventory(home, runner=runner)
    nh.save_base(home, "plans/a.md", runner=runner)
    assert nh.repository_state(home, runner=runner).index_locked is True
    assert fx.tree_snapshot(home) == before
    assert fx.lock_fingerprint(lock) == fingerprint
    assert fx.branch_tip(home) == tip


# --- I4, I5, I6 set-up and enrollment (a folder with no .git only) -----------------


@needs_door("set_up_new")
def test_new_project_setup_creates_a_plain_repository_without_a_commit(home: Path) -> None:
    pages_before = fx.tree_snapshot(home)
    nh = door()
    runner = nh.GitRunner(home)
    assert nh.set_up_new(home, runner=runner).status == "set_up"
    assert (home / fx.GIT_DIR).is_dir()
    assert fx.home_git(home, "rev-parse", "--is-bare-repository") == "false"
    assert fx.home_git(home, "rev-parse", "--show-toplevel") == str(home)
    assert fx.head_ref(home) == fx.BRANCH_REF
    assert fx.branch_tip(home) is None, "no first commit at set-up"
    assert not (home / fx.GIT_DIR / "index").exists(), "no index at set-up"
    format_text = (home / fx.GIT_DIR / "lens" / "format").read_text().split()
    assert format_text[0] == "lens.nerve_history.v1" and len(format_text) == 2, "marker and repository id"
    assert (home / fx.GIT_DIR / "lens" / "branch").read_text().strip() == fx.BRANCH
    exclude = (home / fx.GIT_DIR / "info" / "exclude").read_text()
    assert fx.EXCLUDE_BEGIN in exclude and fx.EXCLUDE_END in exclude
    after = {k: v for k, v in fx.tree_snapshot(home).items() if not k.startswith(fx.GIT_DIR)}
    assert after == pages_before
    assert not list(home.glob(".git.lens-tmp-*"))
    assert nh.set_up_new(home, runner=runner).status == "refused"


@needs_door("enroll", "history")
def test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline(home: Path) -> None:
    fx.write_outside(home / "logs" / "run.log", "machine output\n")
    nh = door()
    runner = nh.GitRunner(home)
    stale = nh.inventory(home, runner=runner)
    fx.write_outside(home / "plans" / "a.md", "# Plan A\n\nchanged after the inventory\n")
    refused = nh.enroll(home, digest=stale.digest, confirmed=True, runner=runner)
    assert refused.status == "refused" and "changed since the inventory" in refused.reason
    assert not (home / fx.GIT_DIR).exists()
    fresh = nh.inventory(home, runner=runner)
    assert nh.enroll(home, digest=fresh.digest, confirmed=False, runner=runner).status == "refused"
    assert not (home / fx.GIT_DIR).exists()
    result = nh.enroll(home, digest=fresh.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled"
    assert fx.tree_paths(home, result.baseline_commit) == sorted(fx.DEFAULT_PAGES)
    assert sorted(path.split(":")[0] for path in fx.index_listing(home)) == sorted(fx.DEFAULT_PAGES)
    message = fx.message_of(home, result.baseline_commit)
    assert "Lens-Source: baseline" in message and "Lens-Writer: unknown" in message
    entry = nh.history(home, "plans/a.md", runner=runner).entries[0]
    assert (entry.source, entry.writer_kind, entry.recorded_by_lens) == ("baseline", "unknown", True)


@needs_door("enroll")
@pytest.mark.parametrize("change", ["page_edit", "gitignore_added", "git_init"])
def test_enrollment_approval_binds_the_reviewed_folder(home: Path, change: str) -> None:
    nh = door()
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    if change == "page_edit":
        fx.write_outside(home / "reports" / "c.md", "# edited after the review\n")
    elif change == "gitignore_added":
        fx.write_outside(home / "docs" / ".gitignore", "b.md\n")
    else:
        fx.raw_git(home, "init", "-q", extra_env={"GIT_CEILING_DIRECTORIES": str(home.parent)})
    git_before = fx.tree_snapshot(home / fx.GIT_DIR) if change == "git_init" else None
    result = nh.enroll(home, digest=approval.digest, confirmed=True, runner=runner)
    assert result.status == "refused"
    if change == "git_init":
        assert fx.tree_snapshot(home / fx.GIT_DIR) == git_before, "someone else's repository untouched"
    else:
        assert not (home / fx.GIT_DIR).exists()


@needs_door("enroll")
def test_status_is_quiet_after_enrollment_and_excluded_files_stay_untouched(home: Path) -> None:
    excluded = {
        "logs/run.log": "machine output\n",
        "inbox/drop.md": "# agent drop\n",
        "artifacts/shot.txt": "binary-ish\n",
        "notes/scratch.md": "scratch\n",
        "decisions/discussion-log.md": "# private record\n",
        "ui/dashboard.json": "{}\n",
        "sessions/s1/x.md": "# session scratch\n",
        ".links.json": "{}\n",
        "plans/index.md": "# Plans Index\n",
        "plans/.index.json": "{}\n",
        "plans/.comments/c1.json": "{}\n",
        "plans/.lens-save-ab12cd": "staging\n",
    }
    for rel, text in excluded.items():
        fx.write_outside(home / rel, text)
    before = {rel: fx.tree_snapshot(home)[rel] for rel in excluded}
    nh = door()
    enrolled(nh, home)
    assert fx.status_porcelain(home) == ""
    assert fx.tree_paths(home, fx.branch_tip(home)) == sorted(fx.DEFAULT_PAGES)
    after = fx.tree_snapshot(home)
    assert {rel: after[rel] for rel in excluded} == before


@needs_door("enroll", "set_up_new")
def test_an_existing_repository_is_refused_unchanged(home: Path) -> None:
    fx.init_repository(home)
    fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by hand\n")
    before = fx.tree_snapshot(home)
    nh = door()
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert inventory.repository.repository == "foreign" and inventory.state == "refused"
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "refused" and "already a git repository" in result.reason
    assert nh.set_up_new(home, runner=runner).status == "refused"
    assert fx.tree_snapshot(home) == before


@needs_door("enroll", "set_up_new")
def test_setup_and_enrollment_refuse_inside_a_parent_repository_and_leave_it_untouched(tmp_path: Path) -> None:
    parent = fx.parent_repository_with_staged_work(tmp_path)
    before = fx.repo_state(parent.outer)
    nh = door()
    runner = nh.GitRunner(parent.home)
    inventory = nh.inventory(parent.home, runner=runner)
    assert inventory.enclosing_repository == str(parent.outer)
    result = nh.enroll(parent.home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "refused"
    assert "inside another git repository" in result.reason and str(parent.outer) in result.reason
    assert nh.set_up_new(parent.home, runner=runner).status == "refused"
    assert fx.repo_state(parent.outer) == before
    assert not (parent.home / fx.GIT_DIR).exists()


@needs_door("enroll")
def test_interrupted_enrollment_is_reported_and_left_for_a_person(home: Path) -> None:
    nh = door()
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    with pytest.raises(fx.SimulatedCrash):
        nh.enroll(home, digest=approval.digest, confirmed=True, runner=fx.crash_after(runner, "update-ref"))
    assert not (home / fx.GIT_DIR).exists(), "nothing published"
    leftover = list(home.glob(".git.lens-tmp-*"))
    assert len(leftover) == 1
    before = fx.tree_snapshot(home)
    again = nh.inventory(home, runner=runner)
    assert again.state == "enrollment_interrupted"
    refused = nh.enroll(home, digest=again.digest, confirmed=True, runner=runner)
    assert refused.status == "refused" and leftover[0].name in refused.reason
    assert fx.tree_snapshot(home) == before, "Lens never removes the leftover"
    shutil.rmtree(leftover[0])  # a person removes it
    fresh = nh.inventory(home, runner=runner)
    assert nh.enroll(home, digest=fresh.digest, confirmed=True, runner=runner).status == "enrolled"


# --- I7, I8 staged changes --------------------------------------------------------


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_capture_leaves_a_staged_change_to_another_page_staged_and_out_of_the_commit(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by hand\n")
    listing_before = fx.index_listing(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved\n", "act-other-staged", runner)
    assert outcome.state == "recorded"
    assert fx.changed_paths(home, outcome.commit) == ["plans/a.md"]
    listing_after = fx.index_listing(home)
    assert listing_after.pop("plans/a.md:0") == fx.blob_id_at(home, outcome.commit, "plans/a.md")
    listing_before.pop("plans/a.md:0")
    assert listing_after == listing_before, "every other index row is unchanged"
    assert fx.staged_names(home) == ["docs/b.md"], "still staged, against the new tip"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_staged_change_to_the_same_page_defers_capture_and_touches_nothing(home: Path) -> None:
    """Reviewer: the staged edit must keep meaning what its author meant, or Lens waits."""
    nh = door()
    runner = enrolled(nh, home)
    fx.stage(home, "plans/a.md", "# Plan A\n\nstaged intent\n")
    tip, head, index = fx.branch_tip(home), fx.head_ref(home), fx.index_digest(home)
    count = fx.commit_count(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved in Lens\n", "act-same-staged", runner)
    assert outcome.state == "pending" and "staged" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nsaved in Lens\n", "the page save stands"
    assert (fx.branch_tip(home), fx.commit_count(home)) == (tip, count), "no commit"
    assert (fx.head_ref(home), fx.index_digest(home)) == (head, index), "index and HEAD untouched"
    fx.home_git(home, "commit", "-q", "-m", "my staged intent")  # the person commits what they staged
    mine = fx.branch_tip(home)
    after = nh.capture_pending(home, runner=runner)
    assert [o.state for o in after] == ["pending"] and "order unproved" in after[0].reason
    assert fx.branch_tip(home) == mine, "the older save is never published over it"


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_mode_only_staged_change_defers_capture(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.stage_mode_only(home)
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved in Lens\n", "act-mode-only", runner)
    assert outcome.state == "pending" and "staged" in outcome.reason
    assert (fx.branch_tip(home), fx.index_digest(home)) == (tip, index)


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_tracked_executable_bit_is_preserved(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.commit_executable_page(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nstill executable\n", "act-exec", runner)
    assert outcome.state == "recorded"
    assert fx.tree_entry(home, outcome.commit, "plans/a.md")[0] == "100755"
    assert fx.index_rows(home, "plans/a.md")[0][1] == "100755"


@needs_door("Writer", "capture_save", "save_base", "set_up_new")
def test_first_capture_on_an_unborn_branch_with_no_index(home: Path) -> None:
    nh = door()
    runner = nh.GitRunner(home)
    assert nh.set_up_new(home, runner=runner).status == "set_up"
    assert not (home / fx.GIT_DIR / "index").exists() and fx.branch_tip(home) is None
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nfirst version\n", "act-unborn", runner)
    assert outcome.state == "recorded"
    assert fx.parent_of(home, outcome.commit) is None and fx.branch_tip(home) == outcome.commit
    assert list(fx.index_listing(home)) == ["plans/a.md:0"], "the index holds exactly that page"


# --- I9, I18 order ------------------------------------------------------------------


@needs_door("Writer", "capture_save", "enroll", "save_base")
@pytest.mark.parametrize("outside_page", ["plans/a.md", "docs/b.md"])
def test_commit_made_outside_lens_before_the_save_is_kept_as_parent(home: Path, outside_page: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    outside = fx.outside_commit(home, outside_page, "# outside edit\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved in Lens\n", "act-after-outside", runner)
    assert outcome.state == "recorded"
    assert fx.parent_of(home, outcome.commit) == outside
    assert fx.author_name(home, outside) == "moderator", "never rewritten"


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_reverse_arrival_never_puts_an_older_save_on_top(home: Path) -> None:
    """Reviewer: A writes and pauses before capture; B writes and records; A resumes."""
    nh = door()
    runner = enrolled(nh, home)
    base_a = nh.save_base(home, "plans/a.md", runner=runner)
    (home / "plans" / "a.md").write_text("older A\n", encoding="utf-8")  # A published, capture not yet called
    newer = save(nh, home, "plans/a.md", "newer B\n", "act-b", runner)
    assert newer.state == "recorded"
    older = nh.capture_save(
        home, "plans/a.md", b"older A\n", action_id="act-a", saved_at_ms=SAVED_AT,
        writer=nh.Writer("local_user"), base=base_a, runner=runner,
    )
    assert older.state == "pending" and "order unproved" in older.reason
    assert fx.branch_tip(home) == newer.commit
    assert fx.blob_at(home, fx.branch_tip(home), "plans/a.md") == b"newer B\n"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_queued_saves_of_one_page_keep_their_order(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    lock = fx.hold_index_lock(home)
    assert save(nh, home, "plans/a.md", "first A\n", "act-a", runner).state == "pending"
    base_b = nh.save_base(home, "plans/a.md", runner=runner)
    assert [(action, digest) for action, _seq, digest in base_b.queued] == [("act-a", fx.payload_sha256("first A\n"))]
    assert save(nh, home, "plans/a.md", "then B\n", "act-b", runner, base=base_b).state == "pending"
    lock.unlink()
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded", "recorded"]
    assert fx.blobs_for(home, "plans/a.md")[:2] == [b"then B\n", b"first A\n"]


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_an_outside_same_page_commit_during_rebuild_publishes_nothing(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mover = fx.moving_tip_at_update_ref(runner, home, "plans/a.md", "committed by someone meanwhile\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nours\n", "act-race-same", mover.runner)
    assert outcome.state == "pending" and "order unproved" in outcome.reason
    assert fx.branch_tip(home) == mover.competing_commit, "the rebuild re-checked order and stopped"
    assert not (home / fx.GIT_DIR / "index.lock").exists()


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_moved_tip_on_another_page_is_built_on(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mover = fx.moving_tip_at_update_ref(runner, home, "docs/b.md", "competing\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nours\n", "act-race", mover.runner)
    assert outcome.state == "recorded"
    assert fx.is_ancestor(home, mover.competing_commit, outcome.commit)
    assert fx.blob_at(home, outcome.commit, "docs/b.md") == b"competing\n"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_concurrent_captures_of_different_pages_serialise_and_lose_nothing(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path, pages={**fx.DEFAULT_PAGES, **EXTRA_PAGES})
    nh = door()
    enrolled(nh, home)
    start = fx.commit_count(home)
    pages = sorted({**fx.DEFAULT_PAGES, **EXTRA_PAGES})
    barrier = threading.Barrier(len(pages))
    outcomes: list[Any] = []
    guard = threading.Lock()

    def run(rel: str) -> None:
        runner = nh.GitRunner(home)
        base = nh.save_base(home, rel, runner=runner)
        (home / rel).write_text(f"{rel} saved\n", encoding="utf-8")
        barrier.wait()
        outcome = nh.capture_save(
            home, rel, f"{rel} saved\n".encode(), action_id=f"act-{rel.replace('/', '-')}",
            saved_at_ms=SAVED_AT, writer=nh.Writer("local_user"), base=base, runner=runner,
        )
        with guard:
            outcomes.append(outcome)

    threads = [threading.Thread(target=run, args=(rel,)) for rel in pages]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    states = sorted(o.state for o in outcomes)
    assert set(states) <= {"recorded", "pending"}
    nh.capture_pending(home, runner=nh.GitRunner(home))  # those that met a busy lock
    assert fx.commit_count(home) == start + len(pages)
    for rel in pages:
        assert fx.blob_at(home, fx.branch_tip(home), rel) == f"{rel} saved\n".encode()
    assert fx.home_git(home, "rev-list", "--merges", fx.BRANCH_REF) == ""


# --- I10, I11, I12 checkout, operation and locks -----------------------------------------


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
@pytest.mark.parametrize("move", ["switch", "detach"])
def test_a_save_made_on_another_branch_is_held_not_recorded(home: Path, move: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    main_tip = fx.branch_tip(home)
    if move == "switch":
        fx.switch_branch(home, "other")
    else:
        fx.detach_head(home)
    head, head_commit, index = fx.head_ref(home), fx.head_commit(home), fx.index_digest(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved elsewhere\n", f"act-{move}", runner)
    assert outcome.state == "held"
    assert ("other" if move == "switch" else "detached") in outcome.reason
    assert (fx.head_ref(home), fx.head_commit(home), fx.index_digest(home)) == (head, head_commit, index)
    fx.switch_to(home, fx.BRANCH)
    assert nh.capture_pending(home, runner=runner) == [], "a held save never crosses to main"
    assert fx.branch_tip(home) == main_tip


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_branch_switch_to_the_same_tip_before_publication_defers(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    main_tip = fx.branch_tip(home)
    switching = fx.switch_before(runner, home, "commit-tree")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved on main\n", "act-same-tip", switching)
    assert outcome.state == "pending" and "another branch is checked out: other" in outcome.reason
    assert fx.branch_tip(home) == main_tip and fx.head_ref(home) == "refs/heads/other"
    assert not (home / fx.GIT_DIR / "index.lock").exists()
    fx.switch_to(home, fx.BRANCH)
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]


@needs_door("Writer", "capture_save", "enroll", "save_base")
@pytest.mark.parametrize("operation", ["merge", "rebase"])
def test_capture_waits_during_a_merge_or_rebase_and_touches_nothing(home: Path, operation: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    base = nh.save_base(home, "plans/a.md", runner=runner)  # an eligible save, begun before the operation
    state_path = fx.start_conflicting_merge(home, "docs/b.md") if operation == "merge" else fx.simulate_rebase_in_progress(home)
    git_state = fx.tree_snapshot(home / fx.GIT_DIR)
    tip = fx.branch_tip(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nduring an operation\n", f"act-{operation}", runner, base=base)
    assert outcome.state == "pending" and f"{operation} is in progress" in outcome.reason
    assert state_path.exists() and fx.branch_tip(home) == tip
    after = fx.tree_snapshot(home / fx.GIT_DIR)
    assert {k: v for k, v in after.items() if not k.startswith("lens")} == {
        k: v for k, v in git_state.items() if not k.startswith("lens")
    }, "only Lens's own records changed"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
@pytest.mark.parametrize("which", ["index", "ref"])
def test_held_index_or_ref_lock_leaves_capture_pending_and_the_lock_untouched(home: Path, which: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    lock = fx.hold_index_lock(home) if which == "index" else fx.hold_ref_lock(home)
    fingerprint = fx.lock_fingerprint(lock)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nwhile busy\n", f"act-busy-{which}", runner)
    assert outcome.state == "pending" and "busy" in outcome.reason
    assert fx.lock_fingerprint(lock) == fingerprint
    assert (fx.branch_tip(home), fx.index_digest(home)) == (tip, index)
    lock.unlink()  # its owner finishes
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_captures_run_without_hooks_unsigned_and_with_an_explicit_identity(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    markers = tmp_path / "markers"
    hooks = fx.install_failing_hooks(home, markers)
    fx.configure_signing_and_no_identity(home, markers)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nwith hooks around\n", "act-hooks", runner)
    assert outcome.state == "recorded"
    assert not (markers / "ran").exists(), "no hook and no signer ran"
    assert {name: (home / fx.GIT_DIR / "hooks" / name).read_bytes() for name in hooks} == hooks
    assert "gpgsig" not in fx.home_git(home, "cat-file", "commit", outcome.commit)
    assert fx.author_name(home, outcome.commit) == "Local user"


# --- I14, I15, I16 interrupted and concurrent publication (Reviewer's hold at 2fc128fe, point 1) ----


def _crash_after_ref_update(nh: Any, home: Path, runner: Any, action_id: str = "act-crash") -> str:
    tip = fx.branch_tip(home)
    with pytest.raises(fx.SimulatedCrash):
        save(nh, home, "plans/a.md", "# Plan A\n\nsaved, then the process died\n", action_id,
             fx.crash_after(runner, "update-ref"))
    moved = fx.branch_tip(home)
    assert moved != tip, "the ref moved: a real commit"
    assert fx.index_entry(home, "plans/a.md") == fx.blob_id_at(home, tip, "plans/a.md"), "old page still in the index"
    assert (home / fx.GIT_DIR / "index.lock").exists()
    return moved


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "history", "save_base")
@pytest.mark.parametrize("point", ["after:commit-tree", "before:update-ref"])
def test_crash_before_evidence_waits_and_crash_after_evidence_stays_unknown(home: Path, point: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip, count = fx.branch_tip(home), fx.commit_count(home)
    where, sub = point.split(":")
    crashing = fx.crash_after(runner, sub) if where == "after" else fx.crash_before(runner, sub)
    with pytest.raises(fx.SimulatedCrash):
        save(nh, home, "plans/a.md", "# Plan A\n\nnever published\n", "act-crash-early", crashing)
    lock = home / fx.GIT_DIR / "index.lock"
    restarted = nh.GitRunner(home)
    if point == "after:commit-tree":
        assert not lock.exists(), "the lock was never taken"
        assert [o.state for o in nh.capture_pending(home, runner=restarted)] == ["recorded"]
        return
    fingerprint = fx.lock_fingerprint(lock)
    outcomes = nh.capture_pending(home, runner=restarted)
    assert [o.state for o in outcomes] in ([], ["unknown"])
    page = nh.history(home, "plans/a.md", runner=restarted)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-crash-early", "unknown")]
    assert fx.lock_fingerprint(lock) == fingerprint, "left alone, even though Lens wrote it"
    lock.unlink()  # a person removes it
    assert all(o.state != "recorded" for o in nh.capture_pending(home, runner=restarted)), "never retried"
    assert (fx.branch_tip(home), fx.commit_count(home)) == (tip, count), "evidence kept, nothing published"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "finish_partial", "history", "save_base")
def test_crash_after_the_ref_update_is_partial_and_left_alone(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    made = _crash_after_ref_update(nh, home, runner)
    lock = home / fx.GIT_DIR / "index.lock"
    fingerprint, index, count = fx.lock_fingerprint(lock), fx.index_digest(home), fx.commit_count(home)
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-crash", "partial")]
    outcomes = nh.capture_pending(home, runner=nh.GitRunner(home))  # a restart
    assert [(o.state, o.commit) for o in outcomes] == [("partial", made)]
    assert (fx.lock_fingerprint(lock), fx.index_digest(home), fx.commit_count(home)) == (fingerprint, index, count)
    assert nh.finish_partial(home, "act-crash", confirmed=True, runner=runner).state == "partial", (
        "no newly valid lock while the stale one is there"
    )
    assert fx.lock_fingerprint(lock) == fingerprint


@needs_door("Writer", "capture_save", "enroll", "finish_partial", "save_base")
@pytest.mark.parametrize("staged_page", [None, "docs/b.md", "plans/a.md"])
def test_finishing_is_explicit_and_conditional(home: Path, staged_page: str | None) -> None:
    nh = door()
    runner = enrolled(nh, home)
    made = _crash_after_ref_update(nh, home, runner, "act-finish")
    (home / fx.GIT_DIR / "index.lock").unlink()  # a person removes the stale lock, as git tells them to
    if staged_page:
        fx.stage(home, staged_page, "# staged by a person meanwhile\n")
    rows, count = fx.index_listing(home), fx.commit_count(home)
    assert nh.finish_partial(home, "act-finish", confirmed=False, runner=runner).state == "partial"
    assert fx.index_listing(home) == rows
    done = nh.finish_partial(home, "act-finish", confirmed=True, runner=runner)
    assert (done.state, done.commit) == ("recorded", made)
    after = fx.index_listing(home)
    if staged_page == "plans/a.md":
        assert after == rows, "the person's newer staging of the page stands"
    else:
        assert after.pop("plans/a.md:0") == fx.blob_id_at(home, made, "plans/a.md")
        rows.pop("plans/a.md:0")
        assert after == rows, "only the page's row changed"
    assert (fx.commit_count(home), fx.branch_tip(home)) == (count, made), "finishing never commits"


@needs_door("Writer", "capture_save", "enroll", "finish_partial", "save_base")
def test_finish_never_repairs_over_a_newer_same_page_commit(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    _crash_after_ref_update(nh, home, runner, "act-stale")
    (home / fx.GIT_DIR / "index.lock").unlink()
    newer = fx.plumbing_commit(home, "plans/a.md", "a newer version, committed by someone\n", "newer")
    rows = fx.index_listing(home)
    outcome = nh.finish_partial(home, "act-stale", confirmed=True, runner=runner)
    assert outcome.state == "partial" and "newer" in outcome.reason
    assert fx.index_listing(home) == rows and fx.branch_tip(home) == newer


@needs_door("GitFailed", "Writer", "capture_save", "enroll", "save_base")
def test_a_lost_ref_update_result_is_reconciled_not_discarded(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    count = fx.commit_count(home)
    lost = fx.lost_result_after(runner, "update-ref", lambda: nh.GitFailed("connection to git lost"))
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nresult lost\n", "act-lost", lost)
    assert outcome.state == "recorded" and outcome.commit == fx.branch_tip(home), "read back from the branch"
    assert fx.commit_count(home) == count + 1, "never a second commit"
    assert fx.index_entry(home, "plans/a.md") == fx.blob_id_at(home, outcome.commit, "plans/a.md")
    assert not (home / fx.GIT_DIR / "index.lock").exists()


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "repository_state", "save_base")
def test_a_publisher_paused_before_its_ref_update_excludes_every_other(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.branch_tip(home)
    publisher = fx.start_paused_publisher(home, tmp_path / "a", pause_at="before:update-ref", action_id="act-a")
    publisher.wait_paused()
    lock = home / fx.GIT_DIR / "index.lock"
    fingerprint = fx.lock_fingerprint(lock)
    other = save(nh, home, "docs/b.md", "# Doc B\n\nprocess B\n", "act-b", runner)
    assert other.state == "pending" and "another Lens process" in other.reason
    assert nh.repository_state(home, runner=runner).publisher_active is True
    assert all(o.state == "pending" for o in nh.capture_pending(home, runner=runner))
    assert (fx.lock_fingerprint(lock), fx.branch_tip(home)) == (fingerprint, tip), "A's lock and ref untouched"
    assert publisher.resume()["state"] == "recorded"
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]


@needs_door("capture_pending", "enroll", "finish_partial")
def test_a_publisher_paused_after_its_ref_update_is_never_finished_by_another(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    publisher = fx.start_paused_publisher(home, tmp_path / "a", pause_at="after:update-ref", action_id="act-a")
    publisher.wait_paused()
    lock = home / fx.GIT_DIR / "index.lock"
    fingerprint, index, moved = fx.lock_fingerprint(lock), fx.index_digest(home), fx.branch_tip(home)
    for outcome in nh.capture_pending(home, runner=runner):
        assert outcome.state in {"pending", "partial", "unknown"}
    refused = nh.finish_partial(home, "act-a", confirmed=True, runner=runner)
    assert refused.state != "recorded" and "another Lens process" in refused.reason
    assert (fx.lock_fingerprint(lock), fx.index_digest(home), fx.branch_tip(home)) == (fingerprint, index, moved)
    finished = publisher.resume()
    assert (finished["state"], finished["commit"]) == ("recorded", moved)
    assert fx.index_entry(home, "plans/a.md") == fx.blob_id_at(home, moved, "plans/a.md")


# --- I17 missing git -----------------------------------------------------------------------


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_missing_git_keeps_the_page_and_the_capture_pending(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.branch_tip(home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert no_git.available is False
    assert nh.save_base(home, "plans/a.md", runner=no_git).source == "ledger"
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nno git\n", "act-nogit", no_git)
    assert outcome.state == "pending" and "git is not available" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nno git\n"
    entries = list((home / fx.GIT_DIR / "lens" / "queue").glob("*.entry"))
    assert len(entries) == 1 and entries[0].read_bytes().endswith(b"# Plan A\n\nno git\n"), "one atomic entry"
    assert fx.branch_tip(home) == tip
    recorded = nh.capture_pending(home, runner=runner)
    assert [o.state for o in recorded] == ["recorded"]
    assert fx.blob_at(home, recorded[0].commit, "plans/a.md") == b"# Plan A\n\nno git\n"
    assert fx.home_git(home, "log", "-1", "--format=%at", recorded[0].commit) == str(SAVED_AT // 1000)


@needs_door("HistoryRefused", "Writer", "capture_save", "diff", "enroll", "history", "save_base")
def test_history_read_without_git_claims_nothing(home: Path, tmp_path: Path) -> None:
    nh = door()
    enrolled(nh, home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    save(nh, home, "plans/a.md", "# Plan A\n\nno git\n", "act-nogit-read", no_git)
    page = nh.history(home, "plans/a.md", runner=no_git)
    assert page.state == "unavailable" and page.entries == []
    assert [p.action_id for p in page.pending] == ["act-nogit-read"]
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", ZERO, runner=no_git)


# --- I19, I20, I27 receipts, evidence, queue ---------------------------------------------------


@needs_door("GitFailed", "Writer", "capture_pending", "capture_save", "enroll", "history", "save_base")
@pytest.mark.parametrize("step", ["commit-tree", "update-ref"])
def test_commit_failure_keeps_the_saved_page_and_reports_capture_failed(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved\n", "act-fail-1", failing)
    # commit-tree failing is a known failure; an update-ref error with the old tip read back proves nothing
    expected = {"commit-tree": "failed", "update-ref": "unknown"}[step]
    assert outcome.state == expected and outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nsaved\n"
    assert (fx.branch_tip(home), fx.index_digest(home)) == (tip, index)
    assert not (home / fx.GIT_DIR / "index.lock").exists(), "Lens removed only the lock it held"
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-fail-1", expected)]
    if expected == "unknown":
        assert [o.state for o in nh.capture_pending(home, runner=runner)] in ([], ["unknown"]), "never retried"
        assert fx.branch_tip(home) == tip


@needs_door("GitFailed", "Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_retry_after_failure_records_the_save_exactly_once(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    start = fx.commit_count(home)
    failing = fx.failing_at(runner, "commit-tree", lambda: nh.GitFailed("injected failure"))
    base = nh.save_base(home, "plans/a.md", runner=runner)
    save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", failing, base=base)
    retried = nh.capture_pending(home, runner=runner)
    assert [o.state for o in retried] == ["recorded"] and fx.commit_count(home) == start + 1
    assert nh.capture_pending(home, runner=runner) == []
    again = save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", runner, base=base)
    assert again == retried[0], "the original receipt"
    assert fx.commit_count(home) == start + 1


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_a_repeated_action_returns_its_original_receipt_after_250_commits(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    base = nh.save_base(home, "plans/a.md", runner=runner)
    first = save(nh, home, "plans/a.md", "# Plan A\n\nonce\n", "act-early", runner, base=base)
    assert first.state == "recorded"
    fx.many_outside_commits(home, 250, rel="plans/a.md")  # on the TARGET page
    count = fx.commit_count(home)
    again = save(nh, home, "plans/a.md", "# Plan A\n\nonce\n", "act-early", runner, base=base)
    assert again == first, "the exact original receipt and commit, from the ledger"
    assert fx.commit_count(home) == count


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_a_copied_trailer_is_not_evidence_of_a_recorded_save(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.copied_trailer_commit(home, "plans/a.md", "copied text\n", "act-never-saved")  # on the TARGET page
    count = fx.commit_count(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\ndistinct, really saved\n", "act-never-saved", runner)
    assert outcome.state == "recorded" and fx.commit_count(home) == count + 1
    assert fx.blob_at(home, outcome.commit, "plans/a.md") == b"# Plan A\n\ndistinct, really saved\n"


@needs_door("enroll", "history")
def test_outside_commit_with_a_copied_trailer_is_a_claim(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    copied = fx.copied_trailer_commit(home, "plans/a.md", "copied\n", "act-copied")
    entry = {e.commit: e for e in nh.history(home, "plans/a.md", runner=runner).entries}[copied]
    assert (entry.recorded_by_lens, entry.writer_kind, entry.writer_label, entry.saved_at, entry.source) == (
        False, "claimed", "Local user (claimed)", None, "outside_commit",
    )


@needs_door("GitFailed", "Writer", "capture_pending", "capture_save", "enroll", "history", "save_base")
@pytest.mark.parametrize("step", ["hash-object", "write-tree", "commit-tree", "update-ref"])
def test_capture_never_raises_and_a_failed_queue_write_is_not_queued(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "docs/b.md", "# Doc B\n\nsaved\n", f"act-{step}", failing)
    assert outcome.state in {"failed", "pending", "unknown"}
    queue = home / fx.GIT_DIR / "lens" / "queue"
    (queue / ".tmp-left-by-a-crash").write_bytes(b'{"seq": 1, "half": ')
    page = nh.history(home, "docs/b.md", runner=runner)
    assert [p.action_id for p in page.pending] == [f"act-{step}"], "a leftover temporary file is never an entry"
    shutil.rmtree(queue)
    queue.write_text("not a folder\n", encoding="utf-8")
    blocked = save(nh, home, "reports/c.md", "# Report C\n\nsaved\n", "act-queue", runner)
    assert blocked.state == "not_queued" and "could not be queued" in blocked.reason
    assert (home / "reports" / "c.md").read_text() == "# Report C\n\nsaved\n"
    assert all(o.state != "recorded" for o in nh.capture_pending(home, runner=runner)), "nothing to retry"


# --- I21, I22 the observer and published bytes ----------------------------------------------


@needs_door("SETTLE_MS", "enroll", "history", "observe")
def test_observer_records_one_settled_version_with_unknown_writer(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    page = home / "plans" / "a.md"
    t0 = SAVED_AT
    fx.write_outside(page, "v1\n", mtime_ns=t0 * 1_000_000)
    assert nh.observe(home, now_ms=t0, runner=runner) == []
    fx.write_outside(page, "v22\n", mtime_ns=(t0 + 400) * 1_000_000)
    assert nh.observe(home, now_ms=t0 + 500, runner=runner) == []
    settled = nh.observe(home, now_ms=t0 + 500 + nh.SETTLE_MS + 100, runner=runner)
    assert [o.state for o in settled] == ["recorded"]
    entry = nh.history(home, "plans/a.md", runner=runner).entries[0]
    assert (entry.source, entry.writer_kind, entry.recorded_by_lens) == ("observed", "unknown", True)
    blobs = fx.blobs_for(home, "plans/a.md")
    assert b"v22\n" in blobs and b"v1\n" not in blobs
    assert nh.observe(home, now_ms=t0 + 60_000, runner=runner) == []


@needs_door("SETTLE_MS", "enroll", "history", "observe")
def test_switching_to_a_different_tree_and_back_records_nothing(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.checkout_branch_with_different_tree(home)
    t0 = SAVED_AT
    assert nh.observe(home, now_ms=t0, runner=runner) == []
    assert nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner) == []
    fx.switch_to(home, fx.BRANCH)
    assert nh.observe(home, now_ms=t0 + 10_000, runner=runner) == []
    assert nh.observe(home, now_ms=t0 + 10_000 + nh.SETTLE_MS + 100, runner=runner) == []
    page = nh.history(home, "plans/a.md", runner=runner)
    assert page.pending == [] and len(page.entries) == 1, "only the baseline"


@needs_door("SETTLE_MS", "enroll", "history", "observe")
def test_merge_conflict_bytes_are_not_outside_edits(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.start_conflicting_merge(home, "plans/a.md")
    tip = fx.branch_tip(home)
    t0 = SAVED_AT
    nh.observe(home, now_ms=t0, runner=runner)
    assert nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner) == []
    assert fx.branch_tip(home) == tip
    assert nh.history(home, "plans/a.md", runner=runner).pending == []


@needs_door("SETTLE_MS", "enroll", "observe", "repository_state")
def test_deletion_is_not_confused_with_an_empty_or_unreadable_page(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    (home / "plans" / "a.md").unlink()
    (home / "docs" / "b.md").write_bytes(b"")

    def read_page(path: Path) -> bytes:
        if path.name == "c.md":
            raise PermissionError(13, "Permission denied", str(path))
        return path.read_bytes()

    t0 = SAVED_AT
    nh.observe(home, now_ms=t0, runner=runner, read_page=read_page)
    outcomes = nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner, read_page=read_page)
    assert sorted(o.state for o in outcomes) == ["recorded", "recorded"]
    tip = fx.branch_tip(home)
    assert "plans/a.md" not in fx.tree_paths(home, tip), "a missing page is a deletion"
    assert fx.blob_at(home, tip, "docs/b.md") == b"", "an empty page is an empty version"
    assert fx.blob_at(home, tip, "reports/c.md") == b"# Report C\n\nfirst\n", "unreadable is neither"
    assert "reports/c.md" in nh.repository_state(home, runner=runner).unreadable_pages


@needs_door("SETTLE_MS", "Writer", "capture_save", "enroll", "observe", "save_base")
def test_save_capture_records_published_bytes_not_later_disk_bytes(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    base = nh.save_base(home, "plans/a.md", runner=runner)
    page = home / "plans" / "a.md"
    page.write_text("published\n", encoding="utf-8")
    fx.write_outside(page, "written after the rename\n")
    outcome = nh.capture_save(
        home, "plans/a.md", b"published\n", action_id="act-published", saved_at_ms=SAVED_AT,
        writer=nh.Writer("local_user"), base=base, runner=runner,
    )
    assert outcome.state == "recorded"
    assert fx.blob_at(home, outcome.commit, "plans/a.md") == b"published\n"
    t0 = SAVED_AT + 10_000
    nh.observe(home, now_ms=t0, runner=runner)
    observed = nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner)
    assert [o.state for o in observed] == ["recorded"]
    assert fx.blob_at(home, observed[0].commit, "plans/a.md") == b"written after the rename\n"


# --- I23, I24, I25 git safety, scoped reads, writer labels --------------------------------------


@needs_door("ForbiddenGitCommand", "GitRunner.argv", "GitRunner.env", "GitRunner.run")
def test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_GLOBAL", "GIT_OBJECT_DIRECTORY"):
        monkeypatch.setenv(name, "/tmp/elsewhere")
    nh = door()
    runner = nh.GitRunner(home)
    argv = runner.argv("log", "--max-count=1", "--", "plans/a.md")
    assert argv[0] == os.path.abspath(shutil.which("git") or "")
    assert f"--git-dir={home / fx.GIT_DIR}" in argv and f"--work-tree={home}" in argv
    for option in (
        "core.hooksPath=/dev/null", "commit.gpgSign=false", "protocol.allow=never",
        "core.fsmonitor=false", "gc.auto=0", "core.splitIndex=false",
    ):
        assert option in argv
    assert "--no-pager" in argv
    assert "--no-gpg-sign" in runner.argv("commit-tree", ZERO, "-m", "x")
    assert "--no-filters" in runner.argv("hash-object", "-w", "--stdin")
    for sub in FORBIDDEN:
        with pytest.raises(nh.ForbiddenGitCommand):
            runner.argv(sub)
    for smuggled in (f"--work-tree={home}", f"--git-dir={home}", "-C"):
        with pytest.raises(nh.ForbiddenGitCommand):
            runner.argv("log", smuggled)
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("update-ref", "-d", fx.BRANCH_REF)
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("update-ref", "refs/heads/other", ZERO, ZERO)
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("update-index", "--add", "--cacheinfo", f"100644,{ZERO},plans/a.md")  # the real index
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv(
            "update-index", "--add", "--cacheinfo", f"100644,{ZERO},logs/run.log",
            index_file=home / fx.GIT_DIR / "lens" / "tmp" / "index",
        )
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("log", git_dir=home / "elsewhere" / ".git")
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.run("push")
    env = runner.env()
    assert not {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"} & set(env)
    assert env["GIT_CONFIG_GLOBAL"] == "/dev/null"
    assert env["GIT_CONFIG_NOSYSTEM"] == "1"
    assert env["GIT_TERMINAL_PROMPT"] == "0"
    assert env["GIT_OPTIONAL_LOCKS"] == "0"
    assert env["GIT_CEILING_DIRECTORIES"] == str(home.parent)


@needs_door("HistoryRefused", "Writer", "capture_save", "diff", "enroll", "history", "save_base")
def test_history_reads_are_path_and_branch_scoped_and_bounded(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    baseline = fx.branch_tip(home)
    a1 = save(nh, home, "plans/a.md", "a one\n", "act-a1", runner).commit
    b1 = save(nh, home, "docs/b.md", "b one\n", "act-b1", runner).commit
    a2 = save(nh, home, "plans/a.md", "a two\n", "act-a2", runner).commit
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [e.commit for e in page.entries] == [a2, a1, baseline]
    first = nh.diff(home, "plans/a.md", baseline, runner=runner)
    assert "plans/a.md" in first.text and "docs/b.md" not in first.text
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", b1, runner=runner)
    dangling = fx.plumbing_commit(home, "plans/a.md", "dangling\n", "not on history", update_ref=False)
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", dangling, runner=runner)
    for bad in (0, 101):
        with pytest.raises(nh.HistoryRefused):
            nh.history(home, "plans/a.md", runner=runner, limit=bad)
    with pytest.raises(nh.HistoryRefused):
        nh.history(home, "logs/run.log", runner=runner)
    one = nh.history(home, "plans/a.md", runner=runner, limit=1)
    assert ([e.commit for e in one.entries], one.has_more, one.next_before) == ([a2], True, a2)
    older = nh.history(home, "plans/a.md", runner=runner, limit=1, before=one.next_before)
    assert [e.commit for e in older.entries] == [a1]


@needs_door("HistoryRefused", "Writer", "capture_save", "diff", "enroll", "save_base")
def test_historical_blobs_are_bounded_by_path_type_and_size(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    link_commit, big_commit = fx.out_of_bounds_history(home)
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", link_commit, runner=runner)
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "docs/b.md", big_commit, runner=runner)
    tip = fx.branch_tip(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nover a link entry\n", "act-over-link", runner)
    assert outcome.state == "pending" and fx.branch_tip(home) == tip, "never captures over a non-page entry"


@needs_door("Writer", "capture_save", "enroll", "history", "save_base")
def test_writer_labels_are_claims_not_identities(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mine = save(nh, home, "plans/a.md", "mine\n", "act-mine", runner).commit
    by_hand = fx.outside_commit(home, "plans/a.md", "by hand\n")
    claimed = save(nh, home, "plans/a.md", "agent\n", "act-agent", runner, writer=nh.Writer("claimed", claim="moderator")).commit
    assert fx.author_name(home, claimed) == "moderator (claimed)"
    entries = {e.commit: e for e in nh.history(home, "plans/a.md", runner=runner).entries}
    assert (entries[mine].writer_kind, entries[mine].recorded_by_lens) == ("local_user", True)
    assert (entries[by_hand].writer_kind, entries[by_hand].writer_label, entries[by_hand].recorded_by_lens,
            entries[by_hand].source, entries[by_hand].saved_at) == ("claimed", "moderator (claimed)", False, "outside_commit", None)
    assert (entries[claimed].writer_kind, entries[claimed].writer_label) == ("claimed", "moderator (claimed)")
    for entry in entries.values():
        for name in ("author", "author_id", "identity", "agent_id", "runtime_link", "recipient"):
            assert not hasattr(entry, name), name
    assert not hasattr(nh, "blame")


# --- I26 boundaries with C29 and the comment store -------------------------------------------


@needs_door()
def test_document_history_does_not_reach_file_version_recovery() -> None:
    nh = door()
    source = Path(nh.__file__).read_text(encoding="utf-8")
    for needle in ("file_versions", "apply_file_restore", "prepare_file_restore", "pactree"):
        assert needle not in source, needle


@needs_door()
def test_document_history_never_reaches_comment_routing() -> None:
    nh = door()
    source = Path(nh.__file__).read_text(encoding="utf-8")
    imported: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module)
    assert not {name for name in imported if name.startswith("lens.domains.comments")}
    assert not {name for name in imported if "runtime_link" in name}
    for needle in ("entry_admit", "entry_address", "recipient_add", "notify("):
        assert needle not in source, needle


# --- I28 the state report --------------------------------------------------------------------


@needs_door("enroll", "repository_state")
def test_repository_state_reports_a_dirty_tree_without_fixing_it(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.write_outside(home / "docs" / "b.md", "# Doc B\n\nmodified, not staged\n")
    fx.stage(home, "reports/c.md", "# Report C\n\nstaged\n")
    fx.write_outside(home / "plans" / "new-page.md", "# New, untracked\n")
    before = fx.tree_snapshot(home)
    state = nh.repository_state(home, runner=runner)
    assert (state.repository, state.history_branch, state.head_branch, state.detached) == (
        "lens", fx.BRANCH, fx.BRANCH, False,
    )
    assert state.operation is None and state.index_locked is False and state.publisher_active is False
    assert state.staged_paths == ["reports/c.md"]
    assert "docs/b.md" in state.modified_pages
    assert fx.tree_snapshot(home) == before


@needs_door("enroll", "repository_state")
def test_staged_changes_are_reported_against_the_checkout_apart_from_divergence(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.checkout_branch_with_different_tree(home)
    fx.stage(home, "docs/b.md", "# staged on the other branch\n")
    before = fx.tree_snapshot(home)
    state = nh.repository_state(home, runner=runner)
    assert (state.head_branch, state.history_branch) == ("other", fx.BRANCH)
    assert state.head_commit != state.history_tip
    assert state.staged_paths == ["docs/b.md"], "against HEAD, the actual checkout"
    assert state.differs_from_history == ["plans/a.md"], "divergence reported on its own"
    assert fx.tree_snapshot(home) == before


# --- Reviewer's hold at e051ac72: stop without mutation when nothing is proved ------------------


def test_fixture_lost_result_after_a_reset_and_a_sentinel(home: Path) -> None:
    first = fx.init_repository(home)
    second = fx.plumbing_commit(home, "plans/a.md", "second\n", "second", update_ref=False)

    class Real:
        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            fx.home_git(home, subcommand, *args)
            return b""

    lost = fx.lost_result_after_reset(Real(), home, lambda: RuntimeError("reply lost"))
    with pytest.raises(RuntimeError, match="reply lost"):
        lost.run("update-ref", "-m", "move", fx.BRANCH_REF, second, first)
    assert fx.branch_tip(home) == first, "moved and moved back: the read-back shows the old tip"
    reflog = fx.home_git(home, "reflog", "show", "--format=%H", fx.BRANCH_REF)
    assert second in reflog.split(), "the move did happen"
    fresh = fx.make_home(home.parent.parent.parent / "sentinel")
    sentinel = fx.sentinel_after(Real(), fresh, "rev-parse")
    sentinel.after("rev-parse", ())
    assert (fresh / fx.GIT_DIR).is_dir() and not any((fresh / fx.GIT_DIR).iterdir())


@needs_door("GitFailed", "Writer", "capture_pending", "capture_save", "enroll", "history", "save_base")
def test_a_lost_ref_update_result_reset_to_old_stays_unknown(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip, index, count = fx.branch_tip(home), fx.index_digest(home), fx.commit_count(home)
    lost = fx.lost_result_after_reset(runner, home, lambda: nh.GitFailed("reply lost"))
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nmoved, then moved back\n", "act-reset", lost)
    assert outcome.state == "unknown", "seeing the old tip is not proof the move failed"
    assert (fx.branch_tip(home), fx.index_digest(home)) == (tip, index), "nothing touched"
    assert not (home / fx.GIT_DIR / "index.lock").exists(), "only its own held lock removed"
    assert [o.state for o in nh.capture_pending(home, runner=runner)] in ([], ["unknown"]), "never retried"
    assert fx.commit_count(home) == count
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-reset", "unknown")], "evidence kept"


@needs_door("Writer", "capture_save", "enroll", "finish_partial", "save_base")
def test_finish_needs_proved_continuity_not_an_equal_entry(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    made = _crash_after_ref_update(nh, home, runner, "act-yzy")
    saved = fx.blob_at(home, made, "plans/a.md").decode()
    (home / fx.GIT_DIR / "index.lock").unlink()
    fx.plumbing_commit(home, "plans/a.md", "Z, in between\n", "someone changes it")
    back = fx.plumbing_commit(home, "plans/a.md", saved, "someone changes it back")
    assert fx.blob_id_at(home, back, "plans/a.md") == fx.blob_id_at(home, made, "plans/a.md"), "Y, Z, Y: equal entry"
    rows = fx.index_listing(home)
    outcome = nh.finish_partial(home, "act-yzy", confirmed=True, runner=runner)
    assert outcome.state == "partial", "two later commits changed the page: continuity unproved"
    assert fx.index_listing(home) == rows and fx.branch_tip(home) == back


@needs_door("Writer", "capture_save", "enroll", "save_base")
def test_a_rewound_main_makes_order_unproved(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    older = fx.branch_tip(home)
    newer = fx.outside_commit(home, "docs/b.md", "# Doc B\n\nanother page\n")
    base = nh.save_base(home, "plans/a.md", runner=runner)
    assert base.tip == newer
    fx.rewind_main(home, older)  # main moved back behind the base: the range base..main is empty
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved on the newer tip\n", "act-rewound", runner, base=base)
    assert outcome.state == "pending" and "order unproved" in outcome.reason
    assert fx.branch_tip(home) == older, "nothing published on a rewound main"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_a_reused_action_id_for_a_different_save_is_rejected(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    first = save(nh, home, "plans/a.md", "# Plan A\n\nthe real save\n", "act-once-only", runner)
    assert first.state == "recorded"
    count = fx.commit_count(home)
    reused = save(nh, home, "plans/a.md", "# Plan A\n\na different save, same action id\n", "act-once-only", runner)
    assert reused.state == "not_queued" and "different save" in reused.reason
    assert fx.commit_count(home) == count
    lock = fx.hold_index_lock(home)
    assert save(nh, home, "docs/b.md", "# Doc B\n\nqueued\n", "act-queued", runner).state == "pending"
    clash = save(nh, home, "docs/b.md", "# Doc B\n\nother bytes\n", "act-queued", runner)
    assert clash.state == "not_queued" and "different save" in clash.reason
    lock.unlink()
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]
    assert fx.blob_at(home, fx.branch_tip(home), "docs/b.md") == b"# Doc B\n\nqueued\n"


@needs_door("Writer", "capture_pending", "capture_save", "enroll", "save_base")
def test_an_ignore_rule_added_while_queued_wins_on_retry(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    lock = fx.hold_index_lock(home)
    assert save(nh, home, "plans/a.md", "# Plan A\n\nqueued, then ignored\n", "act-ignored-later", runner).state == "pending"
    assert save(nh, home, "docs/b.md", "# Doc B\n\nqueued, still tracked\n", "act-still-tracked", runner).state == "pending"
    fx.write_outside(home / "plans" / ".gitignore", "a.md\n")
    lock.unlink()
    outcomes = {o.state for o in nh.capture_pending(home, runner=runner)}
    assert outcomes == {"not_tracked", "recorded"}
    assert b"# Plan A\n\nqueued, then ignored\n" not in fx.blobs_for(home, "plans/a.md"), "never written into history"
    assert fx.blob_at(home, fx.branch_tip(home), "docs/b.md") == b"# Doc B\n\nqueued, still tracked\n"


@needs_door("enroll", "set_up_new")
@pytest.mark.parametrize("action", ["set_up", "enroll"])
def test_publication_never_replaces_a_git_folder_that_appears(home: Path, action: str) -> None:
    nh = door()
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    last_step = "symbolic-ref" if action == "set_up" else "update-ref"
    appearing = fx.sentinel_after(runner, home, last_step)
    if action == "set_up":
        result = nh.set_up_new(home, runner=appearing)
    else:
        result = nh.enroll(home, digest=approval.digest, confirmed=True, runner=appearing)
    assert result.status == "refused" and "appeared at .git" in result.reason
    sentinel = home / fx.GIT_DIR
    assert sentinel.is_dir() and not any(sentinel.iterdir()), "what appeared is left exactly as it was"
    assert not list(home.glob(".git.lens-tmp-*")), "Lens removed only its own temporary folder"


# --- Reviewer's hold at 234b95f0: merges decline the proof; the ledger keeps the sequence --------


def test_fixture_merge_hiding_a_change_from_the_path_log(home: Path) -> None:
    fx.init_repository(home)
    made = fx.merge_hiding_a_change(home)
    assert fx.home_git(home, "log", "--format=%H", f"{made['base']}..{fx.BRANCH_REF}", "--", "plans/a.md") == ""
    assert fx.home_git(home, "rev-list", "--merges", f"{made['base']}..{fx.BRANCH_REF}") == made["merge"]
    assert fx.blob_id_at(home, made["merge"], "plans/a.md") == fx.blob_id_at(home, made["base"], "plans/a.md")
    assert fx.blob_at(home, made["z"], "plans/a.md") == b"# Z, changed on main\n", "Z did happen on main"

    class Dummy:
        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            return b"ok"

    second = fx.failing_at_call(Dummy(), "commit-tree", 2, lambda: RuntimeError("second"))
    assert second.run("commit-tree") == b"ok"
    with pytest.raises(RuntimeError, match="second"):
        second.run("commit-tree")
    assert second.run("commit-tree") == b"ok"


@needs_door("Writer", "capture_save", "enroll", "finish_partial", "save_base")
@pytest.mark.parametrize("proof", ["finish", "order"])
def test_a_merge_in_the_range_declines_the_continuity_proof(home: Path, proof: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    if proof == "finish":
        _crash_after_ref_update(nh, home, runner, "act-merge")
        (home / fx.GIT_DIR / "index.lock").unlink()
        fx.merge_hiding_a_change(home)
        rows, tip = fx.index_listing(home), fx.branch_tip(home)
        outcome = nh.finish_partial(home, "act-merge", confirmed=True, runner=runner)
        assert outcome.state == "partial", "a merge in the range: continuity not proved"
    else:
        base = nh.save_base(home, "plans/a.md", runner=runner)
        fx.merge_hiding_a_change(home)
        rows, tip = fx.index_listing(home), fx.branch_tip(home)
        outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved on Y\n", "act-merge-order", runner, base=base)
        assert outcome.state == "pending" and "order unproved" in outcome.reason
    assert (fx.index_listing(home), fx.branch_tip(home)) == (rows, tip), "index and ref unchanged"


@needs_door("GitFailed", "Writer", "capture_pending", "capture_save", "enroll", "finish_partial", "history", "ledger", "save_base")
@pytest.mark.parametrize("close", ["normal", "finish"])
def test_the_ledger_keeps_the_queue_sequence_after_close(home: Path, close: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    if close == "finish":
        _crash_after_ref_update(nh, home, runner, "act-a")
        seq_a = {p.action_id: p.seq for p in nh.history(home, "plans/a.md", runner=runner).pending}["act-a"]
        (home / fx.GIT_DIR / "index.lock").unlink()
        assert nh.finish_partial(home, "act-a", confirmed=True, runner=runner).state == "recorded"
    else:
        lock = fx.hold_index_lock(home)
        assert save(nh, home, "plans/a.md", "first A\n", "act-a", runner).state == "pending"
        seq_a = {p.action_id: p.seq for p in nh.history(home, "plans/a.md", runner=runner).pending}["act-a"]
        base_b = nh.save_base(home, "plans/a.md", runner=runner)
        assert save(nh, home, "plans/a.md", "then B\n", "act-b", runner, base=base_b).state == "pending"
        lock.unlink()
        second_fails = fx.failing_at_call(runner, "commit-tree", 2, lambda: nh.GitFailed("B fails this time"))
        assert [o.state for o in nh.capture_pending(home, runner=second_fails)] == ["recorded", "failed"]
        assert "act-a" not in {p.action_id for p in nh.history(home, "plans/a.md", runner=runner).pending}
        reopened = nh.GitRunner(home)  # A is closed: B's proof must come from the ledger
        assert [o.state for o in nh.capture_pending(home, runner=reopened)] == ["recorded"]
    entries = {entry.action_id: entry for entry in nh.ledger(home)}
    assert entries["act-a"].seq == seq_a, "the persisted sequence is A's allocated one"


# --- first implementation pin: the read-only pre-enrollment inventory (ordinary tests) -------


def _scenario(name: str, tmp_path: Path) -> tuple[Path, Path, dict[str, Any]]:
    """A disposable project in one of the states the inventory must report without acting.

    Returns (home, root to hash, extra facts for the assertions).
    """
    if name == "parent_repository":
        parent = fx.parent_repository_with_staged_work(tmp_path)
        fx.hold_index_lock(parent.outer)  # the parent's own git is busy too
        return parent.home, tmp_path, {"outer": parent.outer}
    home = fx.make_home(tmp_path)
    facts: dict[str, Any] = {}
    if name == "foreign_repository":
        fx.init_repository(home)
        fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by hand\n")
        fx.hold_index_lock(home)
    elif name == "linked":
        fx.link_kind_directory(home, tmp_path / "elsewhere")
        (tmp_path / "elsewhere-page.md").write_text("# a page that lives outside\n", encoding="utf-8")
        os.symlink(tmp_path / "elsewhere-page.md", home / "plans" / "linked.md")
    elif name == "interrupted":
        facts["leftover"] = fx.leave_interrupted_setup(home)
    elif name == "ignore_files":
        fx.write_outside(home / "plans" / ".gitignore", "secret.md\n")
        fx.write_outside(home / ".gitignore", "logs/\n")
        fx.write_outside(home / "plans" / "secret.md", "# kept out of git by the person\n")
    return home, tmp_path, facts


SCENARIOS = ["plain", "foreign_repository", "parent_repository", "linked", "interrupted", "no_git", "ignore_files"]


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_inventory_twice_is_identical_and_leaves_every_byte_untouched(tmp_path: Path, scenario: str) -> None:
    """Gate 2: identical digests, and the whole tree byte-identical, any repository, index and lock included."""
    home, root, _facts = _scenario(scenario, tmp_path)
    nh = door()
    path_env = fx.path_without_git(tmp_path) if scenario == "no_git" else None
    before = fx.tree_digest(root)
    first = nh.inventory(home, runner=nh.GitRunner(home, path_env=path_env))
    second = nh.inventory(home, runner=nh.GitRunner(home, path_env=path_env))
    assert first.digest == second.digest and first == second
    assert fx.tree_digest(root) == before
    assert not list(home.glob(".git.lens-tmp-*")) or scenario == "interrupted", "no temporary repository"
    if scenario not in {"foreign_repository"}:
        assert not (home / fx.GIT_DIR).exists(), "nothing initialised"


def test_inventory_lists_qualifying_pages_and_would_allow_enrollment(home: Path) -> None:
    nh = door()
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert {path for path, _size, _sha in inventory.tracked} == set(fx.DEFAULT_PAGES)
    for path, size, sha in inventory.tracked:
        assert (size, sha) == (len(fx.DEFAULT_PAGES[path].encode()), fx.payload_sha256(fx.DEFAULT_PAGES[path]))
    assert inventory.excluded == [] and inventory.truncated is False
    assert (inventory.state, inventory.reason, inventory.git_available) == ("not_enrolled", None, True)
    assert inventory.repository.repository == "absent" and inventory.enclosing_repository is None
    assert inventory.linked_paths == [] and len(inventory.digest) == 64


def test_inventory_reports_linked_folders_and_files_without_following_them(tmp_path: Path) -> None:
    home, _root, _facts = _scenario("linked", tmp_path)
    nh = door()
    got = nh.classify(home, "plans/linked.md")
    assert (got.tracked, got.reason) == (False, "link")
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert inventory.linked_paths == ["docs/"]
    assert ("docs/", "link") in inventory.excluded and ("plans/linked.md", "link") in inventory.excluded
    assert not [path for path, _s, _h in inventory.tracked if path.startswith("docs/")], "never followed"
    assert inventory.state == "refused" and "is a link" in inventory.reason


def test_inventory_reports_a_foreign_repository_and_would_refuse(tmp_path: Path) -> None:
    home, _root, _facts = _scenario("foreign_repository", tmp_path)
    nh = door()
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert inventory.repository.repository == "foreign"
    assert inventory.state == "refused" and "already a git repository" in inventory.reason
    assert {path for path, _s, _h in inventory.tracked} == set(fx.DEFAULT_PAGES)


def test_inventory_reports_an_enclosing_repository_and_would_refuse(tmp_path: Path) -> None:
    home, _root, facts = _scenario("parent_repository", tmp_path)
    nh = door()
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert inventory.enclosing_repository == str(facts["outer"])
    assert inventory.state == "refused" and "inside another git repository" in inventory.reason
    assert str(facts["outer"]) in inventory.reason


def test_inventory_reports_an_interrupted_setup_and_leaves_it(tmp_path: Path) -> None:
    home, _root, facts = _scenario("interrupted", tmp_path)
    nh = door()
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert inventory.state == "enrollment_interrupted"
    assert facts["leftover"].name in inventory.reason and "remove it" in inventory.reason
    assert all(not path.startswith(".git.lens-tmp") for path, _r in inventory.excluded), "never listed"
    assert facts["leftover"].is_dir()


def test_inventory_without_git_lists_pages_and_would_refuse(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path)
    nh = door()
    runner = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert runner.available is False
    inventory = nh.inventory(home, runner=runner)
    assert inventory.git_available is False
    assert inventory.state == "refused" and inventory.reason == "git is not available"
    assert {path for path, _s, _h in inventory.tracked} == set(fx.DEFAULT_PAGES)


def test_inventory_records_ignore_files_without_a_temporary_repository(tmp_path: Path) -> None:
    home, _root, _facts = _scenario("ignore_files", tmp_path)
    nh = door()
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    assert ("plans/.gitignore", "hidden") in inventory.excluded
    assert (".gitignore", "outside_tracked_folders") in inventory.excluded
    assert "plans/secret.md" in {path for path, _s, _h in inventory.tracked}, (
        "before enrollment git's ignore rules are not applied; the ignore file's content is bound in the digest"
    )
    assert inventory.state == "not_enrolled"
    assert not (home / fx.GIT_DIR).exists() and not list(home.glob(".git.lens-tmp-*"))


def test_digest_changes_when_a_qualifying_page_changes(home: Path) -> None:
    """Gate 3, first half."""
    nh = door()
    runner = nh.GitRunner(home)
    before = nh.inventory(home, runner=runner).digest
    fx.write_outside(home / "plans" / "a.md", "# Plan A\n\nchanged by one line\n")
    assert nh.inventory(home, runner=runner).digest != before


def test_digest_changes_when_an_ignore_file_changes(home: Path) -> None:
    """Gate 3, second half: both a new ignore file and a changed one."""
    nh = door()
    runner = nh.GitRunner(home)
    first = nh.inventory(home, runner=runner).digest
    fx.write_outside(home / "plans" / ".gitignore", "secret.md\n")
    second = nh.inventory(home, runner=runner).digest
    fx.write_outside(home / "plans" / ".gitignore", "other.md\n")
    third = nh.inventory(home, runner=runner).digest
    assert len({first, second, third}) == 3


# --- Reviewer's hold at 83254fbe: boundaries, identity, bound inputs, counting --------------------


def test_inventory_counts_listed_entries_2000_versus_2001(home: Path) -> None:
    nh = door()
    shutil.rmtree(home / "docs")
    fx.many_pages(home / "docs", nh.MAX_INVENTORY_ENTRIES - len(fx.DEFAULT_PAGES) + 1)
    (home / "templates").mkdir()  # an empty folder after the limit is reached adds no entry
    exact = nh.inventory(home, runner=nh.GitRunner(home))
    assert len(exact.tracked) + len(exact.excluded) == nh.MAX_INVENTORY_ENTRIES
    assert (exact.truncated, exact.state) == (False, "not_enrolled")
    fx.write_outside(home / "templates" / "one-more.md", "# the 2,001st entry\n")
    over = nh.inventory(home, runner=nh.GitRunner(home))
    assert over.truncated is True and over.state == "refused"


def test_inventory_discovery_is_bounded_even_for_skipped_entries(home: Path) -> None:
    nh = door()
    for n in range(nh.MAX_INVENTORY_ENTRIES + nh.DISCOVERY_SLACK + 1):
        (home / f".git.lens-tmp-{n:05d}").mkdir()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.truncated is True and result.state != "not_enrolled"


def test_an_empty_tracked_folder_is_complete(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path, pages={})
    for folder in fx.TRACKED_FOLDERS:
        (home / folder).mkdir()
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert (result.tracked, result.excluded, result.truncated, result.state) == ([], [], False, "not_enrolled")


def test_a_failed_top_level_listing_refuses(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    nh = door()
    real = nh._sorted_entries

    def fault(path: Any) -> Any:
        if path == home:
            raise PermissionError("injected listing error")
        return real(path)

    monkeypatch.setattr(nh, "_sorted_entries", fault)
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "could not list" in result.reason
    assert result.tracked == [], "an unlisted folder is never reported as empty and complete"


def test_a_folder_replaced_by_a_link_mid_inventory_is_never_read_through(
    home: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    nh = door()
    elsewhere = tmp_path / "elsewhere"
    fx.write_outside(elsewhere / "outside.md", "# lives outside the project\n")
    real = nh._sorted_entries

    def swap_after_top_level(path: Any) -> Any:
        listed = real(path)
        if path == home:  # the home was listed; now plans/ is replaced by a link before it is opened
            (home / "plans").rename(home / "plans-old")
            os.symlink(elsewhere, home / "plans")
        return listed

    monkeypatch.setattr(nh, "_sorted_entries", swap_after_top_level)
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert "plans/outside.md" not in {path for path, _s, _h in result.tracked}
    assert result.state == "refused"


def test_a_valid_unborn_lens_repository_reads_as_enrolled(home: Path) -> None:
    fx.lens_made_unborn_repository(home)
    before = fx.tree_digest(home)
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert (result.state, result.repository.repository, result.repository.history_branch) == ("enrolled", "lens", "main")
    assert not (home / fx.GIT_DIR / "index").exists() and fx.branch_tip(home) is None, "unborn, no index"
    assert fx.tree_digest(home) == before, "never adopted, repaired or changed"


@pytest.mark.parametrize(
    "broken",
    ["marker_only", "wrong_id", "extra_words", "no_branch", "other_branch", "no_head"],
)
def test_incomplete_lens_identity_is_refused_and_never_repaired(home: Path, broken: str) -> None:
    kwargs: dict[str, Any] = {
        "marker_only": {"format_text": "lens.nerve_history.v1"},
        "wrong_id": {"format_text": "lens.nerve_history.v1 not-a-repository-id\n"},
        "extra_words": {"format_text": f"lens.nerve_history.v1 {fx.LENS_REPOSITORY_ID} more\n"},
        "no_branch": {"branch": None},
        "other_branch": {"branch": "trunk\n"},
        "no_head": {"head": False},
    }[broken]
    fx.lens_made_unborn_repository(home, **kwargs)
    before = fx.tree_digest(home)
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and result.repository.repository == "invalid"
    assert fx.tree_digest(home) == before


@pytest.mark.parametrize("linked", [".git/lens", ".git/info", ".git"])
def test_linked_metadata_folders_are_refused_without_reading_through(home: Path, tmp_path: Path, linked: str) -> None:
    git_dir = fx.lens_made_unborn_repository(home)
    target = tmp_path / "elsewhere-metadata"
    source = home / linked
    shutil.move(str(source), str(target))  # the real folder now lives elsewhere, still complete
    os.symlink(target, source)
    before = fx.tree_digest(tmp_path)
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and result.repository.repository == "invalid", "never read through a link"
    assert fx.tree_digest(tmp_path) == before
    assert git_dir.is_symlink() or git_dir.is_dir()


def test_an_ignore_file_that_cannot_be_read_declines(home: Path) -> None:
    os.mkfifo(home / "plans" / ".gitignore")
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "plans/.gitignore" in result.reason


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_inventory_starts_no_process(tmp_path: Path, scenario: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """No git command (no process at all) runs to answer the read."""
    home, _root, _facts = _scenario(scenario, tmp_path)
    nh = door()
    path_env = fx.path_without_git(tmp_path) if scenario == "no_git" else None

    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("the inventory started a process")

    monkeypatch.setattr(subprocess, "Popen", refuse)
    monkeypatch.setattr(os, "posix_spawn", refuse, raising=False)
    monkeypatch.setattr(os, "fork", refuse, raising=False)
    nh.inventory(home, runner=nh.GitRunner(home, path_env=path_env))
    nh.classify(home, "plans/a.md")


# --- Reviewer's hold at e23002cb: an inspection failure is never an omission ----------------------


def _fail_os(monkeypatch: pytest.MonkeyPatch, function: str, name: str, err: int = errno.EIO) -> None:
    """Make one descriptor-relative os call fail for one name with a non-ENOENT error."""
    real = getattr(os, function)

    def fake(path: Any, *args: Any, **kwargs: Any) -> Any:
        if path == name and kwargs.get("dir_fd") is not None:
            raise OSError(err, os.strerror(err))
        return real(path, *args, **kwargs)

    monkeypatch.setattr(os, function, fake)


@pytest.mark.parametrize(
    "where",
    ["page_stat", "page_open", "ignore_open", "folder_stat", "lens_stat", "format_open", "head_open"],
)
def test_an_inspection_failure_is_a_refusal_not_an_omission(home: Path, monkeypatch: pytest.MonkeyPatch, where: str) -> None:
    if where in {"lens_stat", "format_open", "head_open"}:
        fx.lens_made_unborn_repository(home)
    if where == "ignore_open":
        fx.write_outside(home / "plans" / ".gitignore", "secret.md\n")
    function, name = {
        "page_stat": ("stat", "a.md"),
        "page_open": ("open", "a.md"),
        "ignore_open": ("open", ".gitignore"),
        "folder_stat": ("stat", "plans"),
        "lens_stat": ("stat", "lens"),
        "format_open": ("open", "format"),
        "head_open": ("open", "HEAD"),
    }[where]
    _fail_os(monkeypatch, function, name, errno.EACCES if where.endswith("open") else errno.EIO)
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "could not inspect" in result.reason, (result.state, result.reason)


def test_an_unreadable_ancestor_is_not_proof_of_no_parent_repository(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = home.parent.parent / ".git"
    real = os.lstat

    def fake(path: Any, *args: Any, **kwargs: Any) -> Any:
        if Path(path) == target:
            raise PermissionError(errno.EACCES, "cannot search")
        return real(path, *args, **kwargs)

    monkeypatch.setattr(os, "lstat", fake)
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "could not inspect" in result.reason


def test_classify_raises_on_an_inspection_failure(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _fail_os(monkeypatch, "open", "a.md")
    nh = door()
    with pytest.raises(nh.InspectionFailed):
        nh.classify(home, "plans/a.md")


def test_confirmed_absence_and_ordinary_exclusions_stay_usable(home: Path) -> None:
    fx.write_outside(home / "README.md", "# top level\n")
    fx.write_outside(home / "plans" / "Draft_Plan.md", "# not a page name\n")
    (home / "templates").mkdir()
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert (result.state, result.repository.repository) == ("not_enrolled", "absent")
    assert ("README.md", "outside_tracked_folders") in result.excluded
    assert ("plans/Draft_Plan.md", "name_rule") in result.excluded


# --- Reviewer's hold at 225397b9: contrary or incomplete observations make the inventory decline ---


def test_a_listed_tracked_folder_that_vanishes_is_not_an_exclusion(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    nh = door()
    real = nh._sorted_entries

    def listing(directory: Any) -> Any:
        listed = real(directory)
        if directory == home:  # docs/ was listed; it disappears before its own stat
            shutil.rmtree(home / "docs")
        return listed

    monkeypatch.setattr(nh, "_sorted_entries", listing)
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "could not inspect" in result.reason
    assert ("docs", "outside_tracked_folders") not in result.excluded


def test_a_preexisting_file_named_like_a_tracked_folder_is_an_ordinary_exclusion(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path, pages={"plans/a.md": "# Plan A\n"})
    (home / "docs").write_text("not a folder\n", encoding="utf-8")
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "not_enrolled" and ("docs", "outside_tracked_folders") in result.excluded


def test_a_git_folder_that_vanishes_after_its_check_contradicts_the_listing(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fx.lens_made_unborn_repository(home)
    nh = door()
    real = nh._sorted_entries

    def listing(directory: Any) -> Any:
        if directory == home:
            (home / fx.GIT_DIR).rename(home / "moved-git")
        return real(directory)

    monkeypatch.setattr(nh, "_sorted_entries", listing)
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and "contradicts" in result.reason


def test_an_uninspected_repository_is_never_reported_absent(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _fail_os(monkeypatch, "stat", ".git")
    nh = door()
    result = nh.inventory(home, runner=nh.GitRunner(home))
    assert result.state == "refused" and result.repository.repository == "unknown"
    linked = fx.make_home(home.parent.parent.parent / "linked-target")
    os.symlink(linked, home.parent / "visit")
    visited = nh.inventory(home.parent / "visit", runner=nh.GitRunner(home.parent / "visit"))
    assert visited.state == "refused" and visited.repository.repository == "unknown"
