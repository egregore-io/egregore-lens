"""Fixtures for C45 Story 1 (docs/contracts/nerve-center.md, section 15).

The Nerve Center's history is an ordinary repository, a plain .git at the
project folder's root, that people and agents also use. These builders make
the situations the contract must survive before any door is written: a
parent repository with staged work; a staged change to another page or to
the same page; a commit made outside Lens; another branch or a detached
HEAD; a merge or rebase in progress; a held index.lock or ref lock; hooks,
signing and a missing identity; a missing git; a save whose commit fails;
concurrent and outside edits. After Reviewer's hold at 562f0085 also: a process
death right after a git step (SimulatedCrash, a BaseException), a branch
switch to the same tip just before publication, a mode-only staged change
and a tracked executable page, more than 200 intervening commits, a copied
trailer, a different tree checked out, a linked kind folder, a page ignored
by git, and history entries out of the path, type and size bounds.

Everything is made under the caller's tmp_path. The test-side git below acts
as the person or agent in the folder; it never stands in for the door. The
helpers do not import the door (lens.domains.projects.nerve_history): the
runner wrappers take any runner and the door's exception type from the
caller.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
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
GIT_DIR = ".git"
BRANCH = "main"
BRANCH_REF = "refs/heads/main"
EXCLUDE_BEGIN = "# lens-nerve-center:begin"
EXCLUDE_END = "# lens-nerve-center:end"
PROJECT_ID = "p-nerve-test"
DEFAULT_PAGES = {
    "plans/a.md": "# Plan A\n\nfirst\n",
    "docs/b.md": "# Doc B\n\nfirst\n",
    "reports/c.md": "# Report C\n\nfirst\n",
}
EXTERNAL_AUTHOR = ("moderator", "moderator@agents.example")
HOOK_NAMES = (
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "reference-transaction",
    "post-index-change",
    "pre-auto-gc",
)


# --- homes and the shared tracking cases -------------------------------------


def load_tracking_cases() -> list[dict[str, Any]]:
    data = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    return list(data["cases"])


def make_home(root: Path, pages: dict[str, str] | None = None, project_id: str = PROJECT_ID) -> Path:
    """A project folder at <root>/data/projects/<id>/ with the given pages."""
    home = root / "data" / "projects" / project_id
    home.mkdir(parents=True, exist_ok=True)
    for rel, text in (DEFAULT_PAGES if pages is None else pages).items():
        write_outside(home / rel, text)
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
    """Tracked paths and excluded entries as section 4 lists them."""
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


# --- test-side git: the person or agent in the folder ------------------------


def git_executable() -> str:
    found = shutil.which("git")
    if not found:  # pragma: no cover - the sandbox provides git
        raise RuntimeError("git is required to build these fixtures")
    return os.path.abspath(found)


def _git_env(extra: dict[str, str] | None, identity: bool) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            "LC_ALL": "C",
        }
    )
    if identity:
        env.update(
            {
                "GIT_AUTHOR_NAME": "Fixture",
                "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
                "GIT_COMMITTER_NAME": "Fixture",
                "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
            }
        )
    env.update(extra or {})
    return env


def raw_git(
    cwd: Path,
    *args: str,
    input: bytes | None = None,
    extra_env: dict[str, str] | None = None,
    plain: bool = False,
    identity: bool = True,
) -> str:
    """git as a person runs it. `plain` keeps the repository's hooks and signing."""
    argv = [git_executable()]
    if not plain:
        argv += ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false"]
    completed = subprocess.run(
        [*argv, *args],
        cwd=str(cwd),
        input=input,
        stdin=None if input is not None else subprocess.DEVNULL,
        capture_output=True,
        env=_git_env(extra_env, identity),
        timeout=20,
        check=True,
    )
    return completed.stdout.decode("utf-8", "replace").strip()


def home_git(home: Path, *args: str, extra_env: dict[str, str] | None = None, **kwargs: Any) -> str:
    """git on the folder's own repository only (never walks up)."""
    env = {"GIT_CEILING_DIRECTORIES": str(home.parent), **(extra_env or {})}
    return raw_git(home, f"--git-dir={home / GIT_DIR}", f"--work-tree={home}", *args, extra_env=env, **kwargs)


def init_repository(home: Path) -> str:
    """The folder made a repository by hand, pages committed on main."""
    raw_git(home, "init", "-q", extra_env={"GIT_CEILING_DIRECTORIES": str(home.parent)})
    home_git(home, "symbolic-ref", "HEAD", BRANCH_REF)
    home_git(home, "add", "--", *sorted(DEFAULT_PAGES))
    home_git(home, "commit", "-q", "-m", "first, by hand")
    return branch_tip(home) or ""


def branch_tip(home: Path, branch: str = BRANCH) -> str | None:
    try:
        return home_git(home, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}") or None
    except subprocess.CalledProcessError:
        return None


def head_ref(home: Path) -> str | None:
    """refs/heads/<name> when HEAD is on a branch, None when detached."""
    try:
        return home_git(home, "symbolic-ref", "-q", "HEAD") or None
    except subprocess.CalledProcessError:
        return None


def head_commit(home: Path) -> str:
    return home_git(home, "rev-parse", "HEAD")


def commit_count(home: Path, branch: str = BRANCH) -> int:
    if branch_tip(home, branch) is None:
        return 0
    return int(home_git(home, "rev-list", "--count", f"refs/heads/{branch}"))


def tree_paths(home: Path, commit: str) -> list[str]:
    out = home_git(home, "ls-tree", "-r", "--name-only", commit)
    return sorted(line for line in out.splitlines() if line)


def changed_paths(home: Path, commit: str) -> list[str]:
    out = home_git(home, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commit)
    return sorted(line for line in out.splitlines() if line)


def parent_of(home: Path, commit: str) -> str | None:
    out = home_git(home, "log", "-1", "--format=%P", commit)
    return out.split()[0] if out else None


def blob_at(home: Path, commit: str, path: str) -> bytes:
    completed = subprocess.run(
        [git_executable(), f"--git-dir={home / GIT_DIR}", "show", f"{commit}:{path}"],
        cwd=str(home),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        env=_git_env({"GIT_CEILING_DIRECTORIES": str(home.parent)}, True),
        timeout=20,
        check=True,
    )
    return completed.stdout


def blob_id_at(home: Path, commit: str, path: str) -> str:
    return home_git(home, "rev-parse", f"{commit}:{path}")


def message_of(home: Path, commit: str) -> str:
    return home_git(home, "log", "-1", "--format=%B", commit)


def author_name(home: Path, commit: str) -> str:
    return home_git(home, "log", "-1", "--format=%an", commit)


def blobs_for(home: Path, path: str, branch: str = BRANCH) -> list[bytes]:
    out = home_git(home, "log", "--format=%H", f"refs/heads/{branch}", "--", path)
    blobs: list[bytes] = []
    for commit in out.splitlines():
        try:
            blobs.append(blob_at(home, commit, path))
        except subprocess.CalledProcessError:
            blobs.append(b"")  # deleted at that commit
    return blobs


def is_ancestor(home: Path, older: str, newer: str) -> bool:
    try:
        home_git(home, "merge-base", "--is-ancestor", older, newer)
        return True
    except subprocess.CalledProcessError:
        return False


# --- the index, as a person sees it -------------------------------------------


def index_entry(home: Path, rel: str) -> str | None:
    """The stage-0 blob for rel, "conflict" when it has stages, None when absent."""
    out = home_git(home, "ls-files", "-s", "--", rel)
    if not out:
        return None
    stages = {line.split()[2]: line.split()[1] for line in out.splitlines()}
    return stages.get("0", "conflict")


def index_listing(home: Path) -> dict[str, str]:
    out = home_git(home, "ls-files", "-s")
    listing: dict[str, str] = {}
    for line in out.splitlines():
        meta, path = line.split("\t", 1)
        listing[f"{path}:{meta.split()[2]}"] = meta.split()[1]
    return listing


def index_digest(home: Path) -> str | None:
    index = home / GIT_DIR / "index"
    return hashlib.sha256(index.read_bytes()).hexdigest() if index.exists() else None


def stage(home: Path, rel: str, text: str) -> None:
    """A person edits a page and stages it with git add."""
    write_outside(home / rel, text)
    home_git(home, "add", "--", rel)


def staged_names(home: Path) -> list[str]:
    out = home_git(home, "diff", "--cached", "--name-only")
    return sorted(line for line in out.splitlines() if line)


def status_porcelain(home: Path) -> str:
    return home_git(home, "status", "--porcelain=v1", "--untracked-files=all")


def outside_commit(home: Path, rel: str, text: str, author: tuple[str, str] = EXTERNAL_AUTHOR, message: str = "edited outside Lens") -> str:
    """Someone commits a page directly in the folder."""
    stage(home, rel, text)
    home_git(home, "commit", "-q", "-m", message, f"--author={author[0]} <{author[1]}>")
    return branch_tip(home) or ""


def plumbing_commit(
    home: Path,
    path: str,
    text: str,
    message: str,
    *,
    author: tuple[str, str] = ("Fixture", "fixture@example.invalid"),
    update_ref: bool = True,
) -> str:
    """A commit made the way another process would, without the real index."""
    tip = branch_tip(home)
    blob = home_git(home, "hash-object", "-w", "--stdin", input=text.encode("utf-8"))
    index = home / GIT_DIR / "fixture-index"
    env = {"GIT_INDEX_FILE": str(index)}
    try:
        if tip:
            home_git(home, "read-tree", tip, extra_env=env)
        home_git(home, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", extra_env=env)
        tree = home_git(home, "write-tree", extra_env=env)
    finally:
        index.unlink(missing_ok=True)
    parents = ["-p", tip] if tip else []
    commit = home_git(
        home,
        "commit-tree",
        tree,
        *parents,
        "-m",
        message,
        extra_env={"GIT_AUTHOR_NAME": author[0], "GIT_AUTHOR_EMAIL": author[1]},
    )
    if update_ref:
        home_git(home, "update-ref", BRANCH_REF, commit, *([tip] if tip else []))
    return commit


# --- branch, operation and lock states -----------------------------------------


def switch_branch(home: Path, name: str = "other") -> None:
    home_git(home, "switch", "-q", "-c", name)


def detach_head(home: Path) -> None:
    home_git(home, "switch", "-q", "--detach")


def start_conflicting_merge(home: Path, rel: str = "docs/b.md") -> Path:
    """A merge stopped on a conflict in rel; returns MERGE_HEAD."""
    home_git(home, "switch", "-q", "-c", "side")
    stage(home, rel, "side\n")
    home_git(home, "commit", "-q", "-m", "side change")
    home_git(home, "switch", "-q", BRANCH)
    stage(home, rel, "main\n")
    home_git(home, "commit", "-q", "-m", "main change")
    try:
        home_git(home, "merge", "-q", "side")
    except subprocess.CalledProcessError:
        pass
    merge_head = home / GIT_DIR / "MERGE_HEAD"
    if not merge_head.exists():  # pragma: no cover - the fixture must conflict
        raise RuntimeError("the merge did not stop on a conflict")
    return merge_head


def simulate_rebase_in_progress(home: Path) -> Path:
    """The state folder git leaves while a rebase is stopped."""
    tip = branch_tip(home) or ""
    state = home / GIT_DIR / "rebase-merge"
    state.mkdir()
    (state / "head-name").write_text(BRANCH_REF + "\n", encoding="utf-8")
    (state / "onto").write_text(tip + "\n", encoding="utf-8")
    (state / "orig-head").write_text(tip + "\n", encoding="utf-8")
    return state


def hold_index_lock(home: Path) -> Path:
    lock = home / GIT_DIR / "index.lock"
    lock.write_bytes(b"held by another git process\n")
    return lock


def hold_ref_lock(home: Path) -> Path:
    lock = home / GIT_DIR / "refs" / "heads" / f"{BRANCH}.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    lock.write_text("0" * 40 + "\n", encoding="utf-8")
    return lock


def lock_fingerprint(lock: Path) -> tuple[bytes, int, int]:
    st = os.lstat(lock)
    return lock.read_bytes(), st.st_mtime_ns, st.st_ino


def _script(path: Path, body: str) -> None:
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def install_failing_hooks(home: Path, marker_dir: Path) -> dict[str, bytes]:
    """Hooks that record that they ran and then fail."""
    marker_dir.mkdir(parents=True, exist_ok=True)
    hooks = home / GIT_DIR / "hooks"
    hooks.mkdir(exist_ok=True)
    for name in HOOK_NAMES:
        _script(hooks / name, f'echo "{name}" >> "{marker_dir / "ran"}"\nexit 1\n')
    return {name: (hooks / name).read_bytes() for name in HOOK_NAMES}


def configure_signing_and_no_identity(home: Path, marker_dir: Path) -> None:
    """Signing on with a signer that fails; identity only from config, and none set."""
    marker_dir.mkdir(parents=True, exist_ok=True)
    signer = marker_dir / "fake-gpg"
    _script(signer, f'echo gpg >> "{marker_dir / "ran"}"\nexit 1\n')
    home_git(home, "config", "--local", "commit.gpgSign", "true")
    home_git(home, "config", "--local", "gpg.program", str(signer))
    home_git(home, "config", "--local", "user.useConfigOnly", "true")
    for key in ("user.name", "user.email"):
        try:
            home_git(home, "config", "--local", "--unset", key)
        except subprocess.CalledProcessError:
            pass


# --- snapshots ----------------------------------------------------------------


def tree_snapshot(root: Path) -> dict[str, tuple[Any, ...]]:
    """Every entry under root: kind, permission bits, and for files size, mtime_ns and content hash."""
    snap: dict[str, tuple[Any, ...]] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in sorted(dirnames + filenames):
            full = Path(dirpath) / name
            rel = str(full.relative_to(root))
            st = os.lstat(full)
            if os.path.islink(full):
                snap[rel] = ("link", os.readlink(full))
            elif full.is_dir():
                snap[rel] = ("dir", stat.S_IMODE(st.st_mode))
            else:
                snap[rel] = (
                    "file", stat.S_IMODE(st.st_mode), st.st_size, st.st_mtime_ns,
                    hashlib.sha256(full.read_bytes()).hexdigest(),
                )
    return snap


def repo_state(repo: Path) -> dict[str, Any]:
    """What another repository's owner would notice changing."""
    return {
        "head": raw_git(repo, "rev-parse", "HEAD"),
        "staged": raw_git(repo, "diff", "--cached", "--name-status"),
        "refs": raw_git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
        "git_dir": tree_snapshot(repo / ".git"),
    }


# --- Reviewer's required fixtures -----------------------------------------------------


@dataclass
class ParentRepositoryFixture:
    outer: Path
    home: Path
    staged_path: str = "notes/staged.txt"


def parent_repository_with_staged_work(tmp_path: Path) -> ParentRepositoryFixture:
    """A project folder inside someone else's repository that has staged work."""
    outer = tmp_path / "outer"
    outer.mkdir()
    raw_git(outer, "init", "-q")
    write_outside(outer / "README.md", "outer\n")
    raw_git(outer, "add", "README.md")
    raw_git(outer, "commit", "-q", "-m", "outer first")
    write_outside(outer / "notes" / "staged.txt", "staged, not committed\n")
    raw_git(outer, "add", "notes/staged.txt")
    home = make_home(outer)
    return ParentRepositoryFixture(outer=outer, home=home)


def path_without_git(tmp_path: Path) -> str:
    """A PATH on which no git can be found."""
    empty = tmp_path / "no-git-bin"
    empty.mkdir(exist_ok=True)
    return str(empty)


def write_outside(path: Path, text: str, *, mtime_ns: int | None = None) -> None:
    """Another program writes the file (no Lens save)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if mtime_ns is not None:
        os.utime(path, ns=(mtime_ns, mtime_ns))


class SimulatedCrash(BaseException):
    """The process dies here. A BaseException, so the door cannot turn it into an outcome."""


def _no_op(_sub: str, _args: tuple[str, ...]) -> None:
    return None


@dataclass
class InterceptingRunner:
    """Wraps any runner; `before` runs ahead of each call and `after` once it returned."""

    inner: Any
    before: Callable[[str, tuple[str, ...]], None] = _no_op
    after: Callable[[str, tuple[str, ...]], None] = _no_op
    calls: list[tuple[str, tuple[str, ...]]] = field(default_factory=list)

    def run(self, subcommand: str, *args: str, **kwargs: Any) -> bytes:
        self.calls.append((subcommand, args))
        self.before(subcommand, args)
        out = self.inner.run(subcommand, *args, **kwargs)
        self.after(subcommand, args)
        return out

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)


def crash_after(runner: Any, subcommand: str) -> InterceptingRunner:
    """The process dies right after the named git step succeeded (once)."""
    fired: list[bool] = []

    def after(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand and not fired:
            fired.append(True)
            raise SimulatedCrash(f"died after {subcommand}")

    return InterceptingRunner(runner, after=after)


def crash_before(runner: Any, subcommand: str) -> InterceptingRunner:
    """The process dies right before the named git step would run (once)."""
    fired: list[bool] = []

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand and not fired:
            fired.append(True)
            raise SimulatedCrash(f"died before {subcommand}")

    return InterceptingRunner(runner, before=before)


def lost_result_after(runner: Any, subcommand: str, exc_factory: Callable[[], BaseException]) -> InterceptingRunner:
    """The named step ran and succeeded, but its result is lost: an error is raised instead (once)."""
    fired: list[bool] = []

    def after(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand and not fired:
            fired.append(True)
            raise exc_factory()

    return InterceptingRunner(runner, after=after)


def switch_before(runner: Any, home: Path, subcommand: str, branch: str = "other") -> InterceptingRunner:
    """A person switches to a new branch at the same tip just before the named step."""
    fired: list[bool] = []

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand and not fired:
            fired.append(True)
            switch_branch(home, branch)

    return InterceptingRunner(runner, before=before)


def failing_at(runner: Any, subcommand: str, exc_factory: Callable[[], BaseException]) -> InterceptingRunner:
    """Save succeeds, the commit does not: fail the named git step."""

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand:
            raise exc_factory()

    return InterceptingRunner(runner, before=before)


@dataclass
class TipMover:
    runner: InterceptingRunner
    competing_commit: str | None = None


def moving_tip_at_update_ref(runner: Any, home: Path, path: str, text: str) -> TipMover:
    """Another writer moves the branch just before Lens's first update-ref."""
    mover = TipMover(runner=None)  # type: ignore[arg-type]

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == "update-ref" and mover.competing_commit is None:
            mover.competing_commit = plumbing_commit(home, path, text, "Competing writer")

    mover.runner = InterceptingRunner(runner, before=before)
    return mover


# --- more situations Reviewer required (hold at 562f0085) ----------------------------


def tree_entry(home: Path, commit: str, path: str) -> tuple[str, str, str] | None:
    """(mode, type, object) of path at commit, or None."""
    out = home_git(home, "ls-tree", commit, "--", path)
    if not out:
        return None
    meta, _name = out.split("\t", 1)
    mode, kind, obj = meta.split()
    return mode, kind, obj


def index_rows(home: Path, rel: str) -> list[tuple[str, str, str]]:
    """Every index row for rel as (stage, mode, blob)."""
    out = home_git(home, "ls-files", "-s", "--", rel)
    rows = []
    for line in out.splitlines():
        meta, _path = line.split("\t", 1)
        mode, blob, stage_no = meta.split()
        rows.append((stage_no, mode, blob))
    return sorted(rows)


def commit_executable_page(home: Path, rel: str = "plans/a.md") -> str:
    """A person makes a tracked page executable and commits that."""
    page = home / rel
    page.chmod(page.stat().st_mode | stat.S_IXUSR)
    home_git(home, "update-index", "--chmod=+x", "--", rel)
    home_git(home, "commit", "-q", "-m", "make it executable")
    return branch_tip(home) or ""


def stage_mode_only(home: Path, rel: str = "plans/a.md") -> None:
    """A person stages only an executable-bit change: same blob, new mode."""
    home_git(home, "update-index", "--chmod=+x", "--", rel)


def copied_trailer_commit(home: Path, rel: str, text: str, action_id: str) -> str:
    """Someone commits with Lens's trailers and Lens's author copied into it."""
    stage(home, rel, text)
    message = (
        "Saved in Lens\n\n"
        f"Lens-Source: save\nLens-Writer: local_user\nLens-Path: {rel}\nLens-Action: {action_id}\n"
    )
    home_git(home, "commit", "-q", "-m", message, "--author=Local user <local-user@lens.invalid>")
    return branch_tip(home) or ""


def many_outside_commits(home: Path, count: int, rel: str = "docs/b.md") -> str:
    """count commits on the history branch in one git fast-import (the real index is not touched)."""
    tip = branch_tip(home)
    parts: list[bytes] = []
    for n in range(count):
        body = f"# outside {n}\n".encode()
        msg = f"outside commit {n}\n".encode()
        parts.append(b"commit " + BRANCH_REF.encode() + b"\n")
        parts.append(b"author moderator <moderator@agents.example> 1795500000 +0000\n")
        parts.append(b"committer moderator <moderator@agents.example> 1795500000 +0000\n")
        parts.append(b"data %d\n" % len(msg) + msg)
        if n == 0 and tip:
            parts.append(b"from " + tip.encode() + b"\n")
        parts.append(b"M 100644 inline " + rel.encode() + b"\n")
        parts.append(b"data %d\n" % len(body) + body + b"\n")
    home_git(home, "fast-import", "--quiet", input=b"".join(parts))
    return branch_tip(home) or ""


def checkout_branch_with_different_tree(home: Path, rel: str = "plans/a.md", branch: str = "other") -> str:
    """A branch where rel differs; the person switches to it (the file on disk changes)."""
    home_git(home, "switch", "-q", "-c", branch)
    stage(home, rel, "# a different tree\n")
    home_git(home, "commit", "-q", "-m", "other branch content")
    return branch_tip(home, branch) or ""


def switch_to(home: Path, branch: str) -> None:
    home_git(home, "switch", "-q", branch)


def link_kind_directory(home: Path, outside: Path, folder: str = "docs") -> Path:
    """The kind folder is a symbolic link to pages that live elsewhere."""
    outside.mkdir(parents=True, exist_ok=True)
    write_outside(outside / "elsewhere.md", "# lives outside the project\n")
    target = home / folder
    if target.exists():
        shutil.rmtree(target)
    os.symlink(outside, target)
    return target


def ignore_page_by_git(home: Path, rel: str = "plans/secret.md") -> None:
    """A person's own .gitignore inside the kind folder ignores one page."""
    folder, name = rel.split("/", 1)
    write_outside(home / folder / ".gitignore", name + "\n")
    write_outside(home / rel, "# a page the person keeps out of git\n")


def out_of_bounds_history(home: Path) -> tuple[str, str]:
    """Commits where plans/a.md is a symbolic link, and docs/b.md is over the size bound."""
    tip = branch_tip(home)
    index = home / GIT_DIR / "fixture-index"
    env = {"GIT_INDEX_FILE": str(index)}
    link_blob = home_git(home, "hash-object", "-w", "--stdin", input=b"../elsewhere.md")
    try:
        home_git(home, "read-tree", tip or "", extra_env=env)
        home_git(home, "update-index", "--add", "--cacheinfo", f"120000,{link_blob},plans/a.md", extra_env=env)
        tree = home_git(home, "write-tree", extra_env=env)
    finally:
        index.unlink(missing_ok=True)
    link_commit = home_git(home, "commit-tree", tree, "-p", tip or "", "-m", "a page became a link")
    home_git(home, "update-ref", BRANCH_REF, link_commit, tip or "")
    big = b"a" * (2 * 1024 * 1024 + 1)
    big_blob = home_git(home, "hash-object", "-w", "--stdin", input=big)
    try:
        home_git(home, "read-tree", link_commit, extra_env=env)
        home_git(home, "update-index", "--add", "--cacheinfo", f"100644,{big_blob},docs/b.md", extra_env=env)
        tree = home_git(home, "write-tree", extra_env=env)
    finally:
        index.unlink(missing_ok=True)
    big_commit = home_git(home, "commit-tree", tree, "-p", link_commit, "-m", "a page grew too large")
    home_git(home, "update-ref", BRANCH_REF, big_commit, link_commit)
    return link_commit, big_commit


# --- a paused publisher in a second process (Reviewer's hold at 2fc128fe, point 1) ---------

_PAUSED_CHILD = r'''
import json, os, sys, time
from pathlib import Path

mode, home, rel, text, action_id, pause_at, signals = sys.argv[1:8]
home, signals = Path(home), Path(signals)


def pause() -> None:
    (signals / "paused").write_text(str(os.getpid()))
    deadline = time.monotonic() + 30
    while not (signals / "resume").exists():
        if time.monotonic() > deadline:
            sys.exit(3)
        time.sleep(0.02)


if mode == "dummy":
    pause()
    print(json.dumps({"state": "dummy"}))
    sys.exit(0)

import lens.domains.projects.nerve_history as nh

where, sub = pause_at.split(":", 1)

if sub.startswith("_"):  # a named step of the door itself, such as _append_ledger
    original = getattr(nh, sub)

    def paused_step(*args, **kwargs):
        if where == "before":
            pause()
        out = original(*args, **kwargs)
        if where == "after":
            pause()
        return out

    setattr(nh, sub, paused_step)


class Pausing:
    def __init__(self, inner):
        self.inner = inner

    def run(self, subcommand, *args, **kwargs):
        if where == "before" and subcommand == sub:
            pause()
        out = self.inner.run(subcommand, *args, **kwargs)
        if where == "after" and subcommand == sub:
            pause()
        return out

    def __getattr__(self, name):
        return getattr(self.inner, name)


runner = Pausing(nh.GitRunner(home))
base = nh.save_base(home, rel, runner=runner)
(home / rel).write_text(text, encoding="utf-8")
outcome = nh.capture_save(
    home, rel, text.encode("utf-8"), action_id=action_id, saved_at_ms=1795500000000,
    writer=nh.Writer("local_user"), base=base, runner=runner,
)
print(json.dumps({"state": outcome.state, "commit": outcome.commit, "reason": outcome.reason}))
'''


@dataclass
class PausedPublisher:
    process: subprocess.Popen
    signals: Path

    def wait_paused(self, timeout: float = 20.0) -> None:
        """Returns once the child is paused; re-raises the child's missing-door error as ours."""
        import time

        deadline = time.monotonic() + timeout
        while not (self.signals / "paused").exists():
            code = self.process.poll()
            if code is not None:
                _out, err = self.process.communicate()
                text = err.decode("utf-8", "replace")
                if "ModuleNotFoundError" in text and "nerve_history" in text:
                    raise ModuleNotFoundError(
                        "No module named 'lens.domains.projects.nerve_history'",
                        name="lens.domains.projects.nerve_history",
                    )
                raise RuntimeError(f"paused publisher exited {code}: {text[-2000:]}")
            if time.monotonic() > deadline:
                self.process.kill()
                raise RuntimeError("paused publisher never paused")
            time.sleep(0.02)

    def resume(self) -> dict[str, Any]:
        (self.signals / "resume").write_text("go")
        out, err = self.process.communicate(timeout=30)
        if self.process.returncode != 0:
            raise RuntimeError(err.decode("utf-8", "replace")[-2000:])
        return json.loads(out.decode("utf-8").strip().splitlines()[-1])


def start_paused_publisher(
    home: Path,
    work: Path,
    *,
    rel: str = "plans/a.md",
    text: str = "# saved by a paused publisher\n",
    action_id: str = "act-paused",
    pause_at: str = "before:update-ref",
    mode: str = "door",
) -> PausedPublisher:
    """A second Python process that saves a page and pauses at the named point.

    pause_at is "before:<git step>", "after:<git step>", or the same around a
    named step of the door ("before:_append_ledger"). mode "door" runs the
    real door; mode "dummy" only exercises the pause and resume signals (the
    fixture's self-test).
    """
    import sys

    work.mkdir(parents=True, exist_ok=True)
    script = work / "paused_publisher.py"
    script.write_text(_PAUSED_CHILD, encoding="utf-8")
    signals = work / "signals"
    signals.mkdir(exist_ok=True)
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join(p for p in sys.path if p)
    process = subprocess.Popen(
        [sys.executable, "-B", str(script), mode, str(home), rel, text, action_id, pause_at, str(signals)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        cwd=str(work),
    )
    return PausedPublisher(process=process, signals=signals)


# --- Reviewer's hold at e051ac72 ----------------------------------------------------------


def lost_result_after_reset(runner: Any, home: Path, exc_factory: Callable[[], BaseException]) -> InterceptingRunner:
    """update-ref moves main old -> new; independent plumbing moves it new -> old; the reply is lost.

    The read-back then shows the OLD tip although the move happened.
    """
    fired: list[bool] = []

    def after(sub: str, args: tuple[str, ...]) -> None:
        if sub == "update-ref" and not fired:
            fired.append(True)
            new, old = args[-2], args[-1]
            if old and set(old) != {"0"}:
                home_git(home, "update-ref", BRANCH_REF, old, new)
            raise exc_factory()

    return InterceptingRunner(runner, after=after)


def sentinel_after(runner: Any, home: Path, subcommand: str) -> InterceptingRunner:
    """Right after the named step (the last git step before publication), an empty .git folder appears."""
    fired: list[bool] = []

    def after(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand and not fired:
            fired.append(True)
            (home / GIT_DIR).mkdir()

    return InterceptingRunner(runner, after=after)


def rewind_main(home: Path, to: str) -> None:
    """Someone moves main back to an older commit with plumbing."""
    home_git(home, "update-ref", BRANCH_REF, to)


def payload_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# --- Reviewer's hold at 234b95f0 ----------------------------------------------------------


def _tree_with(home: Path, parent: str, changes: dict[str, str]) -> str:
    index = home / GIT_DIR / "fixture-index"
    env = {"GIT_INDEX_FILE": str(index)}
    try:
        home_git(home, "read-tree", parent, extra_env=env)
        for path, text in changes.items():
            blob = home_git(home, "hash-object", "-w", "--stdin", input=text.encode("utf-8"))
            home_git(home, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", extra_env=env)
        return home_git(home, "write-tree", extra_env=env)
    finally:
        index.unlink(missing_ok=True)


def _commit(home: Path, tree: str, parents: list[str], message: str) -> str:
    args = [arg for parent in parents for arg in ("-p", parent)]
    return home_git(
        home, "commit-tree", tree, *args, "-m", message,
        extra_env={"GIT_AUTHOR_NAME": EXTERNAL_AUTHOR[0], "GIT_AUTHOR_EMAIL": EXTERNAL_AUTHOR[1]},
    )


def merge_hiding_a_change(home: Path, page: str = "plans/a.md", other: str = "docs/b.md") -> dict[str, str]:
    """From the current tip (page = Y): main changes page to Z; a side branch keeps Y and changes
    another page; a merge takes the side's tree, so page is Y again. `git log <tip>..main -- page`
    then prints nothing although the main line went Y, Z, Y. main is moved to the merge; the real
    index is not touched."""
    base = branch_tip(home) or ""
    z = _commit(home, _tree_with(home, base, {page: "# Z, changed on main\n"}), [base], "main changes the page")
    side_tree = _tree_with(home, base, {other: "# a side branch change\n"})
    s = _commit(home, side_tree, [base], "the side keeps the page")
    m = _commit(home, side_tree, [z, s], "the merge takes the side's version")
    home_git(home, "update-ref", BRANCH_REF, m, base)
    return {"base": base, "z": z, "side": s, "merge": m}


def failing_at_call(runner: Any, subcommand: str, nth: int, exc_factory: Callable[[], BaseException]) -> InterceptingRunner:
    """Fail only the nth call of the named step (1-based)."""
    seen: list[int] = [0]

    def before(sub: str, _args: tuple[str, ...]) -> None:
        if sub == subcommand:
            seen[0] += 1
            if seen[0] == nth:
                raise exc_factory()

    return InterceptingRunner(runner, before=before)


# --- first implementation pin: the read-only inventory ---------------------------------


def tree_digest(root: Path) -> str:
    """One hash of everything under root: names, kinds, sizes, mtimes, bytes and link targets.

    Covers any repository inside root, its index and any lock file.
    """
    snap = tree_snapshot(root)
    return hashlib.sha256(json.dumps(snap, sort_keys=True).encode("utf-8")).hexdigest()


def leave_interrupted_setup(home: Path) -> Path:
    """What a set-up that died before publication leaves: a temporary sibling of .git."""
    leftover = home / ".git.lens-tmp-7f3a9c"
    (leftover / "lens").mkdir(parents=True)
    (leftover / "lens" / "enrolling").write_text("attempt 7f3a9c\n", encoding="utf-8")
    (leftover / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    return leftover


# --- Reviewer's hold at 83254fbe (CP1 inventory) ----------------------------------------------


LENS_REPOSITORY_ID = "0123456789abcdef0123456789abcdef"


def lens_made_unborn_repository(home: Path, *, format_text: str | None = None, branch: str | None = "main\n",
                                head: bool = True) -> Path:
    """What Lens's own set-up leaves: a plain repository, unborn main, no index, no commit, plus .git/lens.

    The keyword arguments break one part of the identity at a time, for the refusal controls.
    """
    raw_git(home, "init", "-q", extra_env={"GIT_CEILING_DIRECTORIES": str(home.parent)})
    home_git(home, "symbolic-ref", "HEAD", BRANCH_REF)
    lens = home / GIT_DIR / "lens"
    lens.mkdir()
    (lens / "format").write_text(
        f"lens.nerve_history.v1 {LENS_REPOSITORY_ID}\n" if format_text is None else format_text, encoding="utf-8"
    )
    if branch is not None:
        (lens / "branch").write_text(branch, encoding="utf-8")
    if not head:
        (home / GIT_DIR / "HEAD").unlink()
    return home / GIT_DIR


def many_pages(folder: Path, count: int) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for n in range(count):
        (folder / f"p{n}.md").write_bytes(b"")


# --- second implementation pin: set-up and enrollment (Reviewer, after CP1 passed at 07df00f9) ------

# Section 3's block, copied from the contract text, not from the door.
EXCLUDE_RULES = (
    "/*",
    "!/plans/",
    "!/docs/",
    "!/reports/",
    "!/templates/",
    "/plans/*",
    "/docs/*",
    "/reports/*",
    "/templates/*",
    "!/plans/*.md",
    "!/docs/*.md",
    "!/reports/*.md",
    "!/templates/*.md",
    "/plans/*.md/",
    "/docs/*.md/",
    "/reports/*.md/",
    "/templates/*.md/",
    "/plans/.*",
    "/docs/.*",
    "/reports/.*",
    "/templates/.*",
    "/plans/index.md",
)
EXPECTED_EXCLUDE_BLOCK = "\n".join((EXCLUDE_BEGIN, *EXCLUDE_RULES, EXCLUDE_END)) + "\n"
UNKNOWN_WRITER = ("Unknown writer", "unknown@lens.invalid")
LENS_COMMITTER = ("Lens", "lens@lens.invalid")


def git_bytes(home: Path, *args: str) -> bytes:
    """Independent test-side git on the folder's own repository: raw stdout bytes, nothing stripped."""
    completed = subprocess.run(
        [git_executable(), "-c", "core.hooksPath=/dev/null", f"--git-dir={home / GIT_DIR}", f"--work-tree={home}", *args],
        cwd=str(home),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        env=_git_env({"GIT_CEILING_DIRECTORIES": str(home.parent)}, True),
        timeout=20,
        check=True,
    )
    return completed.stdout


def tree_entries(home: Path, commit: str) -> dict[str, tuple[str, str, str]]:
    """The commit's whole tree, recursively, as git reads it: path -> (mode, type, object)."""
    entries: dict[str, tuple[str, str, str]] = {}
    for record in git_bytes(home, "ls-tree", "-r", "-z", "--full-tree", commit).split(b"\0"):
        if record:
            meta, path = record.split(b"\t", 1)
            mode, kind, oid = meta.decode("ascii").split()
            entries[path.decode("utf-8")] = (mode, kind, oid)
    return entries


def base_stage_index(home: Path) -> dict[str, tuple[str, str]]:
    """The real index as git reads it: path -> (mode, object). An entry at any other stage raises."""
    rows: dict[str, tuple[str, str]] = {}
    for record in git_bytes(home, "ls-files", "-s", "-z").split(b"\0"):
        if record:
            meta, path = record.split(b"\t", 1)
            mode, oid, stage_no = meta.decode("ascii").split()
            if stage_no != "0":
                raise AssertionError(f"{path!r} is in the index at stage {stage_no}")
            rows[path.decode("utf-8")] = (mode, oid)
    return rows


def blob_bytes(home: Path, oid: str) -> bytes:
    return git_bytes(home, "cat-file", "blob", oid)


def commit_object(home: Path, commit: str) -> str:
    """The raw commit object: headers (author, committer, any gpgsig) and message."""
    return git_bytes(home, "cat-file", "commit", commit).decode("utf-8")


def approved_pages(home: Path, paths: list[str] | set[str]) -> dict[str, tuple[str, bytes]]:
    """What a person reviewed, read straight from the files: path -> (git mode, bytes)."""
    pages: dict[str, tuple[str, bytes]] = {}
    for rel in sorted(paths):
        st = os.lstat(home / rel)
        pages[rel] = ("100755" if st.st_mode & stat.S_IXUSR else "100644", (home / rel).read_bytes())
    return pages


def make_executable(home: Path, rel: str) -> None:
    path = home / rel
    os.chmod(path, stat.S_IMODE(os.lstat(path).st_mode) | 0o111)


def temporary_siblings(home: Path) -> list[str]:
    return sorted(entry.name for entry in home.iterdir() if entry.name.startswith(".git.lens-tmp-"))


LATE_GIT_KINDS = ("empty_folder", "file", "repository", "link")


def late_git(home: Path, kind: str) -> None:
    """Someone else makes <home>/.git while Lens is preparing its own."""
    target = home / GIT_DIR
    if kind == "empty_folder":
        target.mkdir()
    elif kind == "file":
        target.write_text("gitdir: /somewhere/else\n", encoding="utf-8")
    elif kind == "repository":
        raw_git(home, "init", "-q", extra_env={"GIT_CEILING_DIRECTORIES": str(home.parent)})
    elif kind == "link":
        os.symlink(home.parent / "a-repository-elsewhere", target)
    else:  # pragma: no cover - a malformed kind is a fixture bug
        raise ValueError(kind)


@dataclass
class CallerEnvironment:
    """A caller whose own git setup would leak into Lens's repository if Lens inherited it."""

    env: dict[str, str]
    markers: Path
    files: list[Path]
    elsewhere: Path


def _marker_script(path: Path, marker: Path, tail: str) -> None:
    _script(path, f'echo "$0" >> "{marker}"\n{tail}\n')


def poisoned_caller(tmp_path: Path) -> CallerEnvironment:
    """Hooks, templates, signing, filters, global ignores and a git dir elsewhere, in every place git looks.

    Every hook, the signing program, the filter and the fsmonitor append to
    one marker file, so the test can say none of them ran. The global and XDG
    ignore lists ignore every .md file, and the template's info/exclude does
    too, so a leak defers every page.
    """
    root = tmp_path / "caller"
    markers = root / "markers"
    markers.mkdir(parents=True)
    marker = markers / "ran"
    hooks = root / "hooks"
    template = root / "template"
    for directory in (hooks, template / "hooks", template / "info"):
        directory.mkdir(parents=True)
    for name in HOOK_NAMES:
        _marker_script(hooks / name, marker, "exit 1")
        _marker_script(template / "hooks" / name, marker, "exit 1")
    (template / "info" / "exclude").write_text("*.md\n", encoding="utf-8")
    gpg = root / "gpg"
    _marker_script(gpg, marker, "exit 1")
    clean = root / "clean"
    _marker_script(clean, marker, "echo FILTERED")
    fsmonitor = root / "fsmonitor"
    _marker_script(fsmonitor, marker, "exit 1")
    ignore_all = root / "ignore-all"
    ignore_all.write_text("*.md\n", encoding="utf-8")
    config = (
        "[user]\n\tname = Caller Person\n\temail = caller@example.invalid\n"
        f"[core]\n\thooksPath = {hooks}\n\tautocrlf = true\n\texcludesFile = {ignore_all}\n"
        f"\tfsmonitor = {fsmonitor}\n\tattributesFile = {root / 'attributes'}\n"
        f"[init]\n\ttemplateDir = {template}\n\tdefaultBranch = trunk\n"
        f"[commit]\n\tgpgSign = true\n[tag]\n\tgpgSign = true\n[gpg]\n\tprogram = {gpg}\n"
        f'[filter "lensprobe"]\n\tclean = {clean}\n\tsmudge = {clean}\n\trequired = true\n'
    )
    (root / "attributes").write_text("*.md filter=lensprobe text eol=crlf\n", encoding="utf-8")
    home_dir = root / "home"
    xdg = root / "xdg"
    (xdg / "git").mkdir(parents=True)
    home_dir.mkdir()
    (home_dir / ".gitconfig").write_text(config, encoding="utf-8")
    (xdg / "git" / "config").write_text(config, encoding="utf-8")
    (xdg / "git" / "ignore").write_text("*.md\n", encoding="utf-8")
    (xdg / "git" / "attributes").write_text("*.md filter=lensprobe text eol=crlf\n", encoding="utf-8")
    system = root / "system-gitconfig"
    system.write_text(config, encoding="utf-8")
    elsewhere = root / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "keep.txt").write_text("someone else's folder\n", encoding="utf-8")
    env = {
        "HOME": str(home_dir),
        "XDG_CONFIG_HOME": str(xdg),
        "GIT_CONFIG_SYSTEM": str(system),
        "GIT_CONFIG_NOSYSTEM": "0",
        "GIT_CONFIG_GLOBAL": str(home_dir / ".gitconfig"),
        "GIT_CONFIG_PARAMETERS": f"'core.hookspath'='{hooks}'",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "commit.gpgSign",
        "GIT_CONFIG_VALUE_0": "true",
        "GIT_TEMPLATE_DIR": str(template),
        "GIT_DIR": str(elsewhere / ".git"),
        "GIT_WORK_TREE": str(elsewhere),
        "GIT_INDEX_FILE": str(elsewhere / "index"),
        "GIT_OBJECT_DIRECTORY": str(elsewhere / "objects"),
        "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(elsewhere / "alternates"),
        "GIT_AUTHOR_NAME": "Caller Person",
        "GIT_AUTHOR_EMAIL": "caller@example.invalid",
        "GIT_COMMITTER_NAME": "Caller Person",
        "GIT_COMMITTER_EMAIL": "caller@example.invalid",
        "GIT_ATTR_SOURCE": "HEAD",
        "EMAIL": "caller@example.invalid",
    }
    files = [home_dir / ".gitconfig", xdg / "git" / "config", xdg / "git" / "ignore", xdg / "git" / "attributes", system,
             root / "attributes", ignore_all, template / "info" / "exclude"]
    return CallerEnvironment(env=env, markers=markers, files=files, elsewhere=elsewhere)


_SETUP_CHILD = r'''
import json, os, sys, time
from pathlib import Path

action, home, digest, pause_at, signals = sys.argv[1:6]
home, signals = Path(home), Path(signals)


def pause() -> None:
    (signals / "paused").write_text(str(os.getpid()))
    deadline = time.monotonic() + 30
    while not (signals / "resume").exists():
        if time.monotonic() > deadline:
            sys.exit(3)
        time.sleep(0.02)


if action == "dummy":
    pause()
    print(json.dumps({"status": "dummy"}))
    sys.exit(0)

import lens.domains.projects.nerve_history as nh

where, step = pause_at.split(":", 1)


class Pausing:
    def __init__(self, inner):
        self.inner = inner

    def run(self, subcommand, *args, **kwargs):
        if where == "before" and subcommand == step:
            pause()
        out = self.inner.run(subcommand, *args, **kwargs)
        if where == "after" and subcommand == step:
            pause()
        return out

    def __getattr__(self, name):
        return getattr(self.inner, name)


if step == "publish":
    original = nh._renameat2

    def renameat2(src_fd, src, dst_fd, dst):
        if src and where == "before":
            pause()
        original(src_fd, src, dst_fd, dst)
        if src and where == "after":
            pause()

    nh._renameat2 = renameat2

runner = Pausing(nh.GitRunner(home))
if action == "set_up":
    result = nh.set_up_new(home, runner=runner)
    print(json.dumps({"status": result.status, "reason": result.reason}))
else:
    result = nh.enroll(home, digest=digest, confirmed=True, runner=runner)
    print(json.dumps({"status": result.status, "reason": result.reason,
                      "baseline_commit": result.baseline_commit, "deferred": result.deferred}))
'''


def start_paused_setup(home: Path, work: Path, *, action: str, digest: str = "", pause_at: str = "after:init") -> PausedPublisher:
    """A second Python process that sets up or enrolls the folder and pauses at the named point.

    pause_at is "before:<git step>", "after:<git step>", "before:publish" (all
    checks done, just before the no-replace rename) or "after:publish" (the
    rename done, nothing after it). action "dummy" only exercises the signals.
    """
    import sys

    work.mkdir(parents=True, exist_ok=True)
    script = work / "paused_setup.py"
    script.write_text(_SETUP_CHILD, encoding="utf-8")
    signals = work / "signals"
    signals.mkdir(exist_ok=True)
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join(p for p in sys.path if p)
    process = subprocess.Popen(
        [sys.executable, "-B", str(script), action, str(home), digest, pause_at, str(signals)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        cwd=str(work),
    )
    return PausedPublisher(process=process, signals=signals)


def kill_process(publisher: PausedPublisher) -> int:
    """SIGKILL: the process dies where it is paused; no Python cleanup runs. Returns its exit status."""
    publisher.process.kill()
    publisher.process.communicate(timeout=30)
    return publisher.process.returncode


def reports_birth_time(path: Path) -> bool:
    """Whether the file system tells a folder's birth time (statx STATX_BTIME), independently of the door."""
    import ctypes
    import struct

    libc = ctypes.CDLL(None, use_errno=True)
    call = getattr(libc, "statx", None)
    if call is None:
        return False
    buffer = ctypes.create_string_buffer(256)
    call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if call(fd, b"", 0x1000, 0x800, buffer) != 0:  # AT_EMPTY_PATH, STATX_BTIME
            return False
    finally:
        os.close(fd)
    return bool(struct.unpack_from("=I", buffer.raw, 0)[0] & 0x800)
