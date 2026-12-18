"""Shared SQLite/filesystem stamp helpers for read-side project overview caches (T-1828).

Caches keyed by a file-backed SQLite DB stamp automatically invalidate on every
committed write (including WAL-mode writes within the same filesystem timestamp
tick, via the SQLite main DB header ``file_change_counter`` and the WAL/SHM
headers) without requiring manual write-site hooks across every table.

In-memory databases and active uncommitted transactions always return ``None``
so callers bypass caching and read live state.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any


def _read_prefix(path: str, size: int) -> bytes:
    try:
        with open(path, "rb") as fh:
            return fh.read(size)
    except OSError:
        return b""


def sqlite_file_stamp(db_path: Path | str) -> tuple[str, tuple[Any, ...]] | None:
    """Return ``(resolved_db_file, stamp)`` for a file-backed SQLite DB without opening a connection."""
    db_file = str(db_path or "")
    if not db_file or db_file == ":memory:":
        return None
    try:
        resolved = os.path.realpath(db_file)
        st = os.stat(resolved)
    except OSError:
        return None

    # Bytes 24..44 of the SQLite header contain file_change_counter (24..28),
    # database size in pages (28..32), freelist info (32..40), and schema_cookie (40..44).
    db_hdr = _read_prefix(resolved, 44)
    if len(db_hdr) < 44:
        return None

    wal_path = f"{resolved}-wal"
    shm_path = f"{resolved}-shm"
    wal_token: tuple[Any, ...] | None = None
    shm_token: bytes = b""
    try:
        wst = os.stat(wal_path)
        # SQLite touches/recreates a 0-byte -wal on read-only WAL open without
        # writing any frames; an empty WAL (<= 32-byte header) carries no data.
        if wst.st_size > 32:
            wal_hdr = _read_prefix(wal_path, 32)
            if len(wal_hdr) < 32:
                return None
            # In WAL mode, a reused pre-allocated -wal file can accept commits
            # without changing st_size or wal_hdr; bytes 0..48 of -shm hold the
            # WalIndexHdr (mxFrame, aSalt, aCksum) which updates on every commit.
            # If -wal has data (> 32 bytes) but -shm is missing, bypass safely.
            shm_token = _read_prefix(shm_path, 48)
            if len(shm_token) < 48:
                return None
            wal_token = (wst.st_ino, wst.st_size, wal_hdr)
    except FileNotFoundError:
        wal_token = None
    except OSError:
        return None

    stamp = (
        st.st_ino,
        st.st_size,
        st.st_mtime_ns,
        db_hdr[24:44],
        wal_token,
        shm_token,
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
