"""Safe local Git branch merge executor and compare-and-swap undo for Change Management.

All multi-change merges stage every merge commit before touching any branch ref
or user worktree:
  - Uses ``git merge-tree --write-tree --name-only`` + ``git commit-tree`` when
    supported by the installed Git version (zero checkout).
  - Falls back automatically to an isolated detached temporary worktree when
    ``merge-tree --write-tree`` is unavailable (Git < 2.38).

Safety invariants:
  - Any failure inspecting ``git worktree list --porcelain`` fails closed with
    zero repository writes.
  - The checked-out worktree set and exact symbolic ``HEAD``
    (``refs/heads/<target>``) are revalidated right before applying the ref
    update, preventing updates to a different branch checked out at the same
    commit and catching target checkouts that happen during staging.
  - Checked-out worktrees are updated non-destructively via two-way
    ``git read-tree -m -u <old_oid> <new_oid>`` (never ``git reset --hard``),
    followed by atomic ``git update-ref refs/heads/<target> <new_oid> <old_oid>``
    compare-and-swap, so concurrent uncommitted edits are never discarded.
  - An optional ``before_ref_update`` hook runs under the per-repository lock
    after staging succeeds (with exact ``before_oid``, ``after_oid``, and
    ``merge_commit_oids``) and before any ref or worktree is modified, allowing
    callers to persist durable write-ahead intent first.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from threading import Lock

from lens.domains.projects.repo_branches import (
    GIT_TIMEOUT_S,
    _GIT_OPTIONS,
    _Git,
    _GitFailed,
    RepoBranchesError,
    git_environment,
)
from lens_activity.git_reader import validate_branch, validate_oid

_MAX_CONFLICT_FILES = 100
_MAX_TARGET_BRANCHES = 200
_PRIORITY_BRANCHES = ("nightly", "main", "master", "develop", "dev")

_REPO_LOCKS_GUARD = Lock()
_REPO_LOCKS: dict[str, Lock] = {}


def _repo_lock(common_dir: str) -> Lock:
    key = os.path.realpath(common_dir)
    with _REPO_LOCKS_GUARD:
        lock = _REPO_LOCKS.get(key)
        if lock is None:
            lock = Lock()
            _REPO_LOCKS[key] = lock
        return lock


def repo_merge_lock(repo_real: str) -> Lock:
    """Return the per-repository merge lock for ``repo_real``."""
    git = _Git()
    return _repo_lock(_common_dir(git, repo_real))


@dataclass(frozen=True)
class MergeCandidate:
    change_key: str
    title: str
    branch: str
    expected_head_oid: str


@dataclass(frozen=True)
class MergeExecutionResult:
    status: str  # merged | conflict | branch_moved | change_moved | worktree_dirty | error
    target_branch: str
    before_oid: str = ""
    after_oid: str = ""
    current_target_oid: str = ""
    merged_change_keys: tuple[str, ...] = ()
    merge_commit_oids: dict[str, str] = field(default_factory=dict)
    conflicting_change_key: str | None = None
    conflicting_title: str | None = None
    conflicting_files: tuple[str, ...] = ()
    moved_change_key: str | None = None
    expected_head_oid: str | None = None
    current_head_oid: str | None = None
    worktree_path: str | None = None
    message: str = ""


@dataclass(frozen=True)
class UndoExecutionResult:
    status: str  # undone | branch_moved | worktree_dirty | error
    target_branch: str
    before_oid: str = ""
    after_oid: str = ""
    current_target_oid: str = ""
    worktree_path: str | None = None
    message: str = ""


def _run_git_raw(
    exe: str,
    cwd: str,
    args: Sequence[str],
    *,
    env: dict[str, str] | None = None,
    timeout: float = GIT_TIMEOUT_S,
) -> subprocess.CompletedProcess[bytes]:
    run_env = env if env is not None else git_environment(cwd)
    return subprocess.run(
        [exe, *_GIT_OPTIONS, *args],
        cwd=cwd,
        env=run_env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=max(5.0, float(timeout)),
        shell=False,
    )


def _common_dir(git: _Git, repo_real: str) -> str:
    code, raw = git.run(repo_real, "rev-parse", "--path-format=absolute", "--git-common-dir", ok=(0, 128))
    if code == 0 and raw:
        return os.path.realpath(raw.decode("utf-8", "replace").strip())
    code2, raw2 = git.run(repo_real, "rev-parse", "--git-common-dir", ok=(0, 128))
    if code2 == 0 and raw2:
        val = raw2.decode("utf-8", "replace").strip()
        return os.path.realpath(val if os.path.isabs(val) else os.path.join(repo_real, val))
    return os.path.realpath(repo_real)


def _resolve_local_branch_oid(git: _Git, repo_real: str, branch: str) -> str | None:
    clean = validate_branch(branch)
    code, raw = git.run(repo_real, "rev-parse", "--verify", "--quiet", f"refs/heads/{clean}^{{commit}}", ok=(0, 1, 128))
    if code != 0 or not raw:
        return None
    oid = raw.decode("ascii", "replace").strip().lower()
    return oid if len(oid) >= 7 else None


def resolve_local_branch_oid(repo_real: str, branch: str) -> str | None:
    """Resolve the current commit OID of ``refs/heads/<branch>``, or None if missing."""
    return _resolve_local_branch_oid(_Git(), repo_real, branch)


def _is_ancestor(git: _Git, repo_real: str, commit_oid: str, target_oid: str) -> bool:
    code, _ = git.run(repo_real, "merge-base", "--is-ancestor", commit_oid, target_oid, ok=(0, 1, 128))
    return code == 0


def is_commit_in_local_branch(repo_real: str, commit_oid: str, branch: str) -> bool:
    """Return True if ``commit_oid`` is an ancestor of ``refs/heads/<branch>``."""
    git = _Git()
    branch_oid = _resolve_local_branch_oid(git, repo_real, branch)
    if not branch_oid:
        return False
    return _is_ancestor(git, repo_real, validate_oid(commit_oid), branch_oid)


def branches_missing_commit(repo_real: str, commit_oid: str) -> set[str]:
    """Return all local branch names in ``refs/heads`` that do NOT contain ``commit_oid``."""
    git = _Git()
    clean_oid = validate_oid(commit_oid)
    code, raw = git.run(
        repo_real,
        "--no-replace-objects",
        "for-each-ref",
        f"--no-contains={clean_oid}",
        "--format=%(refname:short)",
        "refs/heads",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return set()
    return {line.strip() for line in raw.decode("utf-8", "replace").splitlines() if line.strip()}


def list_local_target_branches(
    repo_real: str,
    *,
    default_branch: str | None = None,
    line_ref: str | None = None,
) -> list[dict[str, str]]:
    """Return local branches ``refs/heads/*`` sorted with configured line and default branch first."""
    git = _Git()
    code, raw = git.run(
        repo_real,
        "for-each-ref",
        "--format=%(refname:short)\t%(objectname)",
        "refs/heads",
        ok=(0, 128),
    )
    if code != 0 or not raw:
        return []
    entries: list[tuple[str, str]] = []
    for line in raw.decode("utf-8", "replace").splitlines():
        parts = line.split("\t", 1)
        if len(parts) != 2:
            continue
        name = parts[0].strip()
        oid = parts[1].strip().lower()
        if not name or not oid:
            continue
        entries.append((name, oid))

    preferred_line = (line_ref or "").strip()
    if preferred_line.startswith("refs/heads/"):
        preferred_line = preferred_line[len("refs/heads/"):]
    elif preferred_line.startswith("origin/"):
        preferred_line = preferred_line[len("origin/"):]
    preferred_default = (default_branch or "").strip()
    if preferred_default.startswith("origin/"):
        preferred_default = preferred_default[len("origin/"):]

    def _sort_key(pair: tuple[str, str]) -> tuple[int, int, str]:
        name = pair[0]
        if preferred_line and name == preferred_line:
            return (0, 0, name)
        if preferred_default and name == preferred_default:
            return (1, 0, name)
        if name in _PRIORITY_BRANCHES:
            return (2, _PRIORITY_BRANCHES.index(name), name)
        return (3, 0, name.lower())

    entries.sort(key=_sort_key)
    return [{"name": name, "oid": oid} for name, oid in entries[:_MAX_TARGET_BRANCHES]]


def _checked_out_worktrees_for_branch(
    git: _Git, repo_real: str, target_branch: str
) -> tuple[bool, list[str], str]:
    """Inspect worktrees for ``refs/heads/<target_branch>``.

    Fails closed: returns ``(False, [], reason)`` if ``git worktree list --porcelain``
    cannot be read so callers never treat an inspection failure as "not checked out".
    """
    ref_target = f"refs/heads/{target_branch}"
    try:
        proc = _run_git_raw(git.exe, repo_real, ("worktree", "list", "--porcelain"))
    except (subprocess.SubprocessError, OSError) as exc:
        return False, [], f"Could not inspect repository worktrees: {exc}"
    if proc.returncode != 0 or not proc.stdout:
        err = proc.stderr.decode("utf-8", "replace").strip()
        return False, [], err or "Could not inspect repository worktrees."
    matches: list[str] = []
    current_wt: str | None = None
    for line in proc.stdout.decode("utf-8", "replace").splitlines():
        if line.startswith("worktree "):
            current_wt = line[len("worktree "):].strip()
        elif line.startswith("branch ") and current_wt:
            branch_ref = line[len("branch "):].strip()
            if branch_ref == ref_target:
                matches.append(current_wt)
        elif not line.strip():
            current_wt = None
    return True, matches, ""


def _worktree_symbolic_head(git: _Git, worktree_path: str, env: dict[str, str]) -> str | None:
    """Return full symbolic ref (e.g. ``refs/heads/nightly``) or None if detached/unreadable."""
    proc = _run_git_raw(git.exe, worktree_path, ("symbolic-ref", "--quiet", "HEAD"), env=env)
    if proc.returncode != 0 or not proc.stdout:
        return None
    ref = proc.stdout.decode("utf-8", "replace").strip()
    return ref or None


def _worktree_is_clean(git: _Git, worktree_path: str) -> tuple[bool, str]:
    """Return ``(True, '')`` only when the worktree has no staged, unstaged, or untracked changes."""
    try:
        proc = _run_git_raw(git.exe, worktree_path, ("status", "--porcelain"))
    except (subprocess.SubprocessError, OSError) as exc:
        return False, f"Could not inspect worktree status: {exc}"
    if proc.returncode != 0:
        return False, "Could not inspect worktree status."
    text = proc.stdout.decode("utf-8", "replace").strip()
    if text:
        return False, f"Branch is checked out with uncommitted changes in {worktree_path}. Commit or stash them first."
    return True, ""


def _commit_identity_env(git: _Git, repo_real: str) -> dict[str, str]:
    env = git_environment(repo_real)
    for key, cfg_key, fallback in (
        ("GIT_AUTHOR_NAME", "user.name", "Lens Operator"),
        ("GIT_AUTHOR_EMAIL", "user.email", "operator@lens.local"),
        ("GIT_COMMITTER_NAME", "user.name", "Lens Operator"),
        ("GIT_COMMITTER_EMAIL", "user.email", "operator@lens.local"),
    ):
        if env.get(key):
            continue
        code, raw = git.run(repo_real, "config", "--get", cfg_key, ok=(0, 1, 128))
        val = raw.decode("utf-8", "replace").strip() if code == 0 and raw else ""
        env[key] = val or fallback
    return env


def _merge_commit_message(candidate: MergeCandidate, target_branch: str) -> str:
    clean_title = " ".join(candidate.title.split())[:200]
    lines = [f"Merge branch '{candidate.branch}' into {target_branch}"]
    if clean_title and clean_title != candidate.branch:
        lines.extend(["", clean_title])
    return "\n".join(lines) + "\n"


def _parse_merge_tree_conflicts(stdout: bytes) -> tuple[str, ...]:
    lines = stdout.decode("utf-8", "replace").splitlines()
    files: list[str] = []
    # Line 0 is the written tree OID; conflicting filenames follow up to the first blank line.
    for line in lines[1:]:
        stripped = line.strip()
        if not stripped:
            break
        if stripped not in files:
            files.append(stripped)
            if len(files) >= _MAX_CONFLICT_FILES:
                break
    return tuple(files)


def _stage_with_merge_tree(
    git: _Git,
    repo_real: str,
    target_branch: str,
    base_oid: str,
    candidates: Sequence[MergeCandidate],
    commit_env: dict[str, str],
) -> tuple[str, str, dict[str, str], MergeCandidate | None, tuple[str, ...]]:
    """Stage merges via ``git merge-tree --write-tree``.

    Returns ``(mode, final_oid, commit_map, conflict_candidate, conflict_files)``.
    ``mode == 'unsupported'`` signals Git < 2.38 so the caller can use the
    isolated temporary worktree fallback.
    """
    cur_oid = base_oid
    commit_map: dict[str, str] = {}
    for item in candidates:
        proc = _run_git_raw(
            git.exe,
            repo_real,
            ("--no-replace-objects", "merge-tree", "--write-tree", "--name-only", cur_oid, item.expected_head_oid),
            env=commit_env,
        )
        if proc.returncode == 129:
            return ("unsupported", base_oid, {}, None, ())
        if proc.returncode == 1:
            return ("conflict", base_oid, {}, item, _parse_merge_tree_conflicts(proc.stdout))
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", "replace").strip() or "git merge-tree failed"
            return (f"error:{err}", base_oid, {}, item, ())
        lines = proc.stdout.decode("ascii", "replace").splitlines()
        tree_oid = lines[0].strip() if lines else ""
        if not tree_oid:
            return ("error:git merge-tree did not produce a tree", base_oid, {}, item, ())
        msg = _merge_commit_message(item, target_branch)
        cproc = _run_git_raw(
            git.exe,
            repo_real,
            ("commit-tree", tree_oid, "-p", cur_oid, "-p", item.expected_head_oid, "-m", msg),
            env=commit_env,
        )
        if cproc.returncode != 0:
            err = cproc.stderr.decode("utf-8", "replace").strip() or "git commit-tree failed"
            return (f"error:{err}", base_oid, {}, item, ())
        new_oid = cproc.stdout.decode("ascii", "replace").strip().lower()
        if not new_oid:
            return ("error:git commit-tree did not produce a commit", base_oid, {}, item, ())
        commit_map[item.change_key] = new_oid
        cur_oid = new_oid
    return ("ok", cur_oid, commit_map, None, ())


def _stage_with_temp_worktree(
    git: _Git,
    repo_real: str,
    target_branch: str,
    base_oid: str,
    candidates: Sequence[MergeCandidate],
    commit_env: dict[str, str],
) -> tuple[str, str, dict[str, str], MergeCandidate | None, tuple[str, ...]]:
    """Stage merges inside a throwaway detached worktree (zero ref or user worktree mutation)."""
    tmp_parent = tempfile.mkdtemp(prefix="lens-merge-stage-")
    tmp_wt = os.path.join(tmp_parent, "wt")
    wt_added = False
    try:
        add_proc = _run_git_raw(
            git.exe,
            repo_real,
            ("worktree", "add", "--detach", tmp_wt, base_oid),
            env=commit_env,
        )
        if add_proc.returncode != 0:
            err = add_proc.stderr.decode("utf-8", "replace").strip() or "Could not create merge staging worktree."
            return (f"error:{err}", base_oid, {}, None, ())
        wt_added = True

        commit_map: dict[str, str] = {}
        cur_oid = base_oid
        for item in candidates:
            msg = _merge_commit_message(item, target_branch)
            mproc = _run_git_raw(
                git.exe,
                tmp_wt,
                ("merge", "--no-ff", "--no-edit", "-m", msg, item.expected_head_oid),
                env=commit_env,
            )
            if mproc.returncode != 0:
                uproc = _run_git_raw(git.exe, tmp_wt, ("diff", "--name-only", "--diff-filter=U"), env=commit_env)
                conflict_files = tuple(
                    line.strip()
                    for line in uproc.stdout.decode("utf-8", "replace").splitlines()
                    if line.strip()
                )[:_MAX_CONFLICT_FILES]
                _run_git_raw(git.exe, tmp_wt, ("merge", "--abort"), env=commit_env)
                if conflict_files:
                    return ("conflict", base_oid, {}, item, conflict_files)
                err_text = (mproc.stderr or mproc.stdout).decode("utf-8", "replace").strip()
                if "conflict" in err_text.lower():
                    return ("conflict", base_oid, {}, item, ())
                return (f"error:{err_text or 'git merge failed'}", base_oid, {}, item, ())
            hproc = _run_git_raw(git.exe, tmp_wt, ("rev-parse", "HEAD"), env=commit_env)
            new_oid = hproc.stdout.decode("ascii", "replace").strip().lower()
            if hproc.returncode != 0 or not new_oid:
                return ("error:Could not read staged merge commit.", base_oid, {}, item, ())
            commit_map[item.change_key] = new_oid
            cur_oid = new_oid
        return ("ok", cur_oid, commit_map, None, ())
    finally:
        if wt_added:
            _run_git_raw(git.exe, repo_real, ("worktree", "remove", "--force", tmp_wt), env=commit_env)
            _run_git_raw(git.exe, repo_real, ("worktree", "prune"), env=commit_env)
        shutil.rmtree(tmp_parent, ignore_errors=True)


def _tree_oid_for_commit(
    git: _Git, wt_path: str, commit_oid: str, commit_env: dict[str, str]
) -> str | None:
    proc = _run_git_raw(
        git.exe, wt_path, ("rev-parse", "--verify", f"{commit_oid}^{{tree}}"), env=commit_env
    )
    if proc.returncode != 0:
        return None
    out = proc.stdout.decode("ascii", "replace").strip().lower()
    return out if len(out) >= 40 else None


def _current_index_tree(git: _Git, wt_path: str, commit_env: dict[str, str]) -> str | None:
    proc = _run_git_raw(git.exe, wt_path, ("write-tree",), env=commit_env)
    if proc.returncode != 0:
        return None
    out = proc.stdout.decode("ascii", "replace").strip().lower()
    return out if len(out) >= 40 else None


def _reconcile_aborted_worktree_transition(
    git: _Git,
    wt_path: str,
    *,
    ref_name: str,
    from_oid: str,
    to_oid: str,
    commit_env: dict[str, str],
) -> None:
    """Reconcile a worktree after ``read-tree -m -u from_oid to_oid`` when CAS aborts.

    Rechecks actual HEAD OID, symbolic HEAD, and index tree so a concurrent advance
    to ``to_oid`` (or another commit) never stages old ``from_oid`` files against new HEAD.
    """
    hproc = _run_git_raw(git.exe, wt_path, ("rev-parse", "--verify", "HEAD"), env=commit_env)
    if hproc.returncode != 0:
        return
    actual_head = hproc.stdout.decode("ascii", "replace").strip().lower()
    idx_tree = _current_index_tree(git, wt_path, commit_env)
    to_tree = _tree_oid_for_commit(git, wt_path, to_oid, commit_env)
    if not idx_tree or not to_tree:
        return

    # If the index no longer holds our staged to_oid tree (a concurrent checkout/merge
    # already rewrote the index), never touch it.
    if idx_tree != to_tree:
        return

    # If HEAD already moved to to_oid (or shares its exact tree), index/worktree already
    # match HEAD — rolling back to from_oid would stage old files against the new HEAD.
    head_tree = _tree_oid_for_commit(git, wt_path, actual_head, commit_env)
    if actual_head == to_oid or (head_tree and head_tree == idx_tree):
        return

    # If HEAD is still at from_oid, restore index/worktree cleanly back to from_oid.
    if actual_head == from_oid:
        _run_git_raw(git.exe, wt_path, ("read-tree", "-m", "-u", to_oid, from_oid), env=commit_env)
        return

    # If still on ref_name and an external ref move pointed HEAD to a third commit while
    # our index still holds to_oid, non-destructively align index/worktree to actual_head.
    if _worktree_symbolic_head(git, wt_path, commit_env) == ref_name:
        _run_git_raw(git.exe, wt_path, ("read-tree", "-m", "-u", to_oid, actual_head), env=commit_env)


def _apply_guarded_ref_transition(
    git: _Git,
    repo_real: str,
    *,
    target_branch: str,
    from_oid: str,
    to_oid: str,
    reflog_message: str,
    commit_env: dict[str, str],
    initial_checked_out: Sequence[str] | None = None,
) -> tuple[str, str | None, str]:
    """Atomically move ``refs/heads/<target_branch>`` from ``from_oid`` to ``to_oid``.

    Revalidates the checked-out worktree set and exact symbolic ``HEAD`` right
    before writing. For checked-out worktrees, performs a non-destructive
    two-way ``git read-tree -m -u <from_oid> <to_oid>`` (never ``reset --hard``),
    rechecks symbolic ``HEAD`` and cleanliness, and then commits via atomic
    ``git update-ref <ref> <to_oid> <from_oid>`` compare-and-swap.

    Returns ``(status, worktree_path, message)`` where ``status`` is one of
    ``'ok'``, ``'branch_moved'``, ``'worktree_dirty'``, or ``'error'``.
    """
    ref_name = f"refs/heads/{target_branch}"
    wt_ok, checked_out, wt_err = _checked_out_worktrees_for_branch(git, repo_real, target_branch)
    if not wt_ok:
        return ("error", None, wt_err)
    if len(checked_out) > 1:
        return (
            "worktree_dirty",
            checked_out[0],
            f"Target branch '{target_branch}' is checked out in multiple worktrees.",
        )
    if initial_checked_out is not None:
        switched_away = [p for p in initial_checked_out if p not in checked_out]
        if switched_away:
            return (
                "branch_moved",
                switched_away[0],
                f"Worktree {switched_away[0]} switched away from '{target_branch}' during staging. Nothing was modified.",
            )

    if not checked_out:
        uproc = _run_git_raw(
            git.exe,
            repo_real,
            ("update-ref", "-m", reflog_message, ref_name, to_oid, from_oid),
            env=commit_env,
        )
        if uproc.returncode != 0:
            now_oid = _resolve_local_branch_oid(git, repo_real, target_branch) or ""
            return (
                "branch_moved",
                None,
                f"Target branch '{target_branch}' moved concurrently (now at {now_oid[:9] or 'unknown'}). Nothing was overwritten.",
            )
        return ("ok", None, "")

    wt_path = checked_out[0]
    sym_head = _worktree_symbolic_head(git, wt_path, commit_env)
    if sym_head != ref_name:
        return (
            "branch_moved",
            wt_path,
            f"Worktree {wt_path} is no longer on branch '{target_branch}' (HEAD is {sym_head or 'detached'}). Nothing was modified.",
        )
    hproc = _run_git_raw(git.exe, wt_path, ("rev-parse", "--verify", "HEAD"), env=commit_env)
    wt_head = hproc.stdout.decode("ascii", "replace").strip().lower()
    if hproc.returncode != 0 or wt_head != from_oid:
        return (
            "branch_moved",
            wt_path,
            f"Target branch '{target_branch}' moved in {wt_path} (now at {wt_head[:9] or 'unknown'}). Nothing was modified.",
        )
    clean, dirty_msg = _worktree_is_clean(git, wt_path)
    if not clean:
        return ("worktree_dirty", wt_path, dirty_msg)

    # Non-destructive 2-way tree transition: Git refuses without overwriting any
    # modified tracked file or colliding untracked file, and preserves unrelated edits.
    rt_proc = _run_git_raw(git.exe, wt_path, ("read-tree", "-m", "-u", from_oid, to_oid), env=commit_env)
    if rt_proc.returncode != 0:
        err = (rt_proc.stderr or rt_proc.stdout).decode("utf-8", "replace").strip()
        return (
            "worktree_dirty",
            wt_path,
            err or f"Concurrent changes in {wt_path} prevented safe worktree update. Nothing was discarded.",
        )

    # Re-verify symbolic HEAD is still refs/heads/<target> and no concurrent edit
    # appeared in unrelated files before advancing the ref.
    sym_after = _worktree_symbolic_head(git, wt_path, commit_env)
    if sym_after != ref_name:
        _reconcile_aborted_worktree_transition(
            git, wt_path, ref_name=ref_name, from_oid=from_oid, to_oid=to_oid, commit_env=commit_env
        )
        return (
            "branch_moved",
            wt_path,
            f"Worktree {wt_path} switched away from '{target_branch}' during update. Nothing was merged.",
        )

    # Verify working tree matches the staged index (catches concurrent edits to
    # files unchanged between from_oid and to_oid without discarding them).
    diff_wt = _run_git_raw(git.exe, wt_path, ("diff", "--quiet"), env=commit_env)
    if diff_wt.returncode != 0:
        _reconcile_aborted_worktree_transition(
            git, wt_path, ref_name=ref_name, from_oid=from_oid, to_oid=to_oid, commit_env=commit_env
        )
        return (
            "worktree_dirty",
            wt_path,
            f"Concurrent edits appeared in {wt_path} during update. Refused without discarding your edits.",
        )

    # Atomic CAS update of refs/heads/<target> ONLY (never touches any other branch).
    uproc = _run_git_raw(
        git.exe,
        repo_real,
        ("update-ref", "-m", reflog_message, ref_name, to_oid, from_oid),
        env=commit_env,
    )
    if uproc.returncode != 0:
        _reconcile_aborted_worktree_transition(
            git, wt_path, ref_name=ref_name, from_oid=from_oid, to_oid=to_oid, commit_env=commit_env
        )
        now_oid = _resolve_local_branch_oid(git, repo_real, target_branch) or ""
        return (
            "branch_moved",
            wt_path,
            f"Target branch '{target_branch}' moved concurrently (now at {now_oid[:9] or 'unknown'}). Nothing was overwritten.",
        )
    return ("ok", wt_path, "")


def execute_branch_merges(
    repo_real: str,
    *,
    target_branch: str,
    expected_target_oid: str,
    candidates: Sequence[MergeCandidate],
    before_ref_update: Callable[[str, str, dict[str, str]], None] | None = None,
) -> MergeExecutionResult:
    """Atomically stage and apply one or more branch merges into ``target_branch``."""
    clean_target = validate_branch(target_branch)
    clean_expected = validate_oid(expected_target_oid)
    if not candidates:
        return MergeExecutionResult(
            status="error",
            target_branch=clean_target,
            message="No changes selected to merge.",
        )

    git = _Git()
    common_dir = _common_dir(git, repo_real)
    with _repo_lock(common_dir):
        current_target_oid = _resolve_local_branch_oid(git, repo_real, clean_target)
        if not current_target_oid:
            return MergeExecutionResult(
                status="error",
                target_branch=clean_target,
                message=f"Local target branch '{clean_target}' does not exist.",
            )
        if current_target_oid != clean_expected:
            return MergeExecutionResult(
                status="branch_moved",
                target_branch=clean_target,
                before_oid=clean_expected,
                current_target_oid=current_target_oid,
                message=(
                    f"Target branch '{clean_target}' moved to {current_target_oid[:9]} "
                    f"(expected {clean_expected[:9]}). Refresh and review before retrying."
                ),
            )

        # Verify every selected change branch still matches its expected reviewed head OID.
        active_candidates: list[MergeCandidate] = []
        seen_keys: set[str] = set()
        seen_branches: set[str] = set()
        for item in candidates:
            clean_branch = validate_branch(item.branch)
            clean_head = validate_oid(item.expected_head_oid)
            if clean_branch == clean_target:
                return MergeExecutionResult(
                    status="error",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    message=f"Cannot merge branch '{clean_branch}' into itself.",
                )
            if item.change_key in seen_keys or clean_branch in seen_branches:
                return MergeExecutionResult(
                    status="error",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    message=f"Duplicate change or branch '{clean_branch}' in merge batch.",
                )
            seen_keys.add(item.change_key)
            seen_branches.add(clean_branch)
            actual_head = _resolve_local_branch_oid(git, repo_real, clean_branch)
            if not actual_head or actual_head != clean_head:
                return MergeExecutionResult(
                    status="change_moved",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    moved_change_key=item.change_key,
                    expected_head_oid=clean_head,
                    current_head_oid=actual_head or "",
                    message=(
                        f"Branch '{clean_branch}' changed since the queue was loaded. "
                        "Refresh before merging."
                    ),
                )
            if _is_ancestor(git, repo_real, clean_head, current_target_oid):
                return MergeExecutionResult(
                    status="branch_moved",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    moved_change_key=item.change_key,
                    message=f"Branch '{clean_branch}' is already merged into '{clean_target}'.",
                )
            active_candidates.append(
                MergeCandidate(
                    change_key=item.change_key,
                    title=item.title,
                    branch=clean_branch,
                    expected_head_oid=clean_head,
                )
            )

        # Pre-check worktree state (failing closed on inspection error) before staging.
        wt_ok, checked_out, wt_err = _checked_out_worktrees_for_branch(git, repo_real, clean_target)
        if not wt_ok:
            return MergeExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                message=wt_err,
            )
        if len(checked_out) > 1:
            return MergeExecutionResult(
                status="worktree_dirty",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                worktree_path=checked_out[0],
                message=f"Target branch '{clean_target}' is checked out in multiple worktrees.",
            )
        if len(checked_out) == 1:
            clean, reason = _worktree_is_clean(git, checked_out[0])
            if not clean:
                return MergeExecutionResult(
                    status="worktree_dirty",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    worktree_path=checked_out[0],
                    message=reason,
                )

        commit_env = _commit_identity_env(git, repo_real)
        try:
            mode, final_oid, commit_map, conflict_item, conflict_files = _stage_with_merge_tree(
                git, repo_real, clean_target, current_target_oid, active_candidates, commit_env
            )
            if mode == "unsupported":
                mode, final_oid, commit_map, conflict_item, conflict_files = _stage_with_temp_worktree(
                    git, repo_real, clean_target, current_target_oid, active_candidates, commit_env
                )
        except (subprocess.SubprocessError, OSError, _GitFailed, RepoBranchesError) as exc:
            return MergeExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                message=f"Merge staging failed: {exc}",
            )

        if mode == "conflict" and conflict_item is not None:
            file_note = (
                f" ({', '.join(conflict_files[:5])}{'…' if len(conflict_files) > 5 else ''})"
                if conflict_files
                else ""
            )
            return MergeExecutionResult(
                status="conflict",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                conflicting_change_key=conflict_item.change_key,
                conflicting_title=conflict_item.title,
                conflicting_files=conflict_files,
                message=(
                    f"Conflict merging '{conflict_item.title}' into '{clean_target}'{file_note}. "
                    "Nothing was merged. Leave it out to merge the rest, or resolve on the branch."
                ),
            )
        if mode != "ok":
            return MergeExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                message=mode.removeprefix("error:") or "Could not stage merge.",
            )

        # Revalidate worktree set BEFORE persisting intent so a concurrent dirty checkout
        # during staging refuses cleanly before creating any pending record.
        wt_ok2, checked_out2, wt_err2 = _checked_out_worktrees_for_branch(git, repo_real, clean_target)
        if not wt_ok2:
            return MergeExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                message=wt_err2,
            )
        if len(checked_out2) > 1:
            return MergeExecutionResult(
                status="worktree_dirty",
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=current_target_oid,
                worktree_path=checked_out2[0],
                message=f"Target branch '{clean_target}' is checked out in multiple worktrees.",
            )
        if len(checked_out2) == 1:
            sym_now = _worktree_symbolic_head(git, checked_out2[0], commit_env)
            if sym_now != f"refs/heads/{clean_target}":
                return MergeExecutionResult(
                    status="branch_moved",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=_resolve_local_branch_oid(git, repo_real, clean_target) or "",
                    worktree_path=checked_out2[0],
                    message=f"Worktree {checked_out2[0]} switched away from '{clean_target}' during staging.",
                )
            clean2, reason2 = _worktree_is_clean(git, checked_out2[0])
            if not clean2:
                return MergeExecutionResult(
                    status="worktree_dirty",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    worktree_path=checked_out2[0],
                    message=reason2,
                )

        # Persist recoverable write-ahead intent BEFORE touching any ref or worktree.
        if before_ref_update is not None:
            try:
                before_ref_update(current_target_oid, final_oid, dict(commit_map))
            except Exception as exc:
                return MergeExecutionResult(
                    status="error",
                    target_branch=clean_target,
                    before_oid=current_target_oid,
                    current_target_oid=current_target_oid,
                    message=f"Could not persist merge intent before updating Git: {exc}",
                )

        # Single-step guarded ref + non-destructive worktree transition.
        tr_status, tr_wt, tr_msg = _apply_guarded_ref_transition(
            git,
            repo_real,
            target_branch=clean_target,
            from_oid=current_target_oid,
            to_oid=final_oid,
            reflog_message=f"lens: merge {len(active_candidates)} change(s) into {clean_target}",
            commit_env=commit_env,
            initial_checked_out=checked_out,
        )
        if tr_status != "ok":
            return MergeExecutionResult(
                status=tr_status,
                target_branch=clean_target,
                before_oid=current_target_oid,
                current_target_oid=_resolve_local_branch_oid(git, repo_real, clean_target) or "",
                worktree_path=tr_wt,
                message=tr_msg,
            )

        return MergeExecutionResult(
            status="merged",
            target_branch=clean_target,
            before_oid=current_target_oid,
            after_oid=final_oid,
            current_target_oid=final_oid,
            merged_change_keys=tuple(item.change_key for item in active_candidates),
            merge_commit_oids=commit_map,
        )


def undo_branch_merge_batch(
    repo_real: str,
    *,
    target_branch: str,
    before_oid: str,
    after_oid: str,
    before_ref_update: Callable[[], None] | None = None,
) -> UndoExecutionResult:
    """Safely undo a Lens-executed merge batch without destructive reset.

    Verifies ``refs/heads/<target_branch> == after_oid``, fails closed on
    worktree inspection errors, revalidates symbolic ``HEAD`` and worktree
    cleanliness, and uses non-destructive ``git read-tree -m -u`` + atomic
    ``git update-ref`` CAS so concurrent edits or branch switches can never
    discard work or rewind another branch.
    """
    clean_target = validate_branch(target_branch)
    clean_before = validate_oid(before_oid)
    clean_after = validate_oid(after_oid)

    git = _Git()
    common_dir = _common_dir(git, repo_real)
    with _repo_lock(common_dir):
        current_oid = _resolve_local_branch_oid(git, repo_real, clean_target)
        if not current_oid:
            return UndoExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=clean_before,
                after_oid=clean_after,
                message=f"Local target branch '{clean_target}' no longer exists.",
            )
        if current_oid != clean_after:
            return UndoExecutionResult(
                status="branch_moved",
                target_branch=clean_target,
                before_oid=clean_before,
                after_oid=clean_after,
                current_target_oid=current_oid,
                message=(
                    f"Branch '{clean_target}' moved since this merge (now at {current_oid[:9]}, "
                    f"expected {clean_after[:9]}). Resetting would discard newer commits — "
                    "revert the merge commit instead."
                ),
            )

        wt_ok, checked_out, wt_err = _checked_out_worktrees_for_branch(git, repo_real, clean_target)
        if not wt_ok:
            return UndoExecutionResult(
                status="error",
                target_branch=clean_target,
                before_oid=clean_before,
                after_oid=clean_after,
                current_target_oid=current_oid,
                message=wt_err,
            )
        if len(checked_out) > 1:
            return UndoExecutionResult(
                status="worktree_dirty",
                target_branch=clean_target,
                before_oid=clean_before,
                after_oid=clean_after,
                current_target_oid=current_oid,
                worktree_path=checked_out[0],
                message=f"Target branch '{clean_target}' is checked out in multiple worktrees.",
            )
        commit_env = _commit_identity_env(git, repo_real)
        if len(checked_out) == 1:
            sym = _worktree_symbolic_head(git, checked_out[0], commit_env)
            if sym != f"refs/heads/{clean_target}":
                return UndoExecutionResult(
                    status="branch_moved",
                    target_branch=clean_target,
                    before_oid=clean_before,
                    after_oid=clean_after,
                    current_target_oid=current_oid,
                    worktree_path=checked_out[0],
                    message=f"Worktree {checked_out[0]} is no longer on branch '{clean_target}'.",
                )
            clean, dirty_msg = _worktree_is_clean(git, checked_out[0])
            if not clean:
                return UndoExecutionResult(
                    status="worktree_dirty",
                    target_branch=clean_target,
                    before_oid=clean_before,
                    after_oid=clean_after,
                    current_target_oid=current_oid,
                    worktree_path=checked_out[0],
                    message=dirty_msg,
                )

        if before_ref_update is not None:
            try:
                before_ref_update()
            except Exception as exc:
                return UndoExecutionResult(
                    status="error",
                    target_branch=clean_target,
                    before_oid=clean_before,
                    after_oid=clean_after,
                    current_target_oid=current_oid,
                    message=f"Could not persist undo intent before updating Git: {exc}",
                )

        tr_status, tr_wt, tr_msg = _apply_guarded_ref_transition(
            git,
            repo_real,
            target_branch=clean_target,
            from_oid=clean_after,
            to_oid=clean_before,
            reflog_message=f"lens: undo merge into {clean_target}",
            commit_env=commit_env,
            initial_checked_out=checked_out,
        )
        if tr_status != "ok":
            return UndoExecutionResult(
                status=tr_status,
                target_branch=clean_target,
                before_oid=clean_before,
                after_oid=clean_after,
                current_target_oid=_resolve_local_branch_oid(git, repo_real, clean_target) or "",
                worktree_path=tr_wt,
                message=tr_msg,
            )

        return UndoExecutionResult(
            status="undone",
            target_branch=clean_target,
            before_oid=clean_before,
            after_oid=clean_after,
            current_target_oid=clean_before,
        )
