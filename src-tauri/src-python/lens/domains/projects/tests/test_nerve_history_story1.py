"""C45 Nerve Center document history, Story 1 (docs/contracts/nerve-center.md).

The history is an ordinary repository, a plain .git at the project folder's
root, that people and agents also use (Earl, 2026-11-24: "no, it should be
A").

The fixture self-tests and the C29 guard run now and must pass.

Every rule test is marked expected-fail ONLY because the door module
lens.domains.projects.nerve_history does not exist yet:
xfail(strict=True, raises=ModuleNotFoundError). Any other exception is a
real failure (a broken fixture is never hidden), and a rule test that
starts passing fails the run until its mark is removed.

Every repository and folder is made under tmp_path; nothing touches a real
data home or any repository outside the test.
"""
from __future__ import annotations

import ast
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
NOT_BUILT = pytest.mark.xfail(
    strict=True,
    raises=ModuleNotFoundError,
    reason="C45 Story 1: the door lens.domains.projects.nerve_history is not built yet; this test pins its rule",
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


def save(nh: Any, home: Path, rel: str, text: str, action_id: str, runner: Any, writer: Any = None) -> Any:
    """What the host does: the save door publishes the bytes, then capture follows."""
    (home / rel).write_text(text, encoding="utf-8")
    return nh.capture_save(
        home,
        rel,
        text.encode("utf-8"),
        action_id=action_id,
        saved_at_ms=SAVED_AT,
        writer=writer or nh.Writer("local_user"),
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
    assert fx.author_name(home, commit) == "neon"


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


def test_fixture_runner_wrappers_fail_and_move_the_tip(home: Path) -> None:
    class Dummy:
        available = True

        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            return b"ok"

    failing = fx.failing_at(Dummy(), "commit-tree", lambda: RuntimeError("injected"))
    assert failing.run("log") == b"ok" and failing.available is True
    with pytest.raises(RuntimeError, match="injected"):
        failing.run("commit-tree", "x")
    first = fx.init_repository(home)
    mover = fx.moving_tip_at_update_ref(Dummy(), home, "docs/b.md", "competing\n")
    assert mover.runner.run("update-ref", fx.BRANCH_REF, "x", first) == b"ok"
    assert mover.competing_commit is not None and fx.branch_tip(home) == mover.competing_commit
    mover.runner.run("update-ref", fx.BRANCH_REF, "y", "z")
    assert fx.branch_tip(home) == mover.competing_commit, "moves the tip once"


def test_fixture_outside_write_sets_its_time(home: Path) -> None:
    page = home / "plans" / "a.md"
    fx.write_outside(page, "outside\n", mtime_ns=SAVED_AT * 1_000_000)
    assert os.lstat(page).st_mtime_ns == SAVED_AT * 1_000_000
    assert page.read_text() == "outside\n"


def test_file_version_recovery_modules_do_not_reference_document_history() -> None:
    """I22, the half that holds today: C29's code never reaches document history."""
    for rel in ("domains/sessions/file_versions.py", "domains/sessions/service.py"):
        source = (SRC / rel).read_text(encoding="utf-8")
        assert "nerve_history" not in source, rel


# --- I1 the tracking set -------------------------------------------------------


@NOT_BUILT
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


# --- I2, I3 reads write nothing ------------------------------------------------


@NOT_BUILT
def test_reads_on_unenrolled_home_create_and_change_nothing(home: Path) -> None:
    data_root = home.parent.parent
    before = fx.tree_snapshot(data_root)
    nh = door()
    runner = nh.GitRunner(home)
    assert nh.inventory(home, runner=runner).state == "not_enrolled"
    assert nh.repository_state(home, runner=runner).repository == "absent"
    page = nh.history(home, "plans/a.md", runner=runner)
    assert (page.state, page.entries, page.pending) == ("not_enrolled", [], [])
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", ZERO, runner=runner)
    assert fx.tree_snapshot(data_root) == before
    assert not (home / fx.GIT_DIR).exists()


@NOT_BUILT
def test_reads_never_drain_pending_or_touch_locks(home: Path, tmp_path: Path) -> None:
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
    assert nh.repository_state(home, runner=runner).index_locked is True
    assert fx.tree_snapshot(home) == before
    assert fx.lock_fingerprint(lock) == fingerprint
    assert fx.branch_tip(home) == tip


# --- I4, I5, I6 set-up and enrollment --------------------------------------------


@NOT_BUILT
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
    lens_dir = home / fx.GIT_DIR / "lens"
    assert (lens_dir / "format").read_text().strip() == "lens.nerve_history.v1"
    assert (lens_dir / "branch").read_text().strip() == fx.BRANCH
    exclude = (home / fx.GIT_DIR / "info" / "exclude").read_text()
    assert fx.EXCLUDE_BEGIN in exclude and fx.EXCLUDE_END in exclude
    after = {k: v for k, v in fx.tree_snapshot(home).items() if not k.startswith(fx.GIT_DIR)}
    assert after == pages_before
    assert not list(home.glob(".git.lens-tmp-*"))
    assert nh.set_up_new(home, runner=runner).status == "refused"


@NOT_BUILT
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
    assert (entry.source, entry.writer_kind) == ("baseline", "unknown")


@NOT_BUILT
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


@NOT_BUILT
def test_enrollment_adopts_a_repository_at_the_home_without_rewriting_it(home: Path) -> None:
    first = fx.init_repository(home)
    by_neon = fx.outside_commit(home, "reports/c.md", "# Report C\n\nby neon\n")
    exclude = home / fx.GIT_DIR / "info" / "exclude"
    exclude.write_text(exclude.read_text() + "my-own-pattern\n")
    fx.write_outside(home / "plans" / "a.md", "# Plan A\n\nchanged, not committed\n")
    fx.stage(home, "docs/b.md", "# Doc B\n\nstaged by hand\n")
    staged_entry = fx.index_entry(home, "docs/b.md")
    nh = door()
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled"
    assert fx.is_ancestor(home, first, result.baseline_commit) and fx.is_ancestor(home, by_neon, result.baseline_commit)
    assert fx.changed_paths(home, result.baseline_commit) == ["plans/a.md"]
    assert "docs/b.md" in result.deferred
    assert fx.index_entry(home, "docs/b.md") == staged_entry
    text = exclude.read_text()
    assert "my-own-pattern" in text and fx.EXCLUDE_BEGIN in text
    assert fx.head_ref(home) == fx.BRANCH_REF


@NOT_BUILT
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


# --- I7, I8 staged changes --------------------------------------------------------


@NOT_BUILT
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
    assert listing_after == listing_before, "every other index entry is unchanged"
    assert fx.staged_names(home) == ["docs/b.md"], "still staged, against the new tip"


@NOT_BUILT
def test_staged_change_to_the_same_page_defers_capture_and_touches_nothing(home: Path) -> None:
    """Bob: the staged edit must keep meaning what its author meant, or Lens waits."""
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
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-same-staged", "pending")]
    fx.home_git(home, "commit", "-q", "-m", "my staged intent")  # the person commits what they staged
    mine = fx.branch_tip(home)
    caught_up = nh.capture_pending(home, runner=runner)
    assert [o.state for o in caught_up] == ["recorded"]
    assert fx.parent_of(home, caught_up[0].commit) == mine
    assert fx.blob_at(home, caught_up[0].commit, "plans/a.md") == b"# Plan A\n\nsaved in Lens\n"


# --- I9 a commit made outside Lens ----------------------------------------------------


@NOT_BUILT
@pytest.mark.parametrize("outside_page", ["plans/a.md", "docs/b.md"])
def test_commit_made_outside_lens_between_open_and_save_is_kept_as_parent(home: Path, outside_page: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    opened_at = fx.branch_tip(home)  # the page is opened in Lens here
    outside = fx.outside_commit(home, outside_page, "# outside edit\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved in Lens\n", "act-after-outside", runner)
    assert outcome.state == "recorded"
    assert fx.parent_of(home, outcome.commit) == outside
    assert fx.is_ancestor(home, opened_at, outside) and fx.is_ancestor(home, outside, outcome.commit)
    assert fx.author_name(home, outside) == "neon", "never rewritten"
    entries = {e.commit: e for e in nh.history(home, outside_page, runner=runner).entries}
    assert (entries[outside].writer_kind, entries[outside].writer_label) == ("claimed", "neon (claimed)")


# --- I10, I11, I12 branch, operation and lock states -------------------------------------


@NOT_BUILT
@pytest.mark.parametrize("move", ["switch", "detach"])
def test_capture_waits_while_another_branch_or_a_detached_head_is_checked_out(home: Path, move: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    main_tip = fx.branch_tip(home)
    if move == "switch":
        fx.switch_branch(home, "other")
    else:
        fx.detach_head(home)
    head, head_commit, index = fx.head_ref(home), fx.head_commit(home), fx.index_digest(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved elsewhere\n", f"act-{move}", runner)
    assert outcome.state == "pending"
    assert ("another branch is checked out: other" if move == "switch" else "HEAD is detached") in outcome.reason
    assert fx.branch_tip(home) == main_tip
    assert (fx.head_ref(home), fx.head_commit(home), fx.index_digest(home)) == (head, head_commit, index)
    page = nh.history(home, "plans/a.md", runner=runner)
    assert page.state == "ok" and page.entries, "history still reads the history branch"


@NOT_BUILT
@pytest.mark.parametrize("operation", ["merge", "rebase"])
def test_capture_waits_during_a_merge_or_rebase_and_touches_nothing(home: Path, operation: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    if operation == "merge":
        state_path = fx.start_conflicting_merge(home, "docs/b.md")
    else:
        state_path = fx.simulate_rebase_in_progress(home)
    git_state = fx.tree_snapshot(home / fx.GIT_DIR)
    tip = fx.branch_tip(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nduring an operation\n", f"act-{operation}", runner)
    assert outcome.state == "pending" and f"{operation} is in progress" in outcome.reason
    assert state_path.exists() and fx.branch_tip(home) == tip
    after = fx.tree_snapshot(home / fx.GIT_DIR)
    assert {k: v for k, v in after.items() if not k.startswith("lens")} == {
        k: v for k, v in git_state.items() if not k.startswith("lens")
    }, "only Lens's own queue under .git/lens changed"


@NOT_BUILT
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
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nwhile busy\n"
    lock.unlink()  # its owner finishes
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]


# --- I13 hooks, signing, identity -------------------------------------------------------


@NOT_BUILT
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


# --- I14, I24 save success with commit failure -------------------------------------------


@NOT_BUILT
@pytest.mark.parametrize("step", ["commit-tree", "update-ref"])
def test_commit_failure_keeps_the_saved_page_and_reports_capture_failed(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip, index = fx.branch_tip(home), fx.index_digest(home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved\n", "act-fail-1", failing)
    assert outcome.state == "failed" and "injected failure" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nsaved\n"
    assert (fx.branch_tip(home), fx.index_digest(home)) == (tip, index)
    assert not (home / fx.GIT_DIR / "index.lock").exists(), "Lens removed only its own lock"
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-fail-1", "failed")]


@NOT_BUILT
def test_retry_after_failure_records_the_save_exactly_once(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    start = fx.commit_count(home)
    failing = fx.failing_at(runner, "commit-tree", lambda: nh.GitFailed("injected failure"))
    save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", failing)
    retried = nh.capture_pending(home, runner=runner)
    assert [o.state for o in retried] == ["recorded"]
    assert fx.commit_count(home) == start + 1
    assert "Lens-Action: act-once" in fx.message_of(home, retried[0].commit)
    assert nh.capture_pending(home, runner=runner) == []
    again = save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", runner)
    assert (again.state, again.commit) == ("recorded", retried[0].commit)
    assert fx.commit_count(home) == start + 1


@NOT_BUILT
@pytest.mark.parametrize("step", ["hash-object", "write-tree", "commit-tree", "update-ref"])
def test_capture_never_raises_for_history_failures(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "docs/b.md", "# Doc B\n\nsaved\n", f"act-{step}", failing)
    assert outcome.state in {"failed", "pending"}
    pending_dir = home / fx.GIT_DIR / "lens" / "pending"
    shutil.rmtree(pending_dir)
    pending_dir.write_text("not a folder\n", encoding="utf-8")
    blocked = save(nh, home, "reports/c.md", "# Report C\n\nsaved\n", "act-queue", runner)
    assert blocked.state == "failed" and "could not be queued" in blocked.reason
    assert (home / "reports" / "c.md").read_text() == "# Report C\n\nsaved\n"


# --- I15 missing git ---------------------------------------------------------------------


@NOT_BUILT
def test_missing_git_keeps_the_page_and_the_capture_pending(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.branch_tip(home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert no_git.available is False
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nno git\n", "act-nogit", no_git)
    assert outcome.state == "pending" and "git is not available" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nno git\n"
    queued = home / fx.GIT_DIR / "lens" / "pending"
    assert (queued / "act-nogit.json").exists() and (queued / "act-nogit.bytes").exists()
    assert fx.branch_tip(home) == tip
    recorded = nh.capture_pending(home, runner=runner)
    assert [o.state for o in recorded] == ["recorded"]
    assert fx.blob_at(home, recorded[0].commit, "plans/a.md") == b"# Plan A\n\nno git\n"
    assert fx.home_git(home, "log", "-1", "--format=%at", recorded[0].commit) == str(SAVED_AT // 1000)


@NOT_BUILT
def test_history_read_without_git_claims_nothing(home: Path, tmp_path: Path) -> None:
    nh = door()
    enrolled(nh, home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    save(nh, home, "plans/a.md", "# Plan A\n\nno git\n", "act-nogit-read", no_git)
    page = nh.history(home, "plans/a.md", runner=no_git)
    assert page.state == "unavailable"
    assert page.entries == []
    assert [p.action_id for p in page.pending] == ["act-nogit-read"]
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", ZERO, runner=no_git)


# --- I16 concurrent edits -----------------------------------------------------------------


@NOT_BUILT
def test_concurrent_captures_in_one_project_serialise_and_lose_nothing(home: Path) -> None:
    nh = door()
    enrolled(nh, home)
    start = fx.commit_count(home)
    jobs = [(rel, f"{rel} v{n}\n", f"act-{rel.replace('/', '-')}-{n}") for rel in fx.DEFAULT_PAGES for n in (1, 2)]
    barrier = threading.Barrier(len(jobs))
    outcomes: list[Any] = []
    lock = threading.Lock()

    def run(rel: str, text: str, action_id: str) -> None:
        barrier.wait()
        outcome = nh.capture_save(
            home, rel, text.encode(), action_id=action_id, saved_at_ms=SAVED_AT,
            writer=nh.Writer("local_user"), runner=nh.GitRunner(home),
        )
        with lock:
            outcomes.append(outcome)

    threads = [threading.Thread(target=run, args=job) for job in jobs]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert sorted(o.state for o in outcomes) == ["recorded"] * len(jobs)
    assert fx.commit_count(home) == start + len(jobs)
    for outcome in outcomes:
        assert len(fx.changed_paths(home, outcome.commit)) == 1
    for rel in fx.DEFAULT_PAGES:
        assert {f"{rel} v1\n".encode(), f"{rel} v2\n".encode()} <= set(fx.blobs_for(home, rel))
    assert fx.home_git(home, "rev-list", "--merges", fx.BRANCH_REF) == ""


@NOT_BUILT
def test_moved_tip_is_built_on_not_overwritten(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mover = fx.moving_tip_at_update_ref(runner, home, "docs/b.md", "competing\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nours\n", "act-race", mover.runner)
    assert outcome.state == "recorded"
    assert mover.competing_commit is not None
    assert fx.is_ancestor(home, mover.competing_commit, outcome.commit)
    assert fx.blob_at(home, outcome.commit, "docs/b.md") == b"competing\n"
    assert fx.blob_at(home, outcome.commit, "plans/a.md") == b"# Plan A\n\nours\n"


# --- I17, I18 outside edits ----------------------------------------------------------------


@NOT_BUILT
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


@NOT_BUILT
def test_save_capture_records_published_bytes_not_later_disk_bytes(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    page = home / "plans" / "a.md"
    page.write_text("published\n", encoding="utf-8")
    fx.write_outside(page, "written after the rename\n")
    outcome = nh.capture_save(
        home, "plans/a.md", b"published\n", action_id="act-published", saved_at_ms=SAVED_AT,
        writer=nh.Writer("local_user"), runner=runner,
    )
    assert outcome.state == "recorded"
    assert fx.blob_at(home, outcome.commit, "plans/a.md") == b"published\n"
    t0 = SAVED_AT + 10_000
    nh.observe(home, now_ms=t0, runner=runner)
    observed = nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner)
    assert [o.state for o in observed] == ["recorded"]
    assert fx.blob_at(home, observed[0].commit, "plans/a.md") == b"written after the rename\n"
    assert nh.history(home, "plans/a.md", runner=runner).entries[0].writer_kind == "unknown"


# --- I19, I20 git safety and scoped reads --------------------------------------------------


@NOT_BUILT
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
        runner.argv("update-index", "--add", "--cacheinfo", f"100644,{ZERO},logs/run.log")
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.run("push")
    env = runner.env()
    assert not {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"} & set(env)
    assert env["GIT_CONFIG_GLOBAL"] == "/dev/null"
    assert env["GIT_CONFIG_NOSYSTEM"] == "1"
    assert env["GIT_TERMINAL_PROMPT"] == "0"
    assert env["GIT_OPTIONAL_LOCKS"] == "0"
    assert env["GIT_CEILING_DIRECTORIES"] == str(home.parent)


@NOT_BUILT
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


# --- I21 writer labels ---------------------------------------------------------------------


@NOT_BUILT
def test_writer_labels_are_claims_not_identities(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mine = save(nh, home, "plans/a.md", "mine\n", "act-mine", runner).commit
    by_hand = fx.outside_commit(home, "plans/a.md", "by hand\n")
    claimed = save(nh, home, "plans/a.md", "agent\n", "act-agent", runner, writer=nh.Writer("claimed", claim="neon")).commit
    assert fx.author_name(home, claimed) == "neon (claimed)"
    entries = {e.commit: e for e in nh.history(home, "plans/a.md", runner=runner).entries}
    assert (entries[mine].writer_kind, entries[mine].recorded_by_lens) == ("local_user", True)
    assert (entries[by_hand].writer_kind, entries[by_hand].writer_label, entries[by_hand].recorded_by_lens,
            entries[by_hand].source) == ("claimed", "neon (claimed)", False, "outside_commit")
    assert (entries[claimed].writer_kind, entries[claimed].writer_label) == ("claimed", "neon (claimed)")
    for entry in entries.values():
        for name in ("author", "author_id", "identity", "agent_id", "runtime_link", "recipient"):
            assert not hasattr(entry, name), name
    assert not hasattr(nh, "blame")


# --- I22, I23 boundaries with C29 and the comment store ------------------------------------


@NOT_BUILT
def test_document_history_does_not_reach_file_version_recovery() -> None:
    nh = door()
    source = Path(nh.__file__).read_text(encoding="utf-8")
    for needle in ("file_versions", "apply_file_restore", "prepare_file_restore", "pactree"):
        assert needle not in source, needle


@NOT_BUILT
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
    for needle in ("entry_admit", "recipient_add", "notify("):
        assert needle not in source, needle


# --- I25 a dirty tree is reported, never fixed ----------------------------------------------


@NOT_BUILT
def test_repository_state_reports_a_dirty_tree_without_fixing_it(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    fx.write_outside(home / "docs" / "b.md", "# Doc B\n\nmodified, not staged\n")
    fx.stage(home, "reports/c.md", "# Report C\n\nstaged\n")
    fx.write_outside(home / "plans" / "new-page.md", "# New, untracked\n")
    before = fx.tree_snapshot(home)
    state = nh.repository_state(home, runner=runner)
    assert (state.repository, state.history_branch, state.head_branch, state.detached) == (
        "present", fx.BRANCH, fx.BRANCH, False,
    )
    assert state.operation is None and state.index_locked is False
    assert state.staged_paths == ["reports/c.md"]
    assert "docs/b.md" in state.modified_pages
    assert fx.tree_snapshot(home) == before
