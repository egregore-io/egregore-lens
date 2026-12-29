"""C45 second implementation pin: set_up_new and enroll (docs/contracts/nerve-center.md, section 4).

Reviewer passed the inventory pin at 07df00f9 and set this gate for set-up and
enrollment together, domain only:

1. Independent git reads compare the published tree and the stage-0 index
   (paths, modes, blob bytes) with the pages a person approved, among them
   an executable page, a page git ignores (left out and named as deferred)
   and excluded files that stay out and unchanged. The baseline says
   source baseline, writer unknown. Working files and the caller's own git
   setup stay untouched; info/exclude holds exactly Lens's block.
2. An approval is for this folder and this inventory: another folder with
   identical contents, a replaced folder at the same path, no confirmation,
   a changed page, ignore file or eligibility, or an edit while Lens builds
   its private copy all refuse. Only approved bytes are ever baselined. A
   refused, unknown or truncated inspection never authorises a write. A
   runner for another folder is rejected.
3. A real second process holding the home lock is refused promptly. A late
   .git (an empty folder too), no no-replace rename, a leftover, an
   enclosing or existing repository, links, no git and an inspection
   failure publish nothing and change nothing of anyone's. A failure
   cleans only its own stage. A process killed before publication leaves
   only its own leftover, which reads report and leave; killed right after
   it, the whole repository is there and the baseline is not repeated. (A
   process kill says nothing about power loss.)
4. Every git call goes through section 9's restricted runner: disallowed
   calls are refused before a process starts, the environment is built
   from scratch, and no hook, signer, filter or caller setting applies.

These are ordinary tests: they belong to this pin. Every repository and
folder is made under tmp_path.
"""
from __future__ import annotations

import ctypes
import errno
import inspect
import json
import os
import shutil
import signal
import subprocess
import time
import zlib
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from lens.domains.projects import nerve_history as nh
from lens.domains.projects.tests import nerve_history_fixtures as fx

ACTIONS = ["set_up", "enroll"]
ZERO = "0" * 40
LOCKED = "another Lens process is setting up this project"
APPEARED = "something appeared at .git during set-up; nothing was published"
NO_REPLACE = "this system cannot publish the repository without risking replacing something"
CHANGED = "the folder changed since the inventory; review it again"


def act(action: str, home: Path, runner: Any, digest: str | None = None) -> Any:
    if action == "set_up":
        return nh.set_up_new(home, runner=runner)
    if digest is None:
        digest = nh.inventory(home, runner=runner).digest
    return nh.enroll(home, digest=digest, confirmed=True, runner=runner)


def without_own_stage(snap: dict[str, Any], own: set[str] | None = None) -> dict[str, Any]:
    """The snapshot without Lens's own temporary folder (any temporary folder when `own` is not known)."""
    def is_own(key: str) -> bool:
        parts = key.split("/")
        return any(part in own for part in parts) if own is not None else any(
            part.startswith(".git.lens-tmp-") for part in parts
        )

    return {key: value for key, value in snap.items() if not is_own(key)}


def outside_git(snap: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in snap.items() if key != ".git" and not key.startswith(".git/")}


@pytest.fixture()
def home(tmp_path: Path) -> Path:
    return fx.make_home(tmp_path)


# --- the new fixtures prove themselves ---------------------------------------------------------


def test_fixture_paused_setup_child_pauses_and_dies_on_kill(home: Path, tmp_path: Path) -> None:
    child = fx.start_paused_setup(home, tmp_path / "child", action="dummy")
    child.wait_paused()
    assert child.process.poll() is None, "alive and paused"
    assert fx.kill_process(child) == -signal.SIGKILL


@pytest.mark.parametrize("kind", fx.LATE_GIT_KINDS)
def test_fixture_late_git_kinds_are_what_they_say(home: Path, kind: str) -> None:
    fx.late_git(home, kind)
    target = home / fx.GIT_DIR
    assert os.path.lexists(target)
    assert {
        "empty_folder": lambda: target.is_dir() and not any(target.iterdir()),
        "file": lambda: target.is_file() and not target.is_symlink(),
        "repository": lambda: (target / "HEAD").is_file() and not (target / "lens").exists(),
        "link": lambda: target.is_symlink(),
    }[kind]()


def test_fixture_poisoned_caller_would_leak_into_an_unguarded_git(tmp_path: Path) -> None:
    caller = fx.poisoned_caller(tmp_path)
    location = {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"}
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update({k: v for k, v in caller.env.items() if k not in location})
    scratch = tmp_path / "unguarded"
    git = fx.git_executable()

    def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
        return subprocess.run([git, *args], cwd=str(tmp_path), env=env, capture_output=True, check=check, timeout=20)

    run("init", "-q", str(scratch))
    assert (scratch / ".git" / "hooks" / "pre-commit").is_file(), "the caller's template applies"
    assert (scratch / ".git" / "HEAD").read_text() == "ref: refs/heads/trunk\n", "the caller's default branch applies"
    assert run("-C", str(scratch), "config", "user.name").stdout == b"Caller Person\n"
    (scratch / "x.md").write_text("x\n", encoding="utf-8")
    assert run("-C", str(scratch), "check-ignore", "x.md").stdout == b"x.md\n", "the caller's ignore lists apply"
    run("-C", str(scratch), "commit", "-q", "--allow-empty", "-m", "x", check=False)
    assert (caller.markers / "ran").exists(), "the caller's hooks run in an unguarded git"


def test_fixture_independent_reads_see_tree_index_and_modes(home: Path) -> None:
    fx.init_repository(home)
    commit = fx.commit_executable_page(home, "plans/a.md")
    tree = fx.tree_entries(home, commit)
    assert tree["plans/a.md"][0] == "100755" and tree["docs/b.md"][0] == "100644"
    assert fx.base_stage_index(home) == {path: (mode, oid) for path, (mode, _kind, oid) in tree.items()}
    assert fx.blob_bytes(home, tree["docs/b.md"][2]) == (home / "docs" / "b.md").read_bytes()
    assert fx.approved_pages(home, ["plans/a.md"])["plans/a.md"][0] == "100755"


# --- gate 1: what enrollment and set-up publish, read back by an independent git ---------------


SENTINELS = {
    "logs/run.log": "machine output\n",
    "inbox/drop.md": "# agent drop\n",
    ".links.json": "{}\n",
    "plans/index.md": "# Plans Index\n",
    "plans/.index.json": "{}\n",
    "docs/nested/deep.md": "# nested\n",
    "docs/Upper.md": "# fails the name rule\n",
    "reports/data.csv": "a,b\n",
    "templates/.draft.md": "# hidden\n",
}


def test_enrollment_publishes_exactly_the_approved_pages_at_once(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path)
    fx.write_outside(home / "docs" / "run-book.md", "# Run book\n\n./deploy\n")
    fx.make_executable(home, "docs/run-book.md")
    fx.ignore_page_by_git(home)
    for rel, text in SENTINELS.items():
        fx.write_outside(home / rel, text)
    before = fx.tree_snapshot(home)
    eligible = set(fx.DEFAULT_PAGES) | {"docs/run-book.md"}
    approved = fx.approved_pages(home, eligible)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert {path for path, _size, _sha in inventory.tracked} == eligible | {"plans/secret.md"}

    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)

    assert (result.status, result.reason, result.deferred) == ("enrolled", None, ["plans/secret.md"])
    commit = result.baseline_commit
    assert fx.head_ref(home) == fx.BRANCH_REF and fx.branch_tip(home) == commit
    assert fx.commit_count(home) == 1 and fx.parent_of(home, commit) is None, "one root commit"
    tree = fx.tree_entries(home, commit)
    assert {path: (mode, kind) for path, (mode, kind, _oid) in tree.items()} == {
        path: (mode, "blob") for path, (mode, _data) in approved.items()
    }, "exactly the approved pages, the executable one as 100755"
    assert {path: fx.blob_bytes(home, oid) for path, (_m, _k, oid) in tree.items()} == {
        path: data for path, (_mode, data) in approved.items()
    }, "exactly the approved bytes"
    assert fx.base_stage_index(home) == {path: (mode, oid) for path, (mode, _kind, oid) in tree.items()}, "index = tree"
    assert (home / fx.GIT_DIR / "info" / "exclude").read_text(encoding="utf-8") == fx.EXPECTED_EXCLUDE_BLOCK
    raw = fx.commit_object(home, commit)
    assert "\nauthor Unknown writer <unknown@lens.invalid> " in raw and "\ncommitter Lens <lens@lens.invalid> " in raw
    assert "gpgsig" not in raw
    message = fx.message_of(home, commit)
    assert message.splitlines()[0] == "Baseline at enrollment"
    assert "Lens-Source: baseline" in message and "Lens-Writer: unknown" in message
    config = (home / fx.GIT_DIR / "config").read_text(encoding="utf-8")
    assert "worktree" not in config and "bare = false" in config, "a plain repository that survives a move"
    fx.home_git(home, "fsck", "--strict", "--no-dangling", "--no-progress")
    assert fx.git_bytes(home, "diff-files", "--name-only") == b"", "the index carries stat data: plumbing sees no change"
    # The ratified block re-includes every *.md of a tracked folder, so a page
    # that fails Lens's name rule shows as untracked; nothing else does.
    assert fx.status_porcelain(home).splitlines() == ["?? docs/Upper.md"]
    assert outside_git(fx.tree_snapshot(home)) == before, "every working file byte, mode and time untouched"
    assert fx.temporary_siblings(home) == []


def test_setup_publishes_an_unborn_main_with_no_index_and_no_commit(home: Path) -> None:
    before = fx.tree_snapshot(home)
    result = nh.set_up_new(home, runner=nh.GitRunner(home))
    assert (result.status, result.reason) == ("set_up", None)
    git = home / fx.GIT_DIR
    assert fx.head_ref(home) == fx.BRANCH_REF and fx.branch_tip(home) is None
    assert not (git / "index").exists() and fx.base_stage_index(home) == {}
    assert fx.git_bytes(home, "rev-list", "--all") == b"" and b"count: 0\n" in fx.git_bytes(home, "count-objects", "-v")
    assert (git / "info" / "exclude").read_text(encoding="utf-8") == fx.EXPECTED_EXCLUDE_BLOCK
    fmt = (git / "lens" / "format").read_text(encoding="utf-8")
    assert fmt.startswith("lens.nerve_history.v1 ") and len(fmt.split()[1]) == 32 and fmt.endswith("\n")
    assert (git / "lens" / "branch").read_text(encoding="utf-8") == "main\n"
    config = (git / "config").read_text(encoding="utf-8")
    assert "worktree" not in config and "bare = false" in config
    assert not (git / "hooks").exists() or not any((git / "hooks").iterdir()), "no hooks, not even samples"
    assert outside_git(fx.tree_snapshot(home)) == before
    assert fx.temporary_siblings(home) == []
    assert nh.inventory(home, runner=nh.GitRunner(home)).state == "enrolled"


@pytest.mark.parametrize("first", ACTIONS)
def test_neither_door_adopts_a_repository_made_by_the_other(home: Path, first: str) -> None:
    runner = nh.GitRunner(home)
    assert act(first, home, runner).status in {"set_up", "enrolled"}
    made = fx.tree_snapshot(home)
    for second in ACTIONS:
        got = act(second, home, runner)
        assert got.status == "refused" and "already enrolled" in got.reason, (second, got.reason)
    assert fx.tree_snapshot(home) == made


# --- gate 2: the approval is for this folder and this inventory --------------------------------


def test_an_approval_for_one_folder_does_not_enroll_an_identical_copy(tmp_path: Path) -> None:
    a = fx.make_home(tmp_path / "a")
    b = fx.make_home(tmp_path / "b")
    inv_a = nh.inventory(a, runner=nh.GitRunner(a))
    inv_b = nh.inventory(b, runner=nh.GitRunner(b))
    assert (inv_a.tracked, inv_a.excluded) == (inv_b.tracked, inv_b.excluded), "identical contents"
    assert inv_a.digest != inv_b.digest, "the digest names the folder it reviewed"
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(b, digest=inv_a.digest, confirmed=True, runner=nh.GitRunner(b))
    assert got.status == "refused" and CHANGED in got.reason
    assert fx.tree_snapshot(tmp_path) == before


@pytest.mark.parametrize("how", ["moved_aside", "deleted", "deleted_and_rebuilt"])
def test_an_approval_does_not_survive_a_replaced_home_at_the_same_path(tmp_path: Path, how: str) -> None:
    home = fx.make_home(tmp_path)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    old_inode = os.stat(home).st_ino
    if how == "deleted_and_rebuilt":
        # Deleted, then made again with the same pages; ext4 hands the new folder the same inode.
        shutil.rmtree(home)
        fx.make_home(tmp_path)
        if os.stat(home).st_ino == old_inode and not fx.reports_birth_time(home):
            pytest.skip("this file system reused the inode and keeps no birth time: the folders are indistinguishable")
    else:
        copy = tmp_path / "copy"
        shutil.copytree(home, copy, copy_function=shutil.copy2)
        if how == "moved_aside":
            os.rename(home, tmp_path / "original")
        else:
            shutil.rmtree(home)
        os.rename(copy, home)
    assert nh.inventory(home, runner=nh.GitRunner(home)).tracked == approval.tracked, "same pages, same bytes"
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=nh.GitRunner(home))
    assert got.status == "refused" and CHANGED in got.reason
    assert fx.tree_snapshot(tmp_path) == before


def test_an_approval_does_not_survive_a_deleted_home_within_the_same_birth_time_tick(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pre-6.13 Linux ext4 kernels report coarse (~4 ms) statx birth times; inode generation still separates folders."""
    home = fx.make_home(tmp_path)
    home_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if nh._inode_generation(home_fd) is None:
            pytest.skip("this file system does not expose FS_IOC_GETVERSION")
    finally:
        os.close(home_fd)
    monkeypatch.setattr(nh, "_born_ns", lambda _fd: 1_700_000_000_000_000_000)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    shutil.rmtree(home)
    fx.make_home(tmp_path)
    assert nh.inventory(home, runner=nh.GitRunner(home)).tracked == approval.tracked, "same pages, same bytes"
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=nh.GitRunner(home))
    assert got.status == "refused" and CHANGED in got.reason
    assert fx.tree_snapshot(tmp_path) == before


def test_inode_generation_treats_unsupported_as_none_and_raises_io_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = fx.make_home(tmp_path)
    if nh.fcntl is None:
        pytest.skip("fcntl is unavailable on this platform")
    monkeypatch.setattr(nh.sys, "platform", "linux")

    def raise_err(code: int):
        def _ioctl(*_args: Any) -> int:
            raise OSError(code, os.strerror(code))
        return _ioctl

    home_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for code in (errno.ENOTTY, errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP):
            monkeypatch.setattr(nh.fcntl, "ioctl", raise_err(code))
            assert nh._inode_generation(home_fd) is None
        monkeypatch.setattr(nh.fcntl, "ioctl", raise_err(errno.EIO))
        with pytest.raises(OSError) as exc:
            nh._inode_generation(home_fd)
        assert exc.value.errno == errno.EIO
    finally:
        os.close(home_fd)


@pytest.mark.parametrize("confirmed", [False, None, 1, "yes"])
def test_enrollment_without_a_confirmation_writes_nothing(home: Path, tmp_path: Path, confirmed: Any) -> None:
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(home, digest=approval.digest, confirmed=confirmed, runner=runner)
    assert got.status == "refused" and "confirm" in got.reason
    assert fx.tree_snapshot(tmp_path) == before


def _change(home: Path, change: str, tmp_path: Path) -> None:
    """Something a person or program does to the folder; never through Lens."""
    if change == "page_edit":
        fx.write_outside(home / "reports" / "c.md", "# edited after the review\n")
    elif change == "mode_change":
        fx.make_executable(home, "plans/a.md")
    elif change == "ignore_added":
        fx.write_outside(home / "docs" / ".gitignore", "b.md\n")
    elif change == "ignore_edited":
        fx.write_outside(home / "plans" / ".gitignore", "secret.md\nother.md\n")
    elif change == "page_added":
        fx.write_outside(home / "docs" / "new-page.md", "# new\n")
    elif change == "page_removed":
        os.remove(home / "docs" / "b.md")
    elif change == "hard_linked":
        os.link(home / "docs" / "b.md", tmp_path / "outside-hard-link")
    elif change == "page_replaced_by_link":
        target = tmp_path / "outside-a.md"
        target.write_bytes((home / "plans" / "a.md").read_bytes())
        os.remove(home / "plans" / "a.md")
        os.symlink(target, home / "plans" / "a.md")
    elif change == "leftover_appeared":
        (home / ".git.lens-tmp-0000aa").mkdir()
    elif change == "enclosing_appeared":
        (home.parent / fx.GIT_DIR).mkdir()
    elif change == "folder_linked":
        os.rename(home / "docs", tmp_path / "docs-real")
        os.symlink(tmp_path / "docs-real", home / "docs")
    else:  # pragma: no cover
        raise ValueError(change)


CHANGES = ["page_edit", "mode_change", "ignore_added", "ignore_edited", "page_added", "page_removed",
           "hard_linked", "page_replaced_by_link"]


@pytest.mark.parametrize("change", CHANGES)
def test_a_changed_page_ignore_file_or_eligibility_voids_the_approval(tmp_path: Path, change: str) -> None:
    home = fx.make_home(tmp_path)
    fx.ignore_page_by_git(home)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    _change(home, change, tmp_path)
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=runner)
    assert got.status == "refused" and CHANGED in got.reason, got.reason
    assert fx.tree_snapshot(tmp_path) == before


DURING = [
    ("before", "hash-object", "page_edit"),
    ("after", "init", "page_edit"),
    ("after", "hash-object", "page_edit"),
    ("after", "update-ref", "page_edit"),
    ("after", "commit-tree", "mode_change"),
    ("after", "check-ignore", "ignore_added"),
    ("after", "update-ref", "page_added"),
    ("after", "update-ref", "page_replaced_by_link"),
    ("after", "update-ref", "leftover_appeared"),
    ("after", "update-ref", "enclosing_appeared"),
    ("after", "update-ref", "folder_linked"),
]


@pytest.mark.parametrize("when,step,change", DURING)
def test_an_edit_during_private_preparation_publishes_nothing(tmp_path: Path, when: str, step: str, change: str) -> None:
    home = fx.make_home(tmp_path)
    fx.ignore_page_by_git(home)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    seen: dict[str, Any] = {}

    def edit(sub: str, _args: tuple[str, ...]) -> None:
        if sub == step and not seen:
            seen["own"] = set(fx.temporary_siblings(home))
            _change(home, change, tmp_path)
            seen["snapshot"] = fx.tree_snapshot(tmp_path)

    hooks = {"before": edit} if when == "before" else {"after": edit}
    runner = fx.InterceptingRunner(nh.GitRunner(home), **hooks)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=runner)
    assert seen, f"the {step} step ran"
    assert got.status == "refused" and got.baseline_commit is None, got.reason
    assert CHANGED in got.reason or "is a link" in got.reason or "inside another git repository" in got.reason
    assert not os.path.lexists(home / fx.GIT_DIR)
    assert len(seen["own"]) == 1
    assert fx.tree_snapshot(tmp_path) == without_own_stage(seen["snapshot"], seen["own"]), "only Lens's own stage went"


def _uninspectable(case: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = fx.make_home(tmp_path)
    if case == "unknown":
        monkeypatch.setattr(nh, "_repository_kind", lambda _home_dir: ("unknown", None))
    elif case == "contradiction":
        scan = nh._sorted_entries

        def listing(directory: Any) -> Any:
            if directory == home:
                (home / fx.GIT_DIR).mkdir()
                try:
                    return scan(directory)
                finally:
                    (home / fx.GIT_DIR).rmdir()
            return scan(directory)

        monkeypatch.setattr(nh, "_sorted_entries", listing)
    elif case == "truncated":
        fx.many_pages(home / "docs", nh.MAX_INVENTORY_ENTRIES + 1)
    elif case == "inspection_failure":
        real = nh._open_dir_at

        def refuse_docs(fd: int, name: str) -> int:
            if name == "docs":
                raise PermissionError(errno.EACCES, "Permission denied")
            return real(fd, name)

        monkeypatch.setattr(nh, "_open_dir_at", refuse_docs)
    elif case == "existing_repository":
        fx.init_repository(home)
        fx.stage(home, "docs/b.md", "# staged by hand\n")
    return home


@pytest.mark.parametrize("case", ["unknown", "contradiction", "truncated", "inspection_failure", "existing_repository"])
@pytest.mark.parametrize("action", ACTIONS)
def test_an_unknown_refused_or_truncated_inspection_never_authorises_a_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str, action: str
) -> None:
    home = _uninspectable(case, tmp_path, monkeypatch)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert inventory.state == "refused" and inventory.reason, (inventory.state, inventory.reason)
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, runner, digest=inventory.digest)
    assert got.status == "refused" and got.reason
    assert fx.tree_snapshot(tmp_path) == before
    assert fx.temporary_siblings(home) == []


@pytest.mark.parametrize("action", ACTIONS)
@pytest.mark.parametrize("wrapped", [False, True])
def test_a_runner_for_another_folder_is_rejected(tmp_path: Path, action: str, wrapped: bool) -> None:
    home = fx.make_home(tmp_path / "a")
    other = fx.make_home(tmp_path / "b")
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    wrong: Any = nh.GitRunner(other)
    if wrapped:
        wrong = fx.InterceptingRunner(wrong)
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, wrong, digest=approval.digest)
    assert got.status == "refused" and "different folder" in got.reason
    assert fx.tree_snapshot(tmp_path) == before
    if wrapped:
        assert wrong.calls == []


# --- gate 3: concurrency, refusals and process death -------------------------------------------


@pytest.mark.parametrize("holder,caller", [(h, c) for h in ACTIONS for c in ACTIONS])
def test_a_second_process_holding_the_home_lock_is_refused_promptly(tmp_path: Path, holder: str, caller: str) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    child = fx.start_paused_setup(home, tmp_path / "child", action=holder, digest=approval.digest, pause_at="after:init")
    try:
        child.wait_paused()
        assert len(fx.temporary_siblings(home)) == 1 and not os.path.lexists(home / fx.GIT_DIR)
        held = fx.tree_snapshot(tmp_path)
        started = time.monotonic()
        got = act(caller, home, runner, digest=approval.digest)
        elapsed = time.monotonic() - started
        assert got.status == "refused" and LOCKED in got.reason, got.reason
        assert elapsed < 1.0, f"refused without waiting ({elapsed:.3f} s)"
        assert fx.tree_snapshot(tmp_path) == held, "the second caller changed nothing, the holder's stage included"
        outcome = child.resume()
    finally:
        if child.process.poll() is None:
            child.process.kill()
            child.process.communicate(timeout=30)
    assert outcome["status"] == ("set_up" if holder == "set_up" else "enrolled"), outcome
    assert fx.temporary_siblings(home) == []


@pytest.mark.parametrize("kind", fx.LATE_GIT_KINDS)
@pytest.mark.parametrize("action", ACTIONS)
def test_a_git_entry_appearing_at_publication_is_never_replaced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, action: str
) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    original = nh._renameat2
    seen: dict[str, Any] = {}

    def racing(src_fd: int, src: str, dst_fd: int, dst: str) -> None:
        if src and not seen:
            seen["own"] = {src}
            fx.late_git(home, kind)  # after every check, just before the rename
            seen["snapshot"] = fx.tree_snapshot(tmp_path)
        original(src_fd, src, dst_fd, dst)

    monkeypatch.setattr(nh, "_renameat2", racing)
    got = act(action, home, runner, digest=approval.digest)
    assert got.status == "refused" and got.reason == APPEARED
    assert fx.tree_snapshot(tmp_path) == without_own_stage(seen["snapshot"], seen["own"]), "the other .git as made"
    assert fx.temporary_siblings(home) == []


@pytest.mark.parametrize("action", ACTIONS)
def test_a_git_folder_appearing_during_preparation_is_never_replaced(tmp_path: Path, action: str) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    seen: dict[str, Any] = {}

    def appear(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "init" and not seen:
            seen["own"] = set(fx.temporary_siblings(home))
            (home / fx.GIT_DIR).mkdir()
            seen["snapshot"] = fx.tree_snapshot(tmp_path)

    got = act(action, home, fx.InterceptingRunner(runner, after=appear), digest=approval.digest)
    assert got.status == "refused" and got.reason == APPEARED
    assert fx.tree_snapshot(tmp_path) == without_own_stage(seen["snapshot"], seen["own"])


@pytest.mark.parametrize("where", ["probe", "publication"])
@pytest.mark.parametrize("action", ACTIONS)
def test_without_a_no_replace_rename_nothing_is_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, where: str, action: str
) -> None:
    home = fx.make_home(tmp_path)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    original = nh._renameat2

    def unsupported(src_fd: int, src: str, dst_fd: int, dst: str) -> None:
        if where == "probe":
            raise OSError(errno.ENOSYS, "renameat2 is not available")
        if not src:
            original(src_fd, src, dst_fd, dst)
            return
        raise OSError(errno.EINVAL, "this file system cannot rename without replacing")

    monkeypatch.setattr(nh, "_renameat2", unsupported)
    spy = fx.InterceptingRunner(nh.GitRunner(home))
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, spy, digest=approval.digest)
    assert got.status == "refused" and got.reason.startswith(NO_REPLACE), got.reason
    assert fx.tree_snapshot(tmp_path) == before
    assert (spy.calls == []) == (where == "probe"), "refused before anything is built when the call is missing"


@pytest.mark.parametrize("action", ACTIONS)
def test_a_leftover_from_an_earlier_attempt_refuses_and_stays(home: Path, tmp_path: Path, action: str) -> None:
    leftover = fx.leave_interrupted_setup(home)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, runner, digest=inventory.digest)
    assert got.status == "refused" and leftover.name in got.reason
    assert fx.tree_snapshot(tmp_path) == before


def _boundary(name: str, tmp_path: Path) -> Path:
    if name == "enclosing":
        return fx.parent_repository_with_staged_work(tmp_path).home
    if name == "linked_home":
        real = fx.make_home(tmp_path / "real")
        projects = tmp_path / "data" / "projects"
        projects.mkdir(parents=True)
        os.symlink(real, projects / "p-linked")
        return projects / "p-linked"
    if name == "linked_projects":
        real = fx.make_home(tmp_path / "real")
        (tmp_path / "data").mkdir()
        os.symlink(real.parent, tmp_path / "data" / "projects")
        return tmp_path / "data" / "projects" / real.name
    home = fx.make_home(tmp_path)
    if name == "linked_folder":
        fx.link_kind_directory(home, tmp_path / "elsewhere")
    elif name == "linked_page":
        (tmp_path / "outside.md").write_text("# outside\n", encoding="utf-8")
        os.symlink(tmp_path / "outside.md", home / "plans" / "outside.md")
    return home


@pytest.mark.parametrize("name", ["enclosing", "linked_home", "linked_projects", "linked_folder"])
@pytest.mark.parametrize("action", ACTIONS)
def test_an_enclosing_repository_or_a_link_on_the_way_refuses_without_writing(
    tmp_path: Path, name: str, action: str
) -> None:
    home = _boundary(name, tmp_path)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert inventory.state == "refused"
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, runner, digest=inventory.digest)
    assert got.status == "refused" and got.reason == inventory.reason
    assert fx.tree_snapshot(tmp_path) == before


def test_a_linked_page_is_left_out_and_the_link_untouched(tmp_path: Path) -> None:
    home = _boundary("linked_page", tmp_path)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert ("plans/outside.md", "link") in inventory.excluded and inventory.state == "not_enrolled"
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled"
    assert "plans/outside.md" not in fx.tree_entries(home, result.baseline_commit)
    assert os.readlink(home / "plans" / "outside.md") == str(tmp_path / "outside.md")


@pytest.mark.parametrize("action", ACTIONS)
def test_without_git_nothing_is_written(tmp_path: Path, action: str) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home, path_env=fx.path_without_git(tmp_path))
    inventory = nh.inventory(home, runner=runner)
    assert (inventory.state, inventory.reason) == ("refused", "git is not available")
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, runner, digest=inventory.digest)
    assert (got.status, got.reason) == ("refused", "git is not available")
    assert fx.tree_snapshot(tmp_path) == before


SET_UP_STEPS = ["init", "symbolic-ref"]
ENROLL_STEPS = ["init", "symbolic-ref", "check-ignore", "read-tree", "hash-object", "update-index", "write-tree",
                "commit-tree", "update-ref"]


@pytest.mark.parametrize("action,step", [("set_up", s) for s in SET_UP_STEPS] + [("enroll", s) for s in ENROLL_STEPS])
@pytest.mark.parametrize("error", ["git_failed", "os_error"])
def test_a_failing_step_publishes_nothing_and_cleans_only_its_own_stage(
    tmp_path: Path, action: str, step: str, error: str
) -> None:
    home = fx.make_home(tmp_path)
    fx.ignore_page_by_git(home)

    def failure() -> Exception:
        return nh.GitFailed(step, 128, "injected") if error == "git_failed" else OSError(errno.EIO, "injected")

    spy = fx.failing_at(nh.GitRunner(home), step, failure)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, spy, digest=approval.digest)
    assert got.status == "refused" and "nothing was published" in got.reason, got.reason
    assert step in [sub for sub, _args in spy.calls]
    assert fx.tree_snapshot(tmp_path) == before


@pytest.mark.parametrize("action,step", [("set_up", "symbolic-ref"), ("enroll", "commit-tree")])
@pytest.mark.parametrize("how", ["moved_away", "deleted_and_remade"])
def test_a_failure_never_removes_a_stage_that_is_no_longer_its_own(
    tmp_path: Path, action: str, step: str, how: str
) -> None:
    home = fx.make_home(tmp_path)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    taken: dict[str, Any] = {}

    def swap(sub: str, _args: tuple[str, ...]) -> None:
        if sub == step and not taken:
            [name] = fx.temporary_siblings(home)
            taken["name"], taken["inode"] = name, os.stat(home / name).st_ino
            if how == "moved_away":
                os.rename(home / name, tmp_path / "taken-away")
            else:
                shutil.rmtree(home / name)
            (home / name).mkdir()  # ext4 tends to hand a remade folder the same inode
            (home / name / "someone-else.txt").write_text("not Lens's\n", encoding="utf-8")
            taken["same_inode"] = os.stat(home / name).st_ino == taken["inode"]
            raise OSError(errno.EIO, "injected after the swap")

    got = act(action, home, fx.InterceptingRunner(nh.GitRunner(home), before=swap), digest=approval.digest)
    if how == "deleted_and_remade" and taken["same_inode"] and not fx.reports_birth_time(home / taken["name"]):
        pytest.skip("this file system reused the inode and keeps no birth time: the folders are indistinguishable")
    assert got.status == "refused" and "no longer the folder Lens made" in got.reason
    assert (home / taken["name"] / "someone-else.txt").read_text(encoding="utf-8") == "not Lens's\n"
    if how == "moved_away":
        assert (tmp_path / "taken-away").is_dir(), "Lens does not chase a folder someone moved"
    assert not os.path.lexists(home / fx.GIT_DIR)


def test_a_stage_remade_under_its_name_is_never_removed_as_lens_s(home: Path) -> None:
    """The stage is pinned by a descriptor held from just after it was made: its inode cannot be reused."""
    home_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        made = nh._make_stage(home, home_fd)
        assert isinstance(made, nh._Stage), made
        shutil.rmtree(home / made.name)  # someone deletes Lens's stage and makes a folder under its name
        (home / made.name).mkdir()
        (home / made.name / "someone-else.txt").write_text("not Lens's\n", encoding="utf-8")
        assert os.stat(home / made.name).st_ino != made.ident[1], "the held descriptor keeps the old inode taken"
        assert "no longer the folder Lens made" in nh._remove_own(home_fd, made)
        assert (home / made.name / "someone-else.txt").exists()
        os.close(made.fd)
        shutil.rmtree(home / made.name)
        own = nh._make_stage(home, home_fd)
        assert isinstance(own, nh._Stage)
        (home / own.name / "objects").mkdir()
        assert nh._remove_own(home_fd, own) == ""
        assert not os.path.lexists(home / own.name), "its own stage, and only that, is removed"
        os.close(own.fd)
    finally:
        os.close(home_fd)


@pytest.mark.parametrize("action", ACTIONS)
@pytest.mark.parametrize("pause_at", ["after:init", "after:symbolic-ref", "after:update-ref", "before:publish"])
def test_a_process_killed_before_publication_leaves_only_its_own_leftover(
    tmp_path: Path, action: str, pause_at: str
) -> None:
    if action == "set_up" and pause_at == "after:update-ref":
        pytest.skip("set-up makes no commit")
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = fx.tree_snapshot(home)
    child = fx.start_paused_setup(home, tmp_path / "child", action=action, digest=approval.digest, pause_at=pause_at)
    child.wait_paused()
    assert fx.kill_process(child) == -signal.SIGKILL
    assert not os.path.lexists(home / fx.GIT_DIR), "nothing published"
    [leftover] = fx.temporary_siblings(home)
    left = fx.tree_snapshot(home)
    assert without_own_stage(left) == before, "only its own leftover"
    again = nh.inventory(home, runner=runner)
    assert again.state == "enrollment_interrupted" and leftover in again.reason
    for second in ACTIONS:
        got = act(second, home, runner, digest=again.digest)
        assert got.status == "refused" and leftover in got.reason
    assert fx.tree_snapshot(home) == left, "reads report it and leave it; Lens never removes it"


@pytest.mark.parametrize("action", ACTIONS)
def test_a_process_killed_right_after_publication_leaves_the_whole_repository(tmp_path: Path, action: str) -> None:
    home = fx.make_home(tmp_path)
    fx.make_executable(home, "docs/b.md")
    approved = fx.approved_pages(home, set(fx.DEFAULT_PAGES))
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = fx.tree_snapshot(home)
    child = fx.start_paused_setup(home, tmp_path / "child", action=action, digest=approval.digest, pause_at="after:publish")
    child.wait_paused()
    assert fx.kill_process(child) == -signal.SIGKILL
    assert (home / fx.GIT_DIR).is_dir() and fx.temporary_siblings(home) == []
    assert fx.head_ref(home) == fx.BRANCH_REF
    assert (home / fx.GIT_DIR / "info" / "exclude").read_text(encoding="utf-8") == fx.EXPECTED_EXCLUDE_BLOCK
    if action == "enroll":
        tip = fx.branch_tip(home)
        assert fx.commit_count(home) == 1
        tree = fx.tree_entries(home, tip)
        assert {p: (m, fx.blob_bytes(home, o)) for p, (m, _k, o) in tree.items()} == approved
        assert fx.base_stage_index(home) == {p: (m, o) for p, (m, _k, o) in tree.items()}
        assert fx.git_bytes(home, "diff-files", "--name-only") == b""
        fx.home_git(home, "fsck", "--strict", "--no-dangling", "--no-progress")
    else:
        tip = None
        assert fx.branch_tip(home) is None and not (home / fx.GIT_DIR / "index").exists()
    assert outside_git(fx.tree_snapshot(home)) == before
    published = fx.tree_snapshot(home)
    assert nh.inventory(home, runner=runner).state == "enrolled"
    for second in ACTIONS:
        got = act(second, home, runner)
        assert got.status == "refused" and "already enrolled" in got.reason
    assert fx.tree_snapshot(home) == published and fx.branch_tip(home) == tip, "the baseline is not repeated"


# --- gate 4: section 9's restricted runner -------------------------------------------------------


def test_forbidden_git_calls_never_start_a_process(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    spawned: list[Any] = []
    real_popen = subprocess.Popen

    def recording(*args: Any, **kwargs: Any) -> Any:
        spawned.append(args)
        return real_popen(*args, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", recording)
    runner = nh.GitRunner(home)
    sibling = home / ".git.lens-tmp-0123456789abcdef"
    lens_index = home / fx.GIT_DIR / "lens" / "index.build"
    author = ("Unknown writer", "unknown@lens.invalid")
    cases: list[tuple[str, tuple[str, ...], dict[str, Any]]] = [
        ("push", (), {}),
        ("add", ("plans/a.md",), {}),
        ("config", ("user.name",), {}),
        ("init", ("-q", "--template="), {}),
        ("init", (), {"git_dir": sibling}),
        ("init", ("-q", f"--template={home}"), {"git_dir": sibling}),
        ("symbolic-ref", ("HEAD", fx.BRANCH_REF), {}),
        ("symbolic-ref", ("HEAD", "refs/heads/other"), {"git_dir": sibling}),
        ("hash-object", ("-w", "plans/a.md"), {}),
        ("hash-object", ("-w", "--stdin"), {}),
        ("update-index", ("--add", "--cacheinfo", f"100644,{ZERO},plans/a.md", "--cacheinfo", f"100644,{ZERO},docs/b.md"),
         {"index_file": lens_index}),
        ("update-index", ("--add", "--cacheinfo", f"120000,{ZERO},plans/a.md"), {"index_file": lens_index}),
        ("update-index", ("--add", "plans/a.md"), {"index_file": lens_index}),
        ("update-index", ("-q", "--refresh"), {"index_file": lens_index}),
        ("update-index", ("--add", "--cacheinfo", f"100644,{ZERO},plans/a.md"), {"index_file": home / fx.GIT_DIR / "index"}),
        ("read-tree", (ZERO,), {}),
        ("read-tree", ("-u", "-m", ZERO), {"index_file": lens_index}),
        ("write-tree", (), {}),
        ("commit-tree", (ZERO, "-m", "x"), {}),
        ("commit-tree", (ZERO, "-S", "-m", "x"), {"author": author, "author_time_ms": 1}),
        ("commit-tree", (ZERO, "-p", ZERO, "-p", ZERO, "-m", "x"), {"author": author, "author_time_ms": 1}),
        ("update-ref", (fx.BRANCH_REF, ZERO, ZERO), {}),
        ("update-ref", ("--stdin",), {}),
        ("update-ref", ("-m", "x", "HEAD", ZERO, ZERO), {}),
        ("update-ref", ("-m", "x", "--no-deref", fx.BRANCH_REF, ZERO, ZERO), {}),
        ("log", ("--output=/tmp/elsewhere", "--", "plans/a.md"), {}),
        ("log", ("--ext-diff", "-p"), {}),
        ("diff", ("--no-index", "/etc/hostname", "/etc/hosts"), {}),
        ("log", ("--", "../outside.md"), {}),
        ("log", ("--", ":(top)plans/a.md"), {}),
        ("log", ("--", "logs/run.log"), {}),
        ("check-ignore", ("--stdin",), {}),
        ("cat-file", ("-p", ZERO), {}),
        ("cat-file", ("blob", ZERO), {}),  # reading blobs back is only for Lens's own sibling
        ("log", ("-c", "core.pager=sh"), {}),
        ("log", (), {"git_dir": home.parent / "other" / fx.GIT_DIR}),
        ("log", (), {"git_dir": home / "sub" / fx.GIT_DIR}),
        ("log", (), {"git_dir": home / ".git.lens-tmp-../x"}),
        ("write-tree", (), {"index_file": home / "plans" / "index"}),
        ("log", ("--max-count=1",), {"input": b"x"}),
    ]
    for sub, args, kwargs in cases:
        with pytest.raises(nh.ForbiddenGitCommand):
            runner.run(sub, *args, **kwargs)
    assert spawned == [], "every refusal came before a process started"
    with pytest.raises(nh.GitFailed):
        runner.run("rev-parse", "--verify", "-q", "HEAD")  # allowed; this folder has no repository
    assert spawned, "an allowed call does start git"


def test_the_runner_environment_is_built_from_scratch(home: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    caller = fx.poisoned_caller(tmp_path)
    for key, value in caller.env.items():
        monkeypatch.setenv(key, value)
    runner = nh.GitRunner(home)
    base = {"PATH", "LC_ALL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS",
            "GIT_CEILING_DIRECTORIES"}
    env = runner.env()
    assert set(env) == base
    assert (env["PATH"], env["LC_ALL"], env["GIT_CONFIG_NOSYSTEM"], env["GIT_CONFIG_GLOBAL"]) == (
        os.environ["PATH"], "C", "1", "/dev/null",
    )
    lens_index = home / fx.GIT_DIR / "lens" / "index.build"
    assert runner.env(lens_index) == {**env, "GIT_INDEX_FILE": str(lens_index)}
    identity = runner.env(author=("Unknown writer", "unknown@lens.invalid"), author_time_ms=1_795_500_000_000)
    assert identity == {
        **env,
        "GIT_AUTHOR_NAME": "Unknown writer",
        "GIT_AUTHOR_EMAIL": "unknown@lens.invalid",
        "GIT_AUTHOR_DATE": "@1795500000 +0000",
        "GIT_COMMITTER_NAME": "Lens",
        "GIT_COMMITTER_EMAIL": "lens@lens.invalid",
    }
    assert runner.env(committer=True) == {**env, "GIT_COMMITTER_NAME": "Lens", "GIT_COMMITTER_EMAIL": "lens@lens.invalid"}
    argv = runner.argv("rev-parse", "--verify", "-q", "HEAD")
    assert argv[1:5] == [f"--git-dir={home / fx.GIT_DIR}", f"--work-tree={home}", "--no-pager", "--no-optional-locks"]
    assert "core.autocrlf=false" in argv and "core.untrackedCache=false" in argv


def _assert_untouched_caller(caller: fx.CallerEnvironment, files: dict[Path, bytes], elsewhere: Any) -> None:
    assert not (caller.markers / "ran").exists(), "no hook, signer, filter or fsmonitor ran"
    assert {path: path.read_bytes() for path in caller.files} == files, "the caller's configuration is unchanged"
    assert fx.tree_snapshot(caller.elsewhere) == elsewhere, "the caller's GIT_DIR is untouched"


def test_enrollment_ignores_the_callers_git_setup_hooks_signing_filters_and_ignores(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = fx.make_home(tmp_path)
    fx.write_outside(home / ".gitattributes", "*.md filter=lensprobe text eol=crlf\n")
    (home / "docs" / "crlf.md").write_bytes(b"# CRLF page\r\n\r\nkept exactly\r\n")
    approved = fx.approved_pages(home, set(fx.DEFAULT_PAGES) | {"docs/crlf.md"})
    caller = fx.poisoned_caller(tmp_path)
    files = {path: path.read_bytes() for path in caller.files}
    elsewhere = fx.tree_snapshot(caller.elsewhere)
    for key, value in caller.env.items():
        monkeypatch.setenv(key, value)
    environ = dict(os.environ)
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    result = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=runner)
    assert dict(os.environ) == environ, "the caller's environment is unchanged"
    monkeypatch.undo()  # the reads below are an independent person's, with an isolated configuration
    assert (result.status, result.deferred) == ("enrolled", []), "no global, XDG or template ignore list applied"
    _assert_untouched_caller(caller, files, elsewhere)
    tree = fx.tree_entries(home, result.baseline_commit)
    assert {p: (m, fx.blob_bytes(home, o)) for p, (m, _k, o) in tree.items()} == approved, "no filter, eol or autocrlf"
    raw = fx.commit_object(home, result.baseline_commit)
    assert "\nauthor Unknown writer <unknown@lens.invalid> " in raw and "\ncommitter Lens <lens@lens.invalid> " in raw
    assert "gpgsig" not in raw and "Caller" not in raw
    reflog = (home / fx.GIT_DIR / "logs" / "refs" / "heads" / "main").read_text(encoding="utf-8")
    assert "Lens <lens@lens.invalid>" in reflog and "Caller" not in reflog
    assert fx.head_ref(home) == fx.BRANCH_REF, "not the caller's default branch"
    assert (home / fx.GIT_DIR / "info" / "exclude").read_text(encoding="utf-8") == fx.EXPECTED_EXCLUDE_BLOCK
    hooks = home / fx.GIT_DIR / "hooks"
    assert not hooks.exists() or not any(hooks.iterdir())
    config = (home / fx.GIT_DIR / "config").read_text(encoding="utf-8")
    assert "Caller" not in config and "hooks" not in config.lower() and "gpg" not in config and "filter" not in config


def test_setup_ignores_the_callers_git_setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = fx.make_home(tmp_path)
    caller = fx.poisoned_caller(tmp_path)
    files = {path: path.read_bytes() for path in caller.files}
    elsewhere = fx.tree_snapshot(caller.elsewhere)
    for key, value in caller.env.items():
        monkeypatch.setenv(key, value)
    environ = dict(os.environ)
    result = nh.set_up_new(home, runner=nh.GitRunner(home))
    assert dict(os.environ) == environ
    monkeypatch.undo()
    assert result.status == "set_up", result.reason
    _assert_untouched_caller(caller, files, elsewhere)
    assert fx.head_ref(home) == fx.BRANCH_REF
    assert (home / fx.GIT_DIR / "info" / "exclude").read_text(encoding="utf-8") == fx.EXPECTED_EXCLUDE_BLOCK
    hooks = home / fx.GIT_DIR / "hooks"
    assert not hooks.exists() or not any(hooks.iterdir())
    assert "Caller" not in (home / fx.GIT_DIR / "config").read_text(encoding="utf-8")


def test_the_two_doors_have_the_contract_signatures() -> None:
    keyword = inspect.Parameter.KEYWORD_ONLY
    positional = inspect.Parameter.POSITIONAL_OR_KEYWORD
    assert [(p.name, p.kind) for p in inspect.signature(nh.set_up_new).parameters.values()] == [
        ("home", positional), ("runner", keyword),
    ]
    assert [(p.name, p.kind) for p in inspect.signature(nh.enroll).parameters.values()] == [
        ("home", positional), ("digest", keyword), ("confirmed", keyword), ("runner", keyword),
    ]
    assert list(nh.SetUpResult.__dataclass_fields__) == ["status", "reason"]
    assert list(nh.EnrollResult.__dataclass_fields__) == ["status", "reason", "baseline_commit", "deferred"]
    assert (nh.EXCLUDE_BEGIN, nh.EXCLUDE_END) == (fx.EXCLUDE_BEGIN, fx.EXCLUDE_END)


# --- Reviewer's hold at aa05b964 ------------------------------------------------------------------------


def _ledger(home: Path) -> list[dict[str, Any]]:
    path = home / fx.GIT_DIR / "lens" / "ledger.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


def _statx_failing_with(code: int) -> Any:
    def statx(*_args: Any) -> int:
        ctypes.set_errno(code)
        return -1

    return SimpleNamespace(statx=statx)


# group 1: birth time unsupported is not a failure, and neither authorises enrollment


@pytest.mark.parametrize("action", ACTIONS)
def test_a_failed_birth_time_read_is_an_inspection_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                                                           action: str) -> None:
    home = fx.make_home(tmp_path)
    monkeypatch.setattr(nh, "_c_library", lambda: _statx_failing_with(errno.EIO))
    runner = nh.GitRunner(home)
    inventory = nh.inventory(home, runner=runner)
    assert inventory.state == "refused" and "could not inspect" in inventory.reason, inventory.reason
    before = fx.tree_snapshot(tmp_path)
    got = act(action, home, runner, digest=inventory.digest)
    assert got.status == "refused"
    assert fx.tree_snapshot(tmp_path) == before


@pytest.mark.parametrize("how", ["no_statx_call", "no_birth_time_in_answer"])
def test_without_birth_time_enrollment_is_declined_before_building_and_set_up_still_works(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, how: str
) -> None:
    home = fx.make_home(tmp_path)
    if how == "no_statx_call":
        monkeypatch.setattr(nh, "_c_library", lambda: _statx_failing_with(errno.ENOSYS))
    else:
        monkeypatch.setattr(nh, "_born_ns", lambda _fd: None)
    spy = fx.InterceptingRunner(nh.GitRunner(home))
    inventory = nh.inventory(home, runner=spy)
    assert inventory.state == "refused" and "birth time" in inventory.reason, inventory.reason
    before = fx.tree_snapshot(tmp_path)
    got = nh.enroll(home, digest=inventory.digest, confirmed=True, runner=spy)
    assert got.status == "refused" and "birth time" in got.reason
    assert spy.calls == [] and fx.tree_snapshot(tmp_path) == before, "declined before anything was built"
    made = nh.set_up_new(home, runner=spy)
    assert made.status == "set_up", "set-up binds no approval, so it does not need the birth time"


@pytest.mark.parametrize("action", ACTIONS)
def test_a_stage_that_cannot_be_opened_after_it_was_made_is_named_and_left(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    home = fx.make_home(tmp_path)
    approval = nh.inventory(home, runner=nh.GitRunner(home))
    original = nh._open_dir_at

    def emfile(fd: int, name: str) -> int:
        if name.startswith(nh.TEMPORARY_SIBLING_PREFIX):
            raise OSError(errno.EMFILE, "Too many open files")
        return original(fd, name)

    monkeypatch.setattr(nh, "_open_dir_at", emfile)
    got = act(action, home, nh.GitRunner(home), digest=approval.digest)
    [leftover] = fx.temporary_siblings(home)
    assert got.status == "refused" and leftover in got.reason and "nothing was written" not in got.reason
    assert not os.path.lexists(home / fx.GIT_DIR)


@pytest.mark.parametrize("action", ACTIONS)
def test_a_stage_swapped_at_the_rename_is_never_reported_as_lens_s(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    original = nh._renameat2

    def swap_then_rename(src_fd: int, src: str, dst_fd: int, dst: str) -> None:
        if src:
            os.rename(home / src, tmp_path / "lens-stage-moved-away")
            (home / src).mkdir()
            (home / src / "someone-else.txt").write_text("not Lens's\n", encoding="utf-8")
        original(src_fd, src, dst_fd, dst)

    monkeypatch.setattr(nh, "_renameat2", swap_then_rename)
    got = act(action, home, runner, digest=approval.digest)
    assert got.status == "refused" and "not the one Lens built" in got.reason, got.reason
    assert (home / fx.GIT_DIR / "someone-else.txt").exists(), "what was published is left as it is"


# group 2: the last check proves the promised result, not the structure


def _stage_git(home: Path, stage: str, *args: str) -> str:
    return fx.raw_git(home, f"--git-dir={home / stage}", f"--work-tree={home}", *args,
                      extra_env={"GIT_CEILING_DIRECTORIES": str(home.parent)})


def _tamper(home: Path, stage: str, how: str) -> None:
    git_dir = home / stage
    if how == "ref_removed":
        (git_dir / "refs" / "heads" / "main").unlink()
    elif how == "ref_moved":
        tip = (git_dir / "refs" / "heads" / "main").read_text().strip()
        tree = _stage_git(home, stage, "rev-parse", f"{tip}^{{tree}}")
        other = _stage_git(home, stage, "commit-tree", tree, "-m", "not the baseline")
        _stage_git(home, stage, "update-ref", fx.BRANCH_REF, other, tip)
    elif how == "head_detached":
        tip = (git_dir / "refs" / "heads" / "main").read_text().strip()
        (git_dir / "HEAD").write_text(tip + "\n")
    elif how == "head_elsewhere":
        (git_dir / "HEAD").write_text("ref: refs/heads/other\n")
    elif how == "index_removed":
        (git_dir / "index").unlink()
    elif how == "index_entry_added":
        blob = fx.raw_git(home, f"--git-dir={git_dir}", "hash-object", "-w", "--stdin", input=b"# extra\n")
        _stage_git(home, stage, "update-index", "--add", "--cacheinfo", f"100644,{blob},docs/extra.md")
    elif how == "index_mode_changed":
        _stage_git(home, stage, "update-index", "--chmod=+x", "--", "docs/b.md")
    elif how == "tree_other":
        tip = (git_dir / "refs" / "heads" / "main").read_text().strip()
        empty = _stage_git(home, stage, "mktree", )
        other = _stage_git(home, stage, "commit-tree", empty, "-m", "Baseline at enrollment")
        _stage_git(home, stage, "update-ref", fx.BRANCH_REF, other, tip)
    elif how == "receipt_removed":
        (git_dir / "lens" / "ledger.jsonl").unlink()
    elif how == "receipt_for_another_commit":
        ledger = git_dir / "lens" / "ledger.jsonl"
        lines = ledger.read_text().splitlines()
        first = json.loads(lines[0])
        first["commit"] = "f" * 40
        ledger.write_text("\n".join([json.dumps(first), *lines[1:]]) + "\n")
    elif how == "ref_created":
        blob = fx.raw_git(home, f"--git-dir={git_dir}", "hash-object", "-w", "--stdin", input=b"x\n")
        tree = fx.raw_git(home, f"--git-dir={git_dir}", "mktree", input=f"100644 blob {blob}\tx.md\n".encode())
        commit = _stage_git(home, stage, "commit-tree", tree, "-m", "not unborn")
        _stage_git(home, stage, "update-ref", fx.BRANCH_REF, commit)
    elif how == "index_created":
        _stage_git(home, stage, "read-tree", "--empty")
    else:  # pragma: no cover
        raise ValueError(how)


ENROLL_TAMPERING = ["ref_removed", "ref_moved", "head_detached", "head_elsewhere", "index_removed",
                    "index_entry_added", "index_mode_changed", "tree_other", "receipt_removed",
                    "receipt_for_another_commit"]
SET_UP_TAMPERING = ["ref_created", "index_created", "head_elsewhere"]


@pytest.mark.parametrize("action,how", [("enroll", h) for h in ENROLL_TAMPERING] + [("set_up", h) for h in SET_UP_TAMPERING])
def test_an_incomplete_or_altered_stage_is_never_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str, how: str
) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = nh._before_publication
    seen: list[str] = []

    def altered(home_arg: Path, home_fd: int, name: str, *args: Any) -> Any:
        seen.append(name)
        _tamper(home_arg, name, how)
        return before(home_arg, home_fd, name, *args)

    monkeypatch.setattr(nh, "_before_publication", altered)
    got = act(action, home, runner, digest=approval.digest)
    assert seen, "the last check ran"
    assert got.status == "refused" and got.reason and getattr(got, "baseline_commit", None) is None, got
    assert not os.path.lexists(home / fx.GIT_DIR), "never published"
    assert fx.temporary_siblings(home) == [], "its own stage is removed"


# group 3: one enrollment receipt per commit, whatever the number of pages


def _receipt_home(tmp_path: Path, kind: str) -> tuple[Path, set[str], list[str]]:
    """(home, pages committed, pages deferred)."""
    if kind == "empty":
        return fx.make_home(tmp_path, pages={}), set(), []
    if kind == "all_deferred":
        home = fx.make_home(tmp_path, pages={})
        fx.write_outside(home / ".gitignore", "*.md\n")
        fx.write_outside(home / "plans" / "a.md", "# kept out by the person\n")
        fx.write_outside(home / "docs" / "b.md", "# kept out too\n")
        return home, set(), ["docs/b.md", "plans/a.md"]
    home = fx.make_home(tmp_path)
    fx.write_outside(home / "docs" / "run-book.md", "# Run book\n")
    fx.make_executable(home, "docs/run-book.md")
    fx.ignore_page_by_git(home)
    return home, set(fx.DEFAULT_PAGES) | {"docs/run-book.md"}, ["plans/secret.md"]


@pytest.mark.parametrize("kind", ["empty", "all_deferred", "multi_page"])
def test_enrollment_writes_one_receipt_per_commit_whatever_the_number_of_pages(tmp_path: Path, kind: str) -> None:
    home, committed, deferred = _receipt_home(tmp_path, kind)
    runner = nh.GitRunner(home)
    started = int(time.time() * 1000)
    result = nh.enroll(home, digest=nh.inventory(home, runner=runner).digest, confirmed=True, runner=runner)
    assert (result.status, result.deferred) == ("enrolled", deferred), result
    tree = fx.tree_entries(home, result.baseline_commit)
    assert set(tree) == committed
    lines = _ledger(home)
    receipts = [line for line in lines if line.get("kind") == "enrollment"]
    assert len(receipts) == 1, "one unambiguous receipt"
    receipt = receipts[0]
    assert (receipt["commit"], receipt["parent"], receipt["ref"], receipt["source"], receipt["writer"]) == (
        result.baseline_commit, None, fx.BRANCH_REF, "baseline", "unknown",
    )
    assert receipt["tree"] == fx.git_bytes(home, "rev-parse", f"{result.baseline_commit}^{{tree}}").decode().strip()
    assert (receipt["pages"], receipt["deferred"]) == (len(committed), deferred)
    assert len(receipt["enrollment_id"]) == 32 and int(receipt["enrollment_id"], 16) >= 0
    assert started <= receipt["recorded_at"] <= int(time.time() * 1000) + 1, "Lens's recording time"
    format_id = (home / fx.GIT_DIR / "lens" / "format").read_text().split()[1]
    assert receipt["repository"] == format_id
    pages = [line for line in lines if line.get("kind") == "baseline_page"]
    assert len(lines) == 1 + len(pages), "nothing else in the ledger"
    assert {page["path"]: (page["mode"], page["blob"]) for page in pages} == {
        path: (mode, oid) for path, (mode, _kind, oid) in tree.items()
    }
    for page in pages:
        assert (page["commit"], page["enrollment_id"]) == (result.baseline_commit, receipt["enrollment_id"])
        assert page["sha256"] == fx.payload_sha256((home / page["path"]).read_text(encoding="utf-8"))
    for line in lines:
        for save_key in ("action_id", "seq", "saved_at"):
            assert save_key not in line, f"a baseline line has no {save_key}: it is not a save"


# group 4: a large valid enrollment end to end


def test_the_largest_accepted_enrollment_publishes_with_a_bounded_message(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path, pages={})
    names = [f"{n:04d}-" + "b" * 120 + ".md" for n in range(nh.MAX_INVENTORY_ENTRIES)]
    assert all(len(name) == 128 for name in names)
    for n, name in enumerate(names):
        (home / ("docs" if n % 2 else "plans") / name).parent.mkdir(exist_ok=True)
        (home / ("docs" if n % 2 else "plans") / name).write_text(f"# page {n}\n", encoding="utf-8")
    runner = nh.GitRunner(home)
    review = nh.inventory(home, runner=runner)
    assert (review.state, len(review.tracked), review.truncated) == ("not_enrolled", nh.MAX_INVENTORY_ENTRIES, False)
    result = nh.enroll(home, digest=review.digest, confirmed=True, runner=runner)
    assert result.status == "enrolled", result.reason
    assert len(fx.tree_entries(home, result.baseline_commit)) == nh.MAX_INVENTORY_ENTRIES
    assert len(fx.base_stage_index(home)) == nh.MAX_INVENTORY_ENTRIES
    message = fx.message_of(home, result.baseline_commit)
    assert len(message.encode()) < 1024 and "Lens-Source: baseline" in message, "bounded; page details in the receipt"
    assert len([line for line in _ledger(home) if line.get("kind") == "baseline_page"]) == nh.MAX_INVENTORY_ENTRIES


# --- Reviewer's hold at 9c95b30e: the last check reads the data, not the names --------------------------


def _object_path(home: Path, stage: str, oid: str) -> Path:
    return home / stage / "objects" / oid[:2] / oid[2:]


def _damage_object(path: Path, how: str) -> None:
    path.chmod(0o600)
    if how == "truncated":
        path.write_bytes(b"")
    elif how == "removed":
        path.unlink()
    elif how == "other_blob":  # a well-formed blob object, with other bytes, under the approved name
        other = b"not the approved bytes\n"
        path.write_bytes(zlib.compress(b"blob %d\x00" % len(other) + other))
    elif how == "not_a_blob":  # a well-formed object of another type under the approved name
        body = b"0" * 0
        path.write_bytes(zlib.compress(b"tree %d\x00" % len(body) + body))
    else:  # pragma: no cover
        raise ValueError(how)


@pytest.mark.parametrize("how", ["truncated", "removed", "other_blob", "not_a_blob"])
@pytest.mark.parametrize("which", ["first", "shared"])
def test_every_approved_blob_is_read_back_as_a_blob_with_the_approved_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, how: str, which: str
) -> None:
    pages = {"docs/a.md": "same bytes\n", "plans/b.md": "same bytes\n", "reports/c.md": "other bytes\n"}
    home = fx.make_home(tmp_path, pages=pages)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = nh._prove_stage

    def damaged(runner_arg: Any, home_arg: Path, home_fd: int, stage: Any, repository_id: str, baseline: Any) -> Any:
        rows = {path: oid for path, _mode, oid, _sha in baseline.rows}
        oid = rows["docs/a.md"] if which == "shared" else rows["reports/c.md"]
        _damage_object(_object_path(home_arg, stage.name, oid), how)
        return before(runner_arg, home_arg, home_fd, stage, repository_id, baseline)

    monkeypatch.setattr(nh, "_prove_stage", damaged)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=runner)
    assert got.status == "refused" and "incomplete" in got.reason, got.reason
    assert not os.path.lexists(home / fx.GIT_DIR) and fx.temporary_siblings(home) == []


def test_a_shared_blob_is_valid_and_read_back_once(tmp_path: Path) -> None:
    home = fx.make_home(tmp_path, pages={"docs/a.md": "same bytes\n", "plans/b.md": "same bytes\n"})
    fx.make_executable(home, "plans/b.md")
    spy = fx.InterceptingRunner(nh.GitRunner(home))
    result = nh.enroll(home, digest=nh.inventory(home, runner=spy).digest, confirmed=True, runner=spy)
    assert result.status == "enrolled", result.reason
    tree = fx.tree_entries(home, result.baseline_commit)
    assert tree["docs/a.md"][2] == tree["plans/b.md"][2] and (tree["docs/a.md"][0], tree["plans/b.md"][0]) == (
        "100644", "100755",
    )
    reads = [args for sub, args in spy.calls if sub == "cat-file"]
    assert reads == [("blob", tree["docs/a.md"][2])], "every distinct blob read back as a blob, once"


@pytest.mark.parametrize("kind", ["directory", "dangling_link", "link_to_nothing_useful", "fifo", "empty_file"])
def test_set_up_requires_the_receipt_to_be_truly_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str) -> None:
    home = fx.make_home(tmp_path, pages={})
    before = nh._prove_stage

    def damaged(runner_arg: Any, home_arg: Path, home_fd: int, stage: Any, repository_id: str, baseline: Any) -> Any:
        ledger = home_arg / stage.name / "lens" / "ledger.jsonl"
        if kind == "directory":
            ledger.mkdir()
        elif kind == "dangling_link":
            os.symlink(home_arg / "nowhere", ledger)
        elif kind == "link_to_nothing_useful":
            os.symlink("/dev/null", ledger)
        elif kind == "fifo":
            os.mkfifo(ledger)
        else:
            ledger.write_bytes(b"")
        return before(runner_arg, home_arg, home_fd, stage, repository_id, baseline)

    monkeypatch.setattr(nh, "_prove_stage", damaged)
    got = nh.set_up_new(home, runner=nh.GitRunner(home))
    assert got.status == "refused" and not os.path.lexists(home / fx.GIT_DIR), got
    assert fx.temporary_siblings(home) == []


@pytest.mark.parametrize("kind", ["link_to_exact_copy", "directory"])
def test_enrollment_requires_the_exact_receipt_as_a_regular_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    home = fx.make_home(tmp_path)
    runner = nh.GitRunner(home)
    approval = nh.inventory(home, runner=runner)
    before = nh._prove_stage

    def damaged(runner_arg: Any, home_arg: Path, home_fd: int, stage: Any, repository_id: str, baseline: Any) -> Any:
        ledger = home_arg / stage.name / "lens" / "ledger.jsonl"
        copy = tmp_path / "receipt-copy.jsonl"
        copy.write_bytes(ledger.read_bytes())
        ledger.unlink()
        if kind == "directory":
            ledger.mkdir()
        else:
            os.symlink(copy, ledger)
        return before(runner_arg, home_arg, home_fd, stage, repository_id, baseline)

    monkeypatch.setattr(nh, "_prove_stage", damaged)
    got = nh.enroll(home, digest=approval.digest, confirmed=True, runner=runner)
    assert got.status == "refused" and not os.path.lexists(home / fx.GIT_DIR), got
