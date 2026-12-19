"""Derived, bounded, rebuildable local SQLite cache for Lens analytics (T-1780 / T-1790).

Stores strictly body-free derived source caches in `<LENS_DATA_HOME>/analytics-cache.sqlite3`:
1. Parsed Codex rollout token-count rows keyed by `realpath` with `(mtime_ns, size,
   min_ts_ms, tail_sig, state_json)` for zero-reparse restarts, narrower-window reuse,
   and O(new_bytes) append-only tail resume.
2. Per-DB PACT episode spans and turn timestamps keyed by `realpath` with
   `(db_mtime_ns, db_size, wal_mtime_ns, wal_size, min_ts_ms, last_seq, last_ep_sync_ms)`
   supporting both exact fingerprint hits and O(delta) `seq > last_seq` live WAL delta reads.

Security & hygiene invariants:
- `0700` directory, `0600` database file, refuses symlinks (`O_NOFOLLOW` / `is_symlink`).
- Strictly bounded entry counts and byte sizes with LRU eviction.
- Self-healing on corruption: deletes and recreates without ever blocking analytics.
- Purely derived and safe to delete; NEVER a second source of truth.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any
import zlib

from lens.domains.analytics.pricing import analytics_config_path

_CACHE_WRITE_LOCK = threading.Lock()

MAX_PERSISTED_ROLLOUT_FILES = 1024
MAX_ROLLOUT_PAYLOAD_BYTES = 4 * 1024 * 1024
MAX_ROLLOUT_CACHE_TOTAL_BYTES = 32 * 1024 * 1024
MAX_PERSISTED_PACT_DBS = 64
MAX_PACT_PAYLOAD_BYTES = 4 * 1024 * 1024
MAX_PACT_CACHE_TOTAL_BYTES = 16 * 1024 * 1024
TAIL_SIG_BYTES = 32

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS codex_rollout_cache (
    realpath TEXT PRIMARY KEY,
    mtime_ns INTEGER NOT NULL,
    size INTEGER NOT NULL,
    min_ts_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    tail_sig BLOB NOT NULL DEFAULT X'',
    state_json TEXT NOT NULL DEFAULT '{}',
    payload BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_codex_rollout_cache_updated
    ON codex_rollout_cache (updated_at_ms ASC);

CREATE TABLE IF NOT EXISTS pact_db_cache (
    realpath TEXT PRIMARY KEY,
    db_mtime_ns INTEGER NOT NULL,
    db_size INTEGER NOT NULL,
    wal_mtime_ns INTEGER NOT NULL,
    wal_size INTEGER NOT NULL,
    min_ts_ms INTEGER NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_ep_sync_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL,
    payload BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pact_db_cache_updated
    ON pact_db_cache (updated_at_ms ASC);
"""


@dataclass(slots=True)
class CachedRolloutBlob:
    realpath: str
    mtime_ns: int
    size: int
    min_ts_ms: int
    tail_sig: bytes
    state: dict[str, Any]
    rows: list[list[Any]]


@dataclass(slots=True)
class CachedPactBlob:
    realpath: str
    db_mtime_ns: int
    db_size: int
    wal_mtime_ns: int
    wal_size: int
    min_ts_ms: int
    last_seq: int
    last_ep_sync_ms: int
    payload: dict[str, Any]


def default_analytics_cache_db_path(config_path: Path | None = None) -> Path:
    cfg = config_path if config_path is not None else analytics_config_path()
    return cfg.parent / "analytics-cache.sqlite3"


def _is_safe_path(path: Path) -> bool:
    try:
        if path.is_symlink() or path.parent.is_symlink():
            return False
        if path.exists() and not path.is_file():
            return False
    except OSError:
        return False
    return True


def _ensure_private_file(path: Path) -> bool:
    if not _is_safe_path(path):
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
        flags = os.O_CREAT | os.O_RDWR
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = os.open(str(path), flags, 0o600)
        os.close(fd)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return True
    except OSError:
        return False


def _unlink_corrupt(path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        target = Path(str(path) + suffix)
        try:
            if not target.is_symlink():
                target.unlink(missing_ok=True)
        except OSError:
            pass


def _ensure_cache_columns(conn: sqlite3.Connection) -> None:
    rc_cols = {
        str(r[1])
        for r in conn.execute("PRAGMA table_info(codex_rollout_cache)").fetchall()
    }
    if "tail_sig" not in rc_cols:
        conn.execute(
            "ALTER TABLE codex_rollout_cache ADD COLUMN tail_sig BLOB NOT NULL DEFAULT X''"
        )
    if "state_json" not in rc_cols:
        conn.execute(
            "ALTER TABLE codex_rollout_cache ADD COLUMN state_json TEXT NOT NULL DEFAULT '{}'"
        )
    pc_cols = {
        str(r[1])
        for r in conn.execute("PRAGMA table_info(pact_db_cache)").fetchall()
    }
    if "last_seq" not in pc_cols:
        conn.execute(
            "ALTER TABLE pact_db_cache ADD COLUMN last_seq INTEGER NOT NULL DEFAULT 0"
        )
    if "last_ep_sync_ms" not in pc_cols:
        conn.execute(
            "ALTER TABLE pact_db_cache ADD COLUMN last_ep_sync_ms INTEGER NOT NULL DEFAULT 0"
        )


def _open_cache_rw(path: Path) -> sqlite3.Connection | None:
    from lens.plugin.data import open_relational_handle

    if not _ensure_private_file(path):
        return None
    handle = open_relational_handle(
        owner_plugin="lens.analytics",
        slug="cache",
        tables=("pact_db_cache",),
        durability="rebuildable",
        storage_class="cache",
        retention="14d",
        path_override=Path(path),
    )
    for attempt in range(2):
        conn: sqlite3.Connection | None = None
        try:
            conn = handle.open(
                mode="rw",
                timeout=2.0,
                isolation_level="",
                synchronous="NORMAL",
                journal_mode="WAL",
            )
            conn.row_factory = sqlite3.Row
            conn.executescript(_SCHEMA_SQL)
            _ensure_cache_columns(conn)
            return conn
        except sqlite3.DatabaseError:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            if attempt == 0:
                _unlink_corrupt(path)
                if not _ensure_private_file(path):
                    return None
                continue
            return None
        except Exception:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            return None
    return None


def _open_cache_ro(path: Path) -> sqlite3.Connection | None:
    from lens.plugin.data import open_relational_handle

    if not _is_safe_path(path) or not path.is_file():
        return None
    try:
        handle = open_relational_handle(
            owner_plugin="lens.analytics",
            slug="cache",
            tables=("pact_db_cache",),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            path_override=Path(path),
        )
        conn = handle.open(mode="ro", timeout=2.0, isolation_level="")
        conn.row_factory = sqlite3.Row
        return conn
    except Exception:
        return None


def read_codex_rollout_cache_batch(
    requests: list[tuple[str, int, int, int]],
    *,
    cache_db_path: Path | None = None,
) -> dict[str, CachedRolloutBlob]:
    """Batch-read cached parsed Codex rollout rows.

    `requests` is a list of `(realpath, mtime_ns, size, floor_since_ms)`.
    Returns `{realpath: CachedRolloutBlob}` for entries whose `min_ts_ms <= floor_since_ms`
    and either exact `(mtime_ns, size)` match or append-only growth candidate.
    """
    if not requests or cache_db_path is None:
        return {}
    conn = _open_cache_ro(cache_db_path)
    if conn is None:
        return {}

    wanted = {rp: (mtime_ns, size, floor_ms) for rp, mtime_ns, size, floor_ms in requests}
    realpaths = list(wanted.keys())
    hits: dict[str, CachedRolloutBlob] = {}
    try:
        cols = {
            str(r[1])
            for r in conn.execute("PRAGMA table_info(codex_rollout_cache)").fetchall()
        }
        has_tail = "tail_sig" in cols and "state_json" in cols
        select_sql = (
            "SELECT realpath, mtime_ns, size, min_ts_ms, tail_sig, state_json, payload"
            if has_tail
            else "SELECT realpath, mtime_ns, size, min_ts_ms, X'' AS tail_sig, '{}' AS state_json, payload"
        )
        for offset in range(0, len(realpaths), 400):
            batch = realpaths[offset : offset + 400]
            marks = ",".join("?" for _ in batch)
            rows = conn.execute(
                f"{select_sql} FROM codex_rollout_cache WHERE realpath IN ({marks})",
                batch,
            ).fetchall()
            for r in rows:
                rp = str(r["realpath"])
                req = wanted.get(rp)
                if req is None:
                    continue
                exp_mtime_ns, exp_size, floor_ms = req
                c_mtime_ns = int(r["mtime_ns"])
                c_size = int(r["size"])
                c_min_ts = int(r["min_ts_ms"])
                if c_min_ts > floor_ms:
                    continue
                tail_sig = bytes(r["tail_sig"] or b"")
                is_exact = c_mtime_ns == exp_mtime_ns and c_size == exp_size
                is_append_candidate = (
                    exp_size > c_size
                    and c_size >= TAIL_SIG_BYTES
                    and len(tail_sig) == TAIL_SIG_BYTES
                )
                if not is_exact and not is_append_candidate:
                    continue
                try:
                    raw = zlib.decompress(bytes(r["payload"]))
                    decoded = json.loads(raw.decode("utf-8"))
                    if not isinstance(decoded, list):
                        continue
                    state_raw = json.loads(str(r["state_json"] or "{}"))
                    state = state_raw if isinstance(state_raw, dict) else {}
                except Exception:
                    continue
                hits[rp] = CachedRolloutBlob(
                    realpath=rp,
                    mtime_ns=c_mtime_ns,
                    size=c_size,
                    min_ts_ms=c_min_ts,
                    tail_sig=tail_sig,
                    state=state,
                    rows=decoded,
                )
    except Exception:
        return {}
    finally:
        conn.close()
    return hits


def write_codex_rollout_cache_batch(
    entries: list[tuple[str, int, int, int, bytes, dict[str, Any], list[list[Any]]]],
    *,
    cache_db_path: Path | None = None,
    now_ms: int | None = None,
) -> None:
    """Batch-write parsed Codex rollout rows into the bounded derived SQLite cache."""
    if not entries or cache_db_path is None:
        return
    with _CACHE_WRITE_LOCK:
        conn = _open_cache_rw(cache_db_path)
        if conn is None:
            return

        now = now_ms if now_ms is not None else int(time.time() * 1000)
        try:
            with conn:
                for rp, mtime_ns, size, min_ts_ms, tail_sig, state, compact_rows in entries:
                    try:
                        blob = zlib.compress(
                            json.dumps(compact_rows, separators=(",", ":")).encode("utf-8"),
                            level=1,
                        )
                        state_json = json.dumps(state, separators=(",", ":"))
                    except Exception:
                        continue
                    if len(blob) > MAX_ROLLOUT_PAYLOAD_BYTES:
                        continue
                    conn.execute(
                        """
                        INSERT INTO codex_rollout_cache (
                            realpath, mtime_ns, size, min_ts_ms, updated_at_ms, tail_sig, state_json, payload
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (realpath) DO UPDATE SET
                            mtime_ns = excluded.mtime_ns,
                            size = excluded.size,
                            min_ts_ms = CASE
                                WHEN codex_rollout_cache.mtime_ns = excluded.mtime_ns
                                 AND codex_rollout_cache.size = excluded.size
                                 AND codex_rollout_cache.min_ts_ms < excluded.min_ts_ms
                                THEN codex_rollout_cache.min_ts_ms
                                ELSE excluded.min_ts_ms
                            END,
                            tail_sig = excluded.tail_sig,
                            state_json = CASE
                                WHEN codex_rollout_cache.mtime_ns = excluded.mtime_ns
                                 AND codex_rollout_cache.size = excluded.size
                                 AND codex_rollout_cache.min_ts_ms < excluded.min_ts_ms
                                THEN codex_rollout_cache.state_json
                                ELSE excluded.state_json
                            END,
                            payload = CASE
                                WHEN codex_rollout_cache.mtime_ns = excluded.mtime_ns
                                 AND codex_rollout_cache.size = excluded.size
                                 AND codex_rollout_cache.min_ts_ms < excluded.min_ts_ms
                                THEN codex_rollout_cache.payload
                                ELSE excluded.payload
                            END,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (rp, mtime_ns, size, min_ts_ms, now, sqlite3.Binary(tail_sig), state_json, blob),
                    )
                rows = conn.execute(
                    "SELECT realpath, LENGTH(payload) AS sz FROM codex_rollout_cache ORDER BY updated_at_ms DESC"
                ).fetchall()
                keep_bytes = 0
                evict: list[str] = []
                for idx, r in enumerate(rows):
                    sz = int(r["sz"] or 0)
                    if idx < MAX_PERSISTED_ROLLOUT_FILES and (keep_bytes + sz) <= MAX_ROLLOUT_CACHE_TOTAL_BYTES:
                        keep_bytes += sz
                    else:
                        evict.append(str(r["realpath"]))
                if evict:
                    for off in range(0, len(evict), 400):
                        batch = evict[off : off + 400]
                        marks = ",".join("?" for _ in batch)
                        conn.execute(
                            f"DELETE FROM codex_rollout_cache WHERE realpath IN ({marks})",
                            batch,
                        )
        except Exception:
            pass
        finally:
            conn.close()


def read_pact_cache_batch(
    requests: list[tuple[str, int, int, int, int, int]],
    *,
    cache_db_path: Path | None = None,
) -> dict[str, CachedPactBlob]:
    """Batch-read cached body-free PACT activity per DB file.

    `requests` is `(realpath, db_mtime_ns, db_size, wal_mtime_ns, wal_size, floor_since_ms)`.
    Returns `{realpath: CachedPactBlob}` when `min_ts_ms <= floor_since_ms` and either:
    - exact file+WAL fingerprint matches (zero PACT DB opens needed), OR
    - `last_seq > 0` so the caller can perform an O(delta) `seq > last_seq` live WAL catch-up.
    """
    if not requests or cache_db_path is None:
        return {}
    conn = _open_cache_ro(cache_db_path)
    if conn is None:
        return {}

    wanted = {
        rp: (db_m, db_s, wal_m, wal_s, floor_ms)
        for rp, db_m, db_s, wal_m, wal_s, floor_ms in requests
    }
    realpaths = list(wanted.keys())
    hits: dict[str, CachedPactBlob] = {}
    try:
        cols = {
            str(r[1])
            for r in conn.execute("PRAGMA table_info(pact_db_cache)").fetchall()
        }
        has_delta = "last_seq" in cols and "last_ep_sync_ms" in cols
        select_sql = (
            "SELECT realpath, db_mtime_ns, db_size, wal_mtime_ns, wal_size, min_ts_ms, last_seq, last_ep_sync_ms, payload"
            if has_delta
            else "SELECT realpath, db_mtime_ns, db_size, wal_mtime_ns, wal_size, min_ts_ms, 0 AS last_seq, 0 AS last_ep_sync_ms, payload"
        )
        for offset in range(0, len(realpaths), 400):
            batch = realpaths[offset : offset + 400]
            marks = ",".join("?" for _ in batch)
            rows = conn.execute(
                f"{select_sql} FROM pact_db_cache WHERE realpath IN ({marks})",
                batch,
            ).fetchall()
            for r in rows:
                rp = str(r["realpath"])
                req = wanted.get(rp)
                if req is None:
                    continue
                exp_dm, exp_ds, exp_wm, exp_ws, floor_ms = req
                c_dm = int(r["db_mtime_ns"])
                c_ds = int(r["db_size"])
                c_wm = int(r["wal_mtime_ns"])
                c_ws = int(r["wal_size"])
                c_min = int(r["min_ts_ms"])
                c_seq = int(r["last_seq"] or 0)
                c_ep_sync = int(r["last_ep_sync_ms"] or 0)
                if c_min > floor_ms:
                    continue
                is_exact = (c_dm == exp_dm and c_ds == exp_ds and c_wm == exp_wm and c_ws == exp_ws)
                is_delta_candidate = c_seq > 0
                if not is_exact and not is_delta_candidate:
                    continue
                try:
                    decoded = json.loads(zlib.decompress(bytes(r["payload"])).decode("utf-8"))
                    if not isinstance(decoded, dict):
                        continue
                except Exception:
                    continue
                hits[rp] = CachedPactBlob(
                    realpath=rp,
                    db_mtime_ns=c_dm,
                    db_size=c_ds,
                    wal_mtime_ns=c_wm,
                    wal_size=c_ws,
                    min_ts_ms=c_min,
                    last_seq=c_seq,
                    last_ep_sync_ms=c_ep_sync,
                    payload=decoded,
                )
    except Exception:
        return {}
    finally:
        conn.close()
    return hits


def write_pact_cache_batch(
    entries: list[tuple[str, int, int, int, int, int, int, int, dict[str, Any]]],
    *,
    cache_db_path: Path | None = None,
    now_ms: int | None = None,
) -> None:
    """Batch-write body-free PACT activity per DB file into the bounded derived SQLite cache.

    Each entry is `(realpath, db_m, db_s, wal_m, wal_s, min_ts_ms, last_seq, last_ep_sync_ms, payload_obj)`.
    """
    if not entries or cache_db_path is None:
        return
    with _CACHE_WRITE_LOCK:
        conn = _open_cache_rw(cache_db_path)
        if conn is None:
            return

        now = now_ms if now_ms is not None else int(time.time() * 1000)
        try:
            with conn:
                for rp, db_m, db_s, wal_m, wal_s, min_ts_ms, last_seq, last_ep_sync_ms, payload_obj in entries:
                    try:
                        blob = zlib.compress(
                            json.dumps(payload_obj, separators=(",", ":")).encode("utf-8"),
                            level=1,
                        )
                    except Exception:
                        continue
                    if len(blob) > MAX_PACT_PAYLOAD_BYTES:
                        continue
                    conn.execute(
                        """
                        INSERT INTO pact_db_cache (
                            realpath, db_mtime_ns, db_size, wal_mtime_ns, wal_size,
                            min_ts_ms, last_seq, last_ep_sync_ms, updated_at_ms, payload
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (realpath) DO UPDATE SET
                            db_mtime_ns = excluded.db_mtime_ns,
                            db_size = excluded.db_size,
                            wal_mtime_ns = excluded.wal_mtime_ns,
                            wal_size = excluded.wal_size,
                            min_ts_ms = CASE
                                WHEN pact_db_cache.db_mtime_ns = excluded.db_mtime_ns
                                 AND pact_db_cache.db_size = excluded.db_size
                                 AND pact_db_cache.wal_mtime_ns = excluded.wal_mtime_ns
                                 AND pact_db_cache.wal_size = excluded.wal_size
                                 AND pact_db_cache.min_ts_ms < excluded.min_ts_ms
                                THEN pact_db_cache.min_ts_ms
                                ELSE excluded.min_ts_ms
                            END,
                            last_seq = CASE
                                WHEN pact_db_cache.db_mtime_ns = excluded.db_mtime_ns
                                 AND pact_db_cache.db_size = excluded.db_size
                                 AND pact_db_cache.wal_mtime_ns = excluded.wal_mtime_ns
                                 AND pact_db_cache.wal_size = excluded.wal_size
                                 AND pact_db_cache.min_ts_ms < excluded.min_ts_ms
                                THEN pact_db_cache.last_seq
                                ELSE excluded.last_seq
                            END,
                            last_ep_sync_ms = CASE
                                WHEN pact_db_cache.db_mtime_ns = excluded.db_mtime_ns
                                 AND pact_db_cache.db_size = excluded.db_size
                                 AND pact_db_cache.wal_mtime_ns = excluded.wal_mtime_ns
                                 AND pact_db_cache.wal_size = excluded.wal_size
                                 AND pact_db_cache.min_ts_ms < excluded.min_ts_ms
                                THEN pact_db_cache.last_ep_sync_ms
                                ELSE excluded.last_ep_sync_ms
                            END,
                            payload = CASE
                                WHEN pact_db_cache.db_mtime_ns = excluded.db_mtime_ns
                                 AND pact_db_cache.db_size = excluded.db_size
                                 AND pact_db_cache.wal_mtime_ns = excluded.wal_mtime_ns
                                 AND pact_db_cache.wal_size = excluded.wal_size
                                 AND pact_db_cache.min_ts_ms < excluded.min_ts_ms
                                THEN pact_db_cache.payload
                                ELSE excluded.payload
                            END,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (rp, db_m, db_s, wal_m, wal_s, min_ts_ms, last_seq, last_ep_sync_ms, now, blob),
                    )
                rows = conn.execute(
                    "SELECT realpath, LENGTH(payload) AS sz FROM pact_db_cache ORDER BY updated_at_ms DESC"
                ).fetchall()
                keep_bytes = 0
                evict: list[str] = []
                for idx, r in enumerate(rows):
                    sz = int(r["sz"] or 0)
                    if idx < MAX_PERSISTED_PACT_DBS and (keep_bytes + sz) <= MAX_PACT_CACHE_TOTAL_BYTES:
                        keep_bytes += sz
                    else:
                        evict.append(str(r["realpath"]))
                if evict:
                    marks = ",".join("?" for _ in evict)
                    conn.execute(f"DELETE FROM pact_db_cache WHERE realpath IN ({marks})", evict)
        except Exception:
            pass
        finally:
            conn.close()
