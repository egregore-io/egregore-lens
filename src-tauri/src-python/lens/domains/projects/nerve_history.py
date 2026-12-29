"""C45 Nerve Center document history: inventory, set-up, enrollment and the writer.

Contract: docs/contracts/nerve-center.md, ratified at 737477d4 as the
contract and fixture baseline. Implemented here:

- the read-only pre-enrollment inventory (classify, inventory), passed by
  Reviewer at 07df00f9;
- set-up and enrollment (set_up_new, enroll) with section 9's restricted
  git runner (GitRunner.argv, env, run), passed by Reviewer at d14372fc;
- the writer (save_base, capture_save, capture_pending; section 5): a save
  the host already published is queued, then committed to main only when
  its order is proved, through a private index, git's own index lock, a
  compare-and-swap of main and Lens's ledger. Anything short of recorded
  stops without further publication or repair. History and diff only inspect persisted evidence.
  Neither retries nor finishes a write.

classify() and inventory() only read: they run no git command and never
create, initialise, repair, adopt, move or remove anything. set_up_new()
and enroll() write only inside a temporary sibling they create themselves,
`<home>/.git.lens-tmp-<random>`, and publish it whole with one no-replace
rename to `<home>/.git`; before that rename nothing is published, and
after it the repository is complete. set_up_new publishes an unborn main
with no index and no commit. enroll publishes, in the same rename, one
root commit of exactly the approved pages and an index holding exactly
those entries. Neither adopts a repository the other made, or any other.
The module uses the standard library only, imports nothing from Lens and
touches no data home.

An approval is a digest of one inventory. It names the folder it reviewed
(its absolute path, device and inode, and each tracked folder's device and
inode) and the pages with their bytes and modes, so it never enrolls
another folder with identical contents or a replacement at the same path.
enroll re-inventories under the home's lock and refuses unless the digest
is the same; it reads every page again, baselines only bytes whose SHA-256
is the approved one, checks that git stored exactly those bytes, and takes
one more inventory just before publishing. Where the file system keeps no
birth time for the reviewed folders, nothing binds the approval to them,
so enrollment is declined before anything is built (a failed statx is an
inspection failure, not "no birth time"). Before the rename the stage must
prove the promised result (HEAD, main, tree, index, objects, the one
enrollment receipt); it is pinned by a descriptor held from just after it
was made. Nothing is fsynced: the guarantees are about a process that
dies, not about power loss.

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

Finishing and the observer are separate.
"""
from __future__ import annotations

import ctypes
import errno
try:
    import fcntl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import struct
import subprocess
import sys
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from threading import Lock
from pathlib import Path, PosixPath
from typing import Callable, Literal

GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
TRACKED_FOLDERS = ("plans", "docs", "reports", "templates")
MAX_PAGE_BYTES = 2 * 1024 * 1024
SETTLE_MS = 2000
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
_DIGEST_SCHEMA = "lens.nerve_history.inventory.v4"
EXCLUDE_BEGIN = "# lens-nerve-center:begin"
EXCLUDE_END = "# lens-nerve-center:end"
_EXCLUDE_RULES = (
    "/*",
    *(f"!/{folder}/" for folder in TRACKED_FOLDERS),
    *(f"/{folder}/*" for folder in TRACKED_FOLDERS),
    *(f"!/{folder}/*.md" for folder in TRACKED_FOLDERS),
    *(f"/{folder}/*.md/" for folder in TRACKED_FOLDERS),
    *(f"/{folder}/.*" for folder in TRACKED_FOLDERS),
    "/plans/index.md",
)
EXCLUDE_BLOCK = "\n".join((EXCLUDE_BEGIN, *_EXCLUDE_RULES, EXCLUDE_END)) + "\n"
BRANCH_REF = f"refs/heads/{DEFAULT_BRANCH}"
UNKNOWN_WRITER = ("Unknown writer", "unknown@lens.invalid")
LENS_COMMITTER = ("Lens", "lens@lens.invalid")
_SIBLING_NAME = re.compile(r"^" + re.escape(TEMPORARY_SIBLING_PREFIX) + r"[0-9a-f]{6,64}$")
_DIGEST_TEXT = re.compile(r"^[0-9a-f]{64}$")
_BUILD_INDEX = "index.baseline"
_ARGV_CHUNK = 256

# Refusals, word for word as the contract states them.
ALREADY_ENROLLED = "this folder is already enrolled"
R_LOCKED = "another Lens process is setting up this project"
R_APPEARED = "something appeared at .git during set-up; nothing was published"
R_NO_REPLACE = "this system cannot publish the repository without risking replacing something"
R_CHANGED = "the folder changed since the inventory; review it again"
R_UNCONFIRMED = "enrollment needs a person's confirmation; nothing was written"
R_NO_DIGEST = "enrollment needs the digest of a reviewed inventory; nothing was written"
R_RUNNER = "the git runner given is for a different folder; nothing was written"
R_REPLACED = "the project folder was replaced during set-up; nothing was published"
R_STAGE = "Lens's temporary folder changed during set-up; nothing was published"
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


@dataclass(frozen=True)
class SetUpResult:
    status: Literal["set_up", "refused"]
    reason: str | None


@dataclass(frozen=True)
class EnrollResult:
    status: Literal["enrolled", "refused"]
    reason: str | None
    baseline_commit: str | None
    deferred: list[str] = field(default_factory=list)


# --- section 9: the restricted git runner ------------------------------------------------------


class ForbiddenGitCommand(Exception):
    """A git call outside section 9's list. Always raised before any process starts."""


class GitFailed(Exception):
    """git ran (or could not be started) and did not succeed. returncode is None when it never finished."""

    def __init__(self, subcommand: str, returncode: int | None = None, detail: str | None = None) -> None:
        if detail is None:  # GitFailed("message"): a failure described in one message
            super().__init__(subcommand)
            self.subcommand, self.returncode, self.detail = "", returncode, subcommand
            return
        how = f"exit {returncode}" if returncode is not None else "did not run"
        super().__init__(f"git {subcommand} failed ({how}): {detail}")
        self.subcommand = subcommand
        self.returncode = returncode
        self.detail = detail


_CONFIG_ARGS = tuple(
    word
    for setting in (
        "core.hooksPath=/dev/null",
        "commit.gpgSign=false",
        "core.fsmonitor=false",
        "protocol.allow=never",
        "gc.auto=0",
        "core.autocrlf=false",
        "core.splitIndex=false",
        "core.untrackedCache=false",
    )
    for word in ("-c", setting)
)
_CALL_TIMEOUT_S = 4.0
_MAX_OUTPUT = 2 * 1024 * 1024
ZERO_OID = "0" * 40
_OID = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
_REV = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64}|HEAD|refs/heads/main)(?:\^\{(?:tree|commit)\}|\^)?$")
_RANGE = re.compile(r"^([^.]+)\.\.([^.]+)$")
# Options a caller may never hand git, whatever the subcommand: they would
# move git to another repository or tree, run a program, or write a file.
_SMUGGLED = (
    "--git-dir", "--work-tree", "--exec-path", "--namespace", "--super-prefix", "--config-env", "--output",
    "--ext-diff", "--textconv", "--upload-pack", "--receive-pack", "--exec", "--open-files-in-pager", "--paginate",
    "--no-index", "--stdin", "--literal-pathspecs", "--glob-pathspecs", "--icase-pathspecs",
)
# The reads of section 8: (exact flags, flag prefixes, most revisions, paths allowed).
_READS: dict[str, tuple[frozenset[str], tuple[str, ...], int, bool]] = {
    "rev-parse": (frozenset({"--verify", "-q", "--quiet", "--end-of-options"}), (), 2, False),
    "log": (
        frozenset({"--first-parent", "-z", "--no-color", "--no-merges", "--topo-order", "--reverse", "--name-only",
                   "--end-of-options"}),
        ("--format=", "--max-count=", "--skip="), 2, True,
    ),
    "rev-list": (frozenset({"--merges", "--count", "--first-parent", "--reverse", "--topo-order", "--end-of-options"}),
                 ("--max-count=",), 2, False),
    "ls-tree": (frozenset({"-z"}), (), 1, True),
    "ls-files": (frozenset({"-s", "--stage", "-z"}), (), 0, True),
    "check-ignore": (frozenset({"--no-index", "-z"}), (), 0, True),
    "diff-files": (frozenset({"--name-only", "-z", "--quiet"}), (), 0, True),
    "diff-index": (frozenset({"--cached", "--name-only", "-z", "--quiet"}), (), 1, True),
    "diff": (frozenset({"--name-only", "--no-ext-diff", "--no-textconv", "--no-color", "-z", "--no-renames"}),
             ("--unified=",), 2, True),
}
# Lens's own check of the repository it is building may read it whole: the tree recursively, the index whole.
_SIBLING_READ_FLAGS = {"ls-tree": frozenset({"-r", "--full-tree"})}
_WRITES = frozenset({"init", "symbolic-ref", "hash-object", "read-tree", "write-tree", "update-index", "commit-tree",
                     "update-ref", "merge-base", "cat-file"})
_INDEX_SUBCOMMANDS = frozenset({"read-tree", "write-tree", "update-index"})


def _forbid(message: str) -> ForbiddenGitCommand:
    return ForbiddenGitCommand(message)


def _page_path(subcommand: str, path: str) -> None:
    if _string_reason(path) is not None:
        raise _forbid(f"git {subcommand} on {path!r}, which is not a page of the tracking set")


def _identity(who: tuple[str, str]) -> tuple[str, str]:
    name, email = who
    for value in (name, email):
        if not isinstance(value, str) or not value or len(value) > 200 or any(c in value for c in "<>\n\r\x00"):
            raise _forbid(f"an author must be a plain name and address, not {value!r}")
    return name, email


def _read_args(subcommand: str, args: list[str], kind: str = "home") -> list[str]:
    exact, prefixes, most_revisions, paths_allowed = _READS[subcommand]
    if kind == "sibling":
        exact = exact | _SIBLING_READ_FLAGS.get(subcommand, frozenset())
    options, paths = (args[: args.index("--")], args[args.index("--") + 1:]) if "--" in args else (args, [])
    revisions = 0
    for arg in options:
        if arg in exact and not (arg == "--no-index" and subcommand != "check-ignore"):
            continue
        if any(arg.startswith(prefix) for prefix in prefixes):
            continue
        match = _RANGE.match(arg)
        if _REV.match(arg) or (match and _REV.match(match.group(1)) and _REV.match(match.group(2))):
            revisions += 1
            continue
        raise _forbid(f"git {subcommand} {arg!r} is not on Lens's list")
    if revisions > most_revisions or (paths and not paths_allowed):
        raise _forbid(f"git {subcommand} with these arguments is not on Lens's list")
    if subcommand in ("ls-tree", "ls-files", "check-ignore") and not paths and kind != "sibling":
        raise _forbid(f"git {subcommand} needs page paths")
    for path in paths:
        _page_path(subcommand, path)
    if subcommand == "diff":
        forced = [flag for flag in ("--no-ext-diff", "--no-textconv") if flag not in options]
        return [*forced, *args]
    return args


def _write_args(subcommand: str, args: list[str], kind: str, index_file: Path | None) -> list[str]:
    if subcommand == "init":
        if kind != "sibling":
            raise _forbid("git init runs only inside Lens's own temporary sibling")
        if args != ["-q", "--template="]:
            raise _forbid("git init runs only as `init -q --template=`")
        return args
    if subcommand == "symbolic-ref":
        if args in (["-q", "HEAD"], ["--quiet", "HEAD"]):
            return args
        if args == ["HEAD", BRANCH_REF] and kind == "sibling":
            return args
        raise _forbid("Lens never moves HEAD, except to name main in its own new repository")
    if subcommand == "hash-object":
        flags = set(args)
        if "--stdin" not in flags or not flags <= {"-w", "--stdin", "--no-filters"} or len(flags) != len(args):
            raise _forbid("git hash-object reads only the bytes Lens hands it on stdin")
        return [*(["-w"] if "-w" in flags else []), "--no-filters", "--stdin"]
    if subcommand in _INDEX_SUBCOMMANDS and index_file is None:
        raise _forbid(f"git {subcommand} runs only on a Lens index file, never on the real index")
    if subcommand == "read-tree":
        if len(args) == 1 and (args[0] == "--empty" or _OID.match(args[0])):
            return args
        raise _forbid("git read-tree reads one tree into a Lens index and nothing else")
    if subcommand == "write-tree":
        if args:
            raise _forbid("git write-tree takes no arguments here")
        return args
    if subcommand == "update-index":
        if len(args) == 2 and args[0] == "--force-remove":
            _page_path(subcommand, args[1])
            return args
        if args == ["-q", "--refresh"]:
            # Records stat data where a page's bytes already match its entry; never changes an entry.
            if kind != "sibling":
                raise _forbid("git update-index --refresh runs only on the index Lens is building")
            return args
        pairs = list(zip(args[1::2], args[2::2]))
        if len(args) >= 3 and len(args) % 2 == 1 and args[0] == "--add" and all(flag == "--cacheinfo" for flag, _ in pairs):
            if len(pairs) > 1 and kind != "sibling":
                raise _forbid("one page per index update, except inside Lens's own temporary sibling")
            for _flag, triple in pairs:
                parts = triple.split(",", 2)
                if len(parts) != 3 or parts[0] not in ("100644", "100755") or not _OID.match(parts[1]):
                    raise _forbid(f"git update-index --cacheinfo {triple!r} is not a regular page entry")
                _page_path(subcommand, parts[2])
            return args
        raise _forbid("git update-index adds pages by object id or removes one page, and nothing else")
    if subcommand == "commit-tree":
        if not args or not _OID.match(args[0]):
            raise _forbid("git commit-tree needs a tree object id first")
        parents, message, rest = 0, None, args[1:]
        if len(rest) % 2:
            raise _forbid("git commit-tree takes -p <parent> and -m <message> pairs only")
        for flag, value in zip(rest[0::2], rest[1::2]):
            if flag == "-p" and _OID.match(value):
                parents += 1
            elif flag == "-m" and message is None:
                message = value
            else:
                raise _forbid(f"git commit-tree {flag!r} is not on Lens's list")
        if message is None or parents > 1:
            raise _forbid("git commit-tree needs one message and at most one parent; Lens never makes a merge")
        return ["--no-gpg-sign", *args]
    if subcommand == "update-ref":
        if (
            len(args) == 5 and args[0] == "-m" and args[1].strip() and "\n" not in args[1]
            and args[2] == BRANCH_REF and _OID.match(args[3]) and _OID.match(args[4])
        ):
            return args
        raise _forbid("Lens moves only refs/heads/main, with a message, from a stated old value")
    if subcommand == "merge-base":
        if len(args) == 3 and args[0] == "--is-ancestor" and _REV.match(args[1]) and _REV.match(args[2]):
            return args
        raise _forbid("git merge-base runs only as --is-ancestor <a> <b>")
    if subcommand == "cat-file":
        if len(args) == 2 and args[0] in ("-e", "-t", "-s") and _REV.match(args[1]):
            return args
        if len(args) == 2 and args[0] == "blob" and _OID.match(args[1]) and kind == "sibling":
            return args  # Lens reading back a blob of the repository it is building
        raise _forbid("git cat-file runs only with -e, -t or -s, and as `blob <id>` in Lens's own sibling")
    raise _forbid(f"git {subcommand} is not on Lens's list")  # pragma: no cover - guarded by _WRITES


class GitRunner:
    """The only door to git (C45 section 9).

    Git is looked up on the given PATH (the process's own when None) and is
    available only when it resolves to an absolute path, so a relative PATH
    entry can never select a git planted in a project folder. Every call
    has a fixed argv (no shell), names the home's `.git` or one of Lens's
    temporary siblings, runs in the home with an environment built from
    scratch, and is checked against section 9's list before any process
    starts: anything else raises ForbiddenGitCommand.
    """

    def __init__(self, home: Path | str, *, path_env: str | None = None) -> None:
        self.home = Path(os.path.abspath(home))
        self._path = os.environ.get("PATH", "") if path_env is None else path_env
        found = shutil.which("git", path=self._path)
        self.git: str | None = found if found and os.path.isabs(found) else None

    @property
    def available(self) -> bool:
        return self.git is not None

    def _git_dir(self, git_dir: Path | str | None) -> tuple[Path, str]:
        if git_dir is None:
            return self.home / GIT_DIR, "home"
        path = Path(os.path.abspath(git_dir))
        if path.parent == self.home and path.name == GIT_DIR:
            return path, "home"
        if path.parent == self.home and _SIBLING_NAME.match(path.name):
            return path, "sibling"
        raise _forbid(f"git runs only on {self.home / GIT_DIR} or Lens's temporary sibling, not {path}")

    def _lens_index(self, index_file: Path | str) -> Path:
        path = Path(os.path.abspath(index_file))
        for ancestor in path.parents:
            if ancestor.name == "lens" and ancestor.parent.parent == self.home and (
                ancestor.parent.name == GIT_DIR or _SIBLING_NAME.match(ancestor.parent.name)
            ):
                return path
        raise _forbid(f"GIT_INDEX_FILE may name only a file under the git dir's lens/, not {path}")

    def _checked(
        self, subcommand: str, args: tuple[object, ...], index_file: Path | str | None, git_dir: Path | str | None,
        pin: tuple[int, int] | None = None, index_dir_fd: int | None = None,
    ) -> tuple[list[str], Path | None]:
        if not isinstance(subcommand, str) or (subcommand not in _READS and subcommand not in _WRITES):
            raise _forbid(f"git {subcommand} is not on Lens's list")
        directory, kind = self._git_dir(git_dir)
        index: Path | None = None
        if index_file is not None:
            if subcommand not in _INDEX_SUBCOMMANDS and subcommand != "ls-files":
                raise _forbid(f"git {subcommand} never runs on a Lens index file")
            index = self._lens_index(index_file)
            if directory not in index.parents:
                raise _forbid("the Lens index file must belong to the git dir it is used with")
        words = [str(arg) for arg in args]
        if any("\x00" in word for word in words):
            raise _forbid("no argument may hold a NUL byte")
        if subcommand in _READS:
            for word in words:
                if word == "--":
                    break
                if word in ("-C", "-c") or any(word == name or word.startswith(name + "=") for name in _SMUGGLED):
                    if not (subcommand == "check-ignore" and word == "--no-index"):
                        raise _forbid(f"{word.split('=', 1)[0]} is never passed to git by a caller")
            checked = _read_args(subcommand, words, kind)
        else:
            checked = _write_args(subcommand, words, kind, index)
        if self.git is None:
            raise GitFailed(subcommand, None, "git is not available")
        git_dir_arg, work_tree_arg = str(directory), str(self.home)
        if pin is not None:
            # git reaches the very folders the caller holds open, not whatever their names point at now
            work_tree_fd, git_dir_fd = pin
            git_dir_arg, work_tree_arg = f"/proc/self/fd/{git_dir_fd}", f"/proc/self/fd/{work_tree_fd}"
            if index is not None:
                index = Path(git_dir_arg) / index.relative_to(directory)
                if index_dir_fd is not None:  # the index's own folder, held open by the caller
                    index = Path(f"/proc/self/fd/{index_dir_fd}") / index.name
        elif index_dir_fd is not None:
            raise _forbid("an index folder descriptor is used only with a pin")
        argv = [
            self.git, f"--git-dir={git_dir_arg}", f"--work-tree={work_tree_arg}", "--no-pager", "--no-optional-locks",
            *_CONFIG_ARGS, subcommand, *checked,
        ]
        return argv, index

    def argv(
        self, subcommand: str, *args: object, index_file: Path | str | None = None, git_dir: Path | str | None = None,
        pin: tuple[int, int] | None = None, index_dir_fd: int | None = None,
    ) -> list[str]:
        return self._checked(subcommand, args, index_file, git_dir, pin, index_dir_fd)[0]

    def env(
        self,
        index_file: Path | str | None = None,
        *,
        author: tuple[str, str] | None = None,
        author_time_ms: int | None = None,
        committer: bool = False,
    ) -> dict[str, str]:
        """The whole environment of a git call, built from scratch: nothing of the caller's is inherited."""
        env = {
            "PATH": self._path,
            "LC_ALL": "C",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_CEILING_DIRECTORIES": str(self.home.parent),
        }
        if index_file is not None:
            env["GIT_INDEX_FILE"] = str(self._lens_index(index_file))
        if author is not None:
            env["GIT_AUTHOR_NAME"], env["GIT_AUTHOR_EMAIL"] = _identity(author)
            if author_time_ms is not None:
                env["GIT_AUTHOR_DATE"] = f"@{int(author_time_ms) // 1000} +0000"
            committer = True
        if committer:
            env["GIT_COMMITTER_NAME"], env["GIT_COMMITTER_EMAIL"] = LENS_COMMITTER
        return env

    def run(
        self,
        subcommand: str,
        *args: object,
        input: bytes | None = None,
        index_file: Path | str | None = None,
        git_dir: Path | str | None = None,
        author: tuple[str, str] | None = None,
        author_time_ms: int | None = None,
        pin: tuple[int, int] | None = None,
        index_dir_fd: int | None = None,
        preview_diff: bool = False,
    ) -> bytes:
        """`pin` = (work tree descriptor, git dir descriptor): git then runs on those open folders through
        /proc/self/fd, so a folder renamed or replaced meanwhile is never the one written. `index_dir_fd`
        is the private index's own folder, held open, so git and Lens reach the same file."""
        if pin is not None and not (isinstance(pin, tuple) and len(pin) == 2 and all(isinstance(fd, int) for fd in pin)):
            raise _forbid("a pin is the work tree's and the git dir's open descriptors")
        if index_dir_fd is not None and not isinstance(index_dir_fd, int):
            raise _forbid("an index folder is an open descriptor")
        argv, index = self._checked(subcommand, args, index_file, git_dir, pin, index_dir_fd)
        if input is not None and subcommand != "hash-object":
            raise _forbid("stdin stays closed except for hash-object --stdin")
        if subcommand == "hash-object" and not isinstance(input, bytes):
            raise _forbid("git hash-object reads only the bytes Lens hands it")
        if (subcommand == "commit-tree") != (author is not None):
            raise _forbid("commit-tree, and only commit-tree, takes an explicit author")
        env = self.env(None, author=author, author_time_ms=author_time_ms,
                       committer=subcommand in ("commit-tree", "update-ref"))
        if index is not None:
            env["GIT_INDEX_FILE"] = str(index)  # validated in _checked; reached through the pin when given
        try:
            completed = subprocess.run(
                argv,
                cwd=str(self.home) if pin is None else f"/proc/self/fd/{pin[0]}",
                input=input,
                stdin=subprocess.DEVNULL if input is None else None,
                capture_output=True,
                env=env,
                timeout=_CALL_TIMEOUT_S,
                close_fds=True,
                pass_fds=() if pin is None else (*pin, *(() if index_dir_fd is None else (index_dir_fd,))),
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise GitFailed(subcommand, None, f"took longer than {_CALL_TIMEOUT_S:g} s") from exc
        except OSError as exc:
            raise GitFailed(subcommand, None, exc.strerror or type(exc).__name__) from exc
        if len(completed.stdout) > _MAX_OUTPUT:
            if subcommand == "diff" and preview_diff and completed.returncode == 0:
                # C45 §8. The extra byte lets the bridge flag a truncated display.
                return completed.stdout[:_MAX_OUTPUT + 1]
            raise GitFailed(subcommand, completed.returncode, "more than 2 MiB of output")
        if completed.returncode != 0:
            detail = completed.stderr.decode("utf-8", "replace").strip()[-400:] or "no message"
            raise GitFailed(subcommand, completed.returncode, detail)
        return completed.stdout


class _Pinned:
    """A runner whose every call reaches the folders held open (work tree, git dir), never their names.

    Wrapping happens outside any test or caller wrapper, so they still see
    each git step by name; the real runner receives the pin.
    """

    def __init__(self, runner: "GitRunner", work_tree_fd: int, git_dir_fd: int) -> None:
        self._runner = runner
        self._pin = (work_tree_fd, git_dir_fd)

    def run(self, subcommand: str, *args: object, **kwargs: object) -> bytes:
        return self._runner.run(subcommand, *args, pin=self._pin, **kwargs)

    def __getattr__(self, name: str) -> object:
        return getattr(self._runner, name)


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
    if fcntl is None or not _NOFOLLOW or not hasattr(os, "O_DIRECTORY"):
        return None, [], "Project history is unavailable on this system."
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


def _git_mode(st: os.stat_result) -> str:
    """The mode git records for a regular file: executable when the owner may run it."""
    return "100755" if st.st_mode & stat.S_IXUSR else "100644"


def _qualify_file(
    folder_fd: int, name: str, rel: str | None = None, listed: bool = False
) -> tuple[str | None, int, str, str]:
    """Rules 6 (the file) and 7 for one name inside an opened tracked folder: (reason, size, sha256, mode).

    `listed` means the name came from the folder's listing, so its absence
    now is a change during inspection, not a fact about the folder.
    """
    label = rel or name
    st = _lstat_at(folder_fd, name, label)
    if st is None:
        if listed:
            raise InspectionFailed(label, "changed during inspection")
        return "not_regular", 0, "", ""
    if stat.S_ISLNK(st.st_mode):
        return "link", 0, "", ""
    if not stat.S_ISREG(st.st_mode):
        return "not_regular", 0, "", ""
    if st.st_nlink != 1:
        return "hard_linked", 0, "", ""
    if st.st_size > MAX_PAGE_BYTES:
        return "too_large", 0, "", ""
    data = _read_at(folder_fd, name, st, MAX_PAGE_BYTES, label)
    if data is None:  # not reached: with `st` given, every non-fact raises
        raise InspectionFailed(label, "changed during inspection")
    if len(data) > MAX_PAGE_BYTES:
        return "too_large", 0, "", ""
    if b"\x00" in data:
        return "not_text", 0, "", ""
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return "not_text", 0, "", ""
    return None, len(data), hashlib.sha256(data).hexdigest(), _git_mode(st)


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
    return classify_revision(home, rel_path)[0]


def classify_revision(home: Path | str, rel_path: str) -> tuple[Classification, str | None]:
    """Return the SHA-256 from the same bounded descriptor read that admits a page."""
    reason = _string_reason(rel_path)
    if reason:
        return Classification(False, reason), None
    home_dir, linked, _problem = _open_home(Path(home))
    if linked:
        return Classification(False, "link"), None
    if home_dir is None:
        return Classification(False, "not_regular"), None
    try:
        folder, name = rel_path.split("/")
        folder_fd, folder_reason = _open_tracked_folder(home_dir.fd, folder)
        if folder_fd is None:
            return Classification(False, folder_reason), None
        try:
            reason, _size, sha, _mode = _qualify_file(folder_fd, name)
        finally:
            os.close(folder_fd)
        return Classification(reason is None, reason), sha if reason is None else None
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


@dataclass(frozen=True)
class _Reviewed:
    """What an inventory saw beyond its public record: page modes and the folder's own identity."""

    modes: dict[str, str]
    home_identity: tuple[int, int, int | None, int | None] | None
    only_birth_time_missing: bool = False  # refused only because no birth time binds the folders


def _identity_of(st: os.stat_result) -> tuple[int, int]:
    return st.st_dev, st.st_ino


_STATX_BTIME = 0x800
_AT_EMPTY_PATH = 0x1000
_C_LIBRARY: list[ctypes.CDLL] = []


def _c_library() -> ctypes.CDLL:
    if not _C_LIBRARY:
        _C_LIBRARY.append(ctypes.CDLL(None, use_errno=True))
    return _C_LIBRARY[0]


_UNSUPPORTED = frozenset({errno.ENOSYS, errno.EOPNOTSUPP, getattr(errno, "ENOTSUP", errno.EOPNOTSUPP)})


def _born_ns(fd: int) -> int | None:
    """The folder's birth time from statx(2); None only where the system does not keep one.

    A folder deleted and made again at the same path can get the same
    inode (ext4 reuses it at once); its birth time differs. "Not kept" (no
    statx in the C library, ENOSYS or EOPNOTSUPP, or an answer without a
    birth time) is a fact about the file system. Any other error is a
    failed inspection and raises OSError: it is never read as "not kept".
    """
    call = getattr(_c_library(), "statx", None)
    if call is None:
        return None
    buffer = ctypes.create_string_buffer(256)
    call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
    call.restype = ctypes.c_int
    if call(fd, b"", _AT_EMPTY_PATH, _STATX_BTIME, buffer) != 0:
        code = ctypes.get_errno()
        if code in _UNSUPPORTED:
            return None
        raise OSError(code, os.strerror(code) if code else "statx failed")
    mask = int.from_bytes(buffer.raw[0:4], sys.byteorder)
    if not mask & _STATX_BTIME:
        return None
    seconds = int.from_bytes(buffer.raw[80:88], sys.byteorder, signed=True)
    nanoseconds = int.from_bytes(buffer.raw[88:92], sys.byteorder)
    return seconds * 1_000_000_000 + nanoseconds


_FS_IOC_GETVERSION = (2 << 30) | (struct.calcsize("L") << 16) | (ord("v") << 8) | 1
_GEN_UNSUPPORTED = frozenset({
    errno.ENOTTY, errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP, getattr(errno, "ENOTSUP", errno.EOPNOTSUPP),
})


def _inode_generation(fd: int) -> int | None:
    """The folder's inode generation from FS_IOC_GETVERSION; None where unsupported.

    On pre-6.13 Linux ext4 kernels, statx birth time uses a coarse (~4 ms)
    clock, so a folder deleted and rebuilt inside one tick can share device,
    inode and birth time. ext4 assigns a fresh random inode generation on
    every allocation, read-only via ioctl on the open descriptor.
    """
    if not sys.platform.startswith("linux") or fcntl is None:
        return None
    buf = bytearray(struct.calcsize("L"))
    try:
        fcntl.ioctl(fd, _FS_IOC_GETVERSION, buf, True)
    except OSError as exc:
        if exc.errno in _GEN_UNSUPPORTED:
            return None
        raise
    return int.from_bytes(buf, sys.byteorder)


def _folder_identity(fd: int) -> tuple[int, int, int | None, int | None]:
    """Device, inode, birth time and optional inode generation of an open folder (raises OSError)."""
    st = os.fstat(fd)
    return st.st_dev, st.st_ino, _born_ns(fd), _inode_generation(fd)


def inventory(home: Path | str, *, runner: GitRunner) -> Inventory:
    """The read-only pre-enrollment inventory of one project folder (C45 section 4, step 1).

    Lists the qualifying pages with size and SHA-256 and every exclusion with
    its reason (a non-tracked entry of the home once, a folder inside a
    tracked folder once as `nested`, never descending into either), binds
    each ignore file's whole contents in the digest (or declines), and says
    whether enrollment would be refused and why. A listing that fails or
    overflows makes the inventory incomplete and refused, never empty. It
    never runs git, never creates a temporary repository, and never reads
    through a link. The digest also names the folder reviewed (path, device,
    inode, and each tracked folder's device and inode) and each page's mode,
    so an approval is for this folder and these pages only.
    """
    return _inventory(Path(home), runner)[0]


def _inventory(home: Path, runner: GitRunner, own_sibling: str | None = None) -> tuple[Inventory, _Reviewed]:
    """inventory(), and what enrollment needs besides it.

    `own_sibling` names the temporary folder this very process is building:
    it is left out of the listing, so the check just before publication sees
    the folder as the person reviewed it. Nothing else is ever left out.
    """
    home = Path(os.path.abspath(home))
    git_available = bool(runner.available)
    failure: InspectionFailed | None = None
    enclosing: str | None = None
    home_dir: _Dir | None = None
    linked: list[str] = []
    problem: str | None = None
    home_identity: tuple[int, int, int | None, int | None] | None = None
    try:
        enclosing = _enclosing_repository(home)
        home_dir, linked, problem = _open_home(home)
        if home_dir is not None:
            try:
                home_identity = _folder_identity(home_dir.fd)
            except OSError as exc:
                os.close(home_dir.fd)
                home_dir = None
                raise InspectionFailed(str(home), exc) from exc
    except InspectionFailed as exc:
        failure = exc

    modes: dict[str, str] = {}
    folder_ids: list[tuple[str, int, int, int | None, int | None]] = []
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
                if name == GIT_DIR or (own_sibling is not None and name == own_sibling):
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
                        try:
                            folder_ids.append((name, *_folder_identity(folder_fd)))
                        except OSError as exc:
                            raise InspectionFailed(f"{name}/", exc) from exc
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
                            size, sha, mode = 0, "", ""
                            if reason is None:
                                reason, size, sha, mode = _qualify_file(folder_fd, sub.name, rel, listed=True)
                            added = add((rel, size, sha), tracked) if reason is None else add((rel, reason), excluded)
                            if not added:
                                break
                            if reason is None:
                                modes[rel] = mode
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

    no_birth_time = [
        f"{name}/" for name, _dev, _ino, born, _gen in [(".", *(home_identity or (0, 0, 0, None))), *folder_ids]
        if born is None
    ]
    only_birth_time_missing = False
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
        elif repo_kind != "absent":
            reason = "Lens could not establish whether this folder has a .git; nothing may be concluded"
        elif no_birth_time:
            reason = (
                f"this file system keeps no birth time for {no_birth_time[0]}, so an approval could not tell "
                "this folder from one put in its place; Lens declines to enroll it"
            )
            only_birth_time_missing = True
        else:
            state = "not_enrolled"

    tracked.sort()
    excluded.sort()
    ignore_inputs.sort()
    digest = _digest(
        {
            "schema": _DIGEST_SCHEMA,
            "home": None if home_identity is None else {
                "path": str(home),
                "device": home_identity[0],
                "inode": home_identity[1],
                "born": home_identity[2],
                "generation": home_identity[3],
            },
            "folders": sorted(folder_ids),
            "modes": sorted(modes.items()),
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
    record = Inventory(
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
    return record, _Reviewed(modes=modes, home_identity=home_identity, only_birth_time_missing=only_birth_time_missing)


# --- section 4: set-up and enrollment (a folder with no .git only) -------------------------------

_RENAME_NOREPLACE = 1
_AT_FDCWD = -100
_libc: ctypes.CDLL | None = None
_INIT_CONFIG_KEYS = frozenset({
    "repositoryformatversion", "filemode", "bare", "logallrefupdates", "symlinks", "ignorecase", "precomposeunicode",
})


def _renameat2(src_dir_fd: int, src: str, dst_dir_fd: int, dst: str) -> None:
    """renameat2(2) with RENAME_NOREPLACE: fails with EEXIST when anything is at dst. Raises OSError.

    ENOSYS when the C library or the kernel has no such call; a file system
    that cannot honour the flag answers EINVAL.
    """
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
    call = getattr(_libc, "renameat2", None)
    if call is None:
        raise OSError(errno.ENOSYS, "renameat2 is not available")
    call.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    call.restype = ctypes.c_int
    if call(src_dir_fd, os.fsencode(src), dst_dir_fd, os.fsencode(dst), _RENAME_NOREPLACE) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _no_replace_available() -> bool:
    """Whether the call exists: renaming nothing must fail as "no such file", not as "no such call"."""
    if fcntl is None:
        return False
    try:
        _renameat2(_AT_FDCWD, "", _AT_FDCWD, "")
    except OSError as exc:
        return exc.errno == errno.ENOENT
    return False


class _Abort(Exception):
    """Stop building; the reason is what the person reads."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _runner_is_for(runner: object, home: Path) -> bool:
    """The caller's runner was made for this home's path: a check of intent, never an identity.
    Git itself runs on the descriptors the door holds (see _Pinned)."""
    runner_home = getattr(runner, "home", None)
    return runner_home is not None and os.path.abspath(runner_home) == str(home)


def _refusal_for(found: Inventory, reviewed: _Reviewed | None = None, *, binds_approval: bool = True) -> str | None:
    """None only for a complete inventory of a folder confirmed to have no .git; otherwise why not.

    Set-up binds no approval, so a folder refused only because no birth
    time can bind an approval to it may still be set up.
    """
    if found.state == "enrolled":
        return ALREADY_ENROLLED
    if found.state != "not_enrolled" and not (
        not binds_approval and reviewed is not None and reviewed.only_birth_time_missing
    ):
        return found.reason or "Lens cannot set up this folder"
    if found.repository.repository != "absent" or found.truncated:
        return "Lens could not establish that this folder has no .git; nothing may be concluded"
    return None


def _write_new(dir_fd: int, name: str, data: bytes) -> None:
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o666,
                 dir_fd=dir_fd)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
    finally:
        os.close(fd)


@dataclass(frozen=True)
class _Stage:
    """Lens's own temporary sibling, pinned by a descriptor held from just after it was made.

    The descriptor identifies the folder it acquired, not who created it:
    it is opened by name right after mkdir and checked once against the
    name, so if someone replaced the name in between, it pins their folder
    and nothing later proves otherwise. From acquisition on, while it is
    open, the folder's inode cannot be reused, so device and inode read
    through it identify that folder through publication and clean-up, with
    or without a birth time, and every write Lens makes itself goes
    through it. git writes by path; what git wrote is read back through the
    descriptor and through git before the rename.
    """

    name: str
    fd: int
    ident: tuple[int, int]


def _make_stage(home: Path, home_fd: int) -> _Stage | str:
    """A new temporary sibling, or the refusal: naming any folder made but not proved Lens's."""
    for _attempt in range(8):
        name = TEMPORARY_SIBLING_PREFIX + secrets.token_hex(8)
        try:
            os.mkdir(name, 0o777, dir_fd=home_fd)
        except FileExistsError:
            continue
        except OSError as exc:
            return f"could not make a temporary folder: {exc.strerror}; nothing was written"
        left = (
            f"; it is left for a person to remove, since Lens cannot prove it is the folder it made; "
            "nothing was published"
        )
        try:
            fd = _open_dir_at(home_fd, name)
        except OSError as exc:
            return f"Lens made {home / name} but could not open it ({exc.strerror})" + left
        try:
            held = _identity_of(os.fstat(fd))
            named = os.stat(name, dir_fd=home_fd, follow_symlinks=False)
        except OSError as exc:
            os.close(fd)
            return f"Lens made {home / name} but could not read it ({exc.strerror})" + left
        if not stat.S_ISDIR(named.st_mode) or _identity_of(named) != held:
            os.close(fd)
            return f"{home / name} changed right after Lens made it" + left
        return _Stage(name=name, fd=fd, ident=held)
    return "no free name for a temporary folder; nothing was written"


def _remove_own(home_fd: int, stage: _Stage) -> str:
    """Remove this run's own stage, only while its name still names the pinned folder. Returns a note.

    The contents are removed through the held descriptor, so nothing
    outside the pinned folder is touched. The folder itself is removed by
    name after one more identity check, and that last rmdir is not
    conditional on identity at the instant it runs: if an unrelated rename
    puts another empty folder under the name between the check and the
    rmdir, that empty folder is removed. Only an empty folder can be lost
    this way.
    """
    def is_ours() -> bool | None:
        try:
            st = os.stat(stage.name, dir_fd=home_fd, follow_symlinks=False)
        except FileNotFoundError:
            return None
        return stat.S_ISDIR(st.st_mode) and _identity_of(st) == stage.ident

    gone = f"; {stage.name} is no longer the folder Lens made and was left as it is"
    try:
        ours = is_ours()
        if ours is None:
            return ""
        if not ours:
            return gone
        with os.scandir(stage.fd) as entries:
            names = [(entry.name, entry.is_dir(follow_symlinks=False)) for entry in entries]
        for entry_name, is_dir in names:
            if is_dir:
                shutil.rmtree(entry_name, dir_fd=stage.fd)
            else:
                os.unlink(entry_name, dir_fd=stage.fd)
        if not is_ours():
            return gone
        os.rmdir(stage.name, dir_fd=home_fd)
    except OSError as exc:
        return f"; Lens could not remove its temporary folder {stage.name}: {exc.strerror}"
    return ""


def _drop_work_tree_setting(sibling_fd: int) -> None:
    """git init names the work tree in config when the git dir is not <home>/.git; Lens's is about to be.

    The setting is dropped so the published repository is an ordinary one
    that survives being moved. Anything else unexpected stops the build.
    """
    data = _read_at(sibling_fd, "config", None, 64 * 1024, "the new repository's config")
    if data is None:
        raise _Abort("git init left no configuration; nothing was published")
    kept: list[str] = []
    for line in data.decode("utf-8", "replace").splitlines(keepends=True):
        text = line.strip()
        key = text.split("=", 1)[0].strip().lower()
        if key == "worktree":
            continue
        if not text:
            kept.append(line)
            continue
        if text != "[core]" and key not in _INIT_CONFIG_KEYS:
            raise _Abort(f"git init wrote an unexpected setting ({text!r}); nothing was published")
        kept.append(line)
    if not any(line.strip().replace(" ", "") == "bare=false" for line in kept):
        raise _Abort("git init did not make a plain repository; nothing was published")
    _write_new(sibling_fd, "config.lens-new", "".join(kept).encode("utf-8"))
    os.rename("config.lens-new", "config", src_dir_fd=sibling_fd, dst_dir_fd=sibling_fd)


def _blob_id(data: bytes, hex_length: int) -> str:
    header = b"blob %d\x00" % len(data)
    return (hashlib.sha1 if hex_length == 40 else hashlib.sha256)(header + data).hexdigest()


def _oid(subcommand: str, out: bytes) -> str:
    text = out.decode("ascii", "replace").strip()
    if not _OID.match(text):
        raise GitFailed(subcommand, 0, f"printed {text[:80]!r}, not an object id")
    return text


def _approved_bytes(home_fd: int, rel: str, size: int, sha256: str, mode: str) -> bytes:
    """The page's bytes now, only if they are exactly the approved ones (bytes, size and mode)."""
    folder, name = rel.split("/")
    folder_fd, _reason = _open_tracked_folder(home_fd, folder)
    if folder_fd is None:
        raise _Abort(f"{R_CHANGED}; nothing was published")
    try:
        st = _lstat_at(folder_fd, name, rel)
        if st is None or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size != size:
            raise _Abort(f"{R_CHANGED}; nothing was published")
        data = _read_at(folder_fd, name, st, MAX_PAGE_BYTES, rel)
    finally:
        os.close(folder_fd)
    if data is None or len(data) != size or hashlib.sha256(data).hexdigest() != sha256 or _git_mode(st) != mode:
        raise _Abort(f"{R_CHANGED}; nothing was published")
    return data


def _chunks(items: list[str]) -> list[list[str]]:
    """Bounded argument lists: every git call stays far below the smallest argument limit."""
    return [items[start:start + _ARGV_CHUNK] for start in range(0, len(items), _ARGV_CHUNK)]


def _ignored_by_git(runner: GitRunner, sibling: Path, paths: list[str]) -> set[str]:
    """The person's own ignore rules, asked of git inside the temporary sibling (Lens's block included)."""
    ignored: set[str] = set()
    for chunk in _chunks(paths):
        try:
            out = runner.run("check-ignore", "--no-index", "--", *chunk, git_dir=sibling)
        except GitFailed as exc:
            if exc.returncode == 1:  # nothing in this chunk is ignored
                continue
            raise
        named = {line for line in out.decode("utf-8", "replace").splitlines() if line}
        if not named <= set(chunk):
            raise _Abort("git named an ignored path Lens did not ask about; nothing was published")
        ignored |= named
    return ignored


@dataclass(frozen=True)
class _Baseline:
    """What enrollment promised: the commit, its tree, its pages, and the receipt lines that record it."""

    commit: str
    tree: str
    rows: list[tuple[str, str, str, str]]  # (path, mode, blob, sha256)
    deferred: list[str]
    receipt: list[dict[str, object]]


def _receipt_lines(lines: list[dict[str, object]]) -> bytes:
    return "".join(json.dumps(line, sort_keys=True, separators=(",", ":")) + "\n" for line in lines).encode("utf-8")


def _baseline(
    runner: GitRunner, home_fd: int, sibling: Path, sibling_fd: int, lens_fd: int,
    pages: list[tuple[str, int, str, str]], deferred: list[str], repository_id: str,
) -> _Baseline:
    """One root commit of exactly the approved pages, an index holding exactly those entries, one receipt."""
    index = sibling / "lens" / _BUILD_INDEX
    runner.run("read-tree", "--empty", index_file=index, git_dir=sibling, index_dir_fd=lens_fd)
    rows: list[tuple[str, str, str, str]] = []
    for rel, size, sha256, mode in pages:
        data = _approved_bytes(home_fd, rel, size, sha256, mode)
        oid = _oid("hash-object", runner.run("hash-object", "-w", "--no-filters", "--stdin", input=data, git_dir=sibling))
        if oid != _blob_id(data, len(oid)):
            raise _Abort(f"git stored {rel} as {oid}, which is not the approved bytes; nothing was published")
        rows.append((rel, mode, oid, sha256))
    if rows:
        entries = [f"{mode},{oid},{rel}" for rel, mode, oid, _sha in rows]
        for chunk in _chunks(entries):
            runner.run("update-index", "--add", *[word for entry in chunk for word in ("--cacheinfo", entry)],
                       index_file=index, git_dir=sibling, index_dir_fd=lens_fd)
        # Entries made by object id carry no stat data, so plumbing would call every page modified.
        # The refresh reads the pages and records stat data only where the bytes match the entry.
        runner.run("update-index", "-q", "--refresh", index_file=index, git_dir=sibling, index_dir_fd=lens_fd)
    tree = _oid("write-tree", runner.run("write-tree", index_file=index, git_dir=sibling, index_dir_fd=lens_fd))
    recorded_at = int(time.time() * 1000)
    # Bounded whatever the number of pages; the page details are in the receipt.
    message = f"Baseline at enrollment\n\nLens-Source: baseline\nLens-Writer: unknown\nLens-Pages: {len(rows)}"
    commit = _oid("commit-tree", runner.run(
        "commit-tree", tree, "-m", message, git_dir=sibling, author=UNKNOWN_WRITER, author_time_ms=recorded_at,
    ))
    runner.run("update-ref", "-m", "lens: baseline at enrollment", BRANCH_REF, commit, "0" * len(commit), git_dir=sibling)
    os.rename(_BUILD_INDEX, "index", src_dir_fd=lens_fd, dst_dir_fd=sibling_fd)
    enrollment_id = secrets.token_hex(16)
    receipt: list[dict[str, object]] = [{
        "kind": "enrollment", "enrollment_id": enrollment_id, "repository": repository_id, "ref": BRANCH_REF,
        "commit": commit, "parent": None, "tree": tree, "source": "baseline", "writer": "unknown",
        "recorded_at": recorded_at, "pages": len(rows), "deferred": deferred,
    }]
    receipt += [
        {"kind": "baseline_page", "enrollment_id": enrollment_id, "repository": repository_id, "commit": commit,
         "path": rel, "mode": mode, "blob": oid, "sha256": sha256}
        for rel, mode, oid, sha256 in rows
    ]
    _write_new(lens_fd, "ledger.jsonl", _receipt_lines(receipt))
    return _Baseline(commit=commit, tree=tree, rows=rows, deferred=deferred, receipt=receipt)


def _split_records(out: bytes) -> list[tuple[str, str]]:
    records = []
    for record in out.split(b"\x00"):
        if record:
            meta, _tab, path = record.partition(b"\t")
            records.append((meta.decode("ascii", "replace"), path.decode("utf-8", "replace")))
    return records


def _prove_stage(
    runner: GitRunner, home: Path, home_fd: int, stage: _Stage, repository_id: str, baseline: _Baseline | None,
) -> None:
    """The stage holds exactly the promised result, read through the pinned folder and through git itself.

    Set-up: HEAD names main, main is unborn, no index, no receipt.
    Enrollment: HEAD names main, main is the baseline commit, whose tree,
    parents and identities are the promised ones; the tree and the stage-0
    index hold exactly the approved entries; every blob is present; the
    receipt is exactly the one written. Anything else is incomplete.
    """
    def incomplete(what: str) -> _Abort:
        return _Abort(f"the repository Lens prepared is incomplete ({what}); nothing was published")

    named = _lstat_at(home_fd, stage.name, stage.name)
    if named is None or not stat.S_ISDIR(named.st_mode) or _identity_of(named) != stage.ident:
        raise _Abort(R_STAGE)
    fd = stage.fd
    config = _read_at(fd, "config", None, 64 * 1024, "config") or b""
    if b"worktree" in config or not (_real_dir_at(fd, "objects") and _real_dir_at(fd, "refs")):
        raise incomplete("its configuration or layout")
    if _read_at(fd, "HEAD", None, 256, "HEAD") != f"ref: {BRANCH_REF}\n".encode():
        raise incomplete("HEAD does not name main")
    for folder, entries in (
        ("lens", {"format": f"{FORMAT_MARKER} {repository_id}\n", "branch": f"{DEFAULT_BRANCH}\n"}),
        ("info", {"exclude": EXCLUDE_BLOCK}),
    ):
        folder_fd = _open_dir_at(fd, folder)
        try:
            for entry, want in entries.items():
                if _read_at(folder_fd, entry, None, 64 * 1024, entry) != want.encode():
                    raise incomplete(f"{folder}/{entry}")
        finally:
            os.close(folder_fd)
    sibling = home / stage.name
    try:
        head = runner.run("symbolic-ref", "-q", "HEAD", git_dir=sibling).decode("utf-8", "replace").strip()
    except GitFailed as exc:
        raise incomplete("git does not read HEAD as a branch") from exc
    if head != BRANCH_REF:
        raise incomplete("HEAD does not name main")
    lens_fd = _open_dir_at(fd, "lens")
    try:
        # Confirmed absence (ENOENT) and a regular file are told apart from
        # everything else: a folder, a link or a fifo is neither.
        receipt_entry = _lstat_at(lens_fd, "ledger.jsonl", "lens/ledger.jsonl")
        written = None
        if receipt_entry is not None and stat.S_ISREG(receipt_entry.st_mode) and receipt_entry.st_nlink == 1:
            written = _read_at(lens_fd, "ledger.jsonl", receipt_entry, 8 * 1024 * 1024, "lens/ledger.jsonl")
    finally:
        os.close(lens_fd)
    has_index = _lstat_at(fd, "index", "index") is not None
    if baseline is None:
        try:
            runner.run("rev-parse", "--verify", "-q", BRANCH_REF, git_dir=sibling)
        except GitFailed as exc:
            if exc.returncode != 1:
                raise
        else:
            raise incomplete("main is not unborn")
        if has_index or receipt_entry is not None or _lstat_at(fd, "packed-refs", "packed-refs") is not None:
            raise incomplete("set-up holds an index, something at the receipt's path, or packed refs")
        return
    if not has_index:
        raise incomplete("no index")
    try:
        tip = runner.run("rev-parse", "--verify", "-q", BRANCH_REF, git_dir=sibling).decode("ascii", "replace").strip()
        fields = runner.run(
            "log", "--max-count=1", "--format=%T%x00%P%x00%an <%ae>%x00%cn <%ce>", baseline.commit, git_dir=sibling,
        ).decode("utf-8", "replace").rstrip("\n").split("\x00")
        listing = _split_records(runner.run("ls-tree", "-r", "-z", "--full-tree", baseline.tree, git_dir=sibling))
        staged = _split_records(runner.run("ls-files", "-s", "-z", git_dir=sibling))
    except GitFailed as exc:
        raise incomplete(f"git could not read it back: {exc.detail}") from exc
    if tip != baseline.commit:
        raise incomplete("main is not the baseline commit")
    if fields != [baseline.tree, "", f"{UNKNOWN_WRITER[0]} <{UNKNOWN_WRITER[1]}>", f"{LENS_COMMITTER[0]} <{LENS_COMMITTER[1]}>"]:
        raise incomplete("the baseline commit's tree, parents or identities")
    want = sorted((path, mode, oid) for path, mode, oid, _sha in baseline.rows)
    tree_rows: list[tuple[str, str, str]] = []
    for meta, path in listing:  # "<mode> <type> <object>"
        mode, kind, oid = (meta.split(" ") + ["", "", ""])[:3]
        if kind != "blob":
            raise incomplete("the tree")
        tree_rows.append((path, mode, oid))
    if sorted(tree_rows) != want:
        raise incomplete("the tree")
    index_rows: list[tuple[str, str, str]] = []
    for meta, path in staged:  # "<mode> <object> <stage>"
        mode, oid, stage_number = (meta.split(" ") + ["", "", ""])[:3]
        if stage_number != "0":
            raise incomplete("the stage-0 index")
        index_rows.append((path, mode, oid))
    if sorted(index_rows) != want:
        raise incomplete("the stage-0 index")
    # Every distinct approved blob, read back by git as a blob: its bytes must hash to its id and to the
    # approved SHA-256. A name in objects/ proves nothing; two pages with the same bytes share one blob.
    approved: dict[str, str] = {}
    for path, _mode, oid, sha256 in baseline.rows:
        if approved.setdefault(oid, sha256) != sha256:
            raise incomplete(f"two approved digests for one object ({path})")
    for oid, sha256 in sorted(approved.items()):
        try:
            data = runner.run("cat-file", "blob", oid, git_dir=sibling)
        except GitFailed as exc:
            raise incomplete(f"git cannot read {oid} as a blob: {exc.detail}") from exc
        if _blob_id(data, len(oid)) != oid or hashlib.sha256(data).hexdigest() != sha256:
            raise incomplete(f"the blob {oid} does not hold the approved bytes")
    if written is None or written != _receipt_lines(baseline.receipt):
        raise incomplete("the enrollment receipt, as a regular file with exactly what was written")


def _build(
    home: Path, home_fd: int, stage: _Stage, runner: GitRunner, found: Inventory, reviewed: _Reviewed,
    digest: str | None,
) -> tuple[_Baseline | None, str]:
    """Everything inside the pinned temporary sibling: (the baseline, for enrollment; repository id)."""
    sibling = home / stage.name
    runner.run("init", "-q", "--template=", git_dir=sibling)
    _drop_work_tree_setting(stage.fd)
    runner.run("symbolic-ref", "HEAD", BRANCH_REF, git_dir=sibling)
    repository_id = secrets.token_hex(16)
    os.mkdir("lens", 0o777, dir_fd=stage.fd)
    os.mkdir("info", 0o777, dir_fd=stage.fd)
    lens_fd = _open_dir_at(stage.fd, "lens")
    try:
        _write_new(lens_fd, "format", f"{FORMAT_MARKER} {repository_id}\n".encode())
        _write_new(lens_fd, "branch", f"{DEFAULT_BRANCH}\n".encode())
        info_fd = _open_dir_at(stage.fd, "info")
        try:
            _write_new(info_fd, "exclude", EXCLUDE_BLOCK.encode())
        finally:
            os.close(info_fd)
        if digest is None:
            return None, repository_id
        ignored = _ignored_by_git(runner, sibling, [path for path, _size, _sha in found.tracked])
        pages = [(path, size, sha, reviewed.modes[path]) for path, size, sha in found.tracked if path not in ignored]
        baseline = _baseline(runner, home_fd, sibling, stage.fd, lens_fd, pages, sorted(ignored), repository_id)
        return baseline, repository_id
    finally:
        os.close(lens_fd)


def _before_publication(
    home: Path, home_fd: int, name: str, stage: _Stage, runner: GitRunner, digest: str | None,
    repository_id: str, baseline: _Baseline | None,
) -> None:
    """The last look: the folder as reviewed (this run's stage left out), the promised result, the same home."""
    if _lstat_at(home_fd, GIT_DIR, ".git") is not None:
        raise _Abort(R_APPEARED)
    again, reviewed = _inventory(home, runner, own_sibling=name)
    if again.repository.repository in ("lens", "foreign", "invalid"):
        raise _Abort(R_APPEARED)
    if digest is not None and again.digest != digest:
        raise _Abort(f"{R_CHANGED}; nothing was published")
    refusal = _refusal_for(again, reviewed, binds_approval=digest is not None)
    if refusal is not None:
        raise _Abort(f"{refusal}; nothing was published")
    held = _folder_identity(home_fd)
    if reviewed.home_identity != held:
        raise _Abort(R_REPLACED)
    _prove_stage(runner, home, home_fd, stage, repository_id, baseline)
    named, _linked, _problem = _open_home(home)  # the path, once more, without following a link
    if named is None:
        raise _Abort(R_REPLACED)
    try:
        if _folder_identity(named.fd) != held:
            raise _Abort(R_REPLACED)
    finally:
        os.close(named.fd)


def _publish(home_fd: int, name: str) -> None:
    try:
        _renameat2(home_fd, name, home_fd, GIT_DIR)
    except OSError as exc:
        if exc.errno in (errno.EEXIST, errno.ENOTEMPTY):
            raise _Abort(R_APPEARED) from exc
        if exc.errno in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP, getattr(errno, "ENOTSUP", errno.EOPNOTSUPP)):
            raise _Abort(f"{R_NO_REPLACE}; nothing was published") from exc
        raise _Abort(f"could not publish the repository: {exc.strerror or exc}; nothing was published") from exc


def _create(home: Path | str, runner: GitRunner, digest: str | None) -> tuple[str | None, str | None, list[str]]:
    """Set-up (digest None) or enrollment: (refusal reason, baseline commit, deferred pages).

    Only an Exception becomes a refusal. A process that dies (a
    BaseException) leaves its temporary folder for a person, and the home
    lock and the stage's descriptor go with the process.
    """
    home = Path(os.path.abspath(home))
    if not _runner_is_for(runner, home):
        return R_RUNNER, None, []
    if not _no_replace_available():
        return f"{R_NO_REPLACE}; nothing was built", None, []
    try:
        home_dir, _linked, _problem = _open_home(home)
    except InspectionFailed as exc:
        return f"{exc}; nothing was written", None, []
    if home_dir is None:
        return _refusal_for(inventory(home, runner=runner)) or "Lens cannot set up this folder", None, []
    try:
        try:
            fcntl.flock(home_dir.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return R_LOCKED, None, []
        except OSError as exc:
            return f"could not take the project folder's lock: {exc.strerror}; nothing was written", None, []
        try:
            found, reviewed = _inventory(home, runner)
            refusal = _refusal_for(found, reviewed, binds_approval=digest is not None)
            if refusal is not None:
                return refusal, None, []
            if digest is not None and found.digest != digest:
                return R_CHANGED, None, []
            if reviewed.home_identity != _folder_identity(home_dir.fd):
                return R_REPLACED, None, []
        except Exception as exc:  # nothing exists yet that could need removing
            detail = exc.strerror if isinstance(exc, OSError) and exc.strerror else str(exc) or type(exc).__name__
            return f"set-up could not start: {detail}; nothing was written", None, []
        made = _make_stage(home, home_dir.fd)
        if isinstance(made, str):
            return made, None, []
        stage = made
        pinned = _Pinned(runner, home_dir.fd, stage.fd)  # git reaches the held stage, never a name
        try:
            try:
                baseline, repository_id = _build(home, home_dir.fd, stage, pinned, found, reviewed, digest)
                _before_publication(home, home_dir.fd, stage.name, stage, pinned, digest, repository_id, baseline)
                _publish(home_dir.fd, stage.name)
            except _Abort as exc:
                reason = exc.reason
            except (GitFailed, InspectionFailed) as exc:
                reason = f"{exc}; nothing was published"
            except OSError as exc:
                reason = f"set-up failed: {exc.strerror or exc}; nothing was published"
            except Exception as exc:  # every other failure is still an outcome, never a half-made repository
                reason = f"set-up failed: {type(exc).__name__}: {exc}; nothing was published"
            else:
                try:
                    published = _identity_of(os.stat(GIT_DIR, dir_fd=home_dir.fd, follow_symlinks=False))
                except OSError:
                    published = None
                if published != stage.ident:
                    return (
                        "the folder that became .git is not the one Lens built; Lens leaves it as it is and "
                        "records nothing", None, [],
                    )
                return None, baseline.commit if baseline else None, baseline.deferred if baseline else []
            return reason + _remove_own(home_dir.fd, stage), None, []
        finally:
            os.close(stage.fd)
    finally:
        os.close(home_dir.fd)


def set_up_new(home: Path | str, *, runner: GitRunner) -> SetUpResult:
    """Make a new project folder a Lens repository: unborn main, no index, no commit (C45 section 4).

    Only as a named step of the explicit project-creation action. Refused,
    writing nothing, unless the folder is confirmed to have no `.git`.
    """
    reason, _commit, _deferred = _create(home, runner, None)
    return SetUpResult("set_up", None) if reason is None else SetUpResult("refused", reason)


def enroll(home: Path | str, *, digest: str, confirmed: bool, runner: GitRunner) -> EnrollResult:
    """Enroll an existing folder with no `.git`, as a person confirmed after reviewing `digest`'s inventory.

    Publishes, in one no-replace rename, a repository whose main holds one
    root commit of exactly the approved pages (source baseline, writer
    unknown), whose index holds exactly those entries, and whose ledger
    holds one enrollment receipt for that commit. Pages ignored by the
    person's own rules are left out and listed in `deferred`. Declined
    before anything is built where no birth time can bind the approval to
    the reviewed folders.
    """
    if confirmed is not True:
        return EnrollResult("refused", R_UNCONFIRMED, None, [])
    if not isinstance(digest, str) or not _DIGEST_TEXT.match(digest):
        return EnrollResult("refused", R_NO_DIGEST, None, [])
    reason, commit, deferred = _create(home, runner, digest)
    if reason is not None:
        return EnrollResult("refused", reason, None, [])
    return EnrollResult("enrolled", None, commit, deferred)



# --- section 5: capture (third implementation pin) ------------------------------------------------

IGNORED_BY_GIT = "ignored_by_git"
WriterKind = Literal["local_user", "unknown", "claimed"]
CaptureState = Literal[
    "recorded", "pending", "failed", "partial", "unknown", "held", "not_queued", "not_enrolled", "not_tracked",
]
_WRITER_IDENTITY = {
    "local_user": ("Local user", "local-user@lens.invalid"),
    "unknown": UNKNOWN_WRITER,
}
_CLAIMED_EMAIL = "claimed@lens.invalid"
_ACTION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$")
_ENTRY_NAME = re.compile(r"^(\d{8,})\.entry$")
_OPS_NAME = re.compile(r"^(\d{8,})\.json$")
_MAX_INDEX_BYTES = 64 * 1024 * 1024
MAX_QUEUE_ENTRIES = 256
MAX_QUEUE_BYTES = 64 * 1024 * 1024
_MAX_HEADER_BYTES = 64 * 1024
_ADMISSION_WAIT_S = 2.0
_CAPTURE_ROUNDS = 4  # the first attempt and at most three rebuilds after a proved compare-and-swap mismatch
_CAS_MISMATCH = re.compile(r"is at [0-9a-f]{40,64} but expected|reference already exists|unable to resolve reference")
_REF_LOCK_HELD = re.compile(r"Unable to create '[^']*\.lock': File exists")
_OPERATIONS = (
    ("MERGE_HEAD", "a merge is in progress"),
    ("rebase-merge", "a rebase is in progress"),
    ("rebase-apply", "a rebase is in progress"),
    ("CHERRY_PICK_HEAD", "a cherry-pick is in progress"),
    ("REVERT_HEAD", "a revert is in progress"),
    ("BISECT_LOG", "a bisect is in progress"),
    ("sequencer", "a cherry-pick or revert sequence is in progress"),
)

R_PUBLISHING = "another Lens process is publishing in this project"
R_NO_GIT = "git is not available"
R_INDEX_LOCK = "git is busy: index.lock is held (by git, or left by an interrupted capture); Lens leaves it alone"
R_REF_LOCK = "git is busy: refs/heads/main.lock is held; Lens leaves it alone"
R_STAGED = "this page has a change staged in git"
R_ORDER = "order unproved: the page changed in history after this save was begun"
R_DIFFERENT = "this action id already names a different save"
R_ENTRY = "the page's entry in history is not a regular page"
R_KEPT_MOVING = "main kept moving while Lens published; the save stays queued"
R_HEAD_CHANGED = "HEAD changed during capture; check git status"
R_LOCK_REPLACED = "git's lock was replaced during capture"
R_MOVE_UNPROVED = (
    "whether main moved is not proved (it may have moved and moved back); the evidence is kept and the save is "
    "never retried automatically"
)
R_NOT_ENROLLED = "this project's history is not set up"
R_FULL = (f"history could not be queued: the queue is full ({MAX_QUEUE_ENTRIES} entries or "
          f"{MAX_QUEUE_BYTES // (1024 * 1024)} MiB); the page stands")
R_REPLACED_GIT = "the project folder or its .git was replaced; Lens works only on the one it opened"


@dataclass(frozen=True)
class Writer:
    """Who the host says wrote the save: a claim, never an identity (section 11)."""

    kind: WriterKind
    claim: str | None = None


@dataclass(frozen=True)
class SaveBase:
    """Taken read-only BEFORE the save publishes the page (section 5.1)."""

    repository: str | None
    checkout: str | None
    eligible: bool
    tip: str | None
    entry: tuple[str, str] | None
    queued: list[tuple[str, int, str]]
    source: Literal["git", "ledger", "none"]
    reason: str | None = None  # why the checkout was not eligible, or why there is no base


@dataclass(frozen=True)
class CaptureOutcome:
    state: CaptureState
    commit: str | None = None
    reason: str | None = None


def _outcome(state: CaptureState, reason: str | None = None, commit: str | None = None) -> CaptureOutcome:
    return CaptureOutcome(state=state, commit=commit, reason=reason)


def _writer_author(writer: Writer) -> tuple[str, str]:
    if writer.kind == "claimed":
        claim = writer.claim
        if not isinstance(claim, str) or not 1 <= len(claim) <= 64 or any(c in claim for c in "<>\n\r\x00"):
            raise ValueError("a claimed writer needs a one-line claim of 1 to 64 characters")
        return f"{claim} (claimed)", _CLAIMED_EMAIL
    if writer.kind not in _WRITER_IDENTITY or writer.claim is not None:
        raise ValueError("the writer is local_user, unknown, or claimed with a claim")
    return _WRITER_IDENTITY[writer.kind]


@dataclass
class _Repo:
    """Lens's repository at a home, opened through descriptors without following a link."""

    home: Path
    home_fd: int
    git_fd: int
    lens_fd: int
    repository: str  # the id in .git/lens/format, written into every receipt
    identity: str = ""  # the id, the device and inode of .git, and its real path: what a base binds

    def git_still_named(self) -> bool:
        """The home's path still names the home this run opened, and its .git the git dir it opened (an
        identical copy is another folder). Writes never rely on this: git runs on the held descriptors."""
        st = _lstat_at(self.home_fd, GIT_DIR, ".git")
        if st is None or not stat.S_ISDIR(st.st_mode) or _identity_of(st) != _identity_of(os.fstat(self.git_fd)):
            return False
        try:
            named = os.stat(self.home, follow_symlinks=False)
        except OSError:
            return False
        return stat.S_ISDIR(named.st_mode) and _identity_of(named) == _identity_of(os.fstat(self.home_fd))

    def close(self) -> None:
        for fd in (self.lens_fd, self.git_fd, self.home_fd):
            try:
                os.close(fd)
            except OSError:
                pass


def _open_repo(home: Path) -> _Repo | None:
    """Lens's own repository at home (its full identity), or None when the home is not enrolled."""
    home_dir, _linked, _problem = _open_home(home)
    if home_dir is None:
        return None
    try:
        kind, _branch = _repository_kind(home_dir)
        if kind != "lens":
            os.close(home_dir.fd)
            return None
        git_fd = _open_dir_at(home_dir.fd, GIT_DIR)
        try:
            lens_fd = _open_dir_at(git_fd, "lens")
        except OSError:
            os.close(git_fd)
            raise
    except BaseException:
        try:
            os.close(home_dir.fd)
        except OSError:
            pass
        raise
    fmt = _read_at(lens_fd, "format", None, 256, ".git/lens/format") or b""
    repo = _Repo(home=Path(home_dir), home_fd=home_dir.fd, git_fd=git_fd, lens_fd=lens_fd,
                 repository=fmt.decode("ascii", "replace").split()[-1] if fmt else "")
    if not _FORMAT_LINE.match(fmt):
        repo.close()
        return None
    git_st = os.fstat(git_fd)
    repo.identity = (
        f"{repo.repository}:{git_st.st_dev}:{git_st.st_ino}:{os.path.realpath(Path(home_dir) / GIT_DIR)}"
    )
    return repo


def _subdir(parent_fd: int, name: str, create: bool) -> int | None:
    """A folder under Lens's records, opened without following a link; made when asked."""
    if create:
        try:
            os.mkdir(name, 0o777, dir_fd=parent_fd)
        except FileExistsError:
            pass
    try:
        return _open_dir_at(parent_fd, name)
    except (FileNotFoundError, NotADirectoryError):
        if create:
            raise
        return None  # nothing there that holds entries


def _write_durable(dir_fd: int, name: str, data: bytes) -> None:
    """Replace name in dir_fd whole: a temporary file, synced, renamed, folder synced."""
    temporary = f".{name}.tmp-{secrets.token_hex(6)}"
    _write_new(dir_fd, temporary, data)
    fd = os.open(temporary, os.O_RDONLY | _NOFOLLOW, dir_fd=dir_fd)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    os.rename(temporary, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    os.fsync(dir_fd)


def _ledger_lines(repo: _Repo) -> list[dict[str, object]]:
    """Whole lines only: a final segment without its newline is a torn write, never a receipt."""
    data = _read_at(repo.lens_fd, "ledger.jsonl", None, 256 * 1024 * 1024, ".git/lens/ledger.jsonl") or b""
    segments = data.split(b"\n")
    lines: list[dict[str, object]] = []
    for raw in segments[:-1]:  # the last segment is empty, or torn
        try:
            line = json.loads(raw)
        except ValueError:
            continue  # a torn line, terminated by a later append
        if isinstance(line, dict):
            lines.append(line)
    return lines


def _receipts(repo: _Repo) -> list[dict[str, object]]:
    """THE confirmation rule, for every consumer of receipts (save_base, the order proof, admission, the
    result of a key). The whole lines of this repository are parsed FIRST; then each save line is tested
    by its own sequence: confirmed only if that sequence is no longer queued, which happens only after
    its whole line was written and synced. A line read before its entry left proves nothing, so a
    publisher that writes a line between two reads can never make it count. Baseline and enrollment
    lines were written inside the private build before publication: they are final."""
    lines = [
        line for line in _ledger_lines(repo)
        if line.get("repository") == repo.repository and isinstance(line.get("commit"), str)
    ]
    still_queued = set(_seqs_in(repo, "queue", _ENTRY_NAME))  # read after the lines, never before
    return [
        line for line in lines
        if line.get("kind") != "save"
        or (line.get("ref") == BRANCH_REF and isinstance(line.get("seq"), int) and line.get("seq") not in still_queued)
    ]


def _save_lines(repo: _Repo, *, confirmed: bool = True) -> list[dict[str, object]]:
    """Confirmed save receipts (by _receipts); unconfirmed ones only to keep sequences unique."""
    if confirmed:
        return [line for line in _receipts(repo) if line.get("kind") == "save"]
    return [
        line for line in _ledger_lines(repo)
        if line.get("kind") == "save" and line.get("repository") == repo.repository
    ]


def _append_ledger(repo: _Repo, line: dict[str, object]) -> None:
    """One whole receipt line, appended and synced; raises unless every byte was written and synced.

    A torn line left by an earlier failure is ended first, so it can never
    swallow this receipt.
    """
    fd = os.open("ledger.jsonl", os.O_RDWR | os.O_APPEND | os.O_CREAT | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                 0o666, dir_fd=repo.lens_fd)
    try:
        size = os.fstat(fd).st_size
        lead = b"\n" if size and os.pread(fd, 1, size - 1) != b"\n" else b""
        view = memoryview(lead + json.dumps(line, sort_keys=True, separators=(",", ":")).encode("utf-8") + b"\n")
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError(errno.EIO, "the ledger write made no progress")
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)


@dataclass(frozen=True)
class LedgerEntry:
    repository: str
    ref: str
    commit: str
    parent: str | None
    path: str
    action_id: str
    seq: int
    sha256: str | None
    mode: str | None
    writer: str
    claim: str | None
    saved_at: int
    source: str = "save"


@dataclass(frozen=True)
class _Entry:
    seq: int
    folder: str  # "queue" or "held"
    action_id: str
    path: str
    sha256: str  # or "deletion"
    data: bytes | None
    saved_at_ms: int
    writer: Writer
    base: SaveBase
    source: str = "save"

    @property
    def name(self) -> str:
        return f"{self.seq:08d}"


def _base_record(base: SaveBase) -> dict[str, object]:
    return {
        "repository": base.repository, "checkout": base.checkout, "eligible": base.eligible, "tip": base.tip,
        "entry": list(base.entry) if base.entry else None, "queued": [list(q) for q in base.queued],
        "source": base.source, "reason": base.reason,
    }


def _base_from(record: dict) -> SaveBase:
    entry = record.get("entry")
    return SaveBase(
        repository=record.get("repository"), checkout=record.get("checkout"), eligible=bool(record.get("eligible")),
        tip=record.get("tip"), entry=tuple(entry) if entry else None,
        queued=[(str(a), int(s), str(d)) for a, s, d in record.get("queued") or []],
        source=record.get("source") or "none", reason=record.get("reason"),
    )


def _read_entries(repo: _Repo, folder: str) -> list[_Entry]:
    folder_fd = _subdir(repo.lens_fd, folder, create=False)
    if folder_fd is None:
        return []
    entries: list[_Entry] = []
    try:
        for name in sorted(os.listdir(folder_fd)):
            match = _ENTRY_NAME.match(name)
            if not match:
                continue  # a temporary file is never an entry
            raw = _read_at(folder_fd, name, None, MAX_PAGE_BYTES + 64 * 1024, f"{folder}/{name}")
            if raw is None or b"\n" not in raw:
                continue
            head, _newline, body = raw.partition(b"\n")
            try:
                header = json.loads(head)
                writer = Writer(header["writer"]["kind"], header["writer"].get("claim"))
                deletion = header["sha256"] == "deletion"
                if (deletion and body) or (not deletion and hashlib.sha256(body).hexdigest() != header["sha256"]):
                    continue
                entries.append(_Entry(
                    seq=int(match.group(1)), folder=folder, action_id=header["action_id"], path=header["path"],
                    sha256=header["sha256"], data=None if deletion else body, saved_at_ms=int(header["saved_at_ms"]),
                    writer=writer, base=_base_from(header["base"]),
                    source=str(header.get("source") or "save"),
                ))
            except (ValueError, KeyError, TypeError):
                continue
    finally:
        os.close(folder_fd)
    return entries


def _read_headers(repo: _Repo, folder: str) -> list[tuple[int, dict, int]]:
    """(seq, header, entry size) of every entry in a folder: bounded metadata, no body is read or hashed."""
    folder_fd = _subdir(repo.lens_fd, folder, create=False)
    if folder_fd is None:
        return []
    found: list[tuple[int, dict, int]] = []
    try:
        for name in sorted(os.listdir(folder_fd)):
            match = _ENTRY_NAME.match(name)
            if not match:
                continue
            st = _lstat_at(folder_fd, name, f"{folder}/{name}")
            if st is None or not stat.S_ISREG(st.st_mode):
                continue
            raw = _read_at(folder_fd, name, st, _MAX_HEADER_BYTES, f"{folder}/{name}") or b""
            head, newline, _rest = raw.partition(b"\n")
            try:
                header = json.loads(head) if newline else None
            except ValueError:
                header = None
            if isinstance(header, dict):
                found.append((int(match.group(1)), header, st.st_size))
    finally:
        os.close(folder_fd)
    return found


def _seqs_in(repo: _Repo, folder: str, pattern: re.Pattern[str]) -> list[int]:
    folder_fd = _subdir(repo.lens_fd, folder, create=False)
    if folder_fd is None:
        return []
    try:
        return [int(m.group(1)) for m in (pattern.match(name) for name in os.listdir(folder_fd)) if m]
    finally:
        os.close(folder_fd)


def _next_seq(repo: _Repo) -> int:
    """Higher than every sequence in use. The queue is read first: an entry leaves it only after its ledger line."""
    seen = _seqs_in(repo, "queue", _ENTRY_NAME) + _seqs_in(repo, "held", _ENTRY_NAME)
    seen += _seqs_in(repo, "ops", _OPS_NAME)
    seen += [int(line["seq"]) for line in _save_lines(repo, confirmed=False) if isinstance(line.get("seq"), int)]
    return max(seen, default=0) + 1


def _enqueue(repo: _Repo, header: dict[str, object], data: bytes, folder: str = "queue") -> tuple[int, str | None]:
    """One whole entry or none: written under tmp/, synced, linked exclusively as <seq>.entry, folder synced.

    Raises while nothing is visible. Once the link succeeded the entry is
    visible and runnable; a failing folder sync is then returned as the
    second value (its durability is unconfirmed), never raised.
    """
    tmp_fd = _subdir(repo.lens_fd, "tmp", create=True)
    target_fd = _subdir(repo.lens_fd, folder, create=True)
    assert tmp_fd is not None and target_fd is not None
    try:
        for _attempt in range(64):
            seq = _next_seq(repo)
            body = json.dumps({**header, "seq": seq}, sort_keys=True, separators=(",", ":")).encode("utf-8")
            temporary = f"{seq:08d}-{secrets.token_hex(6)}.tmp"
            _write_new(tmp_fd, temporary, body + b"\n" + data)
            try:
                fd = os.open(temporary, os.O_RDONLY | _NOFOLLOW, dir_fd=tmp_fd)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
                os.link(temporary, f"{seq:08d}.entry", src_dir_fd=tmp_fd, dst_dir_fd=target_fd)
            except FileExistsError:
                os.unlink(temporary, dir_fd=tmp_fd)
                continue
            except BaseException:
                os.unlink(temporary, dir_fd=tmp_fd)
                raise
            unsynced: str | None = None
            try:
                os.unlink(temporary, dir_fd=tmp_fd)
                os.fsync(target_fd)
            except OSError as exc:
                unsynced = exc.strerror or str(exc)
            return seq, unsynced
        raise OSError(errno.EEXIST, "no free queue sequence")
    finally:
        os.close(tmp_fd)
        os.close(target_fd)


def _admit(
    repo: _Repo, rel_path: str, sha256: str, header: dict[str, object], data: bytes, held_reason: str | None,
) -> tuple[str, object]:
    """Identity and capacity decided, and the entry written, as one step across callers.

    Under the admission lock (a flock on queue/, waited for at most
    _ADMISSION_WAIT_S): the action id is looked up in the queue, then held/,
    then the confirmed receipts (in that order, so an entry closing
    meanwhile is seen in one place or the other); then the queue's bound is
    checked; then the entry is written. Returns ("queued", (seq,
    unsynced)), ("existing", (seq, folder)), ("receipt", line) or
    ("refused", reason). Raises OSError when nothing could be admitted.
    """
    action = header["action_id"]
    queue_fd = _subdir(repo.lens_fd, "queue", create=True)
    assert queue_fd is not None
    try:
        deadline = time.monotonic() + _ADMISSION_WAIT_S
        while True:
            try:
                fcntl.flock(queue_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    return "refused", "history could not be queued: another caller kept the queue busy; the page stands"
                time.sleep(0.01)
        queued, held = _read_headers(repo, "queue"), _read_headers(repo, "held")
        for folder, rows in (("queue", queued), ("held", held)):
            for seq, row, _size in rows:
                if row.get("action_id") == action:
                    if (row.get("path"), row.get("sha256")) != (rel_path, sha256):
                        return "refused", R_DIFFERENT
                    return "existing", (seq, folder)
        for line in _save_lines(repo):
            if line.get("action_id") == action:
                if (line.get("path"), line.get("sha256")) != (rel_path, sha256):
                    return "refused", R_DIFFERENT
                return "receipt", line
        names = _seqs_in(repo, "queue", _ENTRY_NAME) + _seqs_in(repo, "held", _ENTRY_NAME)
        used = sum(size for _seq, _row, size in queued + held)
        full_header = {**header, **({"held_reason": held_reason} if held_reason else {}), "seq": _next_seq(repo)}
        size = len(json.dumps(full_header, sort_keys=True, separators=(",", ":")).encode("utf-8")) + 1 + len(data)
        if len(names) + 1 > MAX_QUEUE_ENTRIES or used + size > MAX_QUEUE_BYTES:
            return "refused", R_FULL
        entry_header = {**header, **({"held_reason": held_reason} if held_reason else {})}
        return "queued", _enqueue(repo, entry_header, data, folder="held" if held_reason else "queue")
    finally:
        os.close(queue_fd)


def _hold(repo: _Repo, entry: _Entry, reason: str) -> None:
    """Move a queued entry to held/ with its reason. It is never published by Lens."""
    queue_fd = _subdir(repo.lens_fd, "queue", create=False)
    held_fd = _subdir(repo.lens_fd, "held", create=True)
    assert held_fd is not None
    try:
        _write_durable(held_fd, f"{entry.name}.reason", (reason + "\n").encode("utf-8"))
        if queue_fd is not None:
            os.rename(f"{entry.name}.entry", f"{entry.name}.entry", src_dir_fd=queue_fd, dst_dir_fd=held_fd)
            os.fsync(queue_fd)
        os.fsync(held_fd)
    finally:
        os.close(held_fd)
        if queue_fd is not None:
            os.close(queue_fd)


def _evidence(repo: _Repo, entry: _Entry) -> dict | None:
    ops_fd = _subdir(repo.lens_fd, "ops", create=False)
    if ops_fd is None:
        return None
    try:
        raw = _read_at(ops_fd, f"{entry.name}.json", None, 1024 * 1024, f"ops/{entry.name}.json")
    finally:
        os.close(ops_fd)
    if raw is None:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return {"phase": "unknown", "reason": "the evidence cannot be read"}


def _remove_ops(repo: _Repo, entry: _Entry, keep_json: bool = False) -> None:
    ops_fd = _subdir(repo.lens_fd, "ops", create=False)
    if ops_fd is None:
        return
    try:
        for suffix in (".index", ".index.lock", ".failed") + (() if keep_json else (".json",)):
            try:
                os.unlink(f"{entry.name}{suffix}", dir_fd=ops_fd)
            except FileNotFoundError:
                pass
        os.fsync(ops_fd)
    finally:
        os.close(ops_fd)


def _mark_unknown(repo: _Repo, entry: _Entry, reason: str) -> None:
    evidence = _evidence(repo, entry) or {}
    evidence.update({"phase": "unknown", "reason": reason})
    ops_fd = _subdir(repo.lens_fd, "ops", create=True)
    assert ops_fd is not None
    try:
        _write_durable(ops_fd, f"{entry.name}.json", json.dumps(evidence, sort_keys=True).encode("utf-8"))
    finally:
        os.close(ops_fd)


def _close_entry(repo: _Repo, entry: _Entry) -> bool:
    """After the whole receipt is written and synced: the queue entry goes, which confirms the receipt;
    then the evidence. False when the queue entry could not be removed (the receipt stays unconfirmed).
    Later syncs and the evidence's removal are best effort: the receipt is already durable."""
    queue_fd = _subdir(repo.lens_fd, "queue", create=False)
    if queue_fd is not None:
        try:
            try:
                os.unlink(f"{entry.name}.entry", dir_fd=queue_fd)
            except FileNotFoundError:
                pass
            except OSError:
                return False
            try:
                os.fsync(queue_fd)
            except OSError:
                pass
        finally:
            os.close(queue_fd)
    try:
        _remove_ops(repo, entry)
    except OSError:
        pass
    return True


def _checkout_state(repo: _Repo) -> tuple[str, bool, str | None]:
    """(checkout identity, eligible, why not), read from the git dir's files: HEAD and operation markers."""
    head = (_read_at(repo.git_fd, "HEAD", None, 512, ".git/HEAD") or b"").decode("utf-8", "replace").strip()
    operation = next((label for marker, label in _OPERATIONS if _lstat_at(repo.git_fd, marker, marker) is not None), None)
    identity = f"{head}|{operation or ''}"
    if head.startswith("ref: "):
        branch = head[5:]
        if branch != BRANCH_REF:
            short = branch[len("refs/heads/"):] if branch.startswith("refs/heads/") else branch
            return identity, False, f"another branch is checked out: {short}"
    else:
        return identity, False, "HEAD is detached"
    if operation:
        return identity, False, operation
    return identity, True, None


def _branch_tip(runner: GitRunner) -> str | None:
    try:
        out = runner.run("rev-parse", "--verify", "-q", BRANCH_REF)
    except GitFailed as exc:
        if exc.returncode == 1:
            return None  # unborn
        raise
    return _oid("rev-parse", out)


def _tip_entry(runner: GitRunner, tip: str | None, path: str) -> tuple[str, str, str] | None:
    """(mode, type, object) of the page at the tip, or None."""
    if tip is None:
        return None
    records = _split_records(runner.run("ls-tree", "-z", tip, "--", path))
    for meta, name in records:
        if name == path:
            mode, kind, oid = (meta.split(" ") + ["", "", ""])[:3]
            return mode, kind, oid
    return None


def _index_rows(runner: GitRunner, path: str) -> list[tuple[str, str, str]]:
    """Every row of the real index for the page: (mode, object, stage)."""
    rows = []
    for meta, name in _split_records(runner.run("ls-files", "-s", "-z", "--", path)):
        if name == path:
            mode, oid, stage_number = (meta.split(" ") + ["", "", ""])[:3]
            rows.append((mode, oid, stage_number))
    return sorted(rows)


def _ignored(runner: GitRunner, path: str) -> bool:
    try:
        runner.run("check-ignore", "--no-index", "--", path)
    except GitFailed as exc:
        if exc.returncode == 1:
            return False
        raise
    return True


def _path_reason(repo: _Repo, path: str, data: bytes | None) -> str | None:
    """Why the page is not in the tracking set now (rules 1 to 7 for the save's bytes; links on disk), or None."""
    reason = _string_reason(path)
    if reason:
        return reason
    if data is not None:
        if len(data) > MAX_PAGE_BYTES:
            return "too_large"
        if b"\x00" in data:
            return "not_text"
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            return "not_text"
    folder, name = path.split("/")
    folder_fd, folder_reason = _open_tracked_folder(repo.home_fd, folder)
    if folder_fd is None:
        return "link" if folder_reason == "link" else None
    try:
        st = _lstat_at(folder_fd, name, path)
    finally:
        os.close(folder_fd)
    if st is None:
        return None  # the page may have gone since; the save's bytes stand
    if stat.S_ISLNK(st.st_mode):
        return "link"
    if not stat.S_ISREG(st.st_mode):
        return "not_regular"
    if st.st_nlink != 1:
        return "hard_linked"
    return None


def _order(repo: _Repo, runner: GitRunner, entry: _Entry, tip: str | None) -> str | None:
    """None when the save's order is proved (section 5.1); otherwise why not. A failed traversal proves nothing."""
    base = entry.base
    if base.repository != repo.identity or base.source == "none":
        return f"{R_ORDER} (no base in this repository)"
    if tip is None:
        return None if base.tip is None else f"{R_ORDER} (main is gone)"
    try:
        if base.tip is not None:
            try:
                runner.run("merge-base", "--is-ancestor", base.tip, tip)
            except GitFailed as exc:
                if exc.returncode == 1:
                    return f"{R_ORDER} (main was rewound or replaced)"
                raise
            span = f"{base.tip}..{tip}"
        else:
            span = tip
        if runner.run("rev-list", "--merges", span).strip():
            return f"{R_ORDER} (a merge is in the range)"
        changed = runner.run("log", "--format=%H", span, "--", entry.path).decode("ascii", "replace").split()
    except (GitFailed, OSError) as exc:
        return f"{R_ORDER} (a history traversal failed: {getattr(exc, 'detail', None) or exc})"
    if not changed:
        return None
    queued = {(action, seq, digest) for action, seq, digest in base.queued}
    receipts = {line.get("commit"): line for line in _save_lines(repo)}
    for commit in changed:
        line = receipts.get(commit)
        if line is None or line.get("path") != entry.path:
            return R_ORDER
        if (line.get("action_id"), line.get("seq"), line.get("sha256")) not in queued:
            return R_ORDER
    return None


def _staged_rule(rows: list[tuple[str, str, str]], tip_entry: tuple[str, str, str] | None) -> bool:
    if any(stage_number != "0" for _mode, _oid, stage_number in rows):
        return False
    base_stage = [(mode, oid) for mode, oid, _stage in rows]
    return base_stage == ([] if tip_entry is None else [(tip_entry[0], tip_entry[2])])


@dataclass(frozen=True)
class _Pre:
    identity: tuple[object, ...]
    tip: str | None
    tip_entry: tuple[str, str, str] | None


def _preconditions(repo: _Repo, entry: _Entry, runner: GitRunner, lock: "_Lock | None") -> _Pre | CaptureOutcome:
    """Section 5.3, in its order; under the lock (`lock` given) the same checks, Lens's own lock aside."""
    reason = _path_reason(repo, entry.path, entry.data)
    if reason:
        _hold(repo, entry, reason)
        return _outcome("not_tracked", reason)
    if not repo.git_still_named():
        return _outcome("pending", R_REPLACED_GIT)
    if not runner.available:
        return _outcome("pending", R_NO_GIT)
    try:
        if _ignored(runner, entry.path):
            _hold(repo, entry, IGNORED_BY_GIT)
            return _outcome("not_tracked", IGNORED_BY_GIT)
        checkout, eligible, why = _checkout_state(repo)
        if not eligible:
            return _outcome("pending", why)
        if lock is None:
            if _lstat_at(repo.git_fd, "index.lock", ".git/index.lock") is not None:
                return _outcome("pending", R_INDEX_LOCK)
        elif not lock.still_named(repo):
            return _outcome("pending", R_LOCK_REPLACED)
        refs_fd = _subdir(repo.git_fd, "refs", create=False)
        heads_fd = _subdir(refs_fd, "heads", create=False) if refs_fd is not None else None
        try:
            if heads_fd is not None and _lstat_at(heads_fd, f"{DEFAULT_BRANCH}.lock", "refs/heads/main.lock") is not None:
                return _outcome("pending", R_REF_LOCK)
        finally:
            for fd in (heads_fd, refs_fd):
                if fd is not None:
                    os.close(fd)
        tip = _branch_tip(runner)
        tip_entry = _tip_entry(runner, tip, entry.path)
        if tip_entry is not None:
            mode, kind, oid = tip_entry
            if kind != "blob" or mode not in ("100644", "100755"):
                return _outcome("pending", R_ENTRY)
            size = runner.run("cat-file", "-s", oid).decode("ascii", "replace").strip()
            if not size.isdigit() or int(size) > MAX_PAGE_BYTES:
                return _outcome("pending", R_ENTRY)
        unproved = _order(repo, runner, entry, tip)
        if unproved:
            return _outcome("pending", unproved)
        rows = _index_rows(runner, entry.path)
        if not _staged_rule(rows, tip_entry):
            return _outcome("pending", R_STAGED)
    except GitFailed as exc:
        return _outcome("pending", f"git could not be read: {exc.detail}")
    return _Pre(identity=(repo.identity, checkout, tip, tip_entry, tuple(rows)), tip=tip, tip_entry=tip_entry)


@dataclass(frozen=True)
class _Built:
    commit: str
    mode: str | None
    blob: str | None


def _build_capture(repo: _Repo, entry: _Entry, runner: GitRunner, pre: _Pre) -> _Built:
    """5.4.1: the commit, built in a private index under tmp/; the real index is not touched."""
    tmp_fd = _subdir(repo.lens_fd, "tmp", create=True)
    assert tmp_fd is not None
    index_name = f"{entry.name}-{secrets.token_hex(6)}.index"
    index = repo.home / GIT_DIR / "lens" / "tmp" / index_name  # named for the runner; reached through the pin
    try:
        blob = None
        if entry.data is not None:
            blob = _oid("hash-object", runner.run("hash-object", "-w", "--no-filters", "--stdin", input=entry.data))
            if blob != _blob_id(entry.data, len(blob)):
                raise GitFailed("hash-object", 0, "git stored other bytes than the save's")
        runner.run("read-tree", pre.tip if pre.tip else "--empty", index_file=index, index_dir_fd=tmp_fd)
        mode = pre.tip_entry[0] if pre.tip_entry else "100644"
        if blob is None:
            runner.run("update-index", "--force-remove", entry.path, index_file=index, index_dir_fd=tmp_fd)
        else:
            runner.run("update-index", "--add", "--cacheinfo", f"{mode},{blob},{entry.path}", index_file=index, index_dir_fd=tmp_fd)
        tree = _oid("write-tree", runner.run("write-tree", index_file=index, index_dir_fd=tmp_fd))
        label = _writer_author(entry.writer)[0]
        verb = "Changed outside the editor:" if entry.source == "observed" else ("Delete" if blob is None else "Update")
        message = (
            f"{verb} {entry.path}\n\nLens-Source: {entry.source}\nLens-Writer: {label}\n"
            f"Lens-Path: {entry.path}\nLens-Action: {entry.action_id}"
        )
        parents = ["-p", pre.tip] if pre.tip else []
        commit = _oid("commit-tree", runner.run(
            "commit-tree", tree, *parents, "-m", message,
            author=_writer_author(entry.writer), author_time_ms=entry.saved_at_ms,
        ))
        return _Built(commit=commit, mode=None if blob is None else mode, blob=blob)
    finally:
        for suffix in ("", ".lock"):
            try:
                os.unlink(f"{index_name}{suffix}", dir_fd=tmp_fd)
            except FileNotFoundError:
                pass
        os.close(tmp_fd)


class _Lock:
    """.git/index.lock, created exclusively by this run and held open until published or removed."""

    def __init__(self, fd: int) -> None:
        self.fd = fd
        self.ident = _identity_of(os.fstat(fd))
        self.published = False

    def still_named(self, repo: _Repo) -> bool:
        st = _lstat_at(repo.git_fd, "index.lock", ".git/index.lock")
        return st is not None and stat.S_ISREG(st.st_mode) and _identity_of(st) == self.ident

    def release(self, repo: _Repo) -> None:
        """Remove the lock only while the path still names the file this run holds open; never another's."""
        try:
            if not self.published and self.still_named(repo):
                os.unlink("index.lock", dir_fd=repo.git_fd)
        finally:
            self.close()

    def close(self) -> None:
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1


def _take_index_lock(repo: _Repo) -> _Lock | None:
    try:
        fd = os.open("index.lock", os.O_RDWR | os.O_CREAT | os.O_EXCL | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                     0o666, dir_fd=repo.git_fd)
    except FileExistsError:
        return None
    return _Lock(fd)


def _prepare(repo: _Repo, entry: _Entry, runner: GitRunner, pre: _Pre, built: _Built, lock: _Lock) -> dict:
    """5.4.4: the real index copied, only the page's row changed, written into the held lock and synced;
    then the evidence, written durably. Nothing is published yet."""
    ops_fd = _subdir(repo.lens_fd, "ops", create=True)
    assert ops_fd is not None
    try:
        copy = repo.home / GIT_DIR / "lens" / "ops" / f"{entry.name}.index"
        real = _read_at(repo.git_fd, "index", None, _MAX_INDEX_BYTES, ".git/index")
        if real is not None and len(real) > _MAX_INDEX_BYTES:
            raise OSError(errno.EFBIG, "git's index is too large for Lens to copy")
        if real is None:
            runner.run("read-tree", "--empty", index_file=copy, index_dir_fd=ops_fd)
        else:
            _write_durable(ops_fd, f"{entry.name}.index", real)
        if built.blob is None:
            runner.run("update-index", "--force-remove", entry.path, index_file=copy, index_dir_fd=ops_fd)
        else:
            runner.run("update-index", "--add", "--cacheinfo", f"{built.mode},{built.blob},{entry.path}",
                       index_file=copy, index_dir_fd=ops_fd)
        prepared = _read_at(ops_fd, f"{entry.name}.index", None, _MAX_INDEX_BYTES, "the prepared index")
        if prepared is None:
            raise OSError(errno.ENOENT, "the prepared index is missing")
        rows = [
            (meta.split(" ") + ["", "", ""])[:3]
            for meta, name in _split_records(runner.run("ls-files", "-s", "-z", "--", entry.path, index_file=copy,
                                                        index_dir_fd=ops_fd))
            if name == entry.path
        ]
        want = [] if built.blob is None else [[built.mode, built.blob, "0"]]
        again = _read_at(ops_fd, f"{entry.name}.index", None, _MAX_INDEX_BYTES, "the prepared index")
        if rows != want or again != prepared:
            raise OSError(errno.EIO, "the prepared index does not hold the page's new row; nothing was published")
        os.lseek(lock.fd, 0, os.SEEK_SET)
        os.ftruncate(lock.fd, 0)
        view = memoryview(prepared)
        while view:
            view = view[os.write(lock.fd, view):]
        os.fsync(lock.fd)
        evidence = {
            "phase": "prepared", "repository": repo.repository, "ref": BRANCH_REF, "old": pre.tip, "new": built.commit,
            "path": entry.path, "action_id": entry.action_id, "seq": entry.seq, "sha256": entry.sha256,
            "old_entry": [pre.tip_entry[0], pre.tip_entry[2]] if pre.tip_entry else None,
            "new_entry": [built.mode, built.blob] if built.blob else None,
            "prepared_index_sha256": hashlib.sha256(prepared).hexdigest(), "base": _base_record(entry.base),
        }
        _write_durable(ops_fd, f"{entry.name}.json", json.dumps(evidence, sort_keys=True).encode("utf-8"))
        return evidence
    finally:
        os.close(ops_fd)


def _move_ref(runner: GitRunner, entry: _Entry, pre: _Pre, built: _Built) -> str:
    """5.4.5: "moved", "mismatch" (git proved the old value did not match), "busy" (git could not lock the
    ref), or "unknown" (the reply was lost and the branch does not read the new commit)."""
    old = pre.tip or "0" * len(built.commit)
    try:
        runner.run("update-ref", "-m", f"lens: capture {entry.path}", BRANCH_REF, built.commit, old)
        return "moved"
    except GitFailed as exc:
        if exc.returncode is not None and _CAS_MISMATCH.search(exc.detail or ""):
            return "mismatch"
        if exc.returncode is not None and _REF_LOCK_HELD.search(exc.detail or ""):
            return "busy"
    except Exception:  # the reply is lost; it is not a refusal
        pass
    try:
        return "moved" if _branch_tip(runner) == built.commit else "unknown"
    except Exception:
        return "unknown"


def _publish_index(repo: _Repo, lock: _Lock) -> bool:
    """5.4.6: rename the held lock over .git/index, only while the path still names the file held open."""
    if not lock.still_named(repo):
        return False
    os.rename("index.lock", "index", src_dir_fd=repo.git_fd, dst_dir_fd=repo.git_fd)
    lock.published = True
    os.fsync(repo.git_fd)
    return True


def _report_evidence(repo: _Repo, entry: _Entry, runner: GitRunner, evidence: dict) -> CaptureOutcome:
    """An entry with evidence is reported, never attempted, never upgraded and never cleaned up here:
    partial when its commit is proved reachable from main, else unknown. A receipt line, however
    readable, does not confirm a close whose queue entry is still there."""
    commit = evidence.get("new")
    if evidence.get("phase") == "unknown":
        return _outcome("unknown", str(evidence.get("reason") or R_MOVE_UNPROVED))
    if not runner.available or not isinstance(commit, str):
        return _outcome("unknown", "the evidence cannot be checked without git; kept for a person")
    try:
        runner.run("merge-base", "--is-ancestor", commit, BRANCH_REF)
    except GitFailed:
        return _outcome("unknown", f"{R_MOVE_UNPROVED}; the commit {commit} is not reachable from main")
    unconfirmed = f"committed as {commit}; its close is not confirmed"
    try:
        rows = _index_rows(runner, entry.path)
    except (GitFailed, OSError):
        return _outcome("partial", unconfirmed, commit)  # the index state is not known
    if any(stage_number != "0" for _m, _o, stage_number in rows):
        return _outcome("partial", unconfirmed, commit)
    base_stage = [(mode, oid) for mode, oid, _stage in rows]
    new, old = evidence.get("new_entry"), evidence.get("old_entry")
    if base_stage == ([tuple(new)] if new else []):
        return _outcome("partial", f"{unconfirmed}; git's index holds this version", commit)
    if base_stage == ([tuple(old)] if old else []):
        return _outcome("partial", f"{unconfirmed}; git's index still holds the earlier version of this page", commit)
    return _outcome("partial", unconfirmed, commit)


def _publish_capture(repo: _Repo, entry: _Entry, runner: GitRunner, pre: _Pre, built: _Built,
                     lock: _Lock) -> CaptureOutcome | str:
    """5.4.3 to 5.4.7 under the held lock. Returns an outcome, or "rebuild" after a proved mismatch or a change."""
    phase = "locked"
    try:
        again = _preconditions(repo, entry, runner, lock)
        if isinstance(again, CaptureOutcome):
            lock.release(repo)
            return again
        if again.identity != pre.identity:
            lock.release(repo)
            return "rebuild"
        _prepare(repo, entry, runner, pre, built, lock)
        phase = "evidence"
        moved = _move_ref(runner, entry, pre, built)
        if moved in ("mismatch", "busy"):
            _remove_ops(repo, entry)
            lock.release(repo)
            return "rebuild" if moved == "mismatch" else _outcome("pending", R_REF_LOCK)
        if moved == "unknown":
            _mark_unknown(repo, entry, R_MOVE_UNPROVED)
            lock.release(repo)
            return _outcome("unknown", R_MOVE_UNPROVED)
        phase = "moved"
        if not _publish_index(repo, lock):
            _mark_unknown(repo, entry, R_LOCK_REPLACED)
            lock.close()
            return _outcome("unknown", R_LOCK_REPLACED)
        lock.close()
        phase = "published"
        head = (_read_at(repo.git_fd, "HEAD", None, 512, ".git/HEAD") or b"").decode("utf-8", "replace").strip()
        if head != f"ref: {BRANCH_REF}":
            _mark_unknown(repo, entry, R_HEAD_CHANGED)
            return _outcome("unknown", R_HEAD_CHANGED)
        _append_ledger(repo, {  # the whole line, synced, or it raises: partial
            "kind": "save", **({"source": entry.source} if entry.source != "save" else {}),
            "repository": repo.repository, "ref": BRANCH_REF, "commit": built.commit,
            "parent": pre.tip, "path": entry.path, "action_id": entry.action_id, "seq": entry.seq,
            "sha256": entry.sha256, "mode": built.mode, "blob": built.blob, "writer": entry.writer.kind,
            "claim": entry.writer.claim, "saved_at": entry.saved_at_ms,
        })
        phase = "closed"
        if not _close_entry(repo, entry):
            return _outcome("partial", f"committed as {built.commit}; its receipt is written but its queue entry "
                                       "could not be removed, so the close is not confirmed", built.commit)
        return _outcome("recorded", commit=built.commit)
    except Exception as exc:
        detail = getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
        if phase == "locked":  # nothing of the attempt is published: Lens removes its own lock and copy
            _remove_ops(repo, entry)
            lock.release(repo)
            return _outcome("failed", f"capture failed before publication: {detail}")
        if phase == "evidence":
            lock.release(repo)
            return _outcome("unknown", f"{R_MOVE_UNPROVED} ({detail})")
        if phase in ("moved", "published"):
            lock.release(repo)
            return _outcome("partial", f"committed as {built.commit}; Lens could not finish recording it: {detail}",
                            built.commit)
        return _outcome("partial", f"committed as {built.commit}; the close is not confirmed: {detail}", built.commit)
    finally:
        lock.close()


@dataclass(frozen=True)
class _Key:
    """What names one save: immutable from its admission on."""

    action_id: str
    seq: int
    path: str
    sha256: str


def _key(source: "_Entry | dict[str, object]", seq: int | None = None) -> _Key:
    if isinstance(source, _Entry):
        return _Key(source.action_id, source.seq, source.path, source.sha256)
    return _Key(str(source.get("action_id")), int(seq if seq is not None else source.get("seq")),  # type: ignore[arg-type]
                str(source.get("path")), str(source.get("sha256")))


def _receipt_result(runner: GitRunner, line: dict[str, object]) -> CaptureOutcome:
    """Section 5.2 step 2: a confirmed receipt counts only while its commit is reachable from main."""
    commit = str(line.get("commit"))
    if not runner.available:
        return _outcome("pending", f"{R_NO_GIT}; the receipt of this save cannot be checked")
    try:
        runner.run("merge-base", "--is-ancestor", commit, BRANCH_REF)
    except GitFailed as exc:
        if exc.returncode == 1:
            return _outcome("unknown", f"this save was recorded as {commit}, which is no longer on main")
        return _outcome("unknown", f"this save was recorded as {commit}; whether it is on main cannot be checked")
    return _outcome("recorded", commit=commit)


def _result(repo: _Repo, runner: GitRunner, key: _Key) -> "_Entry | CaptureOutcome":
    """THE rule turning a save's key into what it amounts to now: its live queue entry (to attempt),
    else its confirmed receipt (through _receipt_result), else held, else gone.

    Every entry point uses it: capture_save after admission and for a receipt found at admission,
    capture_pending for each queued key, and the attempt itself. It runs under the publication
    exclusion, or, for a key named by a confirmed receipt, on immutable lines only.
    """
    for live in _read_entries(repo, "queue"):
        if live.seq == key.seq:
            if _key(live) != key:
                return _outcome("pending", "this save's queue entry changed; Lens leaves it as it is")
            return live
    for line in _receipts(repo):
        if line.get("kind") == "save" and line.get("seq") == key.seq:
            if _key(line) != key:
                return _outcome("pending", "the receipt for this save's sequence names another save")
            return _receipt_result(runner, line)
    if any(seq == key.seq for seq, _row, _size in _read_headers(repo, "held")):
        return _outcome("held", "this save is held and is never published by Lens")
    return _outcome("pending", "this save is no longer queued and has no confirmed receipt")


def _attempt(repo: _Repo, key: _Key, runner: GitRunner) -> CaptureOutcome:
    """Settle one save under the publication exclusion the caller holds: its result by _result, and an
    attempt only when that is its live queue entry."""
    live = _result(repo, runner, key)
    if isinstance(live, CaptureOutcome):
        return live
    entry = live
    evidence = _evidence(repo, entry)
    if evidence is not None:
        return _report_evidence(repo, entry, runner, evidence)
    for _round in range(_CAPTURE_ROUNDS):
        pre = _preconditions(repo, entry, runner, None)
        if isinstance(pre, CaptureOutcome):
            return pre
        try:
            built = _build_capture(repo, entry, runner, pre)
        except (GitFailed, OSError) as exc:
            # A retryable failure has no publication evidence. Persist a
            # separate status marker so reads can report it after restart.
            ops_fd = _subdir(repo.lens_fd, "ops", create=True)
            assert ops_fd is not None
            try:
                _write_durable(ops_fd, f"{entry.name}.failed", b"failed")
            finally:
                os.close(ops_fd)
            return _outcome("failed", f"{exc}")
        lock = _take_index_lock(repo)
        if lock is None:
            return _outcome("pending", R_INDEX_LOCK)
        result = _publish_capture(repo, entry, runner, pre, built, lock)
        if result != "rebuild":
            return result  # type: ignore[return-value]
    return _outcome("pending", R_KEPT_MOVING)


def _exclusion(repo: _Repo) -> int | None:
    """The publication exclusion: a flock on .git/lens through a new descriptor, taken without waiting."""
    fd = _open_dir_at(repo.git_fd, "lens")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise
    return fd


def save_base(home: Path | str, rel_path: str, *, runner: GitRunner) -> SaveBase:
    """Read-only, taken BEFORE the save publishes the page (section 5.1). Writes nothing, takes no lock.

    `repository` binds the repository identity: the id in .git/lens/format,
    the device and inode of .git and its real path, so a base never proves
    anything in another folder, an identical copy included. `queued` comes
    from bounded entry headers. Without git, the tip and the entry come from
    ONE confirmed receipt of this page (its last save receipt or baseline
    line; for a page absent from the baseline, the enrollment receipt):
    source "ledger"; with none, source "none".
    """
    home = Path(os.path.abspath(home))
    try:
        repo = _open_repo(home)
    except (InspectionFailed, OSError) as exc:
        return SaveBase(None, None, False, None, None, [], "none", f"could not inspect the repository: {exc}")
    if repo is None:
        return SaveBase(None, None, False, None, None, [], "none", R_NOT_ENROLLED)
    try:
        queued = [
            (str(row.get("action_id")), seq, str(row.get("sha256")))
            for seq, row, _size in _read_headers(repo, "queue") if row.get("path") == rel_path
        ]
        checkout, eligible, why = _checkout_state(repo)
        if runner.available and _runner_is_for(runner, home):
            runner = _Pinned(runner, repo.home_fd, repo.git_fd)  # type: ignore[assignment]
            try:
                tip = _branch_tip(runner)
                found = _tip_entry(runner, tip, rel_path) if _string_reason(rel_path) is None else None
                entry = (found[0], found[2]) if found else None
                return SaveBase(repo.identity, checkout, eligible, tip, entry, queued, "git", why)
            except (GitFailed, ForbiddenGitCommand):
                pass  # fall back to Lens's own receipts
        receipts = _receipts(repo)  # the one confirmation rule: lines first, then their sequences
        page = [line for line in receipts if line.get("kind") in ("save", "baseline_page") and line.get("path") == rel_path]
        if page:
            last = page[-1]
            entry = (str(last.get("mode")), str(last.get("blob"))) if last.get("blob") else None
            return SaveBase(repo.identity, checkout, eligible, str(last["commit"]), entry, queued, "ledger", why)
        enrollment = [line for line in receipts if line.get("kind") == "enrollment"]
        if enrollment:  # the baseline lists every page it holds; this one was not among them
            return SaveBase(repo.identity, checkout, eligible, str(enrollment[0]["commit"]), None, queued, "ledger", why)
        return SaveBase(repo.identity, checkout, eligible, None, None, queued, "none", why or R_NO_GIT)
    except (InspectionFailed, OSError) as exc:
        return SaveBase(None, None, False, None, None, [], "none", f"could not inspect the repository: {exc}")
    finally:
        repo.close()


def capture_save(
    home: Path | str, rel_path: str, content: bytes | None, *, action_id: str, saved_at_ms: int, writer: Writer,
    base: SaveBase, runner: GitRunner,
) -> CaptureOutcome:
    """Record a save the host already published (section 5.2). The page is never touched.

    `content` is exactly the bytes the save published (None: a deletion);
    `base` was taken before it published. The action id, the queue's bound
    and the entry are decided in one step across callers. Every Exception
    becomes an outcome: nothing short of "recorded" claims history, and
    "not_queued" means no entry is visible.
    """
    visible = False
    try:
        home = Path(os.path.abspath(home))
        if not _runner_is_for(runner, home):
            return _outcome("not_queued", R_RUNNER)
        if not isinstance(action_id, str) or not _ACTION_ID.match(action_id):
            return _outcome("not_queued", "the save has no valid action id")
        if isinstance(saved_at_ms, bool) or not isinstance(saved_at_ms, int) or saved_at_ms < 0:
            return _outcome("not_queued", "the save has no valid saved_at_ms")
        if content is not None and not isinstance(content, bytes):
            return _outcome("not_queued", "the save's content must be the published bytes")
        if not isinstance(base, SaveBase):
            return _outcome("not_queued", "the save has no base taken before it published")
        try:
            _writer_author(writer)
        except (ValueError, AttributeError) as exc:
            return _outcome("not_queued", f"the writer claim is not valid: {exc}")
        repo = _open_repo(home)
        if repo is None:
            return _outcome("not_enrolled", R_NOT_ENROLLED)
        runner = _Pinned(runner, repo.home_fd, repo.git_fd)  # type: ignore[assignment]
        try:
            reason = _path_reason(repo, rel_path, content)
            if reason:
                return _outcome("not_tracked", reason)
            if runner.available:
                try:
                    if _ignored(runner, rel_path):
                        return _outcome("not_tracked", IGNORED_BY_GIT)
                except GitFailed:
                    pass  # checked again on the attempt
            sha256 = "deletion" if content is None else hashlib.sha256(content).hexdigest()
            header = {
                "action_id": action_id, "path": rel_path, "sha256": sha256, "saved_at_ms": saved_at_ms,
                "writer": {"kind": writer.kind, "claim": writer.claim}, "source": "save", "base": _base_record(base),
            }
            held_reason = None
            if base.repository is not None and not base.eligible:
                held_reason = base.reason or "the checkout was not eligible when the page was saved"
            try:
                kind, found = _admit(repo, rel_path, sha256, header, content or b"", held_reason)
            except OSError as exc:
                return _outcome("not_queued", f"history could not be queued: {exc.strerror or exc}")
            if kind == "refused":
                return _outcome("not_queued", str(found))
            if kind == "receipt":  # a confirmed receipt: immutable lines, the same rule
                outcome = _result(repo, runner, _key(found))
                return outcome if isinstance(outcome, CaptureOutcome) else _outcome("pending", "this save is queued")
            visible = True
            if kind == "existing":
                seq, folder = found
                unsynced = None
            else:
                seq, unsynced = found
                folder = "held" if held_reason else "queue"
            if folder == "held":
                why = held_reason or "this save is held and is never published by Lens"
                return _outcome("held", why if not unsynced else f"{why}; the held entry could not be synced ({unsynced})")
            key = _Key(action_id, seq, rel_path, sha256)  # admitted: resolved only under the exclusion
            outcome = _attempt_with_exclusion(repo, key, runner)
            if unsynced and outcome.state != "recorded":
                note = (f"queued, but the queue could not be synced ({unsynced}): the entry is visible and "
                        "capture_pending retries it, though it may not survive a power loss")
                return _outcome(outcome.state, f"{note}; {outcome.reason}" if outcome.reason else note, outcome.commit)
            return outcome
        finally:
            repo.close()
    except Exception as exc:  # I27: every Exception is an outcome
        detail = getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
        if visible:
            return _outcome("failed", f"capture failed after the save was queued: {detail}; capture_pending retries it")
        return _outcome("not_queued", f"capture failed: {detail}")


def _attempt_with_exclusion(repo: _Repo, key: _Key, runner: GitRunner) -> CaptureOutcome:
    held = _exclusion(repo)
    if held is None:
        return _outcome("pending", R_PUBLISHING)
    try:
        return _attempt(repo, key, runner)
    finally:
        os.close(held)


def capture_pending(home: Path | str, *, runner: GitRunner) -> list[CaptureOutcome]:
    """Attempt the queued saves, oldest first, under the publication exclusion; called explicitly only.

    Held saves are not listed. Saves with evidence (partial, unknown) are
    reported and never attempted again.
    """
    home = Path(os.path.abspath(home))
    try:
        repo = _open_repo(home)
    except (InspectionFailed, OSError):
        return []
    if repo is None:
        return []
    try:
        if not _seqs_in(repo, "queue", _ENTRY_NAME):
            return []
        if not _runner_is_for(runner, home):
            return [_outcome("pending", R_RUNNER) for _seq in _seqs_in(repo, "queue", _ENTRY_NAME)]
        held = _exclusion(repo)
        if held is None:
            return [_outcome("pending", R_PUBLISHING) for _seq in _seqs_in(repo, "queue", _ENTRY_NAME)]
        pinned = _Pinned(runner, repo.home_fd, repo.git_fd)
        try:
            outcomes = []
            for seq, header, _size in _read_headers(repo, "queue"):  # listed under the exclusion
                try:
                    outcomes.append(_attempt(repo, _key(header, seq), pinned))
                except Exception as exc:  # every Exception is an outcome
                    outcomes.append(_outcome("failed", f"capture failed: {getattr(exc, 'strerror', None) or exc}"))
            return outcomes
        finally:
            os.close(held)
    finally:
        repo.close()


# Read-only history and single-page diffs
_GIT_ERRORS = (InspectionFailed, GitFailed, OSError)
_LOG_FORMAT = "--format=%H%x00%P%x00%ct%x00%at%x00%an%x00%s"


class HistoryRefused(RuntimeError):
    """A request outside the tracked path, branch or read bounds."""


def _check_commit(commit: str) -> None:
    if not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", commit):
        raise HistoryRefused("Choose a complete commit id from this page's history.")


def _parent(runner, tip: str | None, commit: str, path: str) -> str | None:
    if not tip:
        raise HistoryRefused("This project has no history yet.")
    try:
        runner.run("merge-base", "--is-ancestor", commit, tip)
        row = runner.run("log", "--first-parent", "--max-count=1", "--format=%H %P", commit, "--", path)
    except GitFailed as exc:
        raise HistoryRefused("This revision is outside this project's history.") from exc
    ids = row.decode("ascii").split()
    if not ids or ids[0] != commit:
        raise HistoryRefused("This revision did not change this page.")
    return ids[1] if len(ids) > 1 else None



@dataclass(frozen=True)
class _HistoryEntry:
    commit: str
    parent: str | None
    recorded_at: int
    claimed_at: int
    saved_at: int | None
    source: str
    writer_kind: str
    writer_label: str
    summary: str
    recorded_by_lens: bool


@dataclass(frozen=True)
class _Pending:
    action_id: str
    seq: int
    path: str
    saved_at: int
    source: str
    state: str
    reason: str


@dataclass(frozen=True)
class History:
    state: str
    reason: str | None = None
    entries: list[_HistoryEntry] = field(default_factory=list)
    pending: list[_Pending] = field(default_factory=list)
    has_more: bool = False
    next_before: str | None = None


@dataclass(frozen=True)
class Diff:
    commit: str
    parent: str | None
    path: str
    text: str
    content: str | None
    added: int
    removed: int
    truncated: bool


def _pending(repo, runner, path):
    # Use the same reachability proof as capture_pending, but never retry a write.
    for folder in ("queue", "held"):
        for entry in _read_entries(repo, folder):
            if entry.path != path:
                continue
            state, reason = "pending", "Awaiting history confirmation"
            if folder == "held":
                state, reason = "held", "Needs attention"
            elif (evidence := _evidence(repo, entry)) is not None:
                proof = _report_evidence(repo, entry, runner, evidence)
                state, reason = proof.state, proof.reason or reason
            elif _has_failed(repo, entry):
                state, reason = "failed", "The last capture failed before publication."
            yield _Pending(entry.action_id, entry.seq, path, entry.saved_at_ms, entry.source, state, reason)


def _has_failed(repo: _Repo, entry: _Entry) -> bool:
    ops_fd = _subdir(repo.lens_fd, "ops", create=False)
    if ops_fd is None:
        return False
    try:
        return _lstat_at(ops_fd, f"{entry.name}.failed", "failed capture") is not None
    finally:
        os.close(ops_fd)


def _history_receipts(repo: _Repo, path: str):
    # Baseline detail rows alone cannot prove enrollment. All lines here
    # have already been filtered by repository identity and confirmation.
    lines = _receipts(repo)
    enrolled = {
        (r["enrollment_id"], r["commit"]) for r in lines
        if r.get("kind") == "enrollment" and r.get("ref") == BRANCH_REF and isinstance(r.get("enrollment_id"), str)
    }
    return {
        r["commit"]: r for r in lines
        if r.get("path") == path and (
            r.get("kind") == "save"
            or (r.get("kind") == "baseline_page" and isinstance(r.get("enrollment_id"), str)
                and (r["enrollment_id"], r["commit"]) in enrolled)
        )
    }


def _claimed_writer(receipt, git_author: str = "") -> str:
    if receipt.get("writer") == "claimed":
        return f"{receipt.get('claim')} (claimed)"
    if receipt.get("writer") == "local_user":
        return "Local user"
    return f"{git_author} (claimed)" if not receipt and git_author else "Unknown"



# Cache only Git's immutable log projection. Each read still pins the repository,
# checks the live branch tip and cursor, and proves pending/confirmed receipts.
# A new commit, another project or a replaced checkout cannot reuse this entry.
_log_pages: OrderedDict[tuple[str, str, str, int], tuple[bytes, ...]] = OrderedDict()
_log_lock = Lock()


def _page_log(repo: _Repo, runner: _Pinned, tip: str, path: str, limit: int) -> tuple[bytes, ...]:
    key = (repo.identity, tip, path, limit)
    with _log_lock:
        if key in _log_pages:
            _log_pages.move_to_end(key)
            return _log_pages[key]
    lines = runner.run(
        "log", "--first-parent", _LOG_FORMAT, f"--max-count={limit + 1}", tip, "--", path,
    )
    rows = tuple(lines.splitlines())
    if len(lines) <= 64 * 1024:
        with _log_lock:
            _log_pages[key] = rows
            if len(_log_pages) > 128:
                _log_pages.popitem(last=False)
    return rows


def history(home: Path | str, rel_path: str, *, runner: GitRunner, limit: int = 25,
            before: str | None = None) -> History:
    """Read only this page on main using a bounded, exclusive commit cursor."""
    if type(limit) is not int or not 1 <= limit <= 100 or _string_reason(rel_path):
        raise HistoryRefused("Choose one tracked page and a limit from 1 through 100.")
    if before is not None:
        _check_commit(before)
    home = Path(os.path.abspath(home))
    rel = rel_path
    repo = None
    pending = []
    try:
        repo = _open_repo(home)
        if repo is None:
            if (home / ".git").exists() or (home / ".git").is_symlink():
                return History(state="unavailable", reason="This folder has no supported history repository.")
            return History(state="not_enrolled")
        runner = _Pinned(runner, repo.home_fd, repo.git_fd)
        pending = list(_pending(repo, runner, rel))
        receipts = _history_receipts(repo, rel)
        tip = _branch_tip(runner)
        if before:
            tip = _parent(runner, tip, before, rel)
        rows = _page_log(repo, runner, tip, rel, limit) if tip else ()
        entries = []
        for row in rows[:limit]:
            commit, parents, recorded, claimed, author, title = row.decode("utf-8", "replace").split("\0", 5)
            receipt = receipts.get(commit, {})
            entries.append(_HistoryEntry(
                commit=commit, parent=parents.partition(" ")[0] or None,
                recorded_at=int(recorded)*1000, claimed_at=int(claimed)*1000, saved_at=receipt.get("saved_at"),
                source="baseline" if receipt.get("kind") == "baseline_page" else (receipt.get("source") or receipt.get("kind") or "outside_commit"),
                writer_kind=receipt.get("writer", "claimed" if author and not receipt else "unknown"), writer_label=_claimed_writer(receipt, author),
                summary=title[:300], recorded_by_lens=bool(receipt),
            ))
        has_more = len(rows) > limit
        return History(state="ok", entries=entries, pending=pending, has_more=has_more,
                                        next_before=entries[-1].commit if has_more else None)
    except (*_GIT_ERRORS, ValueError, KeyError):
        return History(state="unavailable", reason="Cannot read the project's Git history.", pending=pending)
    finally:
        if repo:
            repo.close()


def _patch(runner, path, parent, commit):
    empty = (hashlib.sha1 if len(commit) == 40 else hashlib.sha256)(b"tree 0\x00").hexdigest()
    return runner.run("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--unified=3",
                      parent or empty, commit, "--", path, preview_diff=True)


def _snapshot(patch: bytes, oid: str) -> str | None:
    """Decode the single-page addition from the empty tree. Trust only a matching Git blob."""
    lines = iter(patch.split(b"\n"))
    for line in lines:
        if line.startswith(b"@@ "):
            break
    data = bytearray()
    for line in lines:
        if line.startswith(b"+"):
            data.extend(line[1:] + b"\n")
        elif line.startswith(b"\\ ") and data:
            data.pop()
    if _blob_id(bytes(data), len(oid)) != oid:
        return None
    return data.decode("utf-8")


def _stats(patch: bytes) -> tuple[int, int]:
    body = patch.partition(b"\n@@ ")[2]
    return body.count(b"\n+"), body.count(b"\n-")



def diff(home: Path | str, rel_path: str, commit: str, *, runner: GitRunner, with_content: bool = True) -> Diff:
    """Diff this commit against its first parent. A baseline uses an empty tree."""
    if _string_reason(rel_path):
        raise HistoryRefused("Choose a tracked page.")
    _check_commit(commit)
    path = rel_path
    repo = None
    try:
        repo = _open_repo(Path(os.path.abspath(home)))
        if not repo:
            raise HistoryRefused("Page history is not enabled for this project.")
        runner = _Pinned(runner, repo.home_fd, repo.git_fd)
        parent = _parent(runner, _branch_tip(runner), commit, path)
        old, current = (_tip_entry(runner, rev, path) for rev in (parent, commit))
        if old == current:
            raise HistoryRefused("This revision did not change this page.")
        for mode, kind, oid in filter(None, [old, current]):
            if mode not in {"100644", "100755"} or kind != "blob" or int(runner.run("cat-file", "-s", oid)) > MAX_PAGE_BYTES:
                raise HistoryRefused("This revision is not a supported Markdown page.")
        patch = _patch(runner, path, parent, commit)
        added, removed = _stats(patch)
        content = _snapshot(_patch(runner, path, None, commit) if parent else patch, current[2]) if current and with_content else None
        return Diff(commit=commit, parent=parent, path=path,
                                     text=patch[:MAX_PAGE_BYTES].decode("utf-8", "replace"),
                                     added=added, removed=removed, truncated=len(patch) > MAX_PAGE_BYTES,
                                     content=content)
    except (*_GIT_ERRORS, ValueError, KeyError) as exc:
        raise HistoryRefused("Cannot read this page revision.") from exc
    finally:
        if repo:
            repo.close()


def ledger(home: Path | str) -> list[LedgerEntry]:
    """Read confirmed save receipts from Lens's ledger (section 1 / 5.5a). Read-only."""
    repo = _open_repo(Path(os.path.abspath(home)))
    if repo is None:
        return []
    try:
        out: list[LedgerEntry] = []
        for line in _save_lines(repo, confirmed=True):
            try:
                sha = line.get("sha256")
                out.append(LedgerEntry(
                    repository=str(line["repository"]),
                    ref=str(line["ref"]),
                    commit=str(line["commit"]),
                    parent=line.get("parent") if isinstance(line.get("parent"), str) else None,
                    path=str(line["path"]),
                    action_id=str(line["action_id"]),
                    seq=int(line["seq"]),
                    sha256=None if sha in (None, "deletion") else str(sha),
                    mode=line.get("mode") if isinstance(line.get("mode"), str) else None,
                    writer=str(line.get("writer") or "unknown"),
                    claim=line.get("claim") if isinstance(line.get("claim"), str) else None,
                    saved_at=int(line["saved_at"]),
                    source=str(line.get("source") or "save"),
                ))
            except (KeyError, TypeError, ValueError):
                continue
        return out
    finally:
        repo.close()


def _rev_oid(runner: GitRunner, rev: str) -> str | None:
    try:
        out = runner.run("rev-parse", "--verify", "-q", rev)
    except GitFailed as exc:
        if exc.returncode == 1:
            return None
        raise
    return _oid("rev-parse", out)


def _split_nul_paths(out: bytes) -> list[str]:
    if not out:
        return []
    return sorted({part.decode("utf-8", "replace") for part in out.split(b"\x00") if part})


def _observer_state_read(repo: _Repo) -> dict[str, object]:
    raw = _read_at(repo.lens_fd, "observer.json", None, 2 * 1024 * 1024, ".git/lens/observer.json")
    if raw is None:
        return {"repository": repo.identity, "samples": {}, "unreadable_pages": []}
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict) or parsed.get("repository") != repo.identity:
            return {"repository": repo.identity, "samples": {}, "unreadable_pages": []}
        return parsed
    except ValueError:
        return {"repository": repo.identity, "samples": {}, "unreadable_pages": []}


def _observer_state_write(repo: _Repo, state: dict[str, object]) -> None:
    _write_durable(repo.lens_fd, "observer.json", json.dumps(state, sort_keys=True).encode("utf-8"))


def _publisher_is_active(repo: _Repo) -> bool:
    """Non-blocking probe for another process holding the .git/lens flock. Never waits or writes."""
    try:
        fd = os.open(".", _DIR_FLAGS, dir_fd=repo.lens_fd)
    except OSError:
        return False
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        return False
    finally:
        os.close(fd)


def _git_config_flags(repo: _Repo) -> tuple[bool, bool]:
    raw = _read_at(repo.git_fd, "config", None, 256 * 1024, ".git/config")
    if not raw:
        return False, False
    text = raw.decode("utf-8", "replace")
    signing = False
    has_name = False
    has_email = False
    section = ""
    for raw_line in text.splitlines():
        line = raw_line.split("#", 1)[0].split(";", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip().lower()
            continue
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip().lower()
        val = value.strip().strip('"').strip("'").lower()
        if section == "commit" and key == "gpgsign" and val in {"true", "yes", "on", "1"}:
            signing = True
        elif section == "user":
            if key == "name" and val:
                has_name = True
            elif key == "email" and val:
                has_email = True
    return signing, (has_name and has_email)


def _hooks_in_repo(repo: _Repo) -> list[str]:
    hooks_fd = _subdir(repo.git_fd, "hooks", create=False)
    if hooks_fd is None:
        return []
    found: list[str] = []
    try:
        for name in sorted(os.listdir(hooks_fd)):
            if name.startswith(".") or name.endswith(".sample"):
                continue
            st = _lstat_at(hooks_fd, name, f".git/hooks/{name}")
            if st is not None and stat.S_ISREG(st.st_mode) and (st.st_mode & 0o111):
                found.append(name)
    except OSError:
        return []
    finally:
        os.close(hooks_fd)
    return found


def repository_state(home: Path | str, *, runner: GitRunner) -> RepositoryState:
    """Read-only report of the repository and actual checkout state (sections 1, 8, I28)."""
    home_path = Path(os.path.abspath(home))
    if not _runner_is_for(runner, home_path):
        raise HistoryRefused(R_RUNNER)
    home_dir, _linked, problem = _open_home(home_path)
    if home_dir is None:
        return RepositoryState(repository="unknown")
    try:
        try:
            kind, branch = _repository_kind(home_dir)
        except InspectionFailed:
            return RepositoryState(repository="unknown")
        has_tmp_siblings = any(_SIBLING_NAME.match(name) for name in os.listdir(home_dir.fd))
        if kind != "lens":
            return RepositoryState(
                repository=kind,
                history_branch=branch,
                interrupted=["enrollment"] if has_tmp_siblings else [],
            )
    finally:
        os.close(home_dir.fd)

    repo = _open_repo(home_path)
    if repo is None:
        return RepositoryState(repository="unknown")
    try:
        head_raw = (_read_at(repo.git_fd, "HEAD", None, 512, ".git/HEAD") or b"").decode("utf-8", "replace").strip()
        if head_raw.startswith("ref: "):
            target = head_raw[5:]
            head_branch = target[len("refs/heads/"):] if target.startswith("refs/heads/") else target
            detached = False
        else:
            head_branch = None
            detached = True
        operation = next(
            (label for marker, label in _OPERATIONS if _lstat_at(repo.git_fd, marker, marker) is not None),
            None,
        )
        index_locked = _lstat_at(repo.git_fd, "index.lock", ".git/index.lock") is not None
        publisher_active = _publisher_is_active(repo)
        signing_configured, identity_configured = _git_config_flags(repo)
        hooks = _hooks_in_repo(repo)
        obs = _observer_state_read(repo)
        unreadable_raw = obs.get("unreadable_pages")
        unreadable_pages = sorted(str(p) for p in unreadable_raw) if isinstance(unreadable_raw, list) else []

        interrupted: list[str] = []
        if has_tmp_siblings:
            interrupted.append("enrollment")
        for entry in _read_entries(repo, "queue"):
            if _evidence(repo, entry) is not None:
                interrupted.append(entry.action_id)

        pinned = _Pinned(runner, repo.home_fd, repo.git_fd)
        head_commit: str | None = None
        history_tip: str | None = None
        staged_paths: list[str] = []
        differs_from_history: list[str] = []
        modified_pages: list[str] = []
        if pinned.available:
            try:
                head_commit = _rev_oid(pinned, "HEAD")
                history_tip = _branch_tip(pinned)
                if head_commit is not None:
                    staged_paths = _split_nul_paths(
                        pinned.run("diff-index", "--cached", "--name-only", "-z", "HEAD")
                    )
                if head_commit is not None and history_tip is not None and head_commit != history_tip:
                    differs_from_history = [
                        p for p in _split_nul_paths(pinned.run("diff", "--name-only", "-z", head_commit, history_tip))
                        if _string_reason(p) is None
                    ]
                modified_pages = [
                    p for p in _split_nul_paths(pinned.run("diff-files", "--name-only", "-z"))
                    if _string_reason(p) is None
                ]
            except GitFailed:
                pass

        return RepositoryState(
            repository="lens",
            history_branch=DEFAULT_BRANCH,
            head_branch=head_branch,
            detached=detached,
            head_commit=head_commit,
            history_tip=history_tip,
            operation=operation,
            index_locked=index_locked,
            publisher_active=publisher_active,
            staged_paths=staged_paths,
            differs_from_history=differs_from_history,
            modified_pages=modified_pages,
            unreadable_pages=unreadable_pages,
            interrupted=interrupted,
            hooks=hooks,
            signing_configured=signing_configured,
            identity_configured=identity_configured,
        )
    finally:
        repo.close()


def finish_partial(
    home: Path | str, action_id: str, *, confirmed: bool, runner: GitRunner,
) -> CaptureOutcome:
    """Explicit, conditional recovery of an interrupted partial capture (section 5.5, I14, I15)."""
    try:
        home_path = Path(os.path.abspath(home))
        if not _runner_is_for(runner, home_path):
            return _outcome("partial", R_RUNNER)
        if not isinstance(action_id, str) or not _ACTION_ID.match(action_id):
            return _outcome("unknown", "the action id is not valid")
        repo = _open_repo(home_path)
        if repo is None:
            return _outcome("not_enrolled", R_NOT_ENROLLED)
        try:
            if not confirmed:
                entry = next((e for e in _read_entries(repo, "queue") if e.action_id == action_id), None)
                ev = _evidence(repo, entry) if entry else None
                commit = ev.get("new") if isinstance(ev, dict) and isinstance(ev.get("new"), str) else None
                return _outcome("partial", "finishing an incomplete capture needs a person's confirmation", commit)

            held = _exclusion(repo)
            if held is None:
                return _outcome("pending", R_PUBLISHING)
            try:
                pinned = _Pinned(runner, repo.home_fd, repo.git_fd)
                entry = next((e for e in _read_entries(repo, "queue") if e.action_id == action_id), None)
                if entry is None:
                    for line in _save_lines(repo, confirmed=True):
                        if line.get("action_id") == action_id:
                            return _receipt_result(pinned, line)
                    return _outcome("unknown", "no interrupted capture matches this action id")

                evidence = _evidence(repo, entry)
                if evidence is None:
                    return _outcome("pending", "this capture has no partial evidence; retry with capture_pending")
                if evidence.get("phase") == "unknown":
                    return _outcome("unknown", str(evidence.get("reason") or R_MOVE_UNPROVED))
                if evidence.get("repository") != repo.repository or evidence.get("ref") != BRANCH_REF:
                    return _outcome("unknown", "the partial evidence belongs to a different repository or branch")
                commit = evidence.get("new")
                if not isinstance(commit, str) or not _OID.match(commit):
                    return _outcome("unknown", "the partial evidence has no valid commit id")
                if not pinned.available:
                    return _outcome("partial", R_NO_GIT, commit)

                lock = _take_index_lock(repo)
                if lock is None:
                    return _outcome("partial", R_INDEX_LOCK, commit)
                try:
                    if not repo.git_still_named():
                        lock.release(repo)
                        return _outcome("partial", R_REPLACED_GIT, commit)
                    _cid, eligible, why = _checkout_state(repo)
                    if not eligible:
                        lock.release(repo)
                        return _outcome("partial", why or "the checkout is not eligible", commit)
                    tip = _branch_tip(pinned)
                    if not tip:
                        lock.release(repo)
                        return _outcome("unknown", f"{R_MOVE_UNPROVED}; main is unborn")
                    try:
                        pinned.run("merge-base", "--is-ancestor", commit, tip)
                    except GitFailed:
                        lock.release(repo)
                        return _outcome("unknown", f"{R_MOVE_UNPROVED}; the commit {commit} is not reachable from main")
                    if commit != tip:
                        merges = pinned.run("rev-list", "--merges", f"{commit}..{tip}").strip()
                        if merges:
                            lock.release(repo)
                            return _outcome(
                                "partial",
                                "a merge arrived on main after this capture; continuity is not proved",
                                commit,
                            )
                        later = pinned.run("log", "--format=%H", f"{commit}..{tip}", "--", entry.path).strip()
                        if later:
                            lock.release(repo)
                            return _outcome(
                                "partial",
                                "a newer commit changed this page on main; continuity is not proved",
                                commit,
                            )

                    rows = _index_rows(pinned, entry.path)
                    if any(stage_number != "0" for _m, _o, stage_number in rows):
                        lock.release(repo)
                        return _outcome("partial", "this page has a conflict in git's index", commit)
                    base_stage = [(mode, oid) for mode, oid, _s in rows]
                    old_entry = evidence.get("old_entry")
                    new_entry = evidence.get("new_entry")
                    want_old = [tuple(old_entry)] if old_entry else []
                    want_new = [tuple(new_entry)] if new_entry else []
                    kept_staged = False

                    if base_stage == want_old:
                        ops_fd = _subdir(repo.lens_fd, "ops", create=True)
                        assert ops_fd is not None
                        try:
                            copy_name = f"{entry.name}.finish.index"
                            copy_path = repo.home / GIT_DIR / "lens" / "ops" / copy_name
                            real = _read_at(repo.git_fd, "index", None, _MAX_INDEX_BYTES, ".git/index")
                            if real is not None and len(real) > _MAX_INDEX_BYTES:
                                lock.release(repo)
                                return _outcome("partial", "git's index is too large for Lens to copy", commit)
                            if real is None:
                                pinned.run("read-tree", "--empty", index_file=copy_path, index_dir_fd=ops_fd)
                            else:
                                _write_durable(ops_fd, copy_name, real)
                            if new_entry is None:
                                pinned.run("update-index", "--force-remove", entry.path,
                                           index_file=copy_path, index_dir_fd=ops_fd)
                            else:
                                pinned.run("update-index", "--add", "--cacheinfo",
                                           f"{new_entry[0]},{new_entry[1]},{entry.path}",
                                           index_file=copy_path, index_dir_fd=ops_fd)
                            prepared = _read_at(ops_fd, copy_name, None, _MAX_INDEX_BYTES, "the prepared finish index")
                            if prepared is None:
                                lock.release(repo)
                                return _outcome("partial", "the prepared finish index is missing", commit)
                            check_rows = [
                                (meta.split(" ") + ["", "", ""])[:3]
                                for meta, name in _split_records(pinned.run(
                                    "ls-files", "-s", "-z", "--", entry.path,
                                    index_file=copy_path, index_dir_fd=ops_fd,
                                ))
                                if name == entry.path
                            ]
                            expect_rows = [] if new_entry is None else [[new_entry[0], new_entry[1], "0"]]
                            if check_rows != expect_rows:
                                lock.release(repo)
                                return _outcome("partial", "the prepared index does not hold the page's new row", commit)
                            os.lseek(lock.fd, 0, os.SEEK_SET)
                            os.ftruncate(lock.fd, 0)
                            view = memoryview(prepared)
                            while view:
                                view = view[os.write(lock.fd, view):]
                            os.fsync(lock.fd)
                            if not _publish_index(repo, lock):
                                _mark_unknown(repo, entry, R_LOCK_REPLACED)
                                lock.close()
                                return _outcome("unknown", R_LOCK_REPLACED)
                            lock.close()
                        finally:
                            try:
                                os.unlink(f"{entry.name}.finish.index", dir_fd=ops_fd)
                            except FileNotFoundError:
                                pass
                            os.close(ops_fd)
                    else:
                        lock.release(repo)
                        kept_staged = base_stage != want_new

                    head = (_read_at(repo.git_fd, "HEAD", None, 512, ".git/HEAD") or b"").decode("utf-8", "replace").strip()
                    if head != f"ref: {BRANCH_REF}":
                        _mark_unknown(repo, entry, R_HEAD_CHANGED)
                        return _outcome("unknown", R_HEAD_CHANGED)

                    mode = new_entry[0] if isinstance(new_entry, list) and len(new_entry) == 2 else None
                    blob = new_entry[1] if isinstance(new_entry, list) and len(new_entry) == 2 else None
                    old_tip = evidence.get("old") if isinstance(evidence.get("old"), str) else None
                    _append_ledger(repo, {
                        "kind": "save", **({"source": entry.source} if entry.source != "save" else {}),
                        "repository": repo.repository, "ref": BRANCH_REF,
                        "commit": commit, "parent": old_tip, "path": entry.path, "action_id": entry.action_id,
                        "seq": entry.seq, "sha256": entry.sha256, "mode": mode, "blob": blob,
                        "writer": entry.writer.kind, "claim": entry.writer.claim, "saved_at": entry.saved_at_ms,
                    })
                    if not _close_entry(repo, entry):
                        return _outcome(
                            "partial",
                            f"committed as {commit}; its receipt is written but its queue entry could not be removed",
                            commit,
                        )
                    return _outcome(
                        "recorded",
                        "your staged change to this page was kept" if kept_staged else None,
                        commit=commit,
                    )
                except Exception as exc:
                    detail = getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
                    lock.release(repo)
                    return _outcome("partial", f"could not finish partial capture: {detail}", commit)
                finally:
                    lock.close()
            finally:
                os.close(held)
        finally:
            repo.close()
    except Exception as exc:
        detail = getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
        return _outcome("partial", f"could not finish partial capture: {detail}")


def _save_base_pinned(repo: _Repo, rel_path: str, runner: GitRunner) -> SaveBase:
    checkout, eligible, reason = _checkout_state(repo)
    queued = [(e.action_id, e.seq, e.sha256) for e in _read_entries(repo, "queue") if e.path == rel_path]
    if runner.available:
        try:
            tip = _branch_tip(runner)
            entry_info = _tip_entry(runner, tip, rel_path) if tip else None
            entry = (entry_info[0], entry_info[2]) if entry_info else None
            return SaveBase(
                repository=repo.identity, checkout=checkout, eligible=eligible, tip=tip, entry=entry,
                queued=queued, source="git", reason=reason,
            )
        except GitFailed:
            pass
    lines = _save_lines(repo, confirmed=True)
    tip = lines[-1]["commit"] if lines else None
    return SaveBase(
        repository=repo.identity, checkout=checkout, eligible=eligible, tip=tip, entry=None,
        queued=queued, source="ledger" if lines else "none", reason=reason or R_NO_GIT,
    )


def _disk_tracked_candidates(repo: _Repo) -> tuple[list[str], list[str]]:
    """Return (existing candidate paths under TRACKED_FOLDERS, unreadable paths)."""
    candidates: list[str] = []
    unreadable: list[str] = []
    for folder in TRACKED_FOLDERS:
        folder_fd, _err = _open_tracked_folder(repo.home_fd, folder)
        if folder_fd is None:
            continue
        try:
            for name in sorted(os.listdir(folder_fd)):
                rel = f"{folder}/{name}"
                if _string_reason(rel) is not None:
                    continue
                try:
                    st = _lstat_at(folder_fd, name, rel)
                except OSError:
                    unreadable.append(rel)
                    continue
                if st is None:
                    continue
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                    continue
                if st.st_size > MAX_PAGE_BYTES:
                    continue
                candidates.append(rel)
        except OSError:
            pass
        finally:
            os.close(folder_fd)
    return candidates, unreadable


def observe(
    home: Path | str,
    *,
    now_ms: int | None = None,
    runner: GitRunner,
    read_page: Callable[[Path], bytes] | None = None,
) -> list[CaptureOutcome]:
    """Observe settled outside changes on an eligible checkout (section 6, I21)."""
    home_path = Path(os.path.abspath(home))
    if not _runner_is_for(runner, home_path):
        return []
    now = (time.time_ns() // 1_000_000) if now_ms is None else int(now_ms)
    repo = _open_repo(home_path)
    if repo is None:
        return []
    try:
        held = _exclusion(repo)
        if held is None:
            return []
        try:
            pinned = _Pinned(runner, repo.home_fd, repo.git_fd)
            if not pinned.available:
                return []
            obs = _observer_state_read(repo)
            raw_samples = obs.get("samples")
            samples: dict[str, dict[str, object]] = dict(raw_samples) if isinstance(raw_samples, dict) else {}

            checkout_id, eligible, _why = _checkout_state(repo)
            if not eligible:
                _observer_state_write(repo, {"repository": repo.identity, "samples": {}, "unreadable_pages": []})
                return []

            tip = _branch_tip(pinned)
            head_commit = _rev_oid(pinned, "HEAD")
            if head_commit != tip:
                _observer_state_write(repo, {"repository": repo.identity, "samples": {}, "unreadable_pages": []})
                return []

            disk_paths, unreadable_list = _disk_tracked_candidates(repo)
            unreadable: set[str] = set(unreadable_list)
            candidate_set: set[str] = set(disk_paths)
            try:
                for p in _split_nul_paths(pinned.run("diff-files", "--name-only", "-z")):
                    if _string_reason(p) is None:
                        candidate_set.add(p)
            except GitFailed:
                pass
            for existing_key in list(samples.keys()):
                if _string_reason(existing_key) is None:
                    candidate_set.add(existing_key)

            queued_latest: dict[str, str] = {}
            for entry in _read_entries(repo, "queue"):
                queued_latest[entry.path] = entry.sha256

            outcomes: list[CaptureOutcome] = []
            for rel in sorted(candidate_set):
                try:
                    if _ignored(pinned, rel):
                        samples.pop(rel, None)
                        continue
                except GitFailed:
                    continue

                tip_entry = _tip_entry(pinned, tip, rel) if tip else None
                folder_name, _, file_name = rel.partition("/")
                page_path = home_path / folder_name / file_name
                data: bytes | None = None
                size = 0
                mtime_ns = 0
                missing = False

                folder_fd, _err = _open_tracked_folder(repo.home_fd, folder_name)
                if folder_fd is None:
                    missing = True
                else:
                    try:
                        try:
                            st = _lstat_at(folder_fd, file_name, rel)
                        except OSError:
                            unreadable.add(rel)
                            samples.pop(rel, None)
                            continue
                        if st is None:
                            missing = True
                        elif stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > MAX_PAGE_BYTES:
                            samples.pop(rel, None)
                            continue
                        else:
                            mtime_ns = st.st_mtime_ns
                            try:
                                if read_page is not None:
                                    data = read_page(page_path)
                                else:
                                    data = _read_at(folder_fd, file_name, st, MAX_PAGE_BYTES, rel)
                            except OSError:
                                unreadable.add(rel)
                                samples.pop(rel, None)
                                continue
                            if data is None:
                                missing = True
                            elif len(data) > MAX_PAGE_BYTES or b"\x00" in data:
                                samples.pop(rel, None)
                                continue
                            else:
                                size = len(data)
                    finally:
                        os.close(folder_fd)

                if missing:
                    if tip_entry is None:
                        samples.pop(rel, None)
                        continue
                    sha256 = "deletion"
                    content: bytes | None = None
                else:
                    assert data is not None
                    if tip_entry is not None and _blob_id(data, len(tip_entry[2])) == tip_entry[2]:
                        samples.pop(rel, None)
                        continue
                    sha256 = hashlib.sha256(data).hexdigest()
                    content = data

                if queued_latest.get(rel) == sha256:
                    samples.pop(rel, None)
                    continue

                prev = samples.get(rel)
                if (
                    isinstance(prev, dict)
                    and prev.get("checkout") == checkout_id
                    and prev.get("size") == size
                    and prev.get("mtime_ns") == mtime_ns
                    and prev.get("sha256") == sha256
                    and isinstance(prev.get("seen_at"), int)
                ):
                    if now - int(prev["seen_at"]) >= SETTLE_MS:
                        now_checkout, now_eligible, _now_why = _checkout_state(repo)
                        if not now_eligible or now_checkout != checkout_id:
                            samples.clear()
                            break
                        base = _save_base_pinned(repo, rel, pinned)
                        action_id = f"obs-{secrets.token_hex(12)}"
                        header = {
                            "action_id": action_id, "path": rel, "sha256": sha256, "saved_at_ms": now,
                            "writer": {"kind": "unknown", "claim": None}, "source": "observed",
                            "base": _base_record(base),
                        }
                        try:
                            kind, found = _admit(repo, rel, sha256, header, content or b"", None)
                        except OSError:
                            continue
                        if kind == "refused":
                            continue
                        if kind == "receipt":
                            res = _result(repo, pinned, _key(found))
                            if isinstance(res, CaptureOutcome):
                                outcomes.append(res)
                            samples.pop(rel, None)
                            continue
                        seq = found[0]
                        outcome = _attempt(repo, _Key(action_id, seq, rel, sha256), pinned)
                        outcomes.append(outcome)
                        samples.pop(rel, None)
                        if outcome.state == "recorded":
                            tip = outcome.commit or _branch_tip(pinned)
                else:
                    samples[rel] = {
                        "checkout": checkout_id,
                        "size": size,
                        "mtime_ns": mtime_ns,
                        "sha256": sha256,
                        "seen_at": now,
                    }

            _observer_state_write(
                repo,
                {"repository": repo.identity, "samples": samples, "unreadable_pages": sorted(unreadable)},
            )
            return outcomes
        finally:
            os.close(held)
    finally:
        repo.close()


__all__ = [
    "HistoryRefused",
    "History",
    "Diff",
    "LedgerEntry",
    "SETTLE_MS",
    "history",
    "diff",
    "ledger",
    "finish_partial",
    "repository_state",
    "observe",
    "ALREADY_ENROLLED",
    "CaptureOutcome",
    "IGNORED_BY_GIT",
    "MAX_QUEUE_BYTES",
    "MAX_QUEUE_ENTRIES",
    "SaveBase",
    "Writer",
    "capture_pending",
    "capture_save",
    "save_base",
    "BRANCH_REF",
    "Classification",
    "DEFAULT_BRANCH",
    "DISCOVERY_SLACK",
    "EXCLUDE_BEGIN",
    "EXCLUDE_BLOCK",
    "EXCLUDE_END",
    "EXCLUSION_REASONS",
    "EnrollResult",
    "ForbiddenGitCommand",
    "GIT_DIR",
    "GitFailed",
    "GitRunner",
    "InspectionFailed",
    "Inventory",
    "MAX_INVENTORY_ENTRIES",
    "MAX_PAGE_BYTES",
    "RepositoryState",
    "SetUpResult",
    "TRACKED_FOLDERS",
    "classify",
    "enroll",
    "inventory",
    "set_up_new",
]
