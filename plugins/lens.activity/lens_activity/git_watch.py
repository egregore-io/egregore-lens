"""Event-driven watcher on git's small ref files. No timers and no polling.

Watches each linked repository's HEAD, packed-refs, and refs/heads tree via
Linux inotify (stdlib ctypes + blocking select on the inotify descriptor and a
wakeup pipe). Worktrees sharing a common git directory share the same kernel
watch descriptor via multi-owner reference counting, so adding or removing one
worktree never starves or cancels another's events.
"""
from __future__ import annotations

import ctypes
import ctypes.util
import errno
import logging
import os
import select
import struct
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass

logger = logging.getLogger(__name__)

_IN_CLOEXEC = 0x80000
_IN_NONBLOCK = 0x00800
_IN_CLOSE_WRITE = 0x00000008
_IN_MOVED_FROM = 0x00000040
_IN_MOVED_TO = 0x00000080
_IN_CREATE = 0x00000100
_IN_DELETE = 0x00000200
_IN_DELETE_SELF = 0x00000400
_IN_MOVE_SELF = 0x00000800
_IN_ISDIR = 0x40000000
_WATCH_MASK = (
    _IN_CLOSE_WRITE
    | _IN_MOVED_FROM
    | _IN_MOVED_TO
    | _IN_CREATE
    | _IN_DELETE
    | _IN_DELETE_SELF
    | _IN_MOVE_SELF
)
_EVENT_HEADER = struct.Struct("iIII")
_ROOT_REF_FILES = frozenset({"HEAD", "MERGE_HEAD", "packed-refs"})
_MAX_WATCH_DIRS_PER_REPO = 256


def _load_libc() -> ctypes.CDLL | None:
    if sys.platform != "linux":
        return None
    name = ctypes.util.find_library("c") or "libc.so.6"
    try:
        libc = ctypes.CDLL(name, use_errno=True)
        libc.inotify_init1.argtypes = [ctypes.c_int]
        libc.inotify_init1.restype = ctypes.c_int
        libc.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
        libc.inotify_add_watch.restype = ctypes.c_int
        libc.inotify_rm_watch.argtypes = [ctypes.c_int, ctypes.c_int]
        libc.inotify_rm_watch.restype = ctypes.c_int
        return libc
    except (OSError, AttributeError):
        return None


@dataclass
class _SharedWatch:
    """One kernel inotify watch descriptor shared by one or more linked repos/worktrees."""

    wd: int
    path: str
    is_refs_tree: bool
    owners: set[str]


@dataclass
class _RepoEntry:
    repo_real: str
    git_dir: str
    common_dir: str
    projects: set[str]
    wds: set[int]


class GitRefWatcher:
    """Watches git ref files across active repositories and notifies on change."""

    def __init__(self, on_change: Callable[[str, set[str]], None]) -> None:
        self._on_change = on_change
        self._libc = _load_libc()
        self._lock = threading.RLock()
        self._repos: dict[str, _RepoEntry] = {}
        self._watches: dict[int, _SharedWatch] = {}
        self._path_to_wd: dict[str, int] = {}
        self._inotify_fd: int | None = None
        self._wake_r: int | None = None
        self._wake_w: int | None = None
        self._thread: threading.Thread | None = None
        self._closed = False

    @property
    def supported(self) -> bool:
        return self._libc is not None

    def _ensure_started_locked(self) -> bool:
        if self._closed or self._libc is None:
            return False
        if self._inotify_fd is not None:
            return True
        fd = self._libc.inotify_init1(_IN_CLOEXEC | _IN_NONBLOCK)
        if fd < 0:
            logger.warning("inotify_init1 failed with errno %s", ctypes.get_errno())
            return False
        wake_r, wake_w = os.pipe()
        os.set_blocking(wake_r, False)
        os.set_blocking(wake_w, False)
        self._inotify_fd = fd
        self._wake_r = wake_r
        self._wake_w = wake_w
        self._thread = threading.Thread(
            target=self._loop,
            name="lens-activity-git-watch",
            daemon=True,
        )
        self._thread.start()
        return True

    def _wake(self) -> None:
        wake_w = self._wake_w
        if wake_w is None:
            return
        try:
            os.write(wake_w, b"w")
        except OSError:
            pass

    def _add_dir_locked(self, entry: _RepoEntry, directory: str, *, is_refs_tree: bool) -> None:
        if self._libc is None or self._inotify_fd is None:
            return
        if len(entry.wds) >= _MAX_WATCH_DIRS_PER_REPO:
            return
        real_dir = os.path.realpath(directory)
        if not os.path.isdir(real_dir):
            return
        existing_wd = self._path_to_wd.get(real_dir)
        if existing_wd is not None and existing_wd in self._watches:
            shared = self._watches[existing_wd]
            shared.owners.add(entry.repo_real)
            if is_refs_tree:
                shared.is_refs_tree = True
            entry.wds.add(existing_wd)
            return

        wd = self._libc.inotify_add_watch(
            self._inotify_fd,
            os.fsencode(real_dir),
            _WATCH_MASK,
        )
        if wd < 0:
            return
        shared = self._watches.get(wd)
        if shared is not None:
            # Kernel returned an existing descriptor for the same inode (e.g. symlink/bind).
            shared.owners.add(entry.repo_real)
            if is_refs_tree:
                shared.is_refs_tree = True
        else:
            self._watches[wd] = _SharedWatch(
                wd=wd,
                path=real_dir,
                is_refs_tree=is_refs_tree,
                owners={entry.repo_real},
            )
        self._path_to_wd[real_dir] = wd
        entry.wds.add(wd)

    def _watch_refs_tree_locked(self, entry: _RepoEntry, root: str) -> None:
        if not os.path.isdir(root):
            return
        self._add_dir_locked(entry, root, is_refs_tree=True)
        for current_root, dirs, _ in os.walk(root, followlinks=False):
            if len(entry.wds) >= _MAX_WATCH_DIRS_PER_REPO:
                break
            dirs[:] = [name for name in dirs if not name.startswith(".")]
            for name in dirs:
                self._add_dir_locked(entry, os.path.join(current_root, name), is_refs_tree=True)

    def _remove_repo_watches_locked(self, entry: _RepoEntry) -> None:
        if self._libc is None or self._inotify_fd is None:
            entry.wds.clear()
            return
        for wd in list(entry.wds):
            shared = self._watches.get(wd)
            if shared is None:
                continue
            shared.owners.discard(entry.repo_real)
            if shared.owners:
                continue
            # Only remove the kernel watch once the last owner leaves.
            self._watches.pop(wd, None)
            for path_key in [p for p, mapped_wd in self._path_to_wd.items() if mapped_wd == wd]:
                self._path_to_wd.pop(path_key, None)
            try:
                self._libc.inotify_rm_watch(self._inotify_fd, wd)
            except OSError:
                pass
        entry.wds.clear()

    def watch_repo(self, project_id: str, repo_real: str, git_dir: str, common_dir: str) -> bool:
        """Register ``project_id`` as a listener for ref changes in ``repo_real``."""
        canon = os.path.realpath(repo_real)
        with self._lock:
            if not self._ensure_started_locked():
                return False
            entry = self._repos.get(canon)
            if entry is None:
                entry = _RepoEntry(
                    repo_real=canon,
                    git_dir=os.path.realpath(git_dir),
                    common_dir=os.path.realpath(common_dir),
                    projects={project_id},
                    wds=set(),
                )
                self._repos[canon] = entry
                self._add_dir_locked(entry, entry.git_dir, is_refs_tree=False)
                if entry.common_dir != entry.git_dir:
                    self._add_dir_locked(entry, entry.common_dir, is_refs_tree=False)
                self._watch_refs_tree_locked(entry, os.path.join(entry.common_dir, "refs", "heads"))
                self._wake()
            else:
                entry.projects.add(project_id)
            return True

    def unwatch_project(self, project_id: str) -> None:
        """Stop watching repositories no longer needed by any active project."""
        with self._lock:
            stale: list[str] = []
            for repo_real, entry in self._repos.items():
                entry.projects.discard(project_id)
                if not entry.projects:
                    stale.append(repo_real)
            for repo_real in stale:
                entry = self._repos.pop(repo_real)
                self._remove_repo_watches_locked(entry)
            if stale:
                self._wake()

    def watched_repos(self) -> set[str]:
        with self._lock:
            return set(self._repos.keys())

    def close(self) -> None:
        """Release all kernel watches and stop the watcher thread cleanly."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            for entry in list(self._repos.values()):
                self._remove_repo_watches_locked(entry)
            self._repos.clear()
            self._watches.clear()
            self._path_to_wd.clear()
            thread = self._thread
            self._wake()
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2.0)
        with self._lock:
            for fd_attr in ("_inotify_fd", "_wake_r", "_wake_w"):
                fd = getattr(self, fd_attr)
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                    setattr(self, fd_attr, None)
            self._thread = None

    def _drain_pipe(self, fd: int) -> None:
        while True:
            try:
                chunk = os.read(fd, 4096)
                if not chunk:
                    return
            except BlockingIOError:
                return
            except OSError:
                return

    def _read_events(self, fd: int) -> bytes:
        chunks: list[bytes] = []
        while True:
            try:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                chunks.append(chunk)
            except BlockingIOError:
                break
            except OSError as exc:
                if exc.errno == errno.EINTR:
                    continue
                break
        return b"".join(chunks)

    def _process_buffer(self, raw: bytes) -> list[tuple[str, set[str]]]:
        changed: dict[str, set[str]] = {}
        offset = 0
        total = len(raw)
        with self._lock:
            while offset + _EVENT_HEADER.size <= total:
                wd, mask, _cookie, name_len = _EVENT_HEADER.unpack_from(raw, offset)
                offset += _EVENT_HEADER.size
                raw_name = raw[offset : offset + name_len]
                offset += name_len
                name = raw_name.rstrip(b"\x00").decode("utf-8", "replace")
                shared = self._watches.get(wd)
                if shared is None:
                    continue
                owners = [self._repos[r] for r in list(shared.owners) if r in self._repos]
                if not owners:
                    continue
                if shared.is_refs_tree:
                    if (mask & _IN_ISDIR) and (mask & (_IN_CREATE | _IN_MOVED_TO)) and name:
                        subdir = os.path.join(shared.path, name)
                        for entry in owners:
                            self._watch_refs_tree_locked(entry, subdir)
                    if name.endswith(".lock"):
                        continue
                    for entry in owners:
                        changed.setdefault(entry.repo_real, set()).update(entry.projects)
                elif name in _ROOT_REF_FILES:
                    for entry in owners:
                        changed.setdefault(entry.repo_real, set()).update(entry.projects)
        return list(changed.items())

    def _loop(self) -> None:
        while True:
            with self._lock:
                if self._closed or self._inotify_fd is None or self._wake_r is None:
                    return
                inotify_fd = self._inotify_fd
                wake_r = self._wake_r
            try:
                ready, _, _ = select.select([inotify_fd, wake_r], [], [])
            except (OSError, ValueError):
                return
            if wake_r in ready:
                self._drain_pipe(wake_r)
                with self._lock:
                    if self._closed:
                        return
            if inotify_fd in ready:
                raw = self._read_events(inotify_fd)
                if not raw:
                    continue
                for repo_real, project_ids in self._process_buffer(raw):
                    try:
                        self._on_change(repo_real, project_ids)
                    except Exception:
                        logger.exception("git ref watcher callback failed for %s", repo_real)
