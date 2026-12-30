"""Project-level Git repository initialization and takeover.

Every project's internal folder (`LENS_DATA_HOME/projects/<id>/`) gets an
ordinary `.git` repository on by default.

- New projects initialize `.git` (`main`) automatically when their workspace is
  created.
- Existing projects without `.git` are initialized once with a baseline commit
  of existing allowed files, leaving every working-tree file untouched.
- Existing `.git` repositories (hand-made or created by an earlier Nerve Center
  enrollment) are taken over in place: existing branches, commits, remotes,
  user exclude rules, and user staged index entries are preserved.

Scope (allowlist enforced in Lens staging, never `/*` in `.git/info/exclude`):
- Nerve Center pages: top-level `*.md` in `plans/`, `docs/`, `reports/`,
  `templates/`, `notes/` (excluding generated `plans/index.md`).
- Roles: `skills/lens-projects/SKILL.md`, `skills/role-<slug>/SKILL.md`,
  `roles.json`, `team-roles.json` (excluding `**/.versions/`).
- Onboarding: `onboarding.md` and `onboarding/**/*.md` (non-hidden `.md` files).

`.git/info/exclude` receives only a managed denylist block for secrets,
databases, locks, logs, caches, runtime folders, and large media/binaries,
so unrelated user files in a taken-over repository remain visible in
`git status`. Any legacy `# lens-nerve-center:begin ... # lens-nerve-center:end`
block is migrated in place to the denylist block while preserving all user
exclude lines.

Baseline commits run against a private temporary `GIT_INDEX_FILE` seeded from
`HEAD` and update only the committed paths in `.git/index`, deferring any path
that already has staged changes in the user's index and never committing
unrelated staged entries or git-ignored pages. A missing or failing `git`
executable never blocks project creation or opening.
"""
from __future__ import annotations

import atexit
from collections import Counter, deque
from contextlib import contextmanager
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Iterator, Literal, Mapping

try:
    import fcntl as _fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    _fcntl = None  # type: ignore[assignment]

try:
    import msvcrt as _msvcrt
except ImportError:  # pragma: no cover - POSIX
    _msvcrt = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

GIT_DIR = ".git"
DEFAULT_BRANCH = "main"
LENS_AUTHOR_NAME = "Lens"
LENS_AUTHOR_EMAIL = "lens@lens.invalid"

MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024  # 2 MiB

PAGE_FOLDERS = ("plans", "docs", "reports", "templates", "notes")
ROLE_ROOT_FILES = frozenset({"roles.json", "team-roles.json"})
ONBOARDING_ROOT_FILES = frozenset({"onboarding.md"})
TRACKED_ROOT_FILES = ROLE_ROOT_FILES | ONBOARDING_ROOT_FILES
_ROLE_SKILL_RE = re.compile(r"^skills/(?:lens-projects|role-[a-z0-9][a-z0-9-]{0,62})/SKILL\.md$")
_GENERATED_EXCLUDED_PATHS = frozenset({"plans/index.md"})
_OID_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")

LEGACY_EXCLUDE_BEGIN = "# lens-nerve-center:begin"
LEGACY_EXCLUDE_END = "# lens-nerve-center:end"
EXCLUDE_BEGIN = "# lens-project-git:begin"
EXCLUDE_END = "# lens-project-git:end"

_DENY_EXCLUDE_RULES: tuple[str, ...] = (
    # Secrets and sign-in material
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.jks",
    "*.keystore",
    "*.netrc",
    "*secret*",
    "*token*",
    "*credential*",
    "auth*.json",
    "oauth*.json",
    "id_rsa*",
    "id_ed25519*",
    # Databases, WAL files, and locks
    "*.db",
    "*.sqlite",
    "*.sqlite3",
    "*.db-wal",
    "*.db-shm",
    "*.sqlite-wal",
    "*.sqlite-shm",
    "*.sqlite3-wal",
    "*.sqlite3-shm",
    "*.lock",
    "*.pid",
    # Runtime, caches, logs, and generated files
    "/logs/",
    "/inbox/",
    "/artifacts/",
    "/scripts/",
    "/assets/",
    "/cache/",
    "/.cache/",
    "**/.versions/",
    "**/node_modules/",
    "**/__pycache__/",
    "/plans/index.md",
    "/plans/.index.json",
    "/.links.json",
    "/.redirects.json",
    "*.tmp",
    "*.bak",
    "*.swp",
    # Large media, films, archives, and binaries
    "*.mp4",
    "*.mov",
    "*.mkv",
    "*.webm",
    "*.avi",
    "*.m4v",
    "*.gif",
    "*.wav",
    "*.mp3",
    "*.flac",
    "*.zip",
    "*.tar",
    "*.gz",
    "*.zst",
    "*.7z",
    "*.iso",
    "*.qcow2",
    "*.pdf",
    "*.exe",
    "*.dll",
    "*.so",
    "*.dylib",
)

EXCLUDE_BLOCK = "\n".join((EXCLUDE_BEGIN, *_DENY_EXCLUDE_RULES, EXCLUDE_END)) + "\n"

_FORBIDDEN_EXTENSIONS = frozenset({
    ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".netrc",
    ".db", ".sqlite", ".sqlite3", ".lock", ".pid", ".tmp", ".bak", ".swp",
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".gif",
    ".wav", ".mp3", ".flac",
    ".zip", ".tar", ".gz", ".zst", ".7z", ".iso", ".qcow2", ".pdf",
    ".exe", ".dll", ".so", ".dylib",
})

_FORBIDDEN_NAME_TOKENS = ("secret", "token", "credential")
_GIT_OPERATION_MARKERS = (
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
)

_ADOPTED_CONFIG_KEY = "lens.projectGitInitialized"

DEFAULT_STALE_INDEX_LOCK_SECONDS = 300.0
_STALE_INDEX_LOCK_GUARD = threading.Lock()
_STALE_INDEX_LOCK_SECONDS = DEFAULT_STALE_INDEX_LOCK_SECONDS

_ACTIVE_INDEX_LOCKS_GUARD = threading.Lock()
_ACTIVE_INDEX_LOCKS: dict[Path, tuple[int, int]] = {}

_LAST_STATUS_GUARD = threading.Lock()
_LAST_STATUS: dict[str, "ProjectGitRuntimeIssue"] = {}

_GIT_SAFE_CONFIG_ARGS: tuple[str, ...] = (
    "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false",
    "-c", "tag.gpgsign=false",
    "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false",
    "-c", "core.splitIndex=false",
    "-c", "core.untrackedCache=false",
    "-c", "gc.auto=0",
    "-c", "core.quotepath=false",
)

_REPO_LOCKS_GUARD = threading.Lock()
_REPO_LOCKS: dict[str, threading.Lock] = {}
_INITIALIZED_REPOS_GUARD = threading.Lock()
_INITIALIZED_REPOS: set[str] = set()
_INITIALIZED_REPOS_MAX = 512

DEFAULT_COMMIT_DEBOUNCE_SECONDS = 2.0
_COMMIT_DEBOUNCE_LOCK = threading.Lock()
_COMMIT_DEBOUNCE_SECONDS = DEFAULT_COMMIT_DEBOUNCE_SECONDS
_MAX_QUEUED_BATCHES_PER_PROJECT = 64
_MAX_QUEUED_BYTES_PER_PROJECT = 16 * 1024 * 1024
_MAX_PROJECT_QUEUES = 256
_AUTHOR_UNSAFE_RE = re.compile(r"[\x00-\x1f\x7f<>]+")
_EMAIL_SLUG_RE = re.compile(r"[^a-z0-9._-]+")

RepoInitStatus = Literal[
    "initialized",
    "taken_over",
    "already_ready",
    "disabled",
    "deferred_git_operation",
    "partial_failure",
    "git_unavailable",
    "failed",
]

ProjectGitStatusCode = Literal[
    "ok",
    "disabled",
    "git_unavailable",
    "index_locked",
    "git_operation",
    "detached_head",
    "unmerged_index",
    "bare_repo",
    "missing_repo",
    "error",
]


@dataclass(frozen=True)
class ProjectGitRuntimeIssue:
    code: ProjectGitStatusCode
    reason: str
    action: str
    at: float


@dataclass(frozen=True)
class ProjectGitStatus:
    enabled: bool
    working: bool
    code: ProjectGitStatusCode
    has_commits: bool = False
    reason: str | None = None
    action: str | None = None
    recovered_lock: str | None = None


@dataclass(frozen=True)
class ProjectGitInitResult:
    status: RepoInitStatus
    project_dir: str
    commit: str | None = None
    committed_paths: tuple[str, ...] = ()
    deferred_paths: tuple[str, ...] = ()
    reason: str | None = None
    recovered_lock: str | None = None


def _repo_lock(project_dir: Path) -> threading.Lock:
    key = os.path.abspath(project_dir)
    with _REPO_LOCKS_GUARD:
        lock = _REPO_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _REPO_LOCKS[key] = lock
        return lock


def reset_initialized_cache() -> None:
    """Clear the in-process memoized set of initialized project directories."""
    with _INITIALIZED_REPOS_GUARD:
        _INITIALIZED_REPOS.clear()
    with _LAST_STATUS_GUARD:
        _LAST_STATUS.clear()


def set_stale_index_lock_seconds(seconds: float) -> float:
    """Configure the minimum age (seconds) before an orphaned index.lock may be moved aside."""
    val = max(0.0, float(seconds))
    with _STALE_INDEX_LOCK_GUARD:
        global _STALE_INDEX_LOCK_SECONDS
        prev = _STALE_INDEX_LOCK_SECONDS
        _STALE_INDEX_LOCK_SECONDS = val
    return prev


def get_stale_index_lock_seconds() -> float:
    with _STALE_INDEX_LOCK_GUARD:
        return _STALE_INDEX_LOCK_SECONDS


def _record_runtime_issue(
    project_dir: Path,
    code: ProjectGitStatusCode,
    reason: str,
    action: str,
) -> None:
    key = os.path.abspath(project_dir)
    with _LAST_STATUS_GUARD:
        if len(_LAST_STATUS) >= _INITIALIZED_REPOS_MAX and key not in _LAST_STATUS:
            _LAST_STATUS.clear()
        _LAST_STATUS[key] = ProjectGitRuntimeIssue(
            code=code,
            reason=reason,
            action=action,
            at=time.time(),
        )


def _clear_runtime_issue(project_dir: Path) -> None:
    key = os.path.abspath(project_dir)
    with _LAST_STATUS_GUARD:
        _LAST_STATUS.pop(key, None)


def _get_runtime_issue(project_dir: Path) -> ProjectGitRuntimeIssue | None:
    key = os.path.abspath(project_dir)
    with _LAST_STATUS_GUARD:
        return _LAST_STATUS.get(key)


def _register_active_index_lock(lock_path: Path, lock_id: tuple[int, int]) -> None:
    with _ACTIVE_INDEX_LOCKS_GUARD:
        _ACTIVE_INDEX_LOCKS[lock_path] = lock_id


def _unregister_active_index_lock(lock_path: Path, lock_id: tuple[int, int]) -> None:
    with _ACTIVE_INDEX_LOCKS_GUARD:
        if _ACTIVE_INDEX_LOCKS.get(lock_path) == lock_id:
            _ACTIVE_INDEX_LOCKS.pop(lock_path, None)


def _is_active_lock_held_by_self(lock_path: Path, lock_id: tuple[int, int]) -> bool:
    with _ACTIVE_INDEX_LOCKS_GUARD:
        return _ACTIVE_INDEX_LOCKS.get(lock_path) == lock_id


def _release_active_index_locks() -> None:
    """Best-effort cleanup of any index.lock still owned by this process at exit."""
    with _ACTIVE_INDEX_LOCKS_GUARD:
        locks = list(_ACTIVE_INDEX_LOCKS.items())
        _ACTIVE_INDEX_LOCKS.clear()
    for lock_path, lock_id in locks:
        if _same_file_identity(lock_path, lock_id):
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def is_project_history_enabled(project_dir: Path | str) -> bool:
    """Return False only when the project explicitly disables history in metadata.

    Defaults to True for projects without the flag and for standalone directories
    outside the `LENS_DATA_HOME/projects/<id>` layout.
    """
    home = Path(os.path.abspath(project_dir))
    if home.parent.name != "projects":
        return True
    try:
        from lens.domains.projects._helpers import _read_project, _validate_project_id

        project_id = _validate_project_id(home.name)
        project = _read_project(project_id)
    except Exception:
        return True
    if project is None:
        return True
    metadata = project.metadata if isinstance(project.metadata, Mapping) else {}
    value = metadata.get("historyEnabled")
    if value is False:
        return False
    return True


def is_forbidden_project_path(rel_posix: str) -> bool:
    """Return True if any segment or filename matches hard secret/DB/cache/media rules."""
    cleaned = rel_posix.replace("\\", "/").strip("/")
    if not cleaned:
        return True
    if cleaned in _GENERATED_EXCLUDED_PATHS:
        return True
    parts = cleaned.split("/")
    for part in parts:
        if not part or part in (".", "..") or part.startswith("."):
            return True
        if part in ("node_modules", "__pycache__", ".versions"):
            return True
    filename = parts[-1]
    lower = filename.lower()
    if lower == ".env" or lower.startswith(".env."):
        return True
    if lower.startswith(("auth", "oauth")) and lower.endswith(".json"):
        return True
    if lower.startswith(("id_rsa", "id_ed25519")):
        return True
    if lower.endswith(("-wal", "-shm")):
        return True
    if any(tok in lower for tok in _FORBIDDEN_NAME_TOKENS):
        return True
    dot_idx = lower.rfind(".")
    if dot_idx > 0 and lower[dot_idx:] in _FORBIDDEN_EXTENSIONS:
        return True
    return False


def is_tracked_project_path(rel_posix: str) -> bool:
    """Return True iff `rel_posix` is inside Lens's positive project tracking set.

    Default deny is enforced here in Python rather than via `/*` in
    `.git/info/exclude`, so unrelated user files in a taken-over repository
    remain visible in `git status`.
    """
    cleaned = rel_posix.replace("\\", "/").strip("/")
    if not cleaned or is_forbidden_project_path(cleaned):
        return False
    parts = cleaned.split("/")
    # Root role JSON files and root onboarding Markdown
    if len(parts) == 1:
        return cleaned in TRACKED_ROOT_FILES
    top = parts[0]
    # Top-level Markdown pages in Nerve Center folders
    if top in PAGE_FOLDERS:
        return len(parts) == 2 and parts[1].lower().endswith(".md")
    # Project and role SKILL.md files (excluding .versions)
    if top == "skills":
        return bool(_ROLE_SKILL_RE.fullmatch(cleaned))
    # Onboarding Markdown files (flat or nested under onboarding/)
    if top == "onboarding":
        return len(parts) >= 2 and parts[-1].lower().endswith(".md")
    return False


def _find_git(path_env: str | None = None) -> str | None:
    search = os.environ.get("PATH", "") if path_env is None else path_env
    found = shutil.which("git", path=search)
    return found if found and os.path.isabs(found) else None


def _git_env(
    *,
    index_file: Path | None = None,
    author_name: str | None = None,
    author_email: str | None = None,
    path_env: str | None = None,
) -> dict[str, str]:
    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", "") if path_env is None else path_env,
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "LC_ALL": "C",
    }
    for key in ("HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "TMP", "TEMP", "TMPDIR"):
        val = os.environ.get(key)
        if val:
            env[key] = val
    if index_file is not None:
        env["GIT_INDEX_FILE"] = str(index_file)
    if author_name is not None:
        env["GIT_AUTHOR_NAME"] = author_name
        env["GIT_COMMITTER_NAME"] = LENS_AUTHOR_NAME
    if author_email is not None:
        env["GIT_AUTHOR_EMAIL"] = author_email
        env["GIT_COMMITTER_EMAIL"] = LENS_AUTHOR_EMAIL
    return env


def _run_git(
    git_bin: str,
    project_dir: Path,
    args: list[str],
    *,
    git_dir: Path | None = None,
    index_file: Path | None = None,
    stdin_bytes: bytes | None = None,
    author_name: str | None = None,
    author_email: str | None = None,
    path_env: str | None = None,
    timeout: float = 30.0,
) -> subprocess.CompletedProcess[bytes]:
    argv = [git_bin, "--no-pager", "--no-optional-locks"]
    if git_dir is not None:
        argv.extend([f"--git-dir={git_dir}", f"--work-tree={project_dir}"])
    argv.extend(_GIT_SAFE_CONFIG_ARGS)
    argv.extend(args)
    return subprocess.run(
        argv,
        cwd=str(project_dir),
        env=_git_env(
            index_file=index_file,
            author_name=author_name,
            author_email=author_email,
            path_env=path_env,
        ),
        input=stdin_bytes,
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def _resolve_git_dir(git_bin: str, project_dir: Path, path_env: str | None = None) -> Path | None:
    dot_git = project_dir / GIT_DIR
    if not os.path.lexists(dot_git):
        return None
    if dot_git.is_symlink():
        return None
    if dot_git.is_dir():
        return dot_git
    if dot_git.is_file():
        res = _run_git(git_bin, project_dir, ["rev-parse", "--git-dir"], path_env=path_env)
        if res.returncode != 0:
            return None
        raw = res.stdout.decode("utf-8", errors="replace").strip()
        if not raw:
            return None
        resolved = Path(raw)
        if not resolved.is_absolute():
            resolved = (project_dir / resolved).resolve(strict=False)
        if resolved.is_symlink() or not resolved.is_dir():
            return None
        return resolved
    return None


def _replace_marker_block(text: str, begin: str, end: str, replacement: str) -> tuple[str, bool]:
    pattern = re.compile(
        r"^" + re.escape(begin) + r"\r?\n.*?^" + re.escape(end) + r"\r?\n?",
        re.DOTALL | re.MULTILINE,
    )
    if not pattern.search(text):
        return text, False
    updated = pattern.sub(lambda _: replacement, text, count=1)
    return updated, True


def _update_managed_excludes(git_dir: Path) -> None:
    """Update only Lens's managed denylist block in `.git/info/exclude`.

    Preserves all user lines verbatim. Migrates any legacy
    `# lens-nerve-center:begin ... # lens-nerve-center:end` block (which used
    `/*`) to the denylist-only `# lens-project-git:begin ... end` block.
    """
    info_dir = git_dir / "info"
    if info_dir.is_symlink():
        return
    info_dir.mkdir(parents=True, exist_ok=True)
    exclude_path = info_dir / "exclude"
    if exclude_path.is_symlink():
        return
    existing = ""
    if exclude_path.is_file():
        existing = exclude_path.read_text(encoding="utf-8", errors="replace")

    updated, replaced_current = _replace_marker_block(existing, EXCLUDE_BEGIN, EXCLUDE_END, EXCLUDE_BLOCK)
    if replaced_current:
        # Also remove any stray legacy block if both somehow existed.
        updated, _ = _replace_marker_block(updated, LEGACY_EXCLUDE_BEGIN, LEGACY_EXCLUDE_END, "")
    else:
        updated, replaced_legacy = _replace_marker_block(
            existing, LEGACY_EXCLUDE_BEGIN, LEGACY_EXCLUDE_END, EXCLUDE_BLOCK
        )
        if not replaced_legacy:
            if existing and not existing.endswith("\n"):
                updated = existing + "\n" + EXCLUDE_BLOCK
            else:
                updated = existing + EXCLUDE_BLOCK

    if updated != existing:
        exclude_path.write_text(updated, encoding="utf-8")


def _has_active_git_operation(git_dir: Path) -> bool:
    if os.path.lexists(git_dir / "index.lock"):
        return True
    return any((git_dir / marker).exists() for marker in _GIT_OPERATION_MARKERS)


def _path_is_within(candidate: str, root: str) -> bool:
    if not candidate or not root:
        return False
    return candidate == root or candidate.startswith(root + os.sep)


def _is_file_open_by_any_process(lock_path: Path, lock_id: tuple[int, int]) -> bool | None:
    """Return True if any process holds `lock_id` open, False if confirmed none, None if unknown."""
    if _is_active_lock_held_by_self(lock_path, lock_id):
        return True

    proc_dir = Path("/proc")
    if proc_dir.is_dir():
        my_uid = os.getuid() if hasattr(os, "getuid") else None
        if my_uid is None:
            return None
        try:
            os.listdir(proc_dir / "self" / "fd")
        except OSError:
            return None
        try:
            pids = [entry.name for entry in os.scandir(proc_dir) if entry.name.isdigit()]
        except OSError:
            return None
        for pid in pids:
            pdir = proc_dir / pid
            try:
                pstat = os.stat(pdir)
            except (FileNotFoundError, ProcessLookupError, NotADirectoryError):
                continue
            except OSError:
                # Cannot determine whether this PID is a potential holder; fail closed.
                return None
            potential_holder = pstat.st_uid == my_uid
            fd_dir = pdir / "fd"
            try:
                fds = os.listdir(fd_dir)
            except (FileNotFoundError, ProcessLookupError, NotADirectoryError):
                continue
            except OSError:
                if potential_holder:
                    return None
                continue
            for fd_name in fds:
                try:
                    st = os.stat(fd_dir / fd_name)
                except (FileNotFoundError, ProcessLookupError, NotADirectoryError):
                    continue
                except OSError:
                    if potential_holder:
                        return None
                    continue
                if (st.st_dev, st.st_ino) == lock_id:
                    return True
        return False

    lsof_bin = shutil.which("lsof")
    if lsof_bin:
        try:
            res = subprocess.run(
                [lsof_bin, "-t", "--", str(lock_path)],
                capture_output=True,
                text=True,
                timeout=3.0,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if res.returncode == 0 and res.stdout.strip():
            return True
        if res.returncode == 1 and not res.stdout.strip():
            return False
        return None

    return None


def _cmdline_references_repo(args: list[str], cwd: str | None, project_real: str, git_real: str) -> bool:
    if cwd and (_path_is_within(cwd, project_real) or _path_is_within(cwd, git_real)):
        return True
    i = 1
    while i < len(args):
        arg = args[i]
        candidate: str | None = None
        if arg in ("-C", "--git-dir", "--work-tree") and i + 1 < len(args):
            candidate = args[i + 1]
            i += 1
        elif arg.startswith("--git-dir="):
            candidate = arg[len("--git-dir="):]
        elif arg.startswith("--work-tree="):
            candidate = arg[len("--work-tree="):]
        elif arg.startswith("-C") and len(arg) > 2:
            candidate = arg[2:]
        elif os.path.isabs(arg):
            candidate = arg
        if candidate:
            base = cwd if (cwd and not os.path.isabs(candidate)) else None
            raw = os.path.join(base, candidate) if base else candidate
            resolved = os.path.realpath(raw)
            if _path_is_within(resolved, project_real) or _path_is_within(resolved, git_real):
                return True
        i += 1
    return False


def _has_active_git_process_for_repo(project_dir: Path, git_dir: Path) -> bool | None:
    """Return True if a `git` process appears active on this repo, False if confirmed none, None if unknown."""
    project_real = os.path.realpath(project_dir)
    git_real = os.path.realpath(git_dir)
    proc_dir = Path("/proc")
    if proc_dir.is_dir():
        my_pid = os.getpid()
        my_uid = os.getuid() if hasattr(os, "getuid") else None
        try:
            entries = [entry.name for entry in os.scandir(proc_dir) if entry.name.isdigit()]
        except OSError:
            return None
        for pid_str in entries:
            if int(pid_str) == my_pid:
                continue
            pdir = proc_dir / pid_str
            try:
                raw_cmd = (pdir / "cmdline").read_bytes()
            except (FileNotFoundError, ProcessLookupError, NotADirectoryError):
                continue
            except PermissionError:
                continue
            except OSError:
                continue
            if not raw_cmd:
                continue
            args = [part.decode("utf-8", errors="replace") for part in raw_cmd.split(b"\x00") if part]
            if not args:
                continue
            exe_name = os.path.basename(args[0]).lower()
            if not (exe_name == "git" or exe_name == "git.exe" or exe_name.startswith("git-")):
                continue
            cwd: str | None = None
            try:
                cwd = os.path.realpath(os.readlink(pdir / "cwd"))
            except PermissionError:
                if my_uid is not None:
                    try:
                        if os.stat(pdir).st_uid == my_uid:
                            return None
                    except OSError:
                        pass
            except OSError:
                cwd = None
            if _cmdline_references_repo(args, cwd, project_real, git_real):
                return True
        return False

    return None


@dataclass(frozen=True)
class _IndexLockInspection:
    present: bool
    stale: bool
    lock_id: tuple[int, int] | None = None
    age_seconds: float = 0.0
    size_bytes: int = 0
    reason: str = ""


def _inspect_index_lock(
    project_dir: Path,
    git_dir: Path,
    *,
    stale_seconds: float | None = None,
) -> _IndexLockInspection:
    lock_path = git_dir / "index.lock"
    try:
        st = os.lstat(lock_path)
    except FileNotFoundError:
        return _IndexLockInspection(present=False, stale=False)
    except OSError as exc:
        return _IndexLockInspection(present=True, stale=False, reason=f"could not inspect index.lock: {exc}")

    if not stat.S_ISREG(st.st_mode):
        return _IndexLockInspection(present=True, stale=False, reason="index.lock is not a regular file")

    lock_id = (st.st_dev, st.st_ino)
    age = max(0.0, time.time() - st.st_mtime)
    threshold = get_stale_index_lock_seconds() if stale_seconds is None else max(0.0, float(stale_seconds))
    if age < threshold:
        return _IndexLockInspection(
            present=True,
            stale=False,
            lock_id=lock_id,
            age_seconds=age,
            size_bytes=st.st_size,
            reason=f"index.lock is recent ({age:.0f}s old)",
        )

    is_open = _is_file_open_by_any_process(lock_path, lock_id)
    if is_open is not False:
        return _IndexLockInspection(
            present=True,
            stale=False,
            lock_id=lock_id,
            age_seconds=age,
            size_bytes=st.st_size,
            reason="index.lock is open by a process" if is_open is True else "cannot verify whether index.lock is open",
        )

    git_running = _has_active_git_process_for_repo(project_dir, git_dir)
    if git_running is not False:
        return _IndexLockInspection(
            present=True,
            stale=False,
            lock_id=lock_id,
            age_seconds=age,
            size_bytes=st.st_size,
            reason="a git process is running in this project" if git_running is True else "cannot verify running git processes",
        )

    return _IndexLockInspection(
        present=True,
        stale=True,
        lock_id=lock_id,
        age_seconds=age,
        size_bytes=st.st_size,
        reason=f"stale index.lock ({age:.0f}s old, {st.st_size} bytes, no live owner)",
    )


@contextmanager
def _index_lock_recovery_mutex(git_dir: Path) -> Iterator[bool]:
    """Serialize competing stale-lock recoverers with an OS-held advisory lock.

    Because the lock is owned by the open file description (`flock` on POSIX,
    `msvcrt.locking` on Windows), the kernel releases it automatically if the
    recovering process crashes or is killed (`SIGKILL`). The inode stays in
    place so competing processes always contend on the same file.
    """
    mutex_path = git_dir / ".lens-index-recovery.lock"
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(mutex_path, flags, 0o600)
    except OSError:
        yield False
        return
    locked_posix = False
    locked_win = False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            yield False
            return
        if _fcntl is not None:
            try:
                _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
                locked_posix = True
            except BlockingIOError:
                yield False
                return
            except OSError:
                yield False
                return
        elif _msvcrt is not None:
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                _msvcrt.locking(fd, _msvcrt.LK_NBLCK, 1)
                locked_win = True
            except OSError:
                yield False
                return
        else:
            yield False
            return
        yield True
    finally:
        if locked_posix and _fcntl is not None:
            try:
                _fcntl.flock(fd, _fcntl.LOCK_UN)
            except OSError:
                pass
        if locked_win and _msvcrt is not None:
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                _msvcrt.locking(fd, _msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
        try:
            os.close(fd)
        except OSError:
            pass


def _move_aside_stale_lock(git_dir: Path, lock_id: tuple[int, int]) -> str | None:
    """Atomically move aside a confirmed stale `index.lock` without overwriting any file.

    Callers must hold `_index_lock_recovery_mutex(git_dir)` so competing recoverers
    cannot both validate the stale lock and have the second unlink a new writer's lock.
    """
    lock_path = git_dir / "index.lock"
    if not _same_file_identity(lock_path, lock_id):
        return None
    stamp = int(time.time())
    pid = os.getpid()
    for seq in range(100):
        suffix = f"index.lock.stale-{stamp}-{pid}" if seq == 0 else f"index.lock.stale-{stamp}-{pid}-{seq}"
        dest = git_dir / suffix
        if os.path.lexists(dest):
            continue
        try:
            os.link(lock_path, dest)
        except FileExistsError:
            continue
        except OSError:
            if not _same_file_identity(lock_path, lock_id):
                return None
            try:
                os.replace(lock_path, dest)
                return suffix
            except OSError:
                return None
        if not _same_file_identity(lock_path, lock_id):
            try:
                dest.unlink(missing_ok=True)
            except OSError:
                pass
            return None
        try:
            lock_path.unlink()
            return suffix
        except OSError:
            try:
                dest.unlink(missing_ok=True)
            except OSError:
                pass
            return None
    return None


def _maybe_recover_stale_index_lock(
    project_dir: Path,
    git_dir: Path,
    *,
    stale_seconds: float | None = None,
) -> tuple[bool, str | None, _IndexLockInspection]:
    """If `index.lock` is confirmed orphaned, move it aside and return `(cleared, backup_name, info)`."""
    pre_info = _inspect_index_lock(project_dir, git_dir, stale_seconds=stale_seconds)
    if not pre_info.present or not pre_info.stale or pre_info.lock_id is None:
        return False, None, pre_info
    with _index_lock_recovery_mutex(git_dir) as acquired:
        if not acquired:
            return False, None, _IndexLockInspection(
                present=True,
                stale=False,
                lock_id=pre_info.lock_id,
                age_seconds=pre_info.age_seconds,
                size_bytes=pre_info.size_bytes,
                reason="another recoverer is checking index.lock",
            )
        # Re-inspect inside the recovery mutex so a fresh lock created by a new
        # writer after the first recoverer finished is never touched.
        info = _inspect_index_lock(project_dir, git_dir, stale_seconds=stale_seconds)
        if not info.present or not info.stale or info.lock_id is None:
            return False, None, info
        backup_name = _move_aside_stale_lock(git_dir, info.lock_id)
        if backup_name is None:
            return False, None, _inspect_index_lock(project_dir, git_dir, stale_seconds=stale_seconds)
    logger.warning(
        "[project_git] moved stale index.lock in %s aside to %s (age=%.0fs, size=%d bytes)",
        project_dir,
        backup_name,
        info.age_seconds,
        info.size_bytes,
    )
    return True, backup_name, info


def _parse_frontmatter_and_body(text: str) -> tuple[dict[str, object], str]:
    if not text.startswith("---\n") and not text.startswith("---\r\n"):
        return {}, text
    lines = text.splitlines()
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        return {}, text
    header: dict[str, object] = {}
    for line in lines[1:end_idx]:
        if ":" not in line or line.startswith((" ", "\t")):
            continue
        key, raw_val = line.split(":", 1)
        k = key.strip().lower()
        v = raw_val.strip().strip('"').strip("'")
        if k and v:
            header[k] = v
    body = "\n".join(lines[end_idx + 1:])
    return header, body


def _resolve_recovered_author(project_dir: Path, rel_posix: str, data: bytes) -> str | None:
    """Resolve the best known author for a recovered file using existing Lens metadata."""
    parts = rel_posix.split("/")
    if len(parts) == 2 and parts[0] in PAGE_FOLDERS and parts[1].lower().endswith(".md"):
        if project_dir.parent.name == "projects":
            try:
                from lens.domains.comments.file_ownership import page_last_writers

                writers = page_last_writers(project_dir.name, [rel_posix])
                writer = writers.get(rel_posix)
                if isinstance(writer, str) and writer.strip():
                    return writer.strip()
            except Exception:
                pass
        try:
            from lens.domains.projects.page_history import page_authors

            text = data.decode("utf-8", errors="replace")
            header, body = _parse_frontmatter_and_body(text)
            authors = page_authors(header, body)
            if authors:
                return authors[-1]
        except Exception:
            pass
        return None

    if len(parts) == 3 and parts[0] == "skills" and parts[2] == "SKILL.md":
        try:
            from lens.domains.projects.role_skills import _read_log

            log = _read_log(project_dir / "skills" / parts[1])
            if log:
                by = getattr(log[-1], "by", None)
                if isinstance(by, str) and by.strip():
                    return by.strip()
        except Exception:
            pass
        return None

    if rel_posix in ROLE_ROOT_FILES:
        try:
            payload = json.loads(data.decode("utf-8"))
            changes = payload.get("changes") if isinstance(payload, dict) else None
            if isinstance(changes, list) and changes:
                last = changes[-1]
                if isinstance(last, dict):
                    for key in ("author", "by", "updatedBy", "actor"):
                        val = last.get(key)
                        if isinstance(val, str) and val.strip():
                            return val.strip()
        except Exception:
            pass
        return None

    return None


def _recover_missed_saves(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    branch_ref: str,
    *,
    path_env: str | None = None,
    exclude_paths: frozenset[str] = frozenset(),
) -> tuple[str | None, tuple[str, ...]]:
    """Commit unstaged dirty/untracked allowed files after clearing a stale `index.lock`."""
    if _has_active_git_operation(git_dir):
        return None, ()
    if _has_unmerged_index_entries(git_bin, project_dir, git_dir, path_env=path_env):
        return None, ()
    head_oid = _read_ref_oid(git_bin, project_dir, git_dir, branch_ref, path_env=path_env)
    user_staged = _read_user_staged_paths(git_bin, project_dir, git_dir, head_oid, path_env=path_env)
    if user_staged is None:
        return None, ()

    candidates = _collect_candidate_paths(project_dir)
    eligible = _filter_git_ignored(git_bin, project_dir, git_dir, candidates, path_env=path_env)
    head_blobs = _read_head_blob_oids(git_bin, project_dir, git_dir, head_oid, eligible, path_env=path_env)
    blocked = set(exclude_paths) | set(_pending_paths_for_project(project_dir)) | set(user_staged)

    grouped: dict[str, tuple[CommitAuthor, dict[str, bytes | None]]] = {}
    for rel in eligible:
        if rel in blocked:
            continue
        data = _safe_read_regular_text(project_dir, rel)
        if data is None:
            continue
        hashed = _run_git(
            git_bin,
            project_dir,
            ["hash-object", "--stdin"],
            git_dir=git_dir,
            stdin_bytes=data,
            path_env=path_env,
        )
        if hashed.returncode != 0:
            continue
        blob_oid = hashed.stdout.decode("utf-8", errors="replace").strip()
        if head_blobs.get(rel) == blob_oid:
            continue
        author = resolve_commit_author(_resolve_recovered_author(project_dir, rel, data))
        entry = grouped.get(author.key)
        if entry is None:
            grouped[author.key] = (author, {rel: data})
        else:
            entry[1][rel] = data

    last_commit: str | None = None
    committed: list[str] = []
    for author_key in sorted(grouped):
        author, files = grouped[author_key]
        cur_head = _read_ref_oid(git_bin, project_dir, git_dir, branch_ref, path_env=path_env)
        msg = (
            "Initial project snapshot"
            if cur_head is None
            else "Recover missed project saves"
        )
        outcome = _commit_paths_with_private_index(
            git_bin,
            project_dir,
            git_dir,
            branch_ref,
            cur_head,
            files,
            message=msg,
            author_name=author.name,
            author_email=author.email,
            path_env=path_env,
            allow_stale_lock_recovery=False,
        )
        if outcome.status == "committed":
            last_commit = outcome.commit
            committed.extend(outcome.committed_paths)
        elif outcome.status == "partial_failure":
            last_commit = outcome.commit
            committed.extend(outcome.committed_paths)
            break
        elif outcome.status in ("deferred", "failed"):
            break
    return last_commit, tuple(sorted(committed))


def _safe_read_regular_text(project_dir: Path, rel_posix: str) -> bytes | None:
    """Read `rel_posix` under `project_dir` without following any symlink."""
    parts = rel_posix.split("/")
    cur = project_dir
    for part in parts[:-1]:
        cur = cur / part
        if cur.is_symlink() or not cur.is_dir():
            return None
        if os.path.lexists(cur / GIT_DIR):
            return None
    target = cur / parts[-1]
    if target.is_symlink():
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(target, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        if st.st_size > MAX_TEXT_FILE_BYTES:
            return None
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_TEXT_FILE_BYTES:
                return None
            chunks.append(chunk)
        data = b"".join(chunks)
    finally:
        os.close(fd)
    if b"\x00" in data:
        return None
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return data


def _collect_candidate_paths(project_dir: Path) -> list[str]:
    """Scan only the allowed folders/files under `project_dir` without following symlinks."""
    found: list[str] = []

    # 1. Root role JSON files and root onboarding Markdown
    for name in sorted(TRACKED_ROOT_FILES):
        p = project_dir / name
        if not p.is_symlink() and p.is_file() and is_tracked_project_path(name):
            found.append(name)

    # 2. Top-level Markdown pages in Nerve Center folders
    for folder in PAGE_FOLDERS:
        fdir = project_dir / folder
        if fdir.is_symlink() or not fdir.is_dir() or os.path.lexists(fdir / GIT_DIR):
            continue
        try:
            entries = sorted(os.scandir(fdir), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                continue
            rel = f"{folder}/{entry.name}"
            if is_tracked_project_path(rel):
                found.append(rel)

    # 3. Project and role SKILL.md files under skills/
    skills_dir = project_dir / "skills"
    if not skills_dir.is_symlink() and skills_dir.is_dir() and not os.path.lexists(skills_dir / GIT_DIR):
        try:
            subdirs = sorted(os.scandir(skills_dir), key=lambda e: e.name)
        except OSError:
            subdirs = []
        for sub in subdirs:
            if sub.is_symlink() or not sub.is_dir(follow_symlinks=False):
                continue
            if os.path.lexists(Path(sub.path) / GIT_DIR):
                continue
            rel = f"skills/{sub.name}/SKILL.md"
            skill_file = Path(sub.path) / "SKILL.md"
            if not skill_file.is_symlink() and skill_file.is_file() and is_tracked_project_path(rel):
                found.append(rel)

    # 4. Onboarding Markdown files (flat or nested under onboarding/)
    onboard_dir = project_dir / "onboarding"
    if not onboard_dir.is_symlink() and onboard_dir.is_dir() and not os.path.lexists(onboard_dir / GIT_DIR):
        for root_str, dirnames, filenames in os.walk(onboard_dir, followlinks=False):
            root_path = Path(root_str)
            # Prune hidden dirs, symlinks, and nested git repos
            dirnames[:] = sorted(
                d for d in dirnames
                if not d.startswith(".")
                and not (root_path / d).is_symlink()
                and not os.path.lexists(root_path / d / GIT_DIR)
            )
            for fname in sorted(filenames):
                if fname.startswith("."):
                    continue
                fpath = root_path / fname
                if fpath.is_symlink():
                    continue
                rel = fpath.relative_to(project_dir).as_posix()
                if is_tracked_project_path(rel):
                    found.append(rel)

    return sorted(set(found))


def _filter_git_ignored(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    paths: list[str],
    path_env: str | None = None,
) -> list[str]:
    """Exclude any path matched by git ignore rules (`.gitignore` or `.git/info/exclude`)."""
    if not paths:
        return []
    stdin_payload = b"".join(p.encode("utf-8") + b"\x00" for p in paths)
    res = _run_git(
        git_bin,
        project_dir,
        ["check-ignore", "--no-index", "--stdin", "-z"],
        git_dir=git_dir,
        stdin_bytes=stdin_payload,
        path_env=path_env,
    )
    # Exit 0: some paths ignored; exit 1: none ignored; >1: git error (fail closed -> skip all)
    if res.returncode == 1:
        return paths
    if res.returncode != 0:
        return []
    ignored = {
        raw.decode("utf-8", errors="replace")
        for raw in res.stdout.split(b"\x00")
        if raw
    }
    return [p for p in paths if p not in ignored]


def _is_bare_repo(git_bin: str, project_dir: Path, git_dir: Path, path_env: str | None = None) -> bool:
    res = _run_git(
        git_bin,
        project_dir,
        ["rev-parse", "--is-bare-repository"],
        git_dir=git_dir,
        path_env=path_env,
    )
    return res.returncode == 0 and res.stdout.decode("utf-8", errors="replace").strip().lower() == "true"


def _read_head_branch_ref(git_bin: str, project_dir: Path, git_dir: Path, path_env: str | None = None) -> str | None:
    """Return the symbolic branch ref of HEAD (e.g. `refs/heads/main`), or None if detached/invalid."""
    res = _run_git(
        git_bin,
        project_dir,
        ["symbolic-ref", "--quiet", "HEAD"],
        git_dir=git_dir,
        path_env=path_env,
    )
    if res.returncode != 0:
        return None
    ref = res.stdout.decode("utf-8", errors="replace").strip()
    return ref if ref.startswith("refs/heads/") else None


def _has_unmerged_index_entries(git_bin: str, project_dir: Path, git_dir: Path, path_env: str | None = None) -> bool:
    res = _run_git(
        git_bin,
        project_dir,
        ["ls-files", "--unmerged", "-z"],
        git_dir=git_dir,
        path_env=path_env,
    )
    return res.returncode != 0 or bool(res.stdout)


def _read_ref_oid(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    ref: str,
    path_env: str | None = None,
) -> str | None:
    res = _run_git(
        git_bin,
        project_dir,
        ["rev-parse", "--verify", "--quiet", ref],
        git_dir=git_dir,
        path_env=path_env,
    )
    if res.returncode != 0:
        return None
    oid = res.stdout.decode("utf-8", errors="replace").strip()
    return oid if _OID_RE.fullmatch(oid) else None


def _read_user_staged_paths(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    head_oid: str | None,
    path_env: str | None = None,
) -> set[str] | None:
    """Return paths currently staged in the user's real `.git/index`, or None on git error (fail closed)."""
    if head_oid is not None:
        res = _run_git(
            git_bin,
            project_dir,
            ["diff", "--cached", "--no-renames", "--name-only", "-z"],
            git_dir=git_dir,
            path_env=path_env,
        )
    else:
        res = _run_git(
            git_bin,
            project_dir,
            ["ls-files", "--cached", "-z"],
            git_dir=git_dir,
            path_env=path_env,
        )
    if res.returncode != 0:
        return None
    return {
        raw.decode("utf-8", errors="replace")
        for raw in res.stdout.split(b"\x00")
        if raw
    }


def _read_head_blob_oids(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    head_oid: str | None,
    paths: list[str],
    path_env: str | None = None,
) -> dict[str, str]:
    """Map tracked `paths` present in `HEAD` to their blob OIDs."""
    if head_oid is None or not paths:
        return {}
    res = _run_git(
        git_bin,
        project_dir,
        ["ls-tree", "-r", "-z", head_oid, "--", *paths],
        git_dir=git_dir,
        path_env=path_env,
    )
    if res.returncode != 0:
        return {}
    blobs: dict[str, str] = {}
    for entry in res.stdout.split(b"\x00"):
        if not entry or b"\t" not in entry:
            continue
        meta, path_bytes = entry.split(b"\t", 1)
        meta_parts = meta.decode("utf-8", errors="replace").split()
        if len(meta_parts) >= 3 and meta_parts[1] == "blob":
            blobs[path_bytes.decode("utf-8", errors="replace")] = meta_parts[2]
    return blobs


def _is_repo_adopted(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    path_env: str | None = None,
) -> bool:
    """Return True if one-time Lens initialization/adoption was already persisted in local git config."""
    res = _run_git(
        git_bin,
        project_dir,
        ["config", "--local", "--bool", "--get", _ADOPTED_CONFIG_KEY],
        git_dir=git_dir,
        path_env=path_env,
    )
    return res.returncode == 0 and res.stdout.decode("utf-8", errors="replace").strip().lower() == "true"


def _mark_repo_adopted(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    path_env: str | None = None,
) -> bool:
    """Persist one-time initialization/adoption completion in local git config."""
    res = _run_git(
        git_bin,
        project_dir,
        ["config", "--local", _ADOPTED_CONFIG_KEY, "true"],
        git_dir=git_dir,
        path_env=path_env,
    )
    return res.returncode == 0


def _same_file_identity(path: Path, expected_id: tuple[int, int]) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and (st.st_dev, st.st_ino) == expected_id


def _write_all_fd(fd: int, data: bytes) -> None:
    os.lseek(fd, 0, os.SEEK_SET)
    os.ftruncate(fd, 0)
    view = memoryview(data)
    written = 0
    while written < len(view):
        chunk = os.write(fd, view[written:])
        if chunk <= 0:
            raise OSError("short write to index.lock")
        written += chunk
    os.fsync(fd)


def _publish_locked_index(lock_path: Path, real_index_path: Path) -> None:
    """Atomically replace `.git/index` with our prepared `index.lock`."""
    os.replace(lock_path, real_index_path)


@dataclass(frozen=True)
class _PrivateCommitOutcome:
    status: Literal["committed", "noop", "deferred", "partial_failure", "failed"]
    commit: str | None = None
    committed_paths: tuple[str, ...] = ()
    newly_deferred: tuple[str, ...] = ()
    reason: str | None = None
    recovered_lock: str | None = None


_UNBORN_HEAD = ""


def _read_external_changed_paths(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    expected_head_oid: str | None,
    cur_head: str | None,
    queue_commits: frozenset[str],
    *,
    path_env: str | None = None,
) -> frozenset[str] | None:
    """Return paths touched by non-queue commits between `expected_head_oid` and `cur_head`.

    `expected_head_oid` uses `_UNBORN_HEAD` (`""`) for a confirmed unborn branch and
    `None` when the tip at save time was unavailable/unknown.
    Returns `None` when history diverged, was reset/replaced, or could not be verified,
    signaling that the whole batch must be deferred.
    """
    if expected_head_oid is None:
        return None
    if expected_head_oid == _UNBORN_HEAD:
        if cur_head is None:
            return frozenset()
        rev_range = cur_head
    else:
        if cur_head == expected_head_oid:
            return frozenset()
        if cur_head is None:
            return None
        anc = _run_git(
            git_bin,
            project_dir,
            ["merge-base", "--is-ancestor", expected_head_oid, cur_head],
            git_dir=git_dir,
            path_env=path_env,
        )
        if anc.returncode != 0:
            return None
        rev_range = f"{expected_head_oid}..{cur_head}"

    rl = _run_git(
        git_bin,
        project_dir,
        ["rev-list", "--first-parent", "--parents", "--max-count=257", rev_range],
        git_dir=git_dir,
        path_env=path_env,
    )
    if rl.returncode != 0:
        return None
    commit_rows: list[tuple[str, str | None]] = []
    for line in rl.stdout.decode("utf-8", errors="replace").splitlines():
        parts = line.strip().split()
        if not parts:
            continue
        oid = parts[0]
        first_parent = parts[1] if len(parts) >= 2 else None
        commit_rows.append((oid, first_parent))
    if len(commit_rows) > 256:
        return None
    external = [(oid, parent) for oid, parent in commit_rows if oid not in queue_commits]
    if not external:
        return frozenset()

    changed: set[str] = set()
    for ext_oid, first_parent in external:
        # Compare explicitly against the first parent (so merge commits report every path
        # changed relative to the checked-out branch) with --no-renames (reporting both sides).
        if first_parent is not None:
            dt_args = ["diff-tree", "--no-renames", "--no-commit-id", "--name-only", "-r", "-z", first_parent, ext_oid]
        else:
            dt_args = ["diff-tree", "--no-renames", "--no-commit-id", "--name-only", "-r", "-z", "--root", ext_oid]
        dt = _run_git(
            git_bin,
            project_dir,
            dt_args,
            git_dir=git_dir,
            path_env=path_env,
        )
        if dt.returncode != 0:
            return None
        for raw_path in dt.stdout.split(b"\x00"):
            if not raw_path:
                continue
            rel = raw_path.decode("utf-8", errors="surrogateescape")
            changed.add(rel)
    return frozenset(changed)


def _commit_paths_with_private_index(
    git_bin: str,
    project_dir: Path,
    git_dir: Path,
    branch_ref: str,
    head_oid: str | None,
    file_bytes: Mapping[str, bytes | None],
    *,
    message: str,
    author_name: str = LENS_AUTHOR_NAME,
    author_email: str = LENS_AUTHOR_EMAIL,
    path_env: str | None = None,
    exclude_paths_fn: Callable[[], frozenset[str]] | None = None,
    external_conflicts_fn: Callable[[str | None], frozenset[str] | None] | None = None,
    allow_stale_lock_recovery: bool = True,
) -> _PrivateCommitOutcome:
    """Stage and commit ONLY `file_bytes` safely without clobbering concurrent user staging.

    Each entry maps a tracked POSIX relative path to either UTF-8 `bytes` (add/update)
    or `None` (remove path from HEAD/index on rename or delete).

    Protocol:
    1. Hash candidate blobs and skip paths matching HEAD (or removals absent from HEAD).
    2. Acquire `.git/index.lock` exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`).
    3. Under `index.lock`: recheck active git operations, branch/HEAD, unmerged
       entries, and the real `.git/index` staged paths (deferring any path newly
       staged by the user).
    4. Build the commit on a private temp index, then prepare the updated real
       index (preserving every unrelated and deferred entry) and write + fsync
       it into our held `index.lock`.
    5. Compare-and-swap `branch_ref` via `git update-ref`.
    6. Atomically replace `.git/index` with our prepared `index.lock`. If step 5
       succeeded but step 6 fails, report `partial_failure` explicitly.
    """
    if not file_bytes:
        return _PrivateCommitOutcome(status="noop")

    # 1. Hash objects and skip files whose blob already matches HEAD, or removals absent from HEAD.
    head_blobs = _read_head_blob_oids(git_bin, project_dir, git_dir, head_oid, sorted(file_bytes), path_env=path_env)
    to_commit: dict[str, str | None] = {}
    for rel in sorted(file_bytes):
        content = file_bytes[rel]
        if content is None:
            if rel in head_blobs:
                to_commit[rel] = None
            continue
        hashed = _run_git(
            git_bin,
            project_dir,
            ["hash-object", "-w", "--stdin"],
            git_dir=git_dir,
            stdin_bytes=content,
            path_env=path_env,
        )
        if hashed.returncode != 0:
            return _PrivateCommitOutcome(status="failed", reason=f"hash-object failed for {rel}")
        oid = hashed.stdout.decode("utf-8", errors="replace").strip()
        if head_blobs.get(rel) == oid:
            continue
        to_commit[rel] = oid

    if not to_commit:
        return _PrivateCommitOutcome(status="noop")

    # 2. Exclusively lock `.git/index.lock` before final staged recheck & ref/index publication.
    lock_path = git_dir / "index.lock"
    real_index_path = git_dir / "index"
    open_flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    lock_fd: int | None = None
    recovered_lock: str | None = None
    for attempt in range(2):
        try:
            lock_fd = os.open(lock_path, open_flags, 0o600)
            break
        except FileExistsError:
            if allow_stale_lock_recovery and attempt == 0:
                cleared, backup_name, info = _maybe_recover_stale_index_lock(project_dir, git_dir)
                if cleared:
                    recovered_lock = backup_name
                    continue
                reason = info.reason or "index.lock held by another process"
            else:
                reason = "index.lock held by another process; baseline deferred"
            return _PrivateCommitOutcome(
                status="deferred",
                reason=reason,
            )
        except OSError as exc:
            return _PrivateCommitOutcome(status="failed", reason=f"could not lock .git/index.lock: {exc}")

    assert lock_fd is not None
    lock_id: tuple[int, int] | None = None
    published = False
    tmp_index: Path | None = None
    staged_real_index: Path | None = None
    try:
        lock_st = os.fstat(lock_fd)
        lock_id = (lock_st.st_dev, lock_st.st_ino)
        _register_active_index_lock(lock_path, lock_id)
        # 3a. Recheck active git ops, branch, HEAD, and unmerged entries under the lock.
        if any((git_dir / marker).exists() for marker in _GIT_OPERATION_MARKERS):
            return _PrivateCommitOutcome(
                status="deferred",
                reason="active git operation started before publication; baseline deferred",
            )
        cur_branch = _read_head_branch_ref(git_bin, project_dir, git_dir, path_env=path_env)
        if cur_branch != branch_ref:
            return _PrivateCommitOutcome(
                status="deferred",
                reason="HEAD changed before publication; baseline deferred",
            )
        cur_head = _read_ref_oid(git_bin, project_dir, git_dir, branch_ref, path_env=path_env)
        if cur_head != head_oid:
            return _PrivateCommitOutcome(
                status="failed",
                reason="branch moved concurrently before publication",
            )
        if _has_unmerged_index_entries(git_bin, project_dir, git_dir, path_env=path_env):
            return _PrivateCommitOutcome(
                status="deferred",
                reason="unmerged index entries present; baseline deferred",
            )

        # 3b. Final staged recheck on real `.git/index` while holding `index.lock`.
        staged_now = _read_user_staged_paths(git_bin, project_dir, git_dir, cur_head, path_env=path_env)
        if staged_now is None:
            return _PrivateCommitOutcome(
                status="failed",
                reason="could not recheck staged index entries under index.lock",
            )
        newly_deferred = sorted(rel for rel in to_commit if rel in staged_now)
        for rel in newly_deferred:
            to_commit.pop(rel, None)
        if external_conflicts_fn is not None:
            ext_conflicts = external_conflicts_fn(cur_head)
            if ext_conflicts is None:
                return _PrivateCommitOutcome(
                    status="deferred",
                    newly_deferred=tuple(newly_deferred),
                    reason="repository history changed since save",
                )
            if ext_conflicts:
                ext_deferred = sorted(rel for rel in to_commit if rel in ext_conflicts)
                for rel in ext_deferred:
                    to_commit.pop(rel, None)
                newly_deferred = sorted(set(newly_deferred) | set(ext_deferred))
        if exclude_paths_fn is not None:
            excluded_now = exclude_paths_fn()
            if excluded_now:
                for rel in list(to_commit):
                    if rel in excluded_now:
                        to_commit.pop(rel, None)
        if not to_commit:
            return _PrivateCommitOutcome(status="noop", newly_deferred=tuple(newly_deferred))

        # 4a. Build the new tree and commit on a private temp index seeded from HEAD.
        fd, tmp_index_str = tempfile.mkstemp(prefix="lens-index-", dir=str(git_dir))
        os.close(fd)
        os.unlink(tmp_index_str)
        tmp_index = Path(tmp_index_str)

        if head_oid is not None:
            rt = _run_git(
                git_bin,
                project_dir,
                ["read-tree", head_oid],
                git_dir=git_dir,
                index_file=tmp_index,
                path_env=path_env,
            )
            if rt.returncode != 0:
                return _PrivateCommitOutcome(
                    status="failed",
                    newly_deferred=tuple(newly_deferred),
                    reason="read-tree failed on private index",
                )

        oid_len = len(head_oid) if head_oid is not None else len(
            next((oid for oid in to_commit.values() if oid is not None), "0" * 40)
        )
        remove_zero_oid = "0" * oid_len
        index_info = b"".join(
            (
                f"100644 blob {oid}\t{rel}\0".encode("utf-8")
                if oid is not None
                else f"0 {remove_zero_oid}\t{rel}\0".encode("utf-8")
            )
            for rel, oid in to_commit.items()
        )
        upd = _run_git(
            git_bin,
            project_dir,
            ["update-index", "-z", "--index-info"],
            git_dir=git_dir,
            index_file=tmp_index,
            stdin_bytes=index_info,
            path_env=path_env,
        )
        if upd.returncode != 0:
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="update-index failed on private index",
            )

        wt = _run_git(
            git_bin,
            project_dir,
            ["write-tree"],
            git_dir=git_dir,
            index_file=tmp_index,
            path_env=path_env,
        )
        if wt.returncode != 0:
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="write-tree failed on private index",
            )
        tree_oid = wt.stdout.decode("utf-8", errors="replace").strip()

        commit_args = ["commit-tree", tree_oid]
        if head_oid is not None:
            commit_args.extend(["-p", head_oid])
        commit_args.extend(["-m", message])
        ct = _run_git(
            git_bin,
            project_dir,
            commit_args,
            git_dir=git_dir,
            author_name=author_name,
            author_email=author_email,
            path_env=path_env,
        )
        if ct.returncode != 0:
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="commit-tree failed",
            )
        new_commit = ct.stdout.decode("utf-8", errors="replace").strip()

        # 4b. Prepare the updated real `.git/index` in a temp file and write it into `index.lock`
        # BEFORE advancing the branch ref, preserving every unrelated and deferred index entry.
        if real_index_path.is_symlink():
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="real .git/index is a symlink",
            )
        sfd, staged_real_str = tempfile.mkstemp(prefix="lens-real-index-", dir=str(git_dir))
        os.close(sfd)
        staged_real_index = Path(staged_real_str)
        if real_index_path.is_file():
            shutil.copyfile(real_index_path, staged_real_index)
        else:
            staged_real_index.unlink(missing_ok=True)

        sync_prep = _run_git(
            git_bin,
            project_dir,
            ["update-index", "-z", "--index-info"],
            git_dir=git_dir,
            index_file=staged_real_index,
            stdin_bytes=index_info,
            path_env=path_env,
        )
        if sync_prep.returncode != 0 or not staged_real_index.is_file():
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="failed to prepare updated real index",
            )
        prepared_bytes = staged_real_index.read_bytes()
        _write_all_fd(lock_fd, prepared_bytes)
        os.close(lock_fd)
        lock_fd = None

        if not _same_file_identity(lock_path, lock_id):
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="index.lock was replaced before branch ref update",
            )

        # 5. Compare-and-swap the checked-out branch ref while holding `index.lock`.
        zero_oid = "0" * len(new_commit)
        expected_old = head_oid if head_oid is not None else zero_oid
        ur = _run_git(
            git_bin,
            project_dir,
            ["update-ref", branch_ref, new_commit, expected_old],
            git_dir=git_dir,
            path_env=path_env,
        )
        if ur.returncode != 0:
            return _PrivateCommitOutcome(
                status="failed",
                newly_deferred=tuple(newly_deferred),
                reason="update-ref CAS rejected (concurrent branch move)",
            )

        # 6. Atomically publish our prepared `index.lock` over `.git/index`.
        committed_sorted = tuple(sorted(to_commit))
        if not _same_file_identity(lock_path, lock_id):
            logger.warning(
                "[project_git] partial failure in %s: commit %s published but index.lock was replaced",
                project_dir,
                new_commit,
            )
            return _PrivateCommitOutcome(
                status="partial_failure",
                commit=new_commit,
                committed_paths=committed_sorted,
                newly_deferred=tuple(newly_deferred),
                reason="commit published to branch but index.lock was replaced before index publication",
            )
        try:
            _publish_locked_index(lock_path, real_index_path)
            published = True
        except OSError as exc:
            logger.warning(
                "[project_git] partial failure in %s: commit %s published but index sync failed: %s",
                project_dir,
                new_commit,
                exc,
            )
            return _PrivateCommitOutcome(
                status="partial_failure",
                commit=new_commit,
                committed_paths=committed_sorted,
                newly_deferred=tuple(newly_deferred),
                reason=f"commit published to branch but real index sync failed: {exc}",
            )

        return _PrivateCommitOutcome(
            status="committed",
            commit=new_commit,
            committed_paths=committed_sorted,
            newly_deferred=tuple(newly_deferred),
            recovered_lock=recovered_lock,
        )
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except OSError:
                pass
        if lock_id is not None:
            _unregister_active_index_lock(lock_path, lock_id)
            if not published and _same_file_identity(lock_path, lock_id):
                try:
                    lock_path.unlink(missing_ok=True)
                except OSError:
                    pass
        for leftover in (tmp_index, staged_real_index):
            if leftover is not None:
                try:
                    leftover.unlink(missing_ok=True)
                except OSError:
                    pass


def ensure_project_git_repo(
    project_dir: Path | str,
    *,
    path_env: str | None = None,
    force: bool = False,
    exclude_paths: frozenset[str] = frozenset(),
) -> ProjectGitInitResult:
    """Ensure `project_dir` has an initialized or taken-over `.git` repository.

    - Safe to call repeatedly; memoized in-process once verified ready unless
      `force=True`.
    - Never modifies working-tree files.
    - Never raises on git failure; returns a structured `ProjectGitInitResult`.
    """
    home = Path(os.path.abspath(project_dir))
    home_key = str(home)
    if not force and not is_project_history_enabled(home):
        return ProjectGitInitResult(
            status="disabled",
            project_dir=home_key,
            reason="History is turned off for this project.",
        )
    if not force:
        with _INITIALIZED_REPOS_GUARD:
            if home_key in _INITIALIZED_REPOS and os.path.lexists(home / GIT_DIR):
                fast_git_dir, _, fast_branch, fast_head = _capture_repo_branch(home)
                has_lock = bool(fast_git_dir) and os.path.lexists(Path(fast_git_dir) / "index.lock")
                if not has_lock and (fast_branch is None or (fast_head is not None and fast_head != _UNBORN_HEAD)):
                    return ProjectGitInitResult(status="already_ready", project_dir=home_key)

    git_bin = _find_git(path_env)
    if git_bin is None:
        _record_runtime_issue(
            home,
            "git_unavailable",
            "Git is not installed or could not be found.",
            "Install Git and restart Lens to record history.",
        )
        return ProjectGitInitResult(
            status="git_unavailable",
            project_dir=home_key,
            reason="git executable not found on PATH",
        )

    with _repo_lock(home):
        if not home.is_dir() or home.is_symlink():
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                reason="project directory does not exist or is a symlink",
            )

        preexisting = os.path.lexists(home / GIT_DIR)
        if not preexisting:
            init_res = _run_git(
                git_bin,
                home,
                ["init", "--initial-branch", DEFAULT_BRANCH],
                path_env=path_env,
            )
            if init_res.returncode != 0:
                return ProjectGitInitResult(
                    status="failed",
                    project_dir=home_key,
                    reason=init_res.stderr.decode("utf-8", errors="replace").strip() or "git init failed",
                )

        git_dir = _resolve_git_dir(git_bin, home, path_env=path_env)
        if git_dir is None:
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                reason="unable to resolve .git directory",
            )

        if _is_bare_repo(git_bin, home, git_dir, path_env=path_env):
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                reason="bare git repository cannot be used as project workspace",
            )

        try:
            _update_managed_excludes(git_dir)
        except OSError as exc:
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                reason=f"could not update .git/info/exclude: {exc}",
            )

        # Persist one-time initialization/adoption across restarts so reopening a
        # previously adopted project never re-commits dirty working-tree edits.
        # Unborn repos (no first commit yet) are never skipped so projects that
        # gained tracked files before their initial snapshot still get one.
        fast_head_check = _capture_repo_branch(home)[3] if preexisting else None
        is_unborn = preexisting and fast_head_check == _UNBORN_HEAD
        if preexisting and not force and not is_unborn and _is_repo_adopted(git_bin, home, git_dir, path_env=path_env):
            if os.path.lexists(git_dir / "index.lock"):
                cleared, backup_name, lock_info = _maybe_recover_stale_index_lock(home, git_dir)
                if cleared:
                    branch_ref = _read_head_branch_ref(git_bin, home, git_dir, path_env=path_env)
                    rec_commit: str | None = None
                    rec_paths: tuple[str, ...] = ()
                    if branch_ref is not None:
                        rec_commit, rec_paths = _recover_missed_saves(
                            git_bin,
                            home,
                            git_dir,
                            branch_ref,
                            path_env=path_env,
                            exclude_paths=frozenset(exclude_paths),
                        )
                    _clear_runtime_issue(home)
                    with _INITIALIZED_REPOS_GUARD:
                        if len(_INITIALIZED_REPOS) >= _INITIALIZED_REPOS_MAX:
                            _INITIALIZED_REPOS.clear()
                        _INITIALIZED_REPOS.add(home_key)
                    return ProjectGitInitResult(
                        status="already_ready",
                        project_dir=home_key,
                        commit=rec_commit,
                        committed_paths=rec_paths,
                        recovered_lock=backup_name,
                    )
                if lock_info.present:
                    _record_runtime_issue(
                        home,
                        "index_locked",
                        f"A Git lock file (.git/index.lock) is blocking saves ({lock_info.reason}).",
                        "Wait for Git to finish or close the running Git command.",
                    )
                    return ProjectGitInitResult(
                        status="deferred_git_operation",
                        project_dir=home_key,
                        reason=f"active git operation or index.lock present ({lock_info.reason}); baseline deferred",
                    )
            with _INITIALIZED_REPOS_GUARD:
                if len(_INITIALIZED_REPOS) >= _INITIALIZED_REPOS_MAX:
                    _INITIALIZED_REPOS.clear()
                _INITIALIZED_REPOS.add(home_key)
            return ProjectGitInitResult(status="already_ready", project_dir=home_key)

        recovered_lock: str | None = None
        if os.path.lexists(git_dir / "index.lock"):
            cleared, backup_name, lock_info = _maybe_recover_stale_index_lock(home, git_dir)
            if cleared:
                recovered_lock = backup_name
            elif lock_info.present:
                _record_runtime_issue(
                    home,
                    "index_locked",
                    f"A Git lock file (.git/index.lock) is blocking saves ({lock_info.reason}).",
                    "Wait for Git to finish or close the running Git command.",
                )
                return ProjectGitInitResult(
                    status="deferred_git_operation",
                    project_dir=home_key,
                    reason=f"active git operation or index.lock present ({lock_info.reason}); baseline deferred",
                )

        if any((git_dir / marker).exists() for marker in _GIT_OPERATION_MARKERS):
            _record_runtime_issue(
                home,
                "git_operation",
                "A Git operation (merge, rebase, or cherry-pick) is in progress.",
                "Finish or cancel that Git operation to resume saving history.",
            )
            return ProjectGitInitResult(
                status="deferred_git_operation",
                project_dir=home_key,
                reason="active git operation present; baseline deferred",
            )

        branch_ref = _read_head_branch_ref(git_bin, home, git_dir, path_env=path_env)
        if branch_ref is None:
            _record_runtime_issue(
                home,
                "detached_head",
                "HEAD is detached instead of on a branch.",
                "Switch back to a branch in Git to resume saving history.",
            )
            return ProjectGitInitResult(
                status="deferred_git_operation",
                project_dir=home_key,
                reason="detached HEAD; baseline deferred",
            )

        if _has_unmerged_index_entries(git_bin, home, git_dir, path_env=path_env):
            _record_runtime_issue(
                home,
                "unmerged_index",
                "The Git index has unresolved conflicts.",
                "Resolve the conflicts in Git to resume saving history.",
            )
            return ProjectGitInitResult(
                status="deferred_git_operation",
                project_dir=home_key,
                reason="unmerged index entries present; baseline deferred",
            )

        head_oid = _read_ref_oid(git_bin, home, git_dir, branch_ref, path_env=path_env)
        user_staged = _read_user_staged_paths(git_bin, home, git_dir, head_oid, path_env=path_env)
        if user_staged is None:
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                reason="could not inspect staged index entries",
            )

        candidates = _collect_candidate_paths(home)
        eligible = _filter_git_ignored(git_bin, home, git_dir, candidates, path_env=path_env)

        def _current_excluded() -> frozenset[str]:
            return frozenset(exclude_paths) | _pending_paths_for_project(home)

        excluded_initial = _current_excluded()
        deferred: list[str] = []
        file_bytes: dict[str, bytes] = {}
        for rel in eligible:
            if rel in excluded_initial:
                continue
            if rel in user_staged:
                deferred.append(rel)
                continue
            data = _safe_read_regular_text(home, rel)
            if data is not None:
                file_bytes[rel] = data

        commit_oid: str | None = None
        committed: tuple[str, ...] = ()
        if recovered_lock is not None:
            rec_commit, rec_paths = _recover_missed_saves(
                git_bin,
                home,
                git_dir,
                branch_ref,
                path_env=path_env,
                exclude_paths=frozenset(exclude_paths),
            )
            if rec_commit is not None:
                commit_oid = rec_commit
                committed = rec_paths
                file_bytes = {}

        if file_bytes:
            commit_msg = (
                "Initial project snapshot"
                if head_oid is None
                else "Adopt existing project files into Lens history"
            )
            outcome = _commit_paths_with_private_index(
                git_bin,
                home,
                git_dir,
                branch_ref,
                head_oid,
                file_bytes,
                message=commit_msg,
                path_env=path_env,
                exclude_paths_fn=_current_excluded,
            )
            deferred.extend(outcome.newly_deferred)
            deferred_tuple = tuple(sorted(set(deferred)))
            if outcome.status == "deferred":
                _record_runtime_issue(
                    home,
                    "index_locked" if outcome.reason and "index.lock" in outcome.reason else "git_operation",
                    outcome.reason or "Git is busy; baseline deferred.",
                    "Wait for Git to finish or close the running Git command.",
                )
                return ProjectGitInitResult(
                    status="deferred_git_operation",
                    project_dir=home_key,
                    deferred_paths=deferred_tuple,
                    reason=outcome.reason,
                )
            if outcome.status == "partial_failure":
                return ProjectGitInitResult(
                    status="partial_failure",
                    project_dir=home_key,
                    commit=outcome.commit,
                    committed_paths=outcome.committed_paths,
                    deferred_paths=deferred_tuple,
                    reason=outcome.reason,
                )
            if outcome.status == "failed":
                _record_runtime_issue(
                    home,
                    "error",
                    outcome.reason or "Could not create the initial Git commit.",
                    "Check the project's folder and Git setup, then try again.",
                )
                return ProjectGitInitResult(
                    status="failed",
                    project_dir=home_key,
                    deferred_paths=deferred_tuple,
                    reason=outcome.reason,
                )
            commit_oid = outcome.commit
            committed = outcome.committed_paths
            recovered_lock = recovered_lock or outcome.recovered_lock

        if not _mark_repo_adopted(git_bin, home, git_dir, path_env=path_env):
            return ProjectGitInitResult(
                status="failed",
                project_dir=home_key,
                commit=commit_oid,
                committed_paths=committed,
                deferred_paths=tuple(sorted(set(deferred))),
                reason="could not persist adoption marker in local git config",
                recovered_lock=recovered_lock,
            )

        _clear_runtime_issue(home)
        if commit_oid is not None or head_oid is not None:
            with _INITIALIZED_REPOS_GUARD:
                if len(_INITIALIZED_REPOS) >= _INITIALIZED_REPOS_MAX:
                    _INITIALIZED_REPOS.clear()
                _INITIALIZED_REPOS.add(home_key)

        status: RepoInitStatus = "taken_over" if preexisting else "initialized"
        return ProjectGitInitResult(
            status=status,
            project_dir=home_key,
            commit=commit_oid,
            committed_paths=committed,
            deferred_paths=tuple(sorted(set(deferred))),
            recovered_lock=recovered_lock,
        )


@dataclass(frozen=True)
class CommitAuthor:
    name: str
    email: str
    key: str


def resolve_commit_author(author: str | None) -> CommitAuthor:
    """Resolve a human or agent save author into safe Git author identity."""
    raw = str(author or "").strip().removeprefix("@").strip()
    cleaned = _AUTHOR_UNSAFE_RE.sub(" ", raw)
    cleaned = " ".join(cleaned.split())[:64].strip()
    if not cleaned:
        return CommitAuthor(name=LENS_AUTHOR_NAME, email=LENS_AUTHOR_EMAIL, key="lens")
    slug = _EMAIL_SLUG_RE.sub("-", cleaned.lower()).strip(".-") or "user"
    return CommitAuthor(name=cleaned, email=f"{slug[:48]}@lens.invalid", key=cleaned.casefold())


def set_project_git_debounce_seconds(seconds: float) -> float:
    """Configure the post-save quiet window (seconds) before committing."""
    val = max(0.0, float(seconds))
    with _COMMIT_DEBOUNCE_LOCK:
        global _COMMIT_DEBOUNCE_SECONDS
        prev = _COMMIT_DEBOUNCE_SECONDS
        _COMMIT_DEBOUNCE_SECONDS = val
    return prev


def get_project_git_debounce_seconds() -> float:
    with _COMMIT_DEBOUNCE_LOCK:
        return _COMMIT_DEBOUNCE_SECONDS


def _is_legacy_enrolled_repo(git_dir: Path) -> bool:
    return (git_dir / "lens" / "format").is_file()


def _format_commit_message(changes: Mapping[str, bytes | None], hints: list[str]) -> str:
    clean_hints: list[str] = []
    seen: set[str] = set()
    for hint in hints:
        line = " ".join(str(hint or "").split())[:120].strip()
        if line and line not in seen:
            seen.add(line)
            clean_hints.append(line)
    if len(clean_hints) == 1:
        return clean_hints[0]
    paths = sorted(changes)
    if len(paths) == 1:
        rel = paths[0]
        return f"Remove {rel}" if changes[rel] is None else f"Update {rel}"
    if clean_hints:
        head = f"Update {len(paths)} project files"
        body = "\n".join(f"- {h}" for h in clean_hints[:20])
        return f"{head}\n\n{body}"
    return f"Update {len(paths)} project files"


def _batch_bytes(changes: Mapping[str, bytes | None]) -> int:
    return sum(len(v) for v in changes.values() if v is not None)


def _resolve_fast_common_dir(git_dir: Path) -> Path | None:
    """Resolve the git common directory (handles linked worktrees via `commondir`)."""
    commondir_file = git_dir / "commondir"
    try:
        st_common = os.lstat(commondir_file)
    except FileNotFoundError:
        return git_dir
    except OSError:
        return None
    if stat.S_ISLNK(st_common.st_mode) or not stat.S_ISREG(st_common.st_mode):
        return None
    try:
        lines = commondir_file.read_bytes()[:4096].decode("utf-8", errors="strict").splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    raw = next((line.strip() for line in lines if line.strip()), "")
    if not raw:
        return None
    cand = Path(raw) if os.path.isabs(raw) else (git_dir / raw)
    resolved = Path(os.path.realpath(cand))
    try:
        if not resolved.is_dir():
            return None
    except OSError:
        return None
    return resolved


def _read_fast_ref_oid(git_dir: Path, branch_ref: str) -> str | None:
    """Read a branch ref's current commit OID from loose or packed refs without spawning git.

    Returns:
      - Commit OID string when the branch ref exists.
      - `_UNBORN_HEAD` (`""`) when files ref storage is confirmed and the branch is unborn.
      - `None` when the tip cannot be reliably determined (e.g. reftable or unreadable refs).
    """
    common_dir = _resolve_fast_common_dir(git_dir)
    if common_dir is None:
        return None
    if os.path.lexists(common_dir / "reftable") or not (common_dir / "refs").is_dir():
        return None

    search_dirs = (git_dir,) if common_dir == git_dir else (git_dir, common_dir)
    for base_dir in search_dirs:
        loose = base_dir / branch_ref
        try:
            st_loose = os.lstat(loose)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError:
            return None
        if stat.S_ISLNK(st_loose.st_mode) or not stat.S_ISREG(st_loose.st_mode):
            return None
        try:
            val = loose.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeDecodeError):
            return None
        if _OID_RE.fullmatch(val):
            return val
        return None

    packed = common_dir / "packed-refs"
    try:
        st_packed = os.lstat(packed)
    except FileNotFoundError:
        return _UNBORN_HEAD
    except OSError:
        return None
    if stat.S_ISLNK(st_packed.st_mode) or not stat.S_ISREG(st_packed.st_mode):
        return None
    try:
        packed_text = packed.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    for line in packed_text.splitlines():
        if not line or line.startswith("#") or line.startswith("^"):
            continue
        parts = line.split(" ", 1)
        if len(parts) == 2 and parts[1].strip() == branch_ref:
            oid = parts[0].strip()
            return oid if _OID_RE.fullmatch(oid) else None
    return _UNBORN_HEAD


def _capture_repo_branch(
    home: Path,
) -> tuple[str | None, tuple[int, int] | None, str | None, str | None]:
    """Capture resolved git dir, inode identity, branch ref, and tip OID without spawning git."""
    dot_git = home / GIT_DIR
    try:
        st_dot = os.lstat(dot_git)
    except OSError:
        return None, None, None, None
    if stat.S_ISLNK(st_dot.st_mode):
        return None, None, None, None
    if stat.S_ISDIR(st_dot.st_mode):
        git_dir = Path(os.path.realpath(dot_git))
    elif stat.S_ISREG(st_dot.st_mode):
        try:
            raw = dot_git.read_bytes()[:4096].decode("utf-8", errors="strict").splitlines()
        except (OSError, UnicodeDecodeError):
            return None, None, None, None
        first = raw[0].strip() if raw else ""
        if not first.startswith("gitdir:"):
            return None, None, None, None
        target = first[len("gitdir:"):].strip()
        if not target:
            return None, None, None, None
        cand = Path(target) if os.path.isabs(target) else (home / target)
        git_dir = Path(os.path.realpath(cand))
    else:
        return None, None, None, None
    try:
        st_dir = os.stat(git_dir)
    except OSError:
        return None, None, None, None
    if not stat.S_ISDIR(st_dir.st_mode):
        return None, None, None, None
    identity = (st_dir.st_dev, st_dir.st_ino)
    head_path = git_dir / "HEAD"
    try:
        head_line = head_path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return str(git_dir), identity, None, None
    if head_line.startswith("ref: "):
        ref = head_line[5:].strip()
        if ref.startswith("refs/heads/"):
            return str(git_dir), identity, ref, _read_fast_ref_oid(git_dir, ref)
    return str(git_dir), identity, None, None


@dataclass
class _PendingBatch:
    author: CommitAuthor
    changes: dict[str, bytes | None] = field(default_factory=dict)
    summary_hints: list[str] = field(default_factory=list)
    path_env: str | None = None
    expected_git_dir: str | None = None
    expected_git_dir_id: tuple[int, int] | None = None
    expected_branch_ref: str | None = None
    expected_head_oid: str | None = None


class _ProjectCommitQueue:
    """One sequential, event-driven commit queue per project (no polling, no disk diary).

    - Rapid saves by the SAME author on the SAME repository and branch coalesce
      into one pending batch and reset the short debounce timer.
    - A save by a DIFFERENT author (or after a branch/repository change)
      immediately seals the earlier batch (preserving its exact captured bytes
      and captured branch/repository) and opens a new batch.
    - One worker executes git commands strictly one after the other.
    """

    def __init__(self, project_dir: Path) -> None:
        self.project_dir = project_dir
        self._lock = threading.Lock()
        self._ready: deque[_PendingBatch] = deque()
        self._open: _PendingBatch | None = None
        self._active_batch: _PendingBatch | None = None
        self._reserved: Counter[str] = Counter()
        self._queue_commit_order: deque[str] = deque()
        self._queue_commits: set[str] = set()
        self._timer: threading.Timer | None = None
        self._timer_gen = 0
        self._worker_running = False
        self._flush_waiters = 0
        self._idle = threading.Event()
        self._idle.set()

    def record_commit(self, commit_oid: str) -> None:
        with self._lock:
            if commit_oid in self._queue_commits:
                return
            self._queue_commits.add(commit_oid)
            self._queue_commit_order.append(commit_oid)
            while len(self._queue_commit_order) > 256:
                old = self._queue_commit_order.popleft()
                self._queue_commits.discard(old)

    def snapshot_queue_commits(self) -> frozenset[str]:
        with self._lock:
            return frozenset(self._queue_commits)

    def reserve_paths(self, paths: Iterable[str]) -> tuple[str, ...]:
        tracked = tuple(
            rel
            for raw in paths
            for rel in (str(raw or "").replace("\\", "/").strip("/"),)
            if is_tracked_project_path(rel)
        )
        if not tracked:
            return ()
        with self._lock:
            for rel in tracked:
                self._reserved[rel] += 1
        return tracked

    def release_paths(self, paths: Iterable[str]) -> None:
        with self._lock:
            for rel in paths:
                if self._reserved[rel] <= 1:
                    self._reserved.pop(rel, None)
                else:
                    self._reserved[rel] -= 1

    def pending_paths(self) -> frozenset[str]:
        with self._lock:
            paths: set[str] = {k for k, cnt in self._reserved.items() if cnt > 0}
            if self._active_batch is not None:
                paths.update(self._active_batch.changes.keys())
            for batch in self._ready:
                paths.update(batch.changes.keys())
            if self._open is not None:
                paths.update(self._open.changes.keys())
            return frozenset(paths)

    def _queued_bytes_locked(self) -> int:
        total = sum(_batch_bytes(b.changes) for b in self._ready)
        if self._open is not None:
            total += _batch_bytes(self._open.changes)
        return total

    def _cancel_timer_locked(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        self._timer_gen += 1

    def _arm_timer_locked(self, delay: float) -> None:
        self._cancel_timer_locked()
        gen = self._timer_gen
        timer = threading.Timer(delay, self._on_timer, args=(gen,))
        timer.daemon = True
        self._timer = timer
        timer.start()

    def _start_worker_locked(self) -> None:
        if self._worker_running:
            return
        self._worker_running = True
        self._idle.clear()
        worker = threading.Thread(
            target=self._drain_loop,
            name=f"lens-project-git-{self.project_dir.name[:16]}",
            daemon=True,
        )
        worker.start()

    def _seal_open_locked(self) -> bool:
        if self._open is None:
            return False
        batch = self._open
        self._open = None
        self._cancel_timer_locked()
        if not batch.changes:
            return False
        while (
            len(self._ready) >= _MAX_QUEUED_BATCHES_PER_PROJECT
            or (self._ready and self._queued_bytes_locked() + _batch_bytes(batch.changes) > _MAX_QUEUED_BYTES_PER_PROJECT)
        ):
            dropped = self._ready.popleft()
            logger.warning(
                "[project_git] commit queue saturated in %s; dropping oldest queued batch for %s",
                self.project_dir,
                dropped.author.name,
            )
        self._ready.append(batch)
        return True

    def _on_timer(self, gen: int) -> None:
        with self._lock:
            if gen != self._timer_gen:
                return
            self._timer = None
            if self._seal_open_locked():
                self._start_worker_locked()
            elif not self._ready and not self._worker_running:
                self._idle.set()

    def enqueue(
        self,
        changes: Mapping[str, bytes | None],
        author: CommitAuthor,
        *,
        summary: str | None = None,
        debounce_seconds: float,
        path_env: str | None = None,
        expected_git_dir: str | None = None,
        expected_git_dir_id: tuple[int, int] | None = None,
        expected_branch_ref: str | None = None,
        expected_head_oid: str | None = None,
    ) -> None:
        with self._lock:
            self._idle.clear()
            kick_worker = False
            can_coalesce = (
                self._open is not None
                and self._open.author.key == author.key
                and self._open.expected_git_dir == expected_git_dir
                and self._open.expected_git_dir_id == expected_git_dir_id
                and self._open.expected_branch_ref == expected_branch_ref
                and self._open.expected_head_oid == expected_head_oid
            )
            if can_coalesce and self._open is not None:
                self._open.changes.update(changes)
                if summary:
                    self._open.summary_hints.append(summary)
                if path_env is not None:
                    self._open.path_env = path_env
            else:
                if self._open is not None:
                    if self._seal_open_locked():
                        kick_worker = True
                self._open = _PendingBatch(
                    author=author,
                    changes=dict(changes),
                    summary_hints=[summary] if summary else [],
                    path_env=path_env,
                    expected_git_dir=expected_git_dir,
                    expected_git_dir_id=expected_git_dir_id,
                    expected_branch_ref=expected_branch_ref,
                    expected_head_oid=expected_head_oid,
                )
            if debounce_seconds <= 0:
                if self._seal_open_locked():
                    kick_worker = True
            else:
                self._arm_timer_locked(debounce_seconds)
            if kick_worker:
                self._start_worker_locked()

    def flush(self, *, timeout: float = 10.0) -> bool:
        with self._lock:
            self._flush_waiters += 1
            if self._seal_open_locked() or self._ready:
                self._start_worker_locked()
            if self._open is None and not self._ready and not self._worker_running:
                self._idle.set()
                self._flush_waiters -= 1
                return True
        try:
            return self._idle.wait(timeout=max(0.0, timeout))
        finally:
            with self._lock:
                self._flush_waiters = max(0, self._flush_waiters - 1)

    def is_idle(self) -> bool:
        with self._lock:
            return (
                self._open is None
                and not self._ready
                and self._active_batch is None
                and not self._worker_running
                and not self._reserved
            )

    def _drain_loop(self) -> None:
        while True:
            with self._lock:
                if not self._ready and self._flush_waiters > 0 and self._open is not None:
                    self._seal_open_locked()
                if not self._ready:
                    self._active_batch = None
                    self._worker_running = False
                    if self._open is None:
                        self._idle.set()
                    return
                batch = self._ready.popleft()
                self._active_batch = batch
            try:
                outcome = _commit_queued_batch(
                    self.project_dir,
                    batch,
                    queue_commits=self.snapshot_queue_commits(),
                )
                if outcome.commit is not None:
                    self.record_commit(outcome.commit)
            except Exception:
                logger.exception("[project_git] unexpected error committing batch in %s", self.project_dir)
            finally:
                with self._lock:
                    self._active_batch = None


_PROJECT_QUEUES_LOCK = threading.Lock()
_PROJECT_QUEUES: dict[str, _ProjectCommitQueue] = {}


def _get_or_create_queue(project_dir: Path) -> _ProjectCommitQueue:
    key = os.path.abspath(project_dir)
    with _PROJECT_QUEUES_LOCK:
        queue = _PROJECT_QUEUES.get(key)
        if queue is not None:
            return queue
        if len(_PROJECT_QUEUES) >= _MAX_PROJECT_QUEUES:
            idle_keys = [k for k, q in _PROJECT_QUEUES.items() if q.is_idle()]
            for k in idle_keys[: max(1, len(_PROJECT_QUEUES) - _MAX_PROJECT_QUEUES + 1)]:
                _PROJECT_QUEUES.pop(k, None)
        queue = _ProjectCommitQueue(Path(key))
        _PROJECT_QUEUES[key] = queue
        return queue


def _pending_paths_for_project(project_dir: Path) -> frozenset[str]:
    key = os.path.abspath(project_dir)
    with _PROJECT_QUEUES_LOCK:
        queue = _PROJECT_QUEUES.get(key)
    if queue is None:
        return frozenset()
    return queue.pending_paths()


@contextmanager
def reserve_project_git_paths(project_dir: Path | str, paths: Iterable[str]) -> Iterator[None]:
    """Reserve tracked paths during disk publication so concurrent adoption never steals them."""
    queue: _ProjectCommitQueue | None = None
    reserved: tuple[str, ...] = ()
    try:
        home = Path(os.path.abspath(project_dir))
        if not home.is_symlink() and home.is_dir():
            queue = _get_or_create_queue(home)
            reserved = queue.reserve_paths(paths)
    except Exception:
        queue = None
        reserved = ()
    try:
        yield
    finally:
        if queue is not None and reserved:
            try:
                queue.release_paths(reserved)
            except Exception:
                pass


def _commit_queued_batch(
    project_dir: Path,
    batch: _PendingBatch,
    *,
    queue_commits: frozenset[str] = frozenset(),
) -> _PrivateCommitOutcome:
    """Commit one sealed per-author batch using captured bytes (never reads live working tree)."""
    home = Path(os.path.abspath(project_dir))
    if not home.is_dir() or home.is_symlink():
        return _PrivateCommitOutcome(status="noop")
    if not os.path.lexists(home / GIT_DIR):
        return _PrivateCommitOutcome(status="noop", reason="project git repository not initialized")
    if (home / GIT_DIR / "lens" / "format").is_file():
        return _PrivateCommitOutcome(status="noop", reason="legacy enrolled repository handles page commits")
    if (
        batch.expected_git_dir is None
        or batch.expected_git_dir_id is None
        or batch.expected_branch_ref is None
        or batch.expected_head_oid is None
    ):
        return _PrivateCommitOutcome(status="deferred", reason="detached HEAD, missing repo, or unavailable tip at save time")

    # Reject branch or repository switches before touching adoption or git state.
    fast_git_dir, fast_git_dir_id, fast_branch_ref, fast_head_oid = _capture_repo_branch(home)
    if fast_git_dir != batch.expected_git_dir or fast_git_dir_id != batch.expected_git_dir_id:
        logger.warning(
            "[project_git] commit deferred in %s for %s: repository changed since save",
            home,
            batch.author.name,
        )
        return _PrivateCommitOutcome(status="deferred", reason="repository changed since save")
    if fast_branch_ref != batch.expected_branch_ref:
        logger.warning(
            "[project_git] commit deferred in %s for %s: branch switched from %s to %s since save",
            home,
            batch.author.name,
            batch.expected_branch_ref,
            fast_branch_ref,
        )
        return _PrivateCommitOutcome(
            status="deferred",
            reason=f"branch changed from {batch.expected_branch_ref} to {fast_branch_ref} since save",
        )
    if fast_head_oid is None:
        return _PrivateCommitOutcome(status="deferred", reason="branch tip unavailable before commit")
    if batch.expected_head_oid != _UNBORN_HEAD and fast_head_oid == _UNBORN_HEAD:
        return _PrivateCommitOutcome(status="deferred", reason="repository reset or replaced since save")

    # Verify ancestry before adoption if HEAD moved since save (catches repo replacement even when
    # filesystem inode/ctime is reused, as well as hard resets/rebases).
    if batch.expected_head_oid != _UNBORN_HEAD and fast_head_oid != batch.expected_head_oid:
        pre_git_bin = _find_git(batch.path_env)
        if pre_git_bin is None:
            return _PrivateCommitOutcome(status="failed", reason="git executable not found")
        anc_pre = _run_git(
            pre_git_bin,
            home,
            ["merge-base", "--is-ancestor", batch.expected_head_oid, fast_head_oid],
            git_dir=Path(fast_git_dir),
            path_env=batch.path_env,
        )
        if anc_pre.returncode != 0:
            logger.warning(
                "[project_git] commit deferred in %s for %s: repository history diverged or was replaced since save",
                home,
                batch.author.name,
            )
            return _PrivateCommitOutcome(status="deferred", reason="repository history changed since save")

    if not is_project_history_enabled(home):
        return _PrivateCommitOutcome(status="noop", reason="History is turned off for this project.")

    # Complete one-time safe takeover if an existing `.git` repo was not adopted yet,
    # excluding every pending/active/in-flight path so adoption never steals queued saves.
    init_res = ensure_project_git_repo(
        home,
        path_env=batch.path_env,
        exclude_paths=frozenset(batch.changes) | _pending_paths_for_project(home),
    )
    if init_res.status in ("git_unavailable", "failed", "deferred_git_operation"):
        return _PrivateCommitOutcome(status="deferred", reason=init_res.reason)
    if init_res.status == "disabled":
        return _PrivateCommitOutcome(status="noop", reason=init_res.reason)

    with _repo_lock(home):
        git_bin = _find_git(batch.path_env)
        if git_bin is None:
            _record_runtime_issue(
                home,
                "git_unavailable",
                "Git is not installed or could not be found.",
                "Install Git and restart Lens to record history.",
            )
            return _PrivateCommitOutcome(status="failed", reason="git executable not found")
        git_dir = _resolve_git_dir(git_bin, home, path_env=batch.path_env)
        if git_dir is None:
            _record_runtime_issue(
                home,
                "missing_repo",
                "This project does not have a history repository yet.",
                "Turn history off and back on, or restart Lens.",
            )
            return _PrivateCommitOutcome(status="failed", reason="project git directory missing")
        try:
            resolved_git_dir = os.path.realpath(git_dir)
            st_dir = os.stat(resolved_git_dir)
            cur_git_dir_id = (st_dir.st_dev, st_dir.st_ino)
        except OSError:
            return _PrivateCommitOutcome(status="deferred", reason="project git directory unavailable")
        if resolved_git_dir != batch.expected_git_dir or cur_git_dir_id != batch.expected_git_dir_id:
            logger.warning(
                "[project_git] commit deferred in %s for %s: repository changed since save",
                home,
                batch.author.name,
            )
            return _PrivateCommitOutcome(status="deferred", reason="repository changed since save")
        if _is_legacy_enrolled_repo(git_dir):
            return _PrivateCommitOutcome(status="noop", reason="legacy enrolled repository handles page commits")
        if _is_bare_repo(git_bin, home, git_dir, path_env=batch.path_env):
            _record_runtime_issue(
                home,
                "bare_repo",
                "This project folder uses a bare Git repository.",
                "Use a normal working-tree repository or turn history off.",
            )
            return _PrivateCommitOutcome(status="deferred", reason="bare repository")
        recovered_lock: str | None = init_res.recovered_lock
        if os.path.lexists(git_dir / "index.lock"):
            cleared, backup_name, lock_info = _maybe_recover_stale_index_lock(home, git_dir)
            if cleared:
                recovered_lock = backup_name
            elif lock_info.present:
                _record_runtime_issue(
                    home,
                    "index_locked",
                    f"A Git lock file (.git/index.lock) is blocking saves ({lock_info.reason}).",
                    "Wait for Git to finish or close the running Git command.",
                )
                return _PrivateCommitOutcome(
                    status="deferred",
                    reason=f"active git operation or index.lock present ({lock_info.reason})",
                )
        if any((git_dir / marker).exists() for marker in _GIT_OPERATION_MARKERS):
            _record_runtime_issue(
                home,
                "git_operation",
                "A Git operation (merge, rebase, or cherry-pick) is in progress.",
                "Finish or cancel that Git operation to resume saving history.",
            )
            return _PrivateCommitOutcome(status="deferred", reason="active git operation present")

        branch_ref = _read_head_branch_ref(git_bin, home, git_dir, path_env=batch.path_env)
        if branch_ref is None:
            _record_runtime_issue(
                home,
                "detached_head",
                "HEAD is detached instead of on a branch.",
                "Switch back to a branch in Git to resume saving history.",
            )
            return _PrivateCommitOutcome(status="deferred", reason="detached HEAD")
        if branch_ref != batch.expected_branch_ref:
            logger.warning(
                "[project_git] commit deferred in %s for %s: branch switched from %s to %s since save",
                home,
                batch.author.name,
                batch.expected_branch_ref,
                branch_ref,
            )
            return _PrivateCommitOutcome(
                status="deferred",
                reason=f"branch changed from {batch.expected_branch_ref} to {branch_ref} since save",
            )
        if _has_unmerged_index_entries(git_bin, home, git_dir, path_env=batch.path_env):
            _record_runtime_issue(
                home,
                "unmerged_index",
                "The Git index has unresolved conflicts.",
                "Resolve the conflicts in Git to resume saving history.",
            )
            return _PrivateCommitOutcome(status="deferred", reason="unmerged index entries present")

        add_paths = sorted(rel for rel, val in batch.changes.items() if val is not None)
        non_ignored_adds = set(_filter_git_ignored(git_bin, home, git_dir, add_paths, path_env=batch.path_env))
        eligible: dict[str, bytes | None] = {}
        for rel, val in batch.changes.items():
            if val is None or rel in non_ignored_adds:
                eligible[rel] = val
        if not eligible:
            return _PrivateCommitOutcome(status="noop")

        message = _format_commit_message(eligible, batch.summary_hints)
        # Retry once on transient concurrent branch move (CAS rejected).
        outcome = _PrivateCommitOutcome(status="noop")
        for attempt in range(2):
            head_oid = _read_ref_oid(git_bin, home, git_dir, branch_ref, path_env=batch.path_env)
            outcome = _commit_paths_with_private_index(
                git_bin,
                home,
                git_dir,
                branch_ref,
                head_oid,
                eligible,
                message=message,
                author_name=batch.author.name,
                author_email=batch.author.email,
                path_env=batch.path_env,
                external_conflicts_fn=lambda cur_head: _read_external_changed_paths(
                    git_bin,
                    home,
                    git_dir,
                    batch.expected_head_oid,
                    cur_head,
                    queue_commits,
                    path_env=batch.path_env,
                ),
            )
            if outcome.status == "failed" and attempt == 0 and outcome.reason and "concurrent" in outcome.reason:
                continue
            break

        if recovered_lock or outcome.recovered_lock:
            _recover_missed_saves(
                git_bin,
                home,
                git_dir,
                branch_ref,
                path_env=batch.path_env,
                exclude_paths=frozenset(eligible),
            )

        if outcome.status in ("committed", "noop"):
            _clear_runtime_issue(home)
        elif outcome.status in ("failed", "deferred", "partial_failure"):
            logger.warning(
                "[project_git] commit %s in %s for %s: %s",
                outcome.status,
                home,
                batch.author.name,
                outcome.reason or "",
            )
            reason = outcome.reason or "Could not save project history."
            if "index.lock" in reason:
                _record_runtime_issue(
                    home,
                    "index_locked",
                    "A Git lock file (.git/index.lock) is blocking saves.",
                    "Wait for Git to finish or close the running Git command.",
                )
            else:
                _record_runtime_issue(
                    home,
                    "error",
                    reason,
                    "Check the project's folder and Git setup, then try saving again.",
                )
        return outcome


def _validate_captured_changes(changes: Mapping[str, bytes | None]) -> dict[str, bytes | None]:
    valid: dict[str, bytes | None] = {}
    for raw_rel, raw_data in changes.items():
        rel = str(raw_rel or "").replace("\\", "/").strip("/")
        if not is_tracked_project_path(rel):
            continue
        if raw_data is None:
            valid[rel] = None
            continue
        if not isinstance(raw_data, (bytes, bytearray)):
            continue
        data = bytes(raw_data)
        if len(data) > MAX_TEXT_FILE_BYTES or b"\x00" in data:
            continue
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            continue
        valid[rel] = data
    return valid


def schedule_project_git_commit(
    project_dir: Path | str,
    changes: Mapping[str, bytes | None],
    *,
    author: str | None = None,
    summary: str | None = None,
    debounce_seconds: float | None = None,
    path_env: str | None = None,
) -> bool:
    """Capture a save's exact bytes, author, repository, and branch and enqueue a debounced commit.

    - Event-driven on save, zero polling, zero disk diary.
    - Never raises and never blocks the caller on git I/O.
    - Returns True if at least one tracked path was accepted into the queue.
    """
    try:
        valid = _validate_captured_changes(changes)
        if not valid:
            return False
        home = Path(os.path.abspath(project_dir))
        if home.is_symlink() or not home.is_dir():
            return False
        if not is_project_history_enabled(home):
            return False
        expected_git_dir, expected_git_dir_id, expected_branch_ref, expected_head_oid = _capture_repo_branch(home)
        resolved_author = resolve_commit_author(author)
        delay = get_project_git_debounce_seconds() if debounce_seconds is None else max(0.0, float(debounce_seconds))
        queue = _get_or_create_queue(home)
        queue.enqueue(
            valid,
            resolved_author,
            summary=summary,
            debounce_seconds=delay,
            path_env=path_env,
            expected_git_dir=expected_git_dir,
            expected_git_dir_id=expected_git_dir_id,
            expected_branch_ref=expected_branch_ref,
            expected_head_oid=expected_head_oid,
        )
        return True
    except Exception:
        logger.warning("[project_git] failed to schedule commit for %s", project_dir, exc_info=True)
        return False


def flush_project_git_commits(project_dir: Path | str, *, timeout: float = 10.0) -> bool:
    """Seal and drain any pending debounced commits for one project."""
    key = os.path.abspath(project_dir)
    with _PROJECT_QUEUES_LOCK:
        queue = _PROJECT_QUEUES.get(key)
    if queue is None:
        return True
    return queue.flush(timeout=timeout)


def flush_all_project_git_commits(*, timeout: float = 5.0) -> None:
    """Best-effort flush of every active project commit queue (used on shutdown)."""
    deadline = time.monotonic() + max(0.0, timeout)
    with _PROJECT_QUEUES_LOCK:
        queues = list(_PROJECT_QUEUES.values())
    for queue in queues:
        remaining = max(0.0, deadline - time.monotonic())
        try:
            queue.flush(timeout=remaining)
        except Exception:
            logger.debug("[project_git] shutdown flush error for %s", queue.project_dir, exc_info=True)


def reset_commit_queues() -> None:
    """Flush and clear in-process commit queues (for test isolation)."""
    with _PROJECT_QUEUES_LOCK:
        queues = list(_PROJECT_QUEUES.values())
        _PROJECT_QUEUES.clear()
    for queue in queues:
        try:
            queue.flush(timeout=5.0)
        except Exception:
            pass


atexit.register(flush_all_project_git_commits)
atexit.register(_release_active_index_locks)


def get_project_git_status(
    project_dir: Path | str,
    *,
    path_env: str | None = None,
) -> ProjectGitStatus:
    """Return a read-only health report for one project's background Git history."""
    home = Path(os.path.abspath(project_dir))
    if not is_project_history_enabled(home):
        return ProjectGitStatus(enabled=False, working=True, code="disabled")

    git_bin = _find_git(path_env)
    if git_bin is None:
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="git_unavailable",
            reason="Git is not installed or could not be found.",
            action="Install Git and restart Lens to record history.",
        )

    git_dir = _resolve_git_dir(git_bin, home, path_env=path_env)
    if git_dir is None:
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="missing_repo",
            reason="This project does not have a history repository yet.",
            action="Turn history off and back on, or restart Lens.",
        )

    if _is_bare_repo(git_bin, home, git_dir, path_env=path_env):
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="bare_repo",
            reason="This project folder uses a bare Git repository.",
            action="Use a normal working-tree repository or turn history off.",
        )

    head_oid = _read_ref_oid(git_bin, home, git_dir, "HEAD", path_env=path_env)
    has_commits = head_oid is not None

    if os.path.lexists(git_dir / "index.lock"):
        lock_info = _inspect_index_lock(home, git_dir)
        if lock_info.stale:
            return ProjectGitStatus(
                enabled=True,
                working=False,
                code="index_locked",
                has_commits=has_commits,
                reason="A leftover Git lock file (.git/index.lock) is blocking saves.",
                action="Save a page or restart Lens to move it aside automatically.",
            )
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="index_locked",
            has_commits=has_commits,
            reason="A Git lock file (.git/index.lock) is currently blocking saves.",
            action="Wait for Git to finish or close the running Git command.",
        )

    if any((git_dir / marker).exists() for marker in _GIT_OPERATION_MARKERS):
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="git_operation",
            has_commits=has_commits,
            reason="A Git operation (merge, rebase, or cherry-pick) is in progress.",
            action="Finish or cancel that Git operation to resume saving history.",
        )

    if _read_head_branch_ref(git_bin, home, git_dir, path_env=path_env) is None:
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="detached_head",
            has_commits=has_commits,
            reason="HEAD is detached instead of on a branch.",
            action="Switch back to a branch in Git to resume saving history.",
        )

    if _has_unmerged_index_entries(git_bin, home, git_dir, path_env=path_env):
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code="unmerged_index",
            has_commits=has_commits,
            reason="The Git index has unresolved conflicts.",
            action="Resolve the conflicts in Git to resume saving history.",
        )

    issue = _get_runtime_issue(home)
    if issue is not None:
        return ProjectGitStatus(
            enabled=True,
            working=False,
            code=issue.code,
            has_commits=has_commits,
            reason=issue.reason,
            action=issue.action,
        )

    return ProjectGitStatus(
        enabled=True,
        working=True,
        code="ok",
        has_commits=has_commits,
    )


def ensure_existing_project_repos(
    projects_root: Path | None = None,
    *,
    path_env: str | None = None,
) -> list[ProjectGitInitResult]:
    """Ensure every existing project folder under `LENS_DATA_HOME/projects/` has a git repo.

    Safe to call at startup; ignores symlinks and non-directory entries and
    never raises if git is unavailable or a single project fails.
    """
    if projects_root is None:
        from lens.appspace import LENS_DATA_HOME

        projects_root = LENS_DATA_HOME / "projects"
    root = Path(projects_root)
    if root.is_symlink() or not root.is_dir():
        return []
    results: list[ProjectGitInitResult] = []
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError:
        return results
    for entry in entries:
        if entry.name.startswith(".") or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
            continue
        try:
            results.append(ensure_project_git_repo(Path(entry.path), path_env=path_env))
        except Exception:
            logger.exception("[project_git] unexpected error initializing repo for %s", entry.path)
    return results


@dataclass(frozen=True)
class PlainHistoryEntry:
    commit: str
    parent: str | None
    recorded_at: int
    claimed_at: int
    saved_at: int | None
    source: Literal["save", "observed", "baseline", "outside_commit"]
    writer_kind: Literal["local_user", "unknown", "claimed"]
    writer_label: str
    summary: str
    recorded_by_lens: bool


@dataclass(frozen=True)
class PlainHistoryPage:
    state: Literal["ok", "not_enrolled", "unavailable"]
    reason: str | None = None
    entries: tuple[PlainHistoryEntry, ...] = ()
    has_more: bool = False
    next_before: str | None = None


@dataclass(frozen=True)
class PlainHistoryDiff:
    commit: str
    parent: str | None
    path: str
    text: str
    added: int
    removed: int
    truncated: bool
    content: str | None


def read_page_history(
    project_dir: Path | str,
    rel_posix: str,
    *,
    limit: int = 25,
    before: str | None = None,
    path_env: str | None = None,
) -> PlainHistoryPage:
    """Read bounded git log history for a tracked file in an ordinary project `.git` repo."""
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 100:
        raise ValueError("Choose a limit from 1 through 100.")
    if not is_tracked_project_path(rel_posix):
        raise ValueError("Choose a tracked project file.")
    if before is not None and not _OID_RE.fullmatch(before):
        raise ValueError("Invalid commit cursor.")

    home = Path(os.path.abspath(project_dir))
    git_bin = _find_git(path_env)
    if git_bin is None:
        return PlainHistoryPage(state="unavailable", reason="git is not available.")
    git_dir = _resolve_git_dir(git_bin, home, path_env=path_env)
    if git_dir is None:
        return PlainHistoryPage(state="not_enrolled")

    tip = _read_ref_oid(git_bin, home, git_dir, "HEAD", path_env=path_env)
    if tip is None:
        return PlainHistoryPage(state="ok", entries=(), has_more=False, next_before=None)

    start_rev = tip
    if before is not None:
        anc = _run_git(
            git_bin,
            home,
            ["merge-base", "--is-ancestor", before, tip],
            git_dir=git_dir,
            path_env=path_env,
        )
        if anc.returncode != 0:
            return PlainHistoryPage(state="ok", entries=(), has_more=False, next_before=None)
        parent_res = _run_git(
            git_bin,
            home,
            ["rev-parse", "--verify", "--quiet", f"{before}^"],
            git_dir=git_dir,
            path_env=path_env,
        )
        if parent_res.returncode != 0:
            return PlainHistoryPage(state="ok", entries=(), has_more=False, next_before=None)
        start_rev = parent_res.stdout.decode("utf-8", errors="replace").strip()
        if not _OID_RE.fullmatch(start_rev):
            return PlainHistoryPage(state="ok", entries=(), has_more=False, next_before=None)

    res = _run_git(
        git_bin,
        home,
        [
            "log",
            "--first-parent",
            "--no-color",
            f"--max-count={limit + 1}",
            "--format=%H%x00%P%x00%ct%x00%at%x00%an%x00%ae%x00%ce%x00%s",
            start_rev,
            "--",
            rel_posix,
        ],
        git_dir=git_dir,
        path_env=path_env,
    )
    if res.returncode != 0:
        return PlainHistoryPage(state="unavailable", reason="Cannot read the project's Git history.")

    rows = [line for line in res.stdout.splitlines() if line]
    entries: list[PlainHistoryEntry] = []
    for raw in rows[:limit]:
        parts = raw.decode("utf-8", errors="replace").split("\x00", 7)
        if len(parts) != 8:
            continue
        commit, parents, recorded, claimed, author, author_email, committer_email, title = parts
        parent = parents.partition(" ")[0] or None
        by_lens = committer_email.strip().lower() == LENS_AUTHOR_EMAIL
        is_lens_baseline = (
            by_lens
            and parent is None
            and author_email.strip().lower() == LENS_AUTHOR_EMAIL
            and title in ("Initial project snapshot", "Adopt existing project files into Lens history")
        )
        if is_lens_baseline:
            entry_source: Literal["save", "observed", "baseline", "outside_commit"] = "baseline"
        elif by_lens:
            entry_source = "save"
        else:
            entry_source = "outside_commit"
        if by_lens and author == "Local user":
            writer_kind: Literal["local_user", "unknown", "claimed"] = "local_user"
        elif author:
            writer_kind = "claimed"
        else:
            writer_kind = "unknown"
        entries.append(
            PlainHistoryEntry(
                commit=commit,
                parent=parent,
                recorded_at=int(recorded) * 1000,
                claimed_at=int(claimed) * 1000,
                saved_at=int(claimed) * 1000 if by_lens else None,
                source=entry_source,
                writer_kind=writer_kind,
                writer_label=author or "Unknown",
                summary=title[:300],
                recorded_by_lens=by_lens,
            )
        )
    has_more = len(rows) > limit
    return PlainHistoryPage(
        state="ok",
        entries=tuple(entries),
        has_more=has_more,
        next_before=entries[-1].commit if has_more and entries else None,
    )


def read_page_diff(
    project_dir: Path | str,
    rel_posix: str,
    commit: str,
    *,
    with_content: bool = True,
    path_env: str | None = None,
) -> PlainHistoryDiff:
    """Read a bounded unified diff and blob content for one commit in an ordinary project `.git` repo."""
    if not is_tracked_project_path(rel_posix):
        raise ValueError("Choose a tracked project file.")
    if not _OID_RE.fullmatch(commit):
        raise ValueError("Invalid commit hash.")

    home = Path(os.path.abspath(project_dir))
    git_bin = _find_git(path_env)
    if git_bin is None:
        raise RuntimeError("git is not available.")
    git_dir = _resolve_git_dir(git_bin, home, path_env=path_env)
    if git_dir is None:
        raise RuntimeError("Page history is not enabled for this project.")

    tip = _read_ref_oid(git_bin, home, git_dir, "HEAD", path_env=path_env)
    if tip is None:
        raise RuntimeError("This revision did not change this page.")
    anc = _run_git(
        git_bin,
        home,
        ["merge-base", "--is-ancestor", commit, tip],
        git_dir=git_dir,
        path_env=path_env,
    )
    if anc.returncode != 0:
        raise RuntimeError("This revision is not reachable from HEAD.")

    parent_res = _run_git(
        git_bin,
        home,
        ["rev-parse", "--verify", "--quiet", f"{commit}^"],
        git_dir=git_dir,
        path_env=path_env,
    )
    parent: str | None = None
    if parent_res.returncode == 0:
        cand = parent_res.stdout.decode("utf-8", errors="replace").strip()
        if _OID_RE.fullmatch(cand):
            parent = cand

    import hashlib

    empty_tree = (hashlib.sha1 if len(commit) == 40 else hashlib.sha256)(b"tree 0\x00").hexdigest()
    diff_res = _run_git(
        git_bin,
        home,
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--unified=3",
            parent or empty_tree,
            commit,
            "--",
            rel_posix,
        ],
        git_dir=git_dir,
        path_env=path_env,
    )
    if diff_res.returncode != 0 or not diff_res.stdout:
        raise RuntimeError("This revision did not change this page.")

    patch = diff_res.stdout
    body = patch.partition(b"\n@@ ")[2]
    added = body.count(b"\n+")
    removed = body.count(b"\n-")
    truncated = len(patch) > MAX_TEXT_FILE_BYTES

    content: str | None = None
    if with_content:
        show_res = _run_git(
            git_bin,
            home,
            ["show", f"{commit}:{rel_posix}"],
            git_dir=git_dir,
            path_env=path_env,
        )
        if show_res.returncode == 0 and len(show_res.stdout) <= MAX_TEXT_FILE_BYTES and b"\x00" not in show_res.stdout:
            try:
                content = show_res.stdout.decode("utf-8")
            except UnicodeDecodeError:
                content = None

    return PlainHistoryDiff(
        commit=commit,
        parent=parent,
        path=rel_posix,
        text=patch[:MAX_TEXT_FILE_BYTES].decode("utf-8", errors="replace"),
        added=added,
        removed=removed,
        truncated=truncated,
        content=content,
    )
