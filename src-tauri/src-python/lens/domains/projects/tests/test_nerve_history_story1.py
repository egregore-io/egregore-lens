"""C45 Nerve Center document history, Story 1 (docs/contracts/nerve-center.md).

The fixture self-tests and the C29 guard run now and must pass.

Every rule test is marked expected-fail ONLY because the door module
lens.domains.projects.nerve_history does not exist yet:
xfail(strict=True, raises=ModuleNotFoundError). Any other exception is a
real failure (a broken fixture is never hidden), and a rule test that
starts passing fails the run until its mark is removed.

Every repository and home is made under tmp_path; nothing touches a real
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
    "add", "commit", "checkout", "reset", "stash", "rm", "mv", "gc", "prune", "repack",
    "config", "remote", "fetch", "pull", "push", "clone", "worktree", "filter-branch",
)
SRC = fx.REPO_ROOT / "src-tauri" / "src-python" / "lens"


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
    assert {case["expect"] for case in cases} <= allowed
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


def test_fixture_unrelated_staged_work_is_staged(tmp_path: Path) -> None:
    staged = fx.unrelated_staged_work(tmp_path)
    assert fx.raw_git(staged.outer, "diff", "--cached", "--name-only") == staged.staged_path
    assert fx.raw_git(staged.home, "rev-parse", "--show-toplevel") == str(staged.outer)
    assert (staged.outer / ".git" / "index").exists()


def test_fixture_missing_git_hides_git(tmp_path: Path) -> None:
    assert shutil.which("git") is not None
    assert shutil.which("git", path=fx.path_without_git(tmp_path)) is None


def test_fixture_busy_lock_is_held(home: Path) -> None:
    fx.raw_git(home, "init", "--bare", "-q", str(home / fx.HISTORY_DIR))
    fx.history_git(home, "symbolic-ref", "HEAD", fx.HISTORY_REF)
    first = fx.plumbing_commit(home, "plans/a.md", "x\n", "first")
    lock = fx.hold_history_lock(home)
    with pytest.raises(subprocess.CalledProcessError):
        fx.history_git(home, "update-ref", fx.HISTORY_REF, first)
    assert lock.exists()


def _bare_history(home: Path) -> str:
    fx.raw_git(home, "init", "--bare", "-q", str(home / fx.HISTORY_DIR))
    fx.history_git(home, "symbolic-ref", "HEAD", fx.HISTORY_REF)
    return fx.plumbing_commit(home, "docs/b.md", "# Doc B\n\nfirst\n", "baseline")


def test_fixture_stray_history_index_is_staged(home: Path) -> None:
    _bare_history(home)
    fx.write_outside(home / "docs" / "b.md", "# Doc B\n\nstaged by hand\n")
    fx.stage_in_history_repository(home, "docs/b.md")
    digest, staged = fx.history_index_state(home)
    assert digest is not None and staged == "docs/b.md"


def test_fixture_runner_wrappers_fail_and_move_the_tip(home: Path) -> None:
    class Dummy:
        available = True

        def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
            return b"ok"

    failing = fx.failing_at(Dummy(), "commit-tree", lambda: RuntimeError("injected"))
    assert failing.run("log") == b"ok" and failing.available is True
    with pytest.raises(RuntimeError, match="injected"):
        failing.run("commit-tree", "x")
    first = _bare_history(home)
    mover = fx.moving_tip_at_update_ref(Dummy(), home, "plans/a.md", "competing\n")
    assert mover.runner.run("update-ref", fx.HISTORY_REF, "x", first) == b"ok"
    assert mover.competing_commit is not None and fx.history_ref(home) == mover.competing_commit
    mover.runner.run("update-ref", fx.HISTORY_REF, "y", "z")
    assert fx.history_ref(home) == mover.competing_commit, "moves the tip once"


def test_fixture_outside_write_sets_its_time(home: Path) -> None:
    page = home / "plans" / "a.md"
    fx.write_outside(page, "outside\n", mtime_ns=SAVED_AT * 1_000_000)
    assert os.lstat(page).st_mtime_ns == SAVED_AT * 1_000_000
    assert page.read_text() == "outside\n"


def test_file_version_recovery_modules_do_not_reference_document_history() -> None:
    """I18, the half that holds today: C29's code never reaches document history."""
    for rel in ("domains/sessions/file_versions.py", "domains/sessions/service.py"):
        source = (SRC / rel).read_text(encoding="utf-8")
        assert "nerve_history" not in source, rel
        assert ".lens-history" not in source, rel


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
    page = nh.history(home, "plans/a.md", runner=runner)
    assert (page.state, page.entries, page.pending) == ("not_enrolled", [], [])
    with pytest.raises(nh.HistoryRefused):
        nh.diff(home, "plans/a.md", "0" * 40, runner=runner)
    assert fx.tree_snapshot(data_root) == before
    assert not (home / fx.HISTORY_DIR).exists()


@NOT_BUILT
def test_reads_never_drain_pending_or_touch_locks(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.history_ref(home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert save(nh, home, "plans/a.md", "queued\n", "act-read-1", no_git).state == "pending"
    lock = fx.hold_history_lock(home)
    fingerprint = fx.lock_fingerprint(lock)
    before = fx.tree_snapshot(home)
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [entry.action_id for entry in page.pending] == ["act-read-1"]
    nh.history(home, "plans/a.md", runner=runner, limit=1)
    nh.diff(home, "plans/a.md", tip, runner=runner)
    nh.inventory(home, runner=runner)
    assert fx.tree_snapshot(home) == before
    assert fx.lock_fingerprint(lock) == fingerprint
    assert fx.history_ref(home) == tip


# --- I4, I5, I6 set-up and enrollment --------------------------------------------


@NOT_BUILT
def test_new_project_setup_creates_empty_history_without_a_commit(home: Path) -> None:
    pages_before = fx.tree_snapshot(home)
    nh = door()
    runner = nh.GitRunner(home)
    assert nh.set_up_new(home, runner=runner).status == "set_up"
    assert fx.history_git(home, "rev-parse", "--is-bare-repository") == "true"
    assert fx.history_git(home, "symbolic-ref", "HEAD") == fx.HISTORY_REF
    assert fx.history_ref(home) is None, "no first commit at set-up"
    assert (home / fx.HISTORY_DIR / "lens" / "format").read_text().strip() == "lens.nerve_history.v1"
    after = {k: v for k, v in fx.tree_snapshot(home).items() if not k.startswith(fx.HISTORY_DIR)}
    assert after == pages_before
    assert not list(home.glob(".lens-history.tmp-*"))
    assert nh.set_up_new(home, runner=runner).status == "refused"


@NOT_BUILT
def test_enrollment_requires_the_current_inventory_and_records_a_labelled_baseline(home: Path) -> None:
    fx.write_outside(home / "logs" / "run.log", "machine output\n")
    fx.write_outside(home / "inbox" / "drop.md", "# agent drop\n")
    nh = door()
    runner = nh.GitRunner(home)
    stale = nh.inventory(home, runner=runner)
    fx.write_outside(home / "plans" / "a.md", "# Plan A\n\nchanged after the inventory\n")
    refused = nh.enroll(home, digest=stale.digest, confirmed=True, runner=runner)
    assert refused.status == "refused" and "changed since the inventory" in refused.reason
    assert not (home / fx.HISTORY_DIR).exists()
    fresh = nh.inventory(home, runner=runner)
    assert nh.enroll(home, digest=fresh.digest, confirmed=False, runner=runner).status == "refused"
    assert not (home / fx.HISTORY_DIR).exists()
    result = nh.enroll(home, digest=fresh.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled"
    assert fx.history_tree_paths(home, result.baseline_commit) == sorted(fx.DEFAULT_PAGES)
    message = fx.history_message(home, result.baseline_commit)
    assert "Lens-Source: baseline" in message and "Lens-Writer: unknown" in message
    entry = nh.history(home, "plans/a.md", runner=runner).entries[0]
    assert (entry.source, entry.writer_kind) == ("baseline", "unknown")


@NOT_BUILT
def test_enrollment_refuses_inside_another_repository_and_leaves_it_untouched(tmp_path: Path) -> None:
    staged = fx.unrelated_staged_work(tmp_path)
    before = fx.repo_state(staged.outer)
    nh = door()
    runner = nh.GitRunner(staged.home)
    inventory = nh.inventory(staged.home, runner=runner)
    assert inventory.enclosing_repository == str(staged.outer)
    result = nh.enroll(staged.home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "refused"
    assert "inside another git repository" in result.reason and str(staged.outer) in result.reason
    assert fx.repo_state(staged.outer) == before
    assert not (staged.home / fx.HISTORY_DIR).exists()


# --- I7 unrelated staged work ----------------------------------------------------


@NOT_BUILT
def test_capture_ignores_and_preserves_staged_work_in_the_history_repository(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    baseline = fx.history_ref(home)
    fx.write_outside(home / "docs" / "b.md", "# Doc B\n\nstaged by hand\n")
    fx.stage_in_history_repository(home, "docs/b.md")
    index_before = fx.history_index_state(home)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved\n", "act-staged-1", runner)
    assert outcome.state == "recorded"
    assert fx.history_changed_paths(home, outcome.commit) == ["plans/a.md"]
    assert fx.history_blob(home, outcome.commit, "docs/b.md") == fx.history_blob(home, baseline, "docs/b.md")
    assert fx.history_index_state(home) == index_before


# --- I8, I9, I20 save success with commit failure ---------------------------------


@NOT_BUILT
@pytest.mark.parametrize("step", ["commit-tree", "update-ref"])
def test_commit_failure_keeps_the_saved_page_and_reports_capture_failed(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.history_ref(home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nsaved\n", "act-fail-1", failing)
    assert outcome.state == "failed" and "injected failure" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nsaved\n"
    assert fx.history_ref(home) == tip
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [(p.action_id, p.state) for p in page.pending] == [("act-fail-1", "failed")]
    assert all(entry.commit != outcome.commit for entry in page.entries)


@NOT_BUILT
def test_retry_after_failure_records_the_save_exactly_once(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    start = fx.history_commit_count(home)
    failing = fx.failing_at(runner, "commit-tree", lambda: nh.GitFailed("injected failure"))
    save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", failing)
    retried = nh.capture_pending(home, runner=runner)
    assert [o.state for o in retried] == ["recorded"]
    assert fx.history_commit_count(home) == start + 1
    assert "Lens-Action: act-once" in fx.history_message(home, retried[0].commit)
    assert nh.capture_pending(home, runner=runner) == []
    again = save(nh, home, "plans/a.md", "# Plan A\n\nsaved once\n", "act-once", runner)
    assert (again.state, again.commit) == ("recorded", retried[0].commit)
    assert fx.history_commit_count(home) == start + 1


@NOT_BUILT
@pytest.mark.parametrize("step", ["hash-object", "write-tree", "commit-tree", "update-ref"])
def test_capture_never_raises_for_history_failures(home: Path, step: str) -> None:
    nh = door()
    runner = enrolled(nh, home)
    failing = fx.failing_at(runner, step, lambda: nh.GitFailed("injected failure"))
    outcome = save(nh, home, "docs/b.md", "# Doc B\n\nsaved\n", f"act-{step}", failing)
    assert outcome.state in {"failed", "pending"}
    pending_dir = home / fx.HISTORY_DIR / "lens" / "pending"
    shutil.rmtree(pending_dir)
    pending_dir.write_text("not a folder\n", encoding="utf-8")
    blocked = save(nh, home, "reports/c.md", "# Report C\n\nsaved\n", "act-queue", runner)
    assert blocked.state == "failed" and "could not be queued" in blocked.reason
    assert (home / "reports" / "c.md").read_text() == "# Report C\n\nsaved\n"


# --- I10 missing git -------------------------------------------------------------


@NOT_BUILT
def test_missing_git_keeps_the_page_and_the_capture_pending(home: Path, tmp_path: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.history_ref(home)
    no_git = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    assert no_git.available is False
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nno git\n", "act-nogit", no_git)
    assert outcome.state == "pending" and "git is not available" in outcome.reason
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nno git\n"
    queued = home / fx.HISTORY_DIR / "lens" / "pending"
    assert (queued / "act-nogit.json").exists() and (queued / "act-nogit.bytes").exists()
    assert fx.history_ref(home) == tip
    recorded = nh.capture_pending(home, runner=runner)
    assert [o.state for o in recorded] == ["recorded"]
    assert fx.history_blob(home, recorded[0].commit, "plans/a.md") == b"# Plan A\n\nno git\n"
    assert fx.history_git(home, "log", "-1", "--format=%at", recorded[0].commit) == str(SAVED_AT // 1000)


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
        nh.diff(home, "plans/a.md", "0" * 40, runner=no_git)


# --- I11 busy git (lock held) -----------------------------------------------------


@NOT_BUILT
def test_held_history_lock_leaves_capture_pending_and_the_lock_untouched(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    tip = fx.history_ref(home)
    lock = fx.hold_history_lock(home)
    fingerprint = fx.lock_fingerprint(lock)
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nwhile busy\n", "act-busy", runner)
    assert outcome.state == "pending" and "busy" in outcome.reason
    assert fx.lock_fingerprint(lock) == fingerprint
    assert fx.history_ref(home) == tip
    assert (home / "plans" / "a.md").read_text() == "# Plan A\n\nwhile busy\n"
    lock.unlink()  # its owner finishes
    assert [o.state for o in nh.capture_pending(home, runner=runner)] == ["recorded"]


# --- I12 concurrent edits -----------------------------------------------------------


@NOT_BUILT
def test_concurrent_captures_in_one_project_serialise_and_lose_nothing(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    start = fx.history_commit_count(home)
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
    assert fx.history_commit_count(home) == start + len(jobs)
    for outcome in outcomes:
        assert len(fx.history_changed_paths(home, outcome.commit)) == 1
    for rel in fx.DEFAULT_PAGES:
        assert {f"{rel} v1\n".encode(), f"{rel} v2\n".encode()} <= set(fx.history_blobs_for(home, rel))
    merges = fx.history_git(home, "rev-list", "--merges", fx.HISTORY_REF)
    assert merges == ""


@NOT_BUILT
def test_moved_tip_is_rebuilt_on_not_overwritten(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mover = fx.moving_tip_at_update_ref(runner, home, "docs/b.md", "competing\n")
    outcome = save(nh, home, "plans/a.md", "# Plan A\n\nours\n", "act-race", mover.runner)
    assert outcome.state == "recorded"
    assert mover.competing_commit is not None
    fx.history_git(home, "merge-base", "--is-ancestor", mover.competing_commit, outcome.commit)
    assert fx.history_blob(home, outcome.commit, "docs/b.md") == b"competing\n"
    assert fx.history_blob(home, outcome.commit, "plans/a.md") == b"# Plan A\n\nours\n"


# --- I13, I14 outside edits ----------------------------------------------------------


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
    blobs = fx.history_blobs_for(home, "plans/a.md")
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
    assert fx.history_blob(home, outcome.commit, "plans/a.md") == b"published\n"
    t0 = SAVED_AT + 10_000
    nh.observe(home, now_ms=t0, runner=runner)
    observed = nh.observe(home, now_ms=t0 + nh.SETTLE_MS + 100, runner=runner)
    assert [o.state for o in observed] == ["recorded"]
    assert fx.history_blob(home, observed[0].commit, "plans/a.md") == b"written after the rename\n"
    assert nh.history(home, "plans/a.md", runner=runner).entries[0].writer_kind == "unknown"


# --- I15, I16 git safety and scoped reads --------------------------------------------


@NOT_BUILT
def test_git_runner_refuses_unlisted_commands_and_scrubs_the_environment(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_GLOBAL", "GIT_OBJECT_DIRECTORY"):
        monkeypatch.setenv(name, "/tmp/elsewhere")
    nh = door()
    runner = nh.GitRunner(home)
    argv = runner.argv("log", "--max-count=1", "--", "plans/a.md")
    assert argv[0] == os.path.abspath(shutil.which("git") or "")
    assert f"--git-dir={home / fx.HISTORY_DIR}" in argv
    for option in ("core.hooksPath=/dev/null", "commit.gpgSign=false", "protocol.allow=never", "core.fsmonitor=false", "gc.auto=0"):
        assert option in argv
    assert "--no-pager" in argv
    for sub in FORBIDDEN:
        with pytest.raises(nh.ForbiddenGitCommand):
            runner.argv(sub)
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("log", f"--work-tree={home}")
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("update-ref", "-d", fx.HISTORY_REF)
    with pytest.raises(nh.ForbiddenGitCommand):
        runner.argv("update-ref", "refs/heads/other", "0" * 40, "0" * 40)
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
def test_history_reads_are_path_and_revision_scoped_and_bounded(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    baseline = fx.history_ref(home)
    a1 = save(nh, home, "plans/a.md", "a one\n", "act-a1", runner).commit
    b1 = save(nh, home, "docs/b.md", "b one\n", "act-b1", runner).commit
    a2 = save(nh, home, "plans/a.md", "a two\n", "act-a2", runner).commit
    page = nh.history(home, "plans/a.md", runner=runner)
    assert [e.commit for e in page.entries] == [a2, a1, baseline]
    assert b1 not in {e.commit for e in nh.history(home, "plans/a.md", runner=runner).entries}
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


# --- I17 writer labels -----------------------------------------------------------------


@NOT_BUILT
def test_writer_labels_are_recorded_claims_not_identities(home: Path) -> None:
    nh = door()
    runner = enrolled(nh, home)
    mine = save(nh, home, "plans/a.md", "mine\n", "act-mine", runner).commit
    foreign = fx.plumbing_commit(
        home, "plans/a.md", "foreign\n", "edited by hand", author=("neon", "neon@agents.example")
    )
    entries = {e.commit: e for e in nh.history(home, "plans/a.md", runner=runner).entries}
    assert (entries[mine].writer_kind, entries[mine].recorded_by_lens) == ("local_user", True)
    assert (entries[foreign].writer_kind, entries[foreign].recorded_by_lens, entries[foreign].source) == (
        "unknown", False, "unknown",
    )
    assert "neon" not in entries[foreign].writer_label
    for entry in entries.values():
        for name in ("author", "author_id", "identity", "agent_id", "runtime_link", "recipient"):
            assert not hasattr(entry, name), name
    assert not hasattr(nh, "blame")


# --- I18, I19 boundaries with C29 and the comment store -----------------------------------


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
