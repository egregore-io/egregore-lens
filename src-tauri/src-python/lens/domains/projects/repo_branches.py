"""A linked repo's local branches and where they are checked out (C44).

``projects.repo_branches {project_id, resource_id}`` reads, for a project
resource of kind ``repo``, its local branches, its worktrees, the linked
directories of the same project that are separate clones of it, and the
agents the user assigned to those directories. It never writes.

Git is run read-only and fenced:

- argv only (no shell), the ``git`` found on ``PATH`` as an absolute path
  (never a relative ``PATH`` entry, so a ``git`` planted in the repo cannot
  run), ``cwd`` = the stored path, re-validated on every read (it exists, is
  a directory, has a ``.git`` entry, and git's own top level is that
  directory);
- every ``GIT_*`` variable of the host environment is dropped (nothing can
  redirect the repository, config, index or object store), then
  ``GIT_TERMINAL_PROMPT=0``, ``GIT_OPTIONAL_LOCKS=0``, ``GIT_NO_LAZY_FETCH=1``
  and ``GIT_CEILING_DIRECTORIES=<parent>`` (git never walks up into a parent
  repository) are set, with ``LC_ALL=C``;
- ``--no-pager --no-optional-locks -c core.fsmonitor=false
  -c protocol.allow=never``: no index refresh or lock, no fsmonitor hook, and
  no transport at all, so even a partial clone cannot fetch;
- only ``rev-parse``, ``for-each-ref``, ``worktree list``, ``symbolic-ref``,
  ``config --get`` and ``rev-list --count`` run, stdin is closed, each call
  has a timeout and the whole read a budget, and output is capped.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import time
import unicodedata
import urllib.parse
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from lens.domains.projects._helpers import _json_object, _read_project, _validate_project_id
from lens.domains.projects.folders import _is_workspace_row
from lens.schemas.projects import (
    ProjectRepoBranch,
    ProjectRepoBranchesArgs,
    ProjectRepoBranchesResult,
    ProjectRepoClone,
    ProjectRepoRef,
    ProjectRepoWorktree,
    ProjectWorkspaceOwner,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    import sqlite3

    from pytauri import AppHandle

BRANCH_LIMIT = 500
WORKTREE_LIMIT = 200
CLONE_PROBE_LIMIT = 8
AHEAD_BEHIND_LIMIT = 30
GIT_TIMEOUT_S = 4.0
TOTAL_BUDGET_S = 8.0
AHEAD_BEHIND_BUDGET_S = 1.5
OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024
AUTHOR_NAME_MAX = 200
#: The resource metadata key that holds a user-assigned agent.
ASSIGNED_KEY = "assigned_agent"

_GIT_OPTIONS = (
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.allow=never",
)
_REF_FORMAT = (
    "%(refname)%00%(objectname:short)%00%(committerdate:unix)%00%(authorname)%00%(HEAD)"
)
_HEADS = "refs/heads/"


class RepoBranchesError(RuntimeError):
    """A refusal with a stable message (shown to the user as is)."""


class _GitFailed(Exception):
    def __init__(self, returncode: int, stderr: bytes) -> None:
        super().__init__(returncode)
        self.returncode = returncode
        self.stderr = stderr


# --- linked resources and assignments ------------------------------------


@dataclass(frozen=True)
class LinkedWorkspace:
    id: str
    kind: str
    label: str
    path: str
    real: str
    metadata: dict[str, Any]


def linked_workspaces(conn: "sqlite3.Connection", project_id: str) -> list[LinkedWorkspace]:
    """The project's workspace resources (C44), oldest first."""
    rows = conn.execute(
        """
        SELECT id, kind, label, path, role, metadata_json
        FROM project_resources
        WHERE project_id = ? AND path IS NOT NULL
        ORDER BY created_at ASC, id ASC
        """,
        (project_id,),
    ).fetchall()
    out: list[LinkedWorkspace] = []
    for row_id, kind, label, path, role, metadata_json in rows:
        if not _is_workspace_row(str(kind), str(role or ""), metadata_json):
            continue
        text = str(path)
        out.append(
            LinkedWorkspace(
                id=str(row_id),
                kind=str(kind),
                label=str(label),
                path=text,
                real=os.path.realpath(text),
                metadata=_json_object(metadata_json),
            )
        )
    return out


def current_link_ids(conn: "sqlite3.Connection", project_id: str) -> dict[tuple[str, str, str], str]:
    """``(kind, source, target_id)`` -> the project's runtime link id (sourced links only)."""
    rows = conn.execute(
        """
        SELECT id, kind, source, target_id
        FROM project_runtime_links
        WHERE project_id = ? AND source IS NOT NULL
        ORDER BY created_at ASC, id ASC
        """,
        (project_id,),
    ).fetchall()
    out: dict[tuple[str, str, str], str] = {}
    for link_id, kind, source, target_id in rows:
        out.setdefault((str(kind), str(source), str(target_id)), str(link_id))
    return out


def owner_from_metadata(
    metadata: dict[str, Any],
    link_ids: dict[tuple[str, str, str], str],
) -> ProjectWorkspaceOwner | None:
    """The stored assignment, with the CURRENT link id (``None`` when stale)."""
    raw = metadata.get(ASSIGNED_KEY)
    if not isinstance(raw, dict):
        return None
    kind, source, target, name = (raw.get(key) for key in ("link_kind", "source", "target_id", "name"))
    assigned_at = raw.get("assigned_at")
    if not all(isinstance(value, str) and value for value in (kind, source, target, name)):
        return None
    if type(assigned_at) is not int:
        assigned_at = 0
    return ProjectWorkspaceOwner(
        link_kind=kind,
        source=source,
        target_id=target,
        name=name,
        assigned_at=assigned_at,
        link_id=link_ids.get((kind, source, target)),
    )


# --- the fenced git runner -------------------------------------------------


def git_environment(real_path: str) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.pop("LANGUAGE", None)
    env.update(
        {
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_NO_LAZY_FETCH": "1",
            "GIT_CEILING_DIRECTORIES": os.path.dirname(real_path) or real_path,
            "LC_ALL": "C",
        }
    )
    return env


class _Git:
    def __init__(self) -> None:
        path = os.environ.get("PATH", "")
        exe = shutil.which("git", path=path)
        if not exe or not os.path.isabs(exe):
            raise RepoBranchesError("git is not available")
        self.exe = exe
        self.deadline = time.monotonic() + TOTAL_BUDGET_S

    def run(
        self,
        cwd: str,
        *args: str,
        ok: tuple[int, ...] = (0,),
        timeout: float = GIT_TIMEOUT_S,
    ) -> tuple[int, bytes]:
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise RepoBranchesError("git timed out")
        try:
            completed = subprocess.run(
                [self.exe, *_GIT_OPTIONS, *args],
                cwd=cwd,
                env=git_environment(cwd),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=min(timeout, remaining),
                check=False,
                shell=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise RepoBranchesError("git timed out") from exc
        except (FileNotFoundError, NotADirectoryError) as exc:
            if not os.path.isdir(cwd):
                raise RepoBranchesError(f"path does not exist: {cwd}") from exc
            raise RepoBranchesError("git is not available") from exc
        except OSError as exc:
            raise RepoBranchesError("git could not be started") from exc
        if len(completed.stdout) > OUTPUT_LIMIT_BYTES:
            raise RepoBranchesError("git output too large")
        if completed.returncode not in ok:
            raise _GitFailed(completed.returncode, completed.stderr or b"")
        return completed.returncode, completed.stdout


def _git_failure_text(error: _GitFailed) -> str:
    line = next(
        (part.strip() for part in error.stderr.decode("utf-8", "replace").splitlines() if part.strip()),
        f"exit status {error.returncode}",
    )
    return f"git failed: {_clean(line, 200)}"


def _clean(text: str, limit: int) -> str:
    cleaned = "".join(" " if unicodedata.category(char) == "Cc" else char for char in text).strip()
    return cleaned[:limit]


# --- parsing ----------------------------------------------------------------


def parse_branches(raw: bytes) -> tuple[list[ProjectRepoBranch], bool]:
    rows: list[ProjectRepoBranch] = []
    for record in raw.split(b"\n"):
        if not record:
            continue
        fields = record.split(b"\0")
        if len(fields) != 5:
            continue
        refname, commit, when, author, head = (field.decode("utf-8", "replace") for field in fields)
        if not refname.startswith(_HEADS) or len(refname) == len(_HEADS):
            continue
        try:
            committed_at = int(when) * 1000
        except ValueError:
            committed_at = 0
        rows.append(
            ProjectRepoBranch(
                name=refname[len(_HEADS):],
                commit=commit,
                committed_at=committed_at,
                author_name=_clean(author, AUTHOR_NAME_MAX),
                is_head=head == "*",
            )
        )
    truncated = len(rows) > BRANCH_LIMIT
    return rows[:BRANCH_LIMIT], truncated


def _c_unquote(text: str) -> str:
    """A C-quoted porcelain path ("..." with backslash escapes), else as is."""
    if len(text) < 2 or text[0] != '"' or text[-1] != '"' or os.path.isdir(text):
        return text
    body = text[1:-1]
    simple = {"n": 10, "t": 9, "r": 13, "a": 7, "b": 8, "f": 12, "v": 11, '"': 34, "\\": 92}
    out = bytearray()
    index = 0
    while index < len(body):
        char = body[index]
        if char == "\\" and index + 1 < len(body):
            nxt = body[index + 1]
            octal = body[index + 1:index + 4]
            if len(octal) == 3 and all(digit in "01234567" for digit in octal):
                out.append(int(octal, 8) & 0xFF)
                index += 4
                continue
            if nxt in simple:
                out.append(simple[nxt])
                index += 2
                continue
        out.extend(char.encode("utf-8"))
        index += 1
    return out.decode("utf-8", "replace")


def parse_worktrees(raw: bytes) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for line in raw.decode("utf-8", "replace").split("\n"):
        if not line:
            if current is not None:
                entries.append(current)
                current = None
            continue
        key, _, value = line.partition(" ")
        if key == "worktree":
            if current is not None:
                entries.append(current)
            current = {"path": _c_unquote(value)}
        elif current is None:
            continue
        elif key == "HEAD":
            current["head"] = value
        elif key == "branch":
            current["branch"] = value
        elif key in ("detached", "bare", "locked", "prunable"):
            current[key] = True
    if current is not None:
        entries.append(current)
    return entries[:WORKTREE_LIMIT]


def _branch_name(ref: Any) -> str | None:
    if isinstance(ref, str) and ref.startswith(_HEADS) and len(ref) > len(_HEADS):
        return ref[len(_HEADS):]
    return None


def _short(sha: Any) -> str | None:
    return sha[:7] if isinstance(sha, str) and sha and set(sha) != {"0"} else None


# --- origins (separate clones) -----------------------------------------------


def origin_place(url: str | None, base: str) -> tuple[str, str] | None:
    """A comparable place for an origin URL: a real local path, or the URL."""
    if not url:
        return None
    text = url.strip()
    if not text:
        return None
    if text.startswith("file://"):
        local = urllib.parse.unquote(urllib.parse.urlsplit(text).path)
    elif os.path.isabs(text):
        local = text
    elif text.startswith(("./", "../")):
        local = os.path.join(base, text)
    else:
        trimmed = text.rstrip("/")
        if trimmed.endswith(".git"):
            trimmed = trimmed[: -len(".git")]
        return ("url", trimmed.rstrip("/"))
    place = os.path.realpath(local)
    if os.path.basename(place) == ".git":
        place = os.path.dirname(place)
    return ("path", place)


def _origin(git: _Git, cwd: str) -> str | None:
    try:
        code, out = git.run(cwd, "config", "--get", "remote.origin.url", ok=(0, 1))
    except (_GitFailed, RepoBranchesError):
        return None
    if code != 0:
        return None
    return out.decode("utf-8", "replace").strip() or None


def _checked_out(git: _Git, cwd: str) -> tuple[str | None, str | None, bool]:
    """``(branch, short commit, detached)`` of the directory's own HEAD."""
    branch: str | None = None
    commit: str | None = None
    try:
        code, out = git.run(cwd, "symbolic-ref", "-q", "HEAD", ok=(0, 1))
        if code == 0:
            branch = _branch_name(out.decode("utf-8", "replace").strip())
        code, out = git.run(cwd, "rev-parse", "-q", "--verify", "HEAD", ok=(0, 1))
        if code == 0:
            commit = _short(out.decode("utf-8", "replace").strip())
    except (_GitFailed, RepoBranchesError):
        pass
    return branch, commit, branch is None and commit is not None


# --- the read ----------------------------------------------------------------


def _default_branch(
    git: _Git,
    real: str,
    names: set[str],
    main_branch: str | None,
) -> str | None:
    try:
        code, out = git.run(real, "symbolic-ref", "-q", "refs/remotes/origin/HEAD", ok=(0, 1, 128))
        if code == 0:
            target = out.decode("utf-8", "replace").strip()
            prefix = "refs/remotes/origin/"
            if target.startswith(prefix) and target[len(prefix):] in names:
                return target[len(prefix):]
    except (_GitFailed, RepoBranchesError):
        pass
    for candidate in ("main", "master"):
        if candidate in names:
            return candidate
    return main_branch if main_branch in names else None


def _fill_ahead_behind(
    git: _Git,
    real: str,
    default: str | None,
    branches: list[ProjectRepoBranch],
    checked_out: set[str],
) -> bool:
    """Counts for a bounded set of branches; True when some were left out."""
    if default is None:
        return False
    for branch in branches:
        if branch.name == default:
            branch.ahead = 0
            branch.behind = 0
    candidates = [b for b in branches if b.name != default and b.name in checked_out]
    candidates += [b for b in branches if b.name != default and b.name not in checked_out]
    stop = time.monotonic() + AHEAD_BEHIND_BUDGET_S
    done = 0
    for branch in candidates:
        if done >= AHEAD_BEHIND_LIMIT:
            break
        remaining = stop - time.monotonic()
        if remaining <= 0:
            break
        try:
            _, out = git.run(
                real,
                "rev-list",
                "--left-right",
                "--count",
                f"{_HEADS}{default}...{_HEADS}{branch.name}",
                timeout=min(GIT_TIMEOUT_S, remaining),
            )
        except (_GitFailed, RepoBranchesError):
            break
        parts = out.decode("utf-8", "replace").split()
        if len(parts) != 2 or not all(part.isdigit() for part in parts):
            break
        branch.behind, branch.ahead = int(parts[0]), int(parts[1])
        done += 1
    return any(b.ahead is None for b in branches)


def repo_branches_payload(project_id: str, resource_id: str) -> ProjectRepoBranchesResult:
    project_id = _validate_project_id(project_id)
    resource_id = resource_id.strip()
    if _read_project(project_id) is None:
        raise RepoBranchesError(f"project not found: {project_id}")
    with _connect_ui_cache_db() as conn:
        # A missing target must not resolve every sibling path (some may
        # live on offline mounts) or load assignments before refusing it.
        row = conn.execute(
            "SELECT kind, path, role, metadata_json FROM project_resources "
            "WHERE project_id = ? AND id = ? AND path IS NOT NULL",
            (project_id, resource_id),
        ).fetchone()
        if row is None or not _is_workspace_row(str(row[0]), str(row[2] or ""), row[3]):
            raise RepoBranchesError(f"project resource not found: {resource_id}")
        if row[0] != "repo":
            raise RepoBranchesError(f"resource is not a repo: {resource_id}")
        path = str(row[1])
        if not os.path.isdir(path):
            raise RepoBranchesError(f"path does not exist: {path}")
        if not os.path.lexists(os.path.join(path, ".git")):
            raise RepoBranchesError(f"not a git repository: {path}")
        linked = linked_workspaces(conn, project_id)
        target = next((item for item in linked if item.id == resource_id), None)
        if target is None or target.path != path or target.kind != "repo":
            raise RepoBranchesError(f"project resource not found: {resource_id}")
        link_ids = current_link_ids(conn, project_id)
    real = target.real
    git = _Git()

    try:
        _, out = git.run(real, "rev-parse", "--show-toplevel", "--git-common-dir")
    except _GitFailed as exc:
        raise RepoBranchesError(f"not a git repository: {path}") from exc
    lines = out.decode("utf-8", "replace").splitlines()
    if len(lines) < 2 or os.path.realpath(lines[0]) != real:
        raise RepoBranchesError(f"not a git repository: {path}")
    common = os.path.realpath(os.path.join(real, lines[1]))

    try:
        _, out = git.run(
            real,
            "for-each-ref",
            "--sort=-committerdate",
            f"--count={BRANCH_LIMIT + 1}",
            f"--format={_REF_FORMAT}",
            _HEADS,
        )
        branches, truncated = parse_branches(out)
        _, out = git.run(real, "worktree", "list", "--porcelain")
    except _GitFailed as exc:
        raise RepoBranchesError(_git_failure_text(exc)) from exc
    entries = parse_worktrees(out)

    by_real = {item.real: item for item in linked}
    worktrees: list[ProjectRepoWorktree] = []
    for index, entry in enumerate(entries):
        entry_path = str(entry["path"])
        entry_real = os.path.realpath(entry_path)
        resource = by_real.get(entry_real)
        worktrees.append(
            ProjectRepoWorktree(
                path=entry_path,
                name=os.path.basename(entry_path.rstrip("/")) or entry_path,
                branch=_branch_name(entry.get("branch")),
                commit=_short(entry.get("head")),
                detached=bool(entry.get("detached")),
                bare=bool(entry.get("bare")),
                locked=bool(entry.get("locked")),
                prunable=bool(entry.get("prunable")),
                missing=not os.path.isdir(entry_path),
                is_main=index == 0,
                is_self=entry_real == real,
                resource_id=resource.id if resource else None,
                assigned=owner_from_metadata(resource.metadata, link_ids) if resource else None,
            )
        )
    self_entry = next((item for item in worktrees if item.is_self), None)
    main_entry = worktrees[0] if worktrees and not worktrees[0].bare else None

    names = {branch.name for branch in branches}
    default = _default_branch(git, real, names, main_entry.branch if main_entry else None)
    checked_out = {item.branch for item in worktrees if item.branch}
    partial = _fill_ahead_behind(git, real, default, branches, checked_out)

    # A linked directory that is one of these worktrees belongs here; the
    # main worktree (or the earliest linked one) is where the list lives.
    worktree_reals = {os.path.realpath(item.path) for item in worktrees}
    members = [item for item in linked if item.real in worktree_reals]
    primary = next(
        (item for item in members if main_entry and item.real == os.path.realpath(main_entry.path)),
        members[0] if members else None,
    )
    worktree_of = (
        ProjectRepoRef(resource_id=primary.id, label=primary.label)
        if primary is not None and primary.id != target.id
        else None
    )

    clones = _linked_clones(git, real, common, linked, worktree_reals, link_ids)

    return ProjectRepoBranchesResult(
        project_id=project_id,
        resource_id=target.id,
        path=path,
        default_branch=default,
        head_branch=self_entry.branch if self_entry else None,
        head_commit=self_entry.commit if self_entry else None,
        branches=branches,
        truncated=truncated,
        branch_limit=BRANCH_LIMIT,
        ahead_behind_partial=partial,
        worktrees=worktrees,
        clones=clones,
        worktree_of=worktree_of,
        assigned=owner_from_metadata(target.metadata, link_ids),
        read_at=int(time.time() * 1000),
    )


def _linked_clones(
    git: _Git,
    real: str,
    common: str,
    linked: list[LinkedWorkspace],
    worktree_reals: set[str],
    link_ids: dict[tuple[str, str, str], str],
) -> list[ProjectRepoClone]:
    candidates = [
        item
        for item in linked
        if item.real not in worktree_reals and os.path.isdir(os.path.join(item.real, ".git"))
    ][:CLONE_PROBE_LIMIT]
    if not candidates:
        return []
    here = {real, common}
    if os.path.basename(common) == ".git":
        here.add(os.path.dirname(common))
    this_origin = origin_place(_origin(git, real), real)
    clones: list[ProjectRepoClone] = []
    for item in candidates:
        theirs = origin_place(_origin(git, item.real), item.real)
        related = (
            (theirs is not None and theirs[0] == "path" and theirs[1] in here)
            or (this_origin is not None and this_origin == ("path", item.real))
            or (theirs is not None and theirs[0] == "url" and theirs == this_origin)
        )
        if not related:
            continue
        branch, commit, detached = _checked_out(git, item.real)
        clones.append(
            ProjectRepoClone(
                path=item.path,
                name=os.path.basename(item.path.rstrip("/")) or item.path,
                resource_id=item.id,
                branch=branch,
                commit=commit,
                detached=detached,
                assigned=owner_from_metadata(item.metadata, link_ids),
            )
        )
    return clones


async def repo_branches_impl(
    body: ProjectRepoBranchesArgs,
    app_handle: "AppHandle",
) -> ProjectRepoBranchesResult:
    return await asyncio.to_thread(repo_branches_payload, body.project_id, body.resource_id)
