"""Fixtures for C45 Story 1 (docs/contracts/nerve-center.md, section 13).

Builders for the situations the contract must survive before any door is
written: unrelated staged work, concurrent and outside edits, a missing
git, a busy git (lock held) and a save whose commit fails. Everything is
made under the caller's tmp_path; the test-side git below runs only on
repositories these helpers created, in a scrubbed environment.

These helpers do not import the door (lens.domains.projects.nerve_history);
the wrappers take any runner object and the door's own exception type from
the caller.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[6]
CASES_PATH = REPO_ROOT / "src" / "testing" / "fixtures" / "nerveCenter" / "tracking-set-cases.json"

TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
EXCLUSION_REASONS = (
    "outside_tracked_folders",
    "nested",
    "hidden",
    "not_markdown",
    "name_rule",
    "generated",
    "link",
    "not_regular",
    "hard_linked",
    "too_large",
    "not_text",
)
HISTORY_DIR = ".lens-history"
HISTORY_REF = "refs/heads/history"
PROJECT_ID = "p-nerve-test"
DEFAULT_PAGES = {
    "plans/a.md": "# Plan A\n\nfirst\n",
    "docs/b.md": "# Doc B\n\nfirst\n",
    "reports/c.md": "# Report C\n\nfirst\n",
}


# --- homes and the shared tracking cases -------------------------------------


def load_tracking_cases() -> list[dict[str, Any]]:
    data = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    return list(data["cases"])


def make_home(root: Path, pages: dict[str, str] | None = None, project_id: str = PROJECT_ID) -> Path:
    """A project home at <root>/data/projects/<id>/ with the given pages."""
    home = root / "data" / "projects" / project_id
    home.mkdir(parents=True, exist_ok=True)
    for rel, text in (DEFAULT_PAGES if pages is None else pages).items():
        target = home / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    return home


def build_tracking_tree(home: Path, cases: list[dict[str, Any]]) -> None:
    for case in cases:
        target = home / case["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        make = case["make"]
        if make == "file":
            target.write_text(case["text"], encoding="utf-8")
        elif make == "bytes":
            target.write_bytes(bytes.fromhex(case["hex"]))
        elif make == "size":
            target.write_bytes(b"a" * int(case["size"]))
        elif make == "symlink":
            os.symlink(case["target"], target)
        elif make == "hardlink":
            os.link(home / case["of"], target)
        elif make == "dir":
            target.mkdir()
        else:  # pragma: no cover - a malformed case is a fixture bug
            raise ValueError(f"unknown make: {make}")


def expected_inventory(cases: list[dict[str, Any]]) -> tuple[set[str], dict[str, str]]:
    """Tracked paths and excluded entries as section 3 lists them."""
    tracked: set[str] = set()
    excluded: dict[str, str] = {}
    for case in cases:
        segs = case["path"].split("/")
        if segs[0] not in TRACKED_FOLDERS:
            key = segs[0] + ("/" if len(segs) > 1 or case["make"] == "dir" else "")
            excluded[key] = "outside_tracked_folders"
        elif len(segs) >= 3:
            excluded[f"{segs[0]}/{segs[1]}/"] = "nested"
        elif case["make"] == "dir":
            excluded[case["path"] + "/"] = "nested"
        elif case["expect"] == "tracked":
            tracked.add(case["path"])
        else:
            excluded[case["path"]] = case["expect"]
    return tracked, excluded


# --- test-side git (never the door's runner) ---------------------------------


def git_executable() -> str:
    found = shutil.which("git")
    if not found:  # pragma: no cover - the sandbox provides git
        raise RuntimeError("git is required to build these fixtures")
    return os.path.abspath(found)


def _git_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            "LC_ALL": "C",
            "GIT_AUTHOR_NAME": "Fixture",
            "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
            "GIT_COMMITTER_NAME": "Fixture",
            "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        }
    )
    env.update(extra or {})
    return env


def raw_git(cwd: Path, *args: str, input: bytes | None = None, extra_env: dict[str, str] | None = None) -> str:
    completed = subprocess.run(
        [git_executable(), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", *args],
        cwd=str(cwd),
        input=input,
        stdin=None if input is not None else subprocess.DEVNULL,
        capture_output=True,
        env=_git_env(extra_env),
        timeout=20,
        check=True,
    )
    return completed.stdout.decode("utf-8", "replace").strip()


def history_git(home: Path, *args: str, input: bytes | None = None, extra_env: dict[str, str] | None = None) -> str:
    return raw_git(home, f"--git-dir={home / HISTORY_DIR}", *args, input=input, extra_env=extra_env)


def history_ref(home: Path) -> str | None:
    try:
        return history_git(home, "rev-parse", "--verify", "--quiet", HISTORY_REF) or None
    except subprocess.CalledProcessError:
        return None


def history_commit_count(home: Path) -> int:
    if history_ref(home) is None:
        return 0
    return int(history_git(home, "rev-list", "--count", HISTORY_REF))


def history_tree_paths(home: Path, commit: str) -> list[str]:
    out = history_git(home, "ls-tree", "-r", "--name-only", commit)
    return sorted(line for line in out.splitlines() if line)


def history_changed_paths(home: Path, commit: str) -> list[str]:
    out = history_git(home, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commit)
    return sorted(line for line in out.splitlines() if line)


def history_blob(home: Path, commit: str, path: str) -> bytes:
    completed = subprocess.run(
        [git_executable(), f"--git-dir={home / HISTORY_DIR}", "show", f"{commit}:{path}"],
        cwd=str(home),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        env=_git_env(),
        timeout=20,
        check=True,
    )
    return completed.stdout


def history_message(home: Path, commit: str) -> str:
    return history_git(home, "log", "-1", "--format=%B", commit)


def history_blobs_for(home: Path, path: str) -> list[bytes]:
    out = history_git(home, "log", "--format=%H", HISTORY_REF, "--", path)
    blobs: list[bytes] = []
    for commit in out.splitlines():
        try:
            blobs.append(history_blob(home, commit, path))
        except subprocess.CalledProcessError:
            blobs.append(b"")  # deleted at that commit
    return blobs


def plumbing_commit(
    home: Path,
    path: str,
    text: str,
    message: str,
    *,
    author: tuple[str, str] = ("Fixture", "fixture@example.invalid"),
    update_ref: bool = True,
) -> str:
    """A commit made the way another process would, outside the door."""
    tip = history_ref(home)
    blob = history_git(home, "hash-object", "-w", "--stdin", input=text.encode("utf-8"))
    index = home / HISTORY_DIR / "fixture-index"
    env = {"GIT_INDEX_FILE": str(index)}
    try:
        if tip:
            history_git(home, "read-tree", tip, extra_env=env)
        history_git(home, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", extra_env=env)
        tree = history_git(home, "write-tree", extra_env=env)
    finally:
        index.unlink(missing_ok=True)
    parents = ["-p", tip] if tip else []
    commit = history_git(
        home,
        "commit-tree",
        tree,
        *parents,
        "-m",
        message,
        extra_env={"GIT_AUTHOR_NAME": author[0], "GIT_AUTHOR_EMAIL": author[1]},
    )
    if update_ref:
        history_git(home, "update-ref", HISTORY_REF, commit, *([tip] if tip else []))
    return commit


# --- snapshots ----------------------------------------------------------------


def tree_snapshot(root: Path) -> dict[str, tuple[Any, ...]]:
    """Every entry under root: kind, size, mtime_ns and content hash."""
    snap: dict[str, tuple[Any, ...]] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in sorted(dirnames + filenames):
            full = Path(dirpath) / name
            rel = str(full.relative_to(root))
            st = os.lstat(full)
            if os.path.islink(full):
                snap[rel] = ("link", os.readlink(full))
            elif full.is_dir():
                snap[rel] = ("dir",)
            else:
                snap[rel] = ("file", st.st_size, st.st_mtime_ns, hashlib.sha256(full.read_bytes()).hexdigest())
    return snap


def repo_state(repo: Path) -> dict[str, Any]:
    """What another repository's owner would notice changing."""
    index = repo / ".git" / "index"
    return {
        "head": raw_git(repo, "rev-parse", "HEAD"),
        "index_sha256": hashlib.sha256(index.read_bytes()).hexdigest() if index.exists() else None,
        "staged": raw_git(repo, "diff", "--cached", "--name-status"),
        "refs": raw_git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
        "git_dir": tree_snapshot(repo / ".git"),
    }


# --- Bob's required fixtures ---------------------------------------------------


@dataclass
class StagedWorkFixture:
    outer: Path
    home: Path
    staged_path: str = "notes/staged.txt"


def unrelated_staged_work(tmp_path: Path) -> StagedWorkFixture:
    """A home inside someone else's repository that has staged, uncommitted work."""
    outer = tmp_path / "outer"
    outer.mkdir()
    raw_git(outer, "init", "-q")
    (outer / "README.md").write_text("outer\n", encoding="utf-8")
    raw_git(outer, "add", "README.md")
    raw_git(outer, "commit", "-q", "-m", "outer first")
    (outer / "notes").mkdir()
    (outer / "notes" / "staged.txt").write_text("staged, not committed\n", encoding="utf-8")
    raw_git(outer, "add", "notes/staged.txt")
    home = make_home(outer)
    return StagedWorkFixture(outer=outer, home=home)


def stage_in_history_repository(home: Path, rel: str) -> None:
    """A stray index inside .lens-history with a staged path, as a person might make."""
    raw_git(home, f"--git-dir={home / HISTORY_DIR}", f"--work-tree={home}", "add", "--", rel)


def history_index_state(home: Path) -> tuple[str | None, str]:
    index = home / HISTORY_DIR / "index"
    digest = hashlib.sha256(index.read_bytes()).hexdigest() if index.exists() else None
    staged = raw_git(
        home, f"--git-dir={home / HISTORY_DIR}", f"--work-tree={home}", "diff", "--cached", "--name-only"
    )
    return digest, staged


def path_without_git(tmp_path: Path) -> str:
    """A PATH on which no git can be found."""
    empty = tmp_path / "no-git-bin"
    empty.mkdir(exist_ok=True)
    return str(empty)


def hold_history_lock(home: Path) -> Path:
    """The ref lock another git process holds while it updates history."""
    lock = home / HISTORY_DIR / "refs" / "heads" / "history.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    lock.write_text("0000000000000000000000000000000000000000\n", encoding="utf-8")
    return lock


def lock_fingerprint(lock: Path) -> tuple[bytes, int, int]:
    st = os.lstat(lock)
    return lock.read_bytes(), st.st_mtime_ns, st.st_ino


def write_outside(path: Path, text: str, *, mtime_ns: int | None = None) -> None:
    """Another program writes the page (no Lens save)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if mtime_ns is not None:
        os.utime(path, ns=(mtime_ns, mtime_ns))


@dataclass
class InterceptingRunner:
    """Wraps any runner; `before(subcommand, args)` runs ahead of each call."""

    inner: Any
    before: Callable[[str, tuple[str, ...]], None]
    calls: list[tuple[str, tuple[str, ...]]] = field(default_factory=list)

    def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
        self.calls.append((subcommand, args))
        self.before(subcommand, args)
        return self.inner.run(subcommand, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)


def failing_at(runner: Any, subcommand: str, exc_factory: Callable[[], BaseException]) -> InterceptingRunner:
    """Save succeeds, the commit does not: fail the named git step."""

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand:
            raise exc_factory()

    return InterceptingRunner(runner, before)


@dataclass
class TipMover:
    runner: InterceptingRunner
    competing_commit: str | None = None


def moving_tip_at_update_ref(runner: Any, home: Path, path: str, text: str) -> TipMover:
    """Another writer moves refs/heads/history just before the first update-ref."""
    mover = TipMover(runner=None)  # type: ignore[arg-type]

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-ref" and mover.competing_commit is None:
            mover.competing_commit = plumbing_commit(home, path, text, "Competing writer")

    mover.runner = InterceptingRunner(runner, before)
    return mover
