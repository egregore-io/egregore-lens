"""C45 Nerve Center document history: the read-only pre-enrollment inventory.

Contract: docs/contracts/nerve-center.md, ratified at 737477d4 as the
contract and fixture baseline. This is its first implementation pin and
nothing beyond it: classify() and inventory(), with the git availability
check they need.

Everything here only reads. It runs no git command in any repository, and
never creates, initialises, repairs, adopts, moves or removes anything. It
uses the standard library only, imports nothing from Lens and touches no
data home.

The directory boundary is established before anything below it is
inspected: the home's parent (`projects/`) is opened without following a
final link, the home is opened from that descriptor without following a
link, and every name below the home (`.git`, `.git/lens`, `.git/info`, the
tracked folders, each page and ignore file) is opened relative to its
parent's descriptor with O_NOFOLLOW. A link anywhere on that way is
reported and never read through, also when a folder is replaced by a link
between a check and the open. Listing reads at most a bounded number of
entries per folder, whatever they are.

Every filesystem call tells confirmed absence from an inspection failure.
ENOENT (and ENOTDIR or ELOOP where they mean "not a folder" or "a link")
are facts the inventory reports; any other error (EACCES, EIO, and so on),
or a file that changed between its check and its read, is an inspection
failure: inventory() returns a refusal naming what it could not inspect,
never a usable digest with an unexplained omission, and classify() raises
InspectionFailed.

Lens's own repository is recognised only by its full identity: `.git` a
real folder with `HEAD`, `objects/` and `refs/`; `.git/lens/format` exactly
"lens.nerve_history.v1 <32 lowercase hex>"; `.git/lens/branch` exactly
"main". Anything less is reported as invalid and refused, never repaired.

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
from dataclasses import dataclass
from pathlib import Path, PosixPath
from typing import Literal

GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_INVENTORY_ENTRIES = 2000
DISCOVERY_SLACK = 64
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
_FORMAT_LINE = re.compile(rb"^" + re.escape(FORMAT_MARKER.encode()) + rb" [0-9a-f]{32}\n?$")
_HEAD_LINE = re.compile(rb"^(ref: refs/heads/[A-Za-z0-9._/-]{1,200}|[0-9a-f]{40}|[0-9a-f]{64})\n?$")
_DISCOVERY_LIMIT = MAX_INVENTORY_ENTRIES + DISCOVERY_SLACK
_DIGEST_SCHEMA = "lens.nerve_history.inventory.v2"
_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
_FILE_FLAGS = os.O_RDONLY | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)

# "unknown": not inspected, or inspected and then contradicted; never reported as absent.
RepositoryKind = Literal["absent", "lens", "foreign", "invalid", "unknown"]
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


class InspectionFailed(Exception):
    """Something could not be inspected (not a confirmed absence); nothing may be concluded from it."""

    def __init__(self, what: str, error: BaseException | str) -> None:
        detail = error if isinstance(error, str) else (getattr(error, "strerror", None) or type(error).__name__)
        super().__init__(f"could not inspect {what}: {detail}")
        self.what = what
        self.detail = detail


class _Dir(PosixPath):
    """A directory's path together with a descriptor opened on it without following a link.

    It compares equal to the plain path; paths derived from it are plain.
    """

    def __init__(self, *args: object, fd: int) -> None:
        super().__init__(*args)
        self.fd = fd

    def with_segments(self, *segments: object) -> Path:
        return Path(*segments)


# --- descriptor-relative reads ------------------------------------------------------------


def _lstat_at(dir_fd: int, name: str, what: str | None = None) -> os.stat_result | None:
    """The entry's own status, or None when it is confirmed absent (ENOENT). Any other error raises."""
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise InspectionFailed(what or name, exc) from exc


def _open_dir_at(dir_fd: int, name: str) -> int:
    """A folder below dir_fd, never through a link (raises OSError, ELOOP for a link)."""
    return os.open(name, _DIR_FLAGS, dir_fd=dir_fd)


def _read_at(dir_fd: int, name: str, expected: os.stat_result | None, limit: int, what: str | None = None) -> bytes | None:
    """A regular file's bytes, opened below dir_fd without following a link; at most limit + 1 bytes.

    None only for a confirmed fact: missing (ENOENT), a link (ELOOP under
    O_NOFOLLOW), or not a regular file. When `expected` is given the file was
    already seen as a regular file, so any of those, or another device and
    inode, means it changed during inspection, which raises. Any other error
    raises too.
    """
    label = what or name
    try:
        fd = os.open(name, _FILE_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError as exc:
        if expected is not None:
            raise InspectionFailed(label, "changed during inspection") from exc
        return None
    except OSError as exc:
        if exc.errno == errno.ELOOP and expected is None:
            return None
        if exc.errno == errno.ELOOP:
            raise InspectionFailed(label, "changed during inspection") from exc
        raise InspectionFailed(label, exc) from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            if expected is not None:
                raise InspectionFailed(label, "changed during inspection")
            return None
        if expected is not None and (st.st_dev, st.st_ino) != (expected.st_dev, expected.st_ino):
            raise InspectionFailed(label, "changed during inspection")
        chunks: list[bytes] = []
        remaining = limit + 1
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 1 << 16))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    except OSError as exc:
        raise InspectionFailed(label, exc) from exc
    finally:
        os.close(fd)


def _open_home(home: Path) -> tuple[_Dir | None, list[str], str | None]:
    """Establish the boundary: (home directory, links found, problem).

    The parent (`projects/`) must not be a link and is opened without
    following one; the home is opened from the parent's descriptor without
    following one. Nothing below the home is touched here.
    """
    parent = home.parent
    try:
        parent_st = os.lstat(parent)
    except FileNotFoundError:
        return None, [], f"the project folder does not exist: {home}"
    except OSError as exc:
        raise InspectionFailed(str(parent), exc) from exc
    if stat.S_ISLNK(parent_st.st_mode):
        return None, ["../"], None
    if not stat.S_ISDIR(parent_st.st_mode):
        return None, [], f"the project folder does not exist: {home}"
    try:
        parent_fd = os.open(parent, _DIR_FLAGS)
    except OSError as exc:
        raise InspectionFailed(str(parent), "changed during inspection" if exc.errno in (
            errno.ENOENT, errno.ELOOP, errno.ENOTDIR) else exc) from exc
    try:
        home_st = _lstat_at(parent_fd, home.name, str(home))
        if home_st is None:
            return None, [], f"the project folder does not exist: {home}"
        if stat.S_ISLNK(home_st.st_mode):
            return None, ["./"], None
        if not stat.S_ISDIR(home_st.st_mode):
            return None, [], f"the project folder is not a folder: {home}"
        try:
            home_fd = _open_dir_at(parent_fd, home.name)
        except OSError as exc:
            raise InspectionFailed(str(home), "changed during inspection" if exc.errno in (
                errno.ENOENT, errno.ELOOP, errno.ENOTDIR) else exc) from exc
        return _Dir(home, fd=home_fd), [], None
    finally:
        os.close(parent_fd)


# --- classify -------------------------------------------------------------------------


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


def _qualify_file(folder_fd: int, name: str, rel: str | None = None, listed: bool = False) -> tuple[str | None, int, str]:
    """Rules 6 (the file) and 7 for one name inside an opened tracked folder.

    `listed` means the name came from the folder's listing, so its absence
    now is a change during inspection, not a fact about the folder.
    """
    label = rel or name
    st = _lstat_at(folder_fd, name, label)
    if st is None:
        if listed:
            raise InspectionFailed(label, "changed during inspection")
        return "not_regular", 0, ""
    if stat.S_ISLNK(st.st_mode):
        return "link", 0, ""
    if not stat.S_ISREG(st.st_mode):
        return "not_regular", 0, ""
    if st.st_nlink != 1:
        return "hard_linked", 0, ""
    if st.st_size > MAX_PAGE_BYTES:
        return "too_large", 0, ""
    data = _read_at(folder_fd, name, st, MAX_PAGE_BYTES, label)
    if data is None:  # not reached: with `st` given, every non-fact raises
        raise InspectionFailed(label, "changed during inspection")
    if len(data) > MAX_PAGE_BYTES:
        return "too_large", 0, ""
    if b"\x00" in data:
        return "not_text", 0, ""
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return "not_text", 0, ""
    return None, len(data), hashlib.sha256(data).hexdigest()


def _open_tracked_folder(home_fd: int, folder: str, listed_kind: str | None = None) -> tuple[int | None, str | None]:
    """(descriptor, None) for a real tracked folder, else (None, reason) for a confirmed fact.

    Confirmed facts: absent (ENOENT), a link, not a folder. When the name
    came from the home's listing (`listed_kind` is what the listing saw:
    "dir", "link" or "other"), its absence now, or a different kind now, is
    a change during inspection, which raises, never an ordinary exclusion.
    A folder that fails to open after its check is a link if the open says
    ELOOP (replaced by a link: never read through), and otherwise an
    inspection failure, which raises.
    """
    st = _lstat_at(home_fd, folder, f"{folder}/")
    if st is None:
        if listed_kind is not None:
            raise InspectionFailed(f"{folder}/", "changed during inspection")
        return None, "not_regular"
    kind = "link" if stat.S_ISLNK(st.st_mode) else "dir" if stat.S_ISDIR(st.st_mode) else "other"
    if listed_kind is not None and kind != listed_kind:
        raise InspectionFailed(f"{folder}/", "changed during inspection")
    if kind == "link":
        return None, "link"
    if kind == "other":
        return None, "not_regular"
    try:
        return _open_dir_at(home_fd, folder), None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None, "link"
        raise InspectionFailed(f"{folder}/", "changed during inspection" if exc.errno in (
            errno.ENOENT, errno.ENOTDIR) else exc) from exc


def classify(home: Path | str, rel_path: str) -> Classification:
    """Whether a path relative to the home is a page (C45 section 2, rules 1 to 7).

    `ignored_by_git` is not decided here: before enrollment no repository
    exists to ask, and classify never creates one. Raises InspectionFailed
    when something could not be inspected (anything but a confirmed fact).
    """
    reason = _string_reason(rel_path)
    if reason:
        return Classification(False, reason)
    home_dir, linked, _problem = _open_home(Path(home))
    if linked:
        return Classification(False, "link")
    if home_dir is None:
        return Classification(False, "not_regular")
    try:
        folder, name = rel_path.split("/")
        folder_fd, folder_reason = _open_tracked_folder(home_dir.fd, folder)
        if folder_fd is None:
            return Classification(False, folder_reason)
        try:
            reason, _size, _sha = _qualify_file(folder_fd, name)
        finally:
            os.close(folder_fd)
        return Classification(reason is None, reason)
    finally:
        os.close(home_dir.fd)


# --- inventory ---------------------------------------------------------------------------


def _enclosing_repository(home: Path) -> str | None:
    """The nearest folder above the home with a `.git` entry, by the filesystem alone.

    ENOENT (or ENOTDIR) is a confirmed absence at that level; any other error
    means the question cannot be answered and raises.
    """
    absolute = Path(os.path.abspath(home))
    for ancestor in absolute.parents:
        candidate = ancestor / GIT_DIR
        try:
            os.lstat(candidate)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError as exc:
            raise InspectionFailed(str(candidate), exc) from exc
        return str(ancestor)
    return None


def _real_dir_at(dir_fd: int, name: str) -> bool:
    st = _lstat_at(dir_fd, name, f".git/{name}")
    return st is not None and stat.S_ISDIR(st.st_mode)


def _repository_kind(home: _Dir) -> tuple[RepositoryKind, str | None]:
    """What `<home>/.git` is, through descriptors only, never following a link and never running git.

    "lens" requires the full identity (module docstring); a `.git` without
    `.git/lens` is "foreign"; anything else (a link anywhere on the way, a
    git file, a marker without its repository id, a missing or other branch,
    a missing HEAD, objects or refs) is "invalid".
    """
    st = _lstat_at(home.fd, GIT_DIR, ".git")
    if st is None:
        return "absent", None
    if not stat.S_ISDIR(st.st_mode):
        return "invalid", None
    try:
        git_fd = _open_dir_at(home.fd, GIT_DIR)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return "invalid", None
        raise InspectionFailed(".git/", "changed during inspection" if exc.errno in (
            errno.ENOENT, errno.ENOTDIR) else exc) from exc
    try:
        lens_st = _lstat_at(git_fd, "lens", ".git/lens")
        if lens_st is None:
            return "foreign", None
        if not stat.S_ISDIR(lens_st.st_mode):
            return "invalid", None
        try:
            lens_fd = _open_dir_at(git_fd, "lens")
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return "invalid", None
            raise InspectionFailed(".git/lens/", "changed during inspection" if exc.errno in (
                errno.ENOENT, errno.ENOTDIR) else exc) from exc
        try:
            fmt = _read_at(lens_fd, "format", None, 256, ".git/lens/format")
            branch = _read_at(lens_fd, "branch", None, 256, ".git/lens/branch")
        finally:
            os.close(lens_fd)
        if fmt is None or not _FORMAT_LINE.match(fmt):
            return "invalid", None
        if branch is None or branch.rstrip(b"\n") != DEFAULT_BRANCH.encode():
            return "invalid", None
        head = _read_at(git_fd, "HEAD", None, 256, ".git/HEAD")
        if head is None or not _HEAD_LINE.match(head):
            return "invalid", None
        if not (_real_dir_at(git_fd, "objects") and _real_dir_at(git_fd, "refs")):
            return "invalid", None
        info = _lstat_at(git_fd, "info", ".git/info")
        if info is not None and not stat.S_ISDIR(info.st_mode):
            return "invalid", None
        return "lens", DEFAULT_BRANCH
    finally:
        os.close(git_fd)


def _ignore_input(dir_fd: int, name: str, rel: str) -> tuple[str, str, bool]:
    """(rel, SHA-256 or what stopped it, bound): an ignore file is either hashed whole or declined."""
    st = _lstat_at(dir_fd, name, rel)
    if st is None:
        raise InspectionFailed(rel, "changed during inspection")  # it was listed a moment ago
    if stat.S_ISLNK(st.st_mode):
        return rel, "link", True  # git does not read a linked ignore file either; never followed
    if not stat.S_ISREG(st.st_mode):
        return rel, "unreadable", False
    if st.st_size > MAX_PAGE_BYTES:
        return rel, "too_large", False
    data = _read_at(dir_fd, name, st, MAX_PAGE_BYTES, rel)
    if data is None:  # not reached: with `st` given, every non-fact raises
        raise InspectionFailed(rel, "changed during inspection")
    if len(data) > MAX_PAGE_BYTES:
        return rel, "too_large", False
    return rel, hashlib.sha256(data).hexdigest(), True


def _exclude_input(home: _Dir) -> tuple[str, str, bool] | None:
    """Lens's repository only: `.git/info/exclude`, through descriptors."""
    try:
        git_fd = _open_dir_at(home.fd, GIT_DIR)
    except OSError as exc:
        raise InspectionFailed(".git/", exc) from exc
    try:
        if _lstat_at(git_fd, "info", ".git/info") is None:
            return None
        try:
            info_fd = _open_dir_at(git_fd, "info")
        except OSError as exc:
            raise InspectionFailed(".git/info/", exc) from exc
        try:
            if _lstat_at(info_fd, "exclude", ".git/info/exclude") is None:
                return None
            return _ignore_input(info_fd, "exclude", ".git/info/exclude")
        finally:
            os.close(info_fd)
    finally:
        os.close(git_fd)


def _sorted_entries(directory: _Dir) -> tuple[list[os.DirEntry[str]], bool]:
    """(entries sorted by name, overflowed): at most the discovery bound is ever held in memory."""
    found: list[os.DirEntry[str]] = []
    overflowed = False
    with os.scandir(directory.fd) as it:
        for entry in it:
            if len(found) >= _DISCOVERY_LIMIT:
                overflowed = True
                break
            found.append(entry)
    found.sort(key=lambda entry: entry.name)
    return found, overflowed


def _digest(payload: dict[str, object]) -> str:
    text = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def inventory(home: Path | str, *, runner: GitRunner) -> Inventory:
    """The read-only pre-enrollment inventory of one project folder (C45 section 4, step 1).

    Lists the qualifying pages with size and SHA-256 and every exclusion with
    its reason (a non-tracked entry of the home once, a folder inside a
    tracked folder once as `nested`, never descending into either), binds
    each ignore file's whole contents in the digest (or declines), and says
    whether enrollment would be refused and why. A listing that fails or
    overflows makes the inventory incomplete and refused, never empty. It
    never runs git, never creates a temporary repository, and never reads
    through a link.
    """
    home = Path(home)
    git_available = bool(runner.available)
    failure: InspectionFailed | None = None
    enclosing: str | None = None
    home_dir: _Dir | None = None
    linked: list[str] = []
    problem: str | None = None
    try:
        enclosing = _enclosing_repository(home)
        home_dir, linked, problem = _open_home(home)
    except InspectionFailed as exc:
        failure = exc

    tracked: list[tuple[str, int, str]] = []
    excluded: list[tuple[str, str]] = []
    ignore_inputs: list[tuple[str, str]] = []
    declined: list[str] = []
    unlisted: list[str] = []
    leftovers: list[str] = []
    truncated = False
    repo_kind: RepositoryKind = "unknown"
    git_listed = False
    contradictions: list[str] = []
    history_branch: str | None = None

    def add(entry: tuple[str, str] | tuple[str, int, str], into: list) -> bool:
        nonlocal truncated
        if len(tracked) + len(excluded) >= MAX_INVENTORY_ENTRIES:
            truncated = True
            return False
        into.append(entry)
        return True

    def note_ignore(dir_fd: int, name: str, rel: str) -> None:
        rel_out, value, bound = _ignore_input(dir_fd, name, rel)
        ignore_inputs.append((rel_out, value))
        if not bound:
            declined.append(rel_out)

    def is_folder(entry: os.DirEntry[str], rel: str) -> bool:
        try:
            return entry.is_dir(follow_symlinks=False)
        except OSError as exc:
            raise InspectionFailed(rel, exc) from exc

    if home_dir is not None:
        try:
            repo_kind, history_branch = _repository_kind(home_dir)
            top_listed = False
            try:
                top, overflowed = _sorted_entries(home_dir)
                top_listed = True
            except OSError as exc:
                top, overflowed = [], False
                unlisted.append(f"./ ({exc.strerror or type(exc).__name__})")
            truncated = truncated or overflowed
            # Reconcile the .git check with the listing before anything else, so
            # a later refusal never hides it: a sighting counts even in an
            # incomplete listing; an absence only in a complete one.
            git_listed = any(entry.name == GIT_DIR for entry in top)
            if repo_kind == "absent" and git_listed:
                contradictions.append(".git was absent at its check but present in the listing")
                repo_kind, history_branch = "unknown", None
            elif repo_kind in ("lens", "foreign", "invalid") and top_listed and not overflowed and not git_listed:
                contradictions.append(".git was present at its check but missing from the listing")
                repo_kind, history_branch = "unknown", None
            for entry in top:
                name = entry.name
                if name == GIT_DIR:
                    continue
                if name.startswith(TEMPORARY_SIBLING_PREFIX):
                    leftovers.append(name)
                    continue
                if name == ".gitignore":
                    note_ignore(home_dir.fd, name, name)
                if name in TRACKED_FOLDERS:
                    try:
                        listed_kind = "link" if entry.is_symlink() else "dir" if entry.is_dir(follow_symlinks=False) else "other"
                    except OSError as exc:
                        raise InspectionFailed(f"{name}/", exc) from exc
                    folder_fd, folder_reason = _open_tracked_folder(home_dir.fd, name, listed_kind)
                    if folder_fd is None:
                        if folder_reason == "link":
                            linked.append(f"{name}/")
                            if not add((f"{name}/", "link"), excluded):
                                break
                        elif not add((name, "outside_tracked_folders"), excluded):
                            break
                        continue
                    try:
                        folder_dir = _Dir(home / name, fd=folder_fd)
                        try:
                            subs, sub_overflow = _sorted_entries(folder_dir)
                        except OSError as exc:
                            unlisted.append(f"{name}/ ({exc.strerror or type(exc).__name__})")
                            continue
                        truncated = truncated or sub_overflow
                        for sub in subs:
                            rel = f"{name}/{sub.name}"
                            if sub.name == ".gitignore":
                                note_ignore(folder_fd, sub.name, rel)
                            if is_folder(sub, rel):
                                if not add((f"{rel}/", "nested"), excluded):
                                    break
                                continue
                            reason = _string_reason(rel)
                            size, sha = 0, ""
                            if reason is None:
                                reason, size, sha = _qualify_file(folder_fd, sub.name, rel, listed=True)
                            added = add((rel, size, sha), tracked) if reason is None else add((rel, reason), excluded)
                            if not added:
                                break
                    finally:
                        os.close(folder_fd)
                    if truncated:
                        break
                    continue
                key = f"{name}/" if is_folder(entry, name) else name
                if not add((key, "outside_tracked_folders"), excluded):
                    break
            if repo_kind == "lens" and not contradictions:
                exclude = _exclude_input(home_dir)
                if exclude is not None:
                    ignore_inputs.append(exclude[:2])
                    if not exclude[2]:
                        declined.append(exclude[0])
        except InspectionFailed as exc:
            failure = exc
        finally:
            os.close(home_dir.fd)

    # One precedence rule, whatever the repository: an inspection that failed,
    # contradicts itself, or is incomplete or unbound declines, with its reason.
    incomplete: str | None = None
    if failure is not None:
        incomplete = f"{failure}; the inventory is incomplete and nothing may be concluded from it"
    elif contradictions:
        incomplete = f"the inspection contradicts itself: {contradictions[0]}; nothing may be concluded from it"
    elif unlisted:
        incomplete = f"could not list {unlisted[0]}; the inventory is incomplete"
    elif declined:
        incomplete = f"the ignore file {declined[0]} cannot be read within {MAX_PAGE_BYTES} bytes; Lens cannot bind it"
    elif truncated:
        incomplete = f"the folder has more than {MAX_INVENTORY_ENTRIES} entries to review; the inventory is incomplete"

    state: InventoryState
    reason: str | None
    if incomplete is not None:
        state, reason = "refused", incomplete
    elif home_dir is None:
        state = "refused"
        if linked:
            first = linked[0]
            shown = home.parent if first == "../" else home
            reason = f"{shown} is a link; Lens records only pages inside the project folder"
        else:
            reason = problem
    elif repo_kind == "lens":
        state, reason = "enrolled", None
    elif leftovers:
        state = "enrollment_interrupted"
        reason = f"an interrupted set-up left {home / leftovers[0]}; remove it to try again"
    else:
        state, reason = "refused", None
        if not git_available:
            reason = "git is not available"
        elif enclosing:
            reason = f"the project folder is inside another git repository: {enclosing}"
        elif linked:
            reason = f"{home / linked[0].rstrip('/')} is a link; Lens records only pages inside the project folder"
        elif repo_kind == "foreign":
            reason = "this folder is already a git repository; Lens does not adopt existing repositories yet"
        elif repo_kind == "invalid":
            reason = "this folder's .git is not a complete Lens repository; Lens neither adopts nor repairs it"
        else:
            state = "not_enrolled"

    tracked.sort()
    excluded.sort()
    ignore_inputs.sort()
    digest = _digest(
        {
            "schema": _DIGEST_SCHEMA,
            "boundary": problem or ("linked" if home_dir is None and linked else "ok"),
            "failure": str(failure) if failure is not None else None,
            "contradictions": contradictions,
            "repository": repo_kind,
            "history_branch": history_branch,
            "leftovers": sorted(leftovers),
            "enclosing_repository": enclosing,
            "linked_paths": linked,
            "git_available": git_available,
            "tracked": tracked,
            "excluded": excluded,
            "ignore_files": ignore_inputs,
            "declined": sorted(declined),
            "unlisted": sorted(unlisted),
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
    "InspectionFailed",
    "DEFAULT_BRANCH",
    "DISCOVERY_SLACK",
    "EXCLUSION_REASONS",
    "GIT_DIR",
    "GitRunner",
    "Inventory",
    "MAX_INVENTORY_ENTRIES",
    "MAX_PAGE_BYTES",
    "RepositoryState",
    "TRACKED_FOLDERS",
    "classify",
    "inventory",
]
