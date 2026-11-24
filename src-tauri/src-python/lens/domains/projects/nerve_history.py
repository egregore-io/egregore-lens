"""C45 Nerve Center document history: the read-only pre-enrollment inventory.

Contract: docs/contracts/nerve-center.md, ratified at 737477d4 as the
contract and fixture baseline. This is its first implementation pin and
nothing beyond it: classify() and inventory(), with the git availability
check they need.

Everything here only reads. It runs no git command in any repository, and
never creates, initialises, repairs, adopts, moves or removes anything. It
never follows a symbolic link: entries are examined with lstat, files are
opened with O_NOFOLLOW and checked against the lstat they were classified
by, and a linked folder is reported, never entered. It uses the standard
library only, so it imports nothing from Lens and touches no data home.

Set-up, enrollment, capture, finishing and the observer are later slices.
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import shutil
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_INVENTORY_ENTRIES = 2000
FORMAT_MARKER = "lens.nerve_history.v1"
TEMPORARY_SIBLING_PREFIX = ".git.lens-tmp-"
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
_NAME_RULE = re.compile(r"^[a-z0-9][a-z0-9-]*\.md$")
_MAX_NAME = 128
_DIGEST_SCHEMA = "lens.nerve_history.inventory.v1"
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)

RepositoryKind = Literal["absent", "lens", "foreign", "invalid"]
InventoryState = Literal["not_enrolled", "enrolled", "enrollment_interrupted", "refused"]


@dataclass(frozen=True)
class Classification:
    tracked: bool
    reason: str | None


@dataclass(frozen=True)
class RepositoryState:
    """What the pre-enrollment inventory can say about `.git` from the filesystem alone.

    This slice fills `repository` and, for Lens's own repository,
    `history_branch`. Every other field of the contract's record stays None:
    not inspected (no git command runs, and a foreign repository is never read
    through git).
    """

    repository: RepositoryKind
    history_branch: str | None = None
    head_branch: str | None = None
    detached: bool | None = None
    head_commit: str | None = None
    history_tip: str | None = None
    operation: str | None = None
    index_locked: bool | None = None
    publisher_active: bool | None = None
    staged_paths: list[str] | None = None
    differs_from_history: list[str] | None = None
    modified_pages: list[str] | None = None
    unreadable_pages: list[str] | None = None
    interrupted: list[str] | None = None
    hooks: list[str] | None = None
    signing_configured: bool | None = None
    identity_configured: bool | None = None


@dataclass(frozen=True)
class Inventory:
    state: InventoryState
    reason: str | None
    git_available: bool
    enclosing_repository: str | None
    linked_paths: list[str]
    repository: RepositoryState
    tracked: list[tuple[str, int, str]]
    excluded: list[tuple[str, str]]
    truncated: bool
    digest: str


class GitRunner:
    """The door to git. In this slice it only answers whether git is available.

    Git is looked up on the given PATH (the process's own when None) and is
    available only when it resolves to an absolute path, so a relative PATH
    entry can never select a git planted in a project folder.
    """

    def __init__(self, home: Path | str, *, path_env: str | None = None) -> None:
        self.home = Path(home)
        search = os.environ.get("PATH", "") if path_env is None else path_env
        found = shutil.which("git", path=search)
        self.git: str | None = found if found and os.path.isabs(found) else None

    @property
    def available(self) -> bool:
        return self.git is not None


# --- classify ---------------------------------------------------------------------


def _string_reason(rel_path: str) -> str | None:
    """Rules 1 to 5: the path alone."""
    segments = str(rel_path).split("/")
    if len(segments) == 1 or segments[0] not in TRACKED_FOLDERS:
        return "outside_tracked_folders"
    if len(segments) >= 3:
        return "nested"
    name = segments[1]
    if name.startswith("."):
        return "hidden"
    if not name.endswith(".md"):
        return "not_markdown"
    if len(name) > _MAX_NAME or not _NAME_RULE.match(name):
        return "name_rule"
    if rel_path == "plans/index.md":
        return "generated"
    return None


def _is_link(path: Path) -> bool:
    try:
        return stat.S_ISLNK(os.lstat(path).st_mode)
    except OSError:
        return False


def _read_regular(path: Path, expected: os.stat_result | None, limit: int) -> bytes | None:
    """The file's bytes without following a link, or None when it is not the regular file expected.

    Reads at most limit + 1 bytes, so a file over the limit is known as such
    without reading it whole.
    """
    try:
        fd = os.open(path, _READ_FLAGS)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        if expected is not None and (st.st_dev, st.st_ino) != (expected.st_dev, expected.st_ino):
            return None
        chunks: list[bytes] = []
        remaining = limit + 1
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 1 << 16))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    except OSError:
        return None
    finally:
        os.close(fd)


def _qualify(home: Path, rel_path: str) -> tuple[str | None, int, str]:
    """(reason or None, size, sha256) for one path, by rules 1 to 7 in order."""
    reason = _string_reason(rel_path)
    if reason:
        return reason, 0, ""
    folder, name = rel_path.split("/")
    for container in (home.parent, home, home / folder):
        if _is_link(container):
            return "link", 0, ""
    path = home / folder / name
    try:
        st = os.lstat(path)
    except OSError:
        return "not_regular", 0, ""
    if stat.S_ISLNK(st.st_mode):
        return "link", 0, ""
    if not stat.S_ISREG(st.st_mode):
        return "not_regular", 0, ""
    if st.st_nlink != 1:
        return "hard_linked", 0, ""
    if st.st_size > MAX_PAGE_BYTES:
        return "too_large", 0, ""
    data = _read_regular(path, st, MAX_PAGE_BYTES)
    if data is None:
        return "not_regular", 0, ""
    if len(data) > MAX_PAGE_BYTES:
        return "too_large", 0, ""
    if b"\x00" in data:
        return "not_text", 0, ""
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return "not_text", 0, ""
    return None, len(data), hashlib.sha256(data).hexdigest()


def classify(home: Path | str, rel_path: str) -> Classification:
    """Whether a path relative to the home is a page (C45 section 2, rules 1 to 7).

    `ignored_by_git` is not decided here: before enrollment no repository
    exists to ask, and classify never creates one.
    """
    reason, _size, _sha = _qualify(Path(home), rel_path)
    return Classification(tracked=reason is None, reason=reason)


# --- inventory ----------------------------------------------------------------------


def _enclosing_repository(home: Path) -> str | None:
    """The nearest folder above the home with a `.git` entry, by the filesystem alone."""
    absolute = Path(os.path.abspath(home))
    for ancestor in absolute.parents:
        if os.path.lexists(ancestor / GIT_DIR):
            return str(ancestor)
    return None


def _repository_kind(home: Path) -> tuple[RepositoryKind, str | None]:
    """What `<home>/.git` is, without running git and without following a link."""
    git_dir = home / GIT_DIR
    try:
        st = os.lstat(git_dir)
    except FileNotFoundError:
        return "absent", None
    except OSError:
        return "invalid", None
    if not stat.S_ISDIR(st.st_mode):
        return "invalid", None  # a link or a git file pointing elsewhere: never followed
    marker = _read_regular(git_dir / "lens" / "format", None, 4096)
    if marker is not None and marker.split()[:1] == [FORMAT_MARKER.encode()]:
        branch = _read_regular(git_dir / "lens" / "branch", None, 256)
        name = branch.decode("utf-8", "replace").strip() if branch else DEFAULT_BRANCH
        return "lens", name or DEFAULT_BRANCH
    return "foreign", None


def _ignore_input(path: Path, rel: str) -> tuple[str, str]:
    """An ignore file recorded for the digest: its SHA-256, or what stopped it being read."""
    if _is_link(path):
        return rel, "link"
    data = _read_regular(path, None, MAX_PAGE_BYTES)
    if data is None:
        return rel, "unreadable"
    if len(data) > MAX_PAGE_BYTES:
        return rel, "too_large"
    return rel, hashlib.sha256(data).hexdigest()


def _sorted_entries(folder: Path) -> list[os.DirEntry[str]]:
    with os.scandir(folder) as it:
        return sorted(it, key=lambda entry: entry.name)


def _digest(payload: dict[str, object]) -> str:
    text = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def inventory(home: Path | str, *, runner: GitRunner) -> Inventory:
    """The read-only pre-enrollment inventory of one project folder (C45 section 4, step 1).

    Lists the qualifying pages with size and SHA-256 and every exclusion with
    its reason (a non-tracked entry of the home once, a folder inside a
    tracked folder once as `nested`, never descending into either), records
    the ignore files' contents for the digest, and says whether enrollment
    would be refused and why. It never runs git, never creates a temporary
    repository, and never enters a linked folder.
    """
    home = Path(home)
    git_available = bool(runner.available)
    enclosing = _enclosing_repository(home)
    repo_kind, history_branch = _repository_kind(home)
    linked: list[str] = []
    if _is_link(home.parent):
        linked.append("../")
    if _is_link(home):
        linked.append("./")

    tracked: list[tuple[str, int, str]] = []
    excluded: list[tuple[str, str]] = []
    ignore_inputs: list[tuple[str, str]] = []
    leftovers: list[str] = []
    truncated = False
    missing = False

    def room() -> bool:
        nonlocal truncated
        if len(tracked) + len(excluded) >= MAX_INVENTORY_ENTRIES:
            truncated = True
            return False
        return True

    if not linked:
        try:
            top = _sorted_entries(home)
        except FileNotFoundError:
            top, missing = [], True
        for entry in top:
            name = entry.name
            if name == GIT_DIR:
                continue
            if name.startswith(TEMPORARY_SIBLING_PREFIX):
                leftovers.append(name)
                continue
            if not room():
                break
            if name == ".gitignore":
                ignore_inputs.append(_ignore_input(home / name, name))
            if name in TRACKED_FOLDERS and entry.is_symlink():
                excluded.append((f"{name}/", "link"))
                linked.append(f"{name}/")
                continue
            if name in TRACKED_FOLDERS and entry.is_dir(follow_symlinks=False):
                for sub in _sorted_entries(home / name):
                    if not room():
                        break
                    rel = f"{name}/{sub.name}"
                    if sub.name == ".gitignore":
                        ignore_inputs.append(_ignore_input(home / rel, rel))
                    if sub.is_dir(follow_symlinks=False):
                        excluded.append((f"{rel}/", "nested"))
                        continue
                    reason, size, sha = _qualify(home, rel)
                    if reason is None:
                        tracked.append((rel, size, sha))
                    else:
                        excluded.append((rel, reason))
                continue
            key = f"{name}/" if entry.is_dir(follow_symlinks=False) else name
            excluded.append((key, "outside_tracked_folders"))
        if repo_kind == "lens":
            ignore_inputs.append(_ignore_input(home / GIT_DIR / "info" / "exclude", ".git/info/exclude"))

    state: InventoryState
    reason: str | None
    if repo_kind == "lens":
        state, reason = "enrolled", None
    elif leftovers:
        state = "enrollment_interrupted"
        reason = f"an interrupted set-up left {home / leftovers[0]}; remove it to try again"
    else:
        state, reason = "refused", None
        if missing:
            reason = f"the project folder does not exist: {home}"
        elif not git_available:
            reason = "git is not available"
        elif enclosing:
            reason = f"the project folder is inside another git repository: {enclosing}"
        elif linked:
            first = linked[0]
            shown = home.parent if first == "../" else home if first == "./" else home / first.rstrip("/")
            reason = f"{shown} is a link; Lens records only pages inside the project folder"
        elif repo_kind in ("foreign", "invalid"):
            reason = "this folder is already a git repository; Lens does not adopt existing repositories yet"
        elif truncated:
            reason = f"the folder has more than {MAX_INVENTORY_ENTRIES} entries to review"
        else:
            state = "not_enrolled"

    tracked.sort()
    excluded.sort()
    ignore_inputs.sort()
    digest = _digest(
        {
            "schema": _DIGEST_SCHEMA,
            "repository": repo_kind,
            "history_branch": history_branch,
            "leftovers": sorted(leftovers),
            "enclosing_repository": enclosing,
            "linked_paths": linked,
            "git_available": git_available,
            "tracked": tracked,
            "excluded": excluded,
            "ignore_files": ignore_inputs,
            "truncated": truncated,
        }
    )
    return Inventory(
        state=state,
        reason=reason,
        git_available=git_available,
        enclosing_repository=enclosing,
        linked_paths=linked,
        repository=RepositoryState(repository=repo_kind, history_branch=history_branch),
        tracked=tracked,
        excluded=excluded,
        truncated=truncated,
        digest=digest,
    )


__all__ = [
    "Classification",
    "DEFAULT_BRANCH",
    "EXCLUSION_REASONS",
    "GIT_DIR",
    "GitRunner",
    "Inventory",
    "MAX_PAGE_BYTES",
    "RepositoryState",
    "TRACKED_FOLDERS",
    "classify",
    "inventory",
]
