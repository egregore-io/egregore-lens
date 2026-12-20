"""Shared SQLite/filesystem stamp helpers for read-side project overview caches (T-1828).

Caches keyed by a file-backed SQLite DB stamp automatically invalidate on every
committed write (including WAL-mode writes within the same filesystem timestamp
tick) without requiring manual write-site hooks across every table.

IMPORTANT (T-1909): Never open() or close() a live SQLite database file or its
``-shm`` sidecar directly outside ``sqlite3``. On POSIX/Linux, closing any file
descriptor referring to an inode releases every ``fcntl()`` byte-range lock held
by the process on that inode — including SQLite's byte-128 ``UNIX_SHM_DMS``
deadman-switch lock on ``-shm``. Dropping that lock lets an external reader
truncate ``-shm`` to 3 bytes during WAL recovery and kill this process with
``SIGBUS`` on its next access to the ``mmap()``-backed WAL index.

Instead, we query ``PRAGMA data_version`` and ``PRAGMA schema_version`` through
a tiny cached read-only ``sqlite3`` probe connection (which participates in
``libsqlite3``'s process-global ``unixShmNode`` refcounting) paired with pure
``os.stat()`` metadata (which never opens or closes a file descriptor).

In-memory databases and active uncommitted transactions always return ``None``
so callers bypass caching and read live state.
"""
from __future__ import annotations

import atexit
from collections import OrderedDict
import os
import sqlite3
import threading
from pathlib import Path
from typing import Any

_PROBE_LOCK = threading.Lock()
_MAX_STAMP_PROBES = 4
# Map resolved DB path -> ((st_dev, st_ino), read-only sqlite3 probe connection).
_STAMP_PROBES: "OrderedDict[str, tuple[tuple[int, int], sqlite3.Connection]]" = OrderedDict()


def _close_probe_quietly(conn: sqlite3.Connection | None) -> None:
    if conn is None:
        return
    try:
        conn.close()
    except Exception:
        pass


def close_stamp_probes() -> None:
    """Close any cached read-only SQLite stamp probe connections."""
    with _PROBE_LOCK:
        entries = list(_STAMP_PROBES.values())
        _STAMP_PROBES.clear()
    for _key, conn in entries:
        _close_probe_quietly(conn)


atexit.register(close_stamp_probes)


def _probe_sqlite_versions(resolved: str, file_key: tuple[int, int]) -> tuple[int, int] | None:
    """Read (data_version, schema_version) via a cached SQLite read-only probe.

    Because the probe goes exclusively through ``sqlite3``, it never drops
    POSIX ``fcntl()`` locks held by other SQLite connections in this process.
    """
    evicted: list[sqlite3.Connection] = []
    with _PROBE_LOCK:
        entry = _STAMP_PROBES.get(resolved)
        probe: sqlite3.Connection | None = None
        if entry is not None:
            cached_key, cached_conn = entry
            if cached_key == file_key:
                _STAMP_PROBES.move_to_end(resolved)
                probe = cached_conn
            else:
                _STAMP_PROBES.pop(resolved, None)
                evicted.append(cached_conn)
        if probe is None:
            try:
                uri = f"{Path(resolved).as_uri()}?mode=ro"
                probe = sqlite3.connect(
                    uri,
                    uri=True,
                    timeout=0.0,
                    isolation_level=None,
                    check_same_thread=False,
                )
                probe.execute("PRAGMA query_only=ON")
            except sqlite3.Error:
                _close_probe_quietly(probe)
                probe = None
            if probe is not None:
                _STAMP_PROBES[resolved] = (file_key, probe)
                while len(_STAMP_PROBES) > _MAX_STAMP_PROBES:
                    _old_path, (_old_key, old_conn) = _STAMP_PROBES.popitem(last=False)
                    evicted.append(old_conn)

        result: tuple[int, int] | None = None
        if probe is not None:
            try:
                dv_row = probe.execute("PRAGMA data_version").fetchone()
                sv_row = probe.execute("PRAGMA schema_version").fetchone()
                if dv_row is not None and sv_row is not None:
                    result = (int(dv_row[0]), int(sv_row[0]))
            except sqlite3.Error:
                _STAMP_PROBES.pop(resolved, None)
                evicted.append(probe)
                result = None

    for old_conn in evicted:
        _close_probe_quietly(old_conn)
    return result


def sqlite_file_stamp(db_path: Path | str) -> tuple[str, tuple[Any, ...]] | None:
    """Return ``(resolved_db_file, stamp)`` for a file-backed SQLite DB without raw file opens."""
    db_file = str(db_path or "")
    if not db_file or db_file == ":memory:":
        return None
    try:
        resolved = os.path.realpath(db_file)
        st = os.stat(resolved)
    except OSError:
        return None
    if st.st_size < 100:
        # Uninitialized or empty file; let the caller open and inspect live state.
        return None

    file_key = (st.st_dev, st.st_ino)
    versions = _probe_sqlite_versions(resolved, file_key)
    if versions is None:
        return None

    wal_path = f"{resolved}-wal"
    wal_token: tuple[int, int, int] | None = None
    try:
        wst = os.stat(wal_path)
        if wst.st_size > 32:
            wal_token = (wst.st_ino, wst.st_size, wst.st_mtime_ns)
    except FileNotFoundError:
        wal_token = None
    except OSError:
        return None

    stamp = (
        st.st_dev,
        st.st_ino,
        st.st_size,
        st.st_mtime_ns,
        wal_token,
        versions,
    )
    return resolved, stamp


def sqlite_change_stamp(conn: sqlite3.Connection) -> tuple[str, tuple[Any, ...]] | None:
    """Return ``(resolved_db_file, stamp)`` for a file-backed SQLite connection, or ``None`` if uncacheable."""
    if conn.in_transaction:
        return None
    try:
        rows = conn.execute("PRAGMA database_list").fetchall()
    except sqlite3.Error:
        return None
    db_file = ""
    for row in rows:
        if len(row) >= 3 and str(row[1]) == "main":
            db_file = str(row[2] or "")
            break
    if not db_file or db_file == ":memory:":
        return None
    return sqlite_file_stamp(db_file)


def directory_files_stamp(
    root: Path,
    *,
    predicate_suffix: str | None = None,
    subdir_file: str | None = None,
) -> tuple[Any, ...]:
    """Lightweight stat fingerprint of a directory's immediate entries.

    - When ``subdir_file`` is given (e.g. ``meta.json`` under ``sessions/``),
      records ``(entry_name, mtime_ns, size)`` for each child directory's file.
    - Otherwise records ``(entry_name, mtime_ns, size)`` for matching files.
    """
    try:
        root_st = os.stat(root)
    except OSError:
        return (str(root), None)
    entries: list[tuple[str, int, int]] = []
    try:
        with os.scandir(root) as it:
            for entry in it:
                name = entry.name
                if subdir_file is not None:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    target = os.path.join(entry.path, subdir_file)
                    try:
                        fst = os.stat(target)
                        entries.append((name, fst.st_mtime_ns, fst.st_size))
                    except OSError:
                        entries.append((name, -1, -1))
                else:
                    if predicate_suffix is not None and not name.endswith(predicate_suffix):
                        continue
                    try:
                        fst = entry.stat(follow_symlinks=False)
                        entries.append((name, fst.st_mtime_ns, fst.st_size))
                    except OSError:
                        continue
    except OSError:
        return (str(root), None)
    entries.sort()
    return (str(root), root_st.st_ino, root_st.st_mtime_ns, tuple(entries))
