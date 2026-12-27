"""Host-only SQLite storage engine for the Lens Plugin Data Layer (C24).

This module is the SOLE owner of ``sqlite3``, ``.db`` paths, PRAGMAs, locks,
migrations, and SQL execution inside ``lens/plugin/data/``. Nothing outside
``lens/plugin/data/`` receives raw connections, SQL strings, or ``.db`` paths.
"""

from __future__ import annotations

import contextlib
try:
    import fcntl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]
try:
    import msvcrt  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None  # type: ignore[assignment]
import hashlib
import json
import math
import os
import re
import sqlite3
import struct
import threading
import time
import uuid
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Iterator

from lens.appspace import resolve_lens_data_home
from lens.plugin.data.declarations import (
    COLLECTION_NAME_RE,
    FIELD_NAME_RE,
    CollectionDecl,
    ExportDecl,
    FileDecl,
    StoreDecl,
    is_kernel_compatible,
    registry_db_path,
    store_db_path,
)
from lens.plugin.data.errors import (
    CollectionNotFoundError,
    DataAccessDeniedError,
    DataLayerError,
    ImmutableEventError,
    InvalidFilterError,
    RevisionConflictError,
    StoreNotFoundError,
)
from lens.plugin.data.models import (
    AuditEvent,
    RegisteredCollectionInfo,
    RegisteredFileInfo,
    RegisteredStoreInfo,
    RetentionPruneReport,
    SearchHit,
    StoreCheckReport,
    VectorHit,
    generate_record_id,
)
from lens.plugin.data.query import ExtFilter, Filter, OrderBy, validate_field_path
# Lazy structured-event emitter so importing lens.plugin.data from audit-hooked
# standalone CLIs (e.g. lens_thread) never triggers socket.gethostname() at import time.
emit_lens_nexus_event: Any = None


def _emit_data_event(**kwargs: Any) -> None:
    fn = emit_lens_nexus_event
    if fn is None:
        try:
            from lens.trace_context import emit_lens_nexus_event as _real

            fn = _real
        except Exception:
            return
    try:
        fn(**kwargs)
    except Exception:
        pass

_RECORD_SYSTEM_COLS = {
    "id": "id",
    "revision": "revision",
    "created_at": "created_at",
    "updated_at": "updated_at",
}

_LINK_SYSTEM_COLS = {
    "id": "id",
    "from_id": "from_id",
    "to.type": "to_type",
    "to.ref": "to_ref",
    "to.version": "to_version",
    "to_type": "to_type",
    "to_ref": "to_ref",
    "to_version": "to_version",
    "kind": "kind",
    "state": "state",
    "revision": "revision",
    "created_at": "created_at",
    "updated_at": "updated_at",
}

_EVENT_SYSTEM_COLS = {
    "id": "id",
    "subject_kind": "subject_kind",
    "subject_id": "subject_id",
    "kind": "kind",
    "at": "at",
    "by": "by_actor",
    "body": "body",
    "idempotency_key": "idempotency_key",
}


def _ensure_private_dir(path: Path) -> None:
    if path.is_symlink():
        raise DataLayerError(f"refusing symlink data directory {path}")
    if path.exists() and not path.is_dir():
        raise DataLayerError(f"refusing non-directory data path {path}")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    # The data home itself may be a folder shared on purpose: the start decides about it.
    if os.name == "posix" and os.path.abspath(path) != os.path.abspath(resolve_lens_data_home()):
        os.chmod(path, 0o700)


def _chmod_private_file(path: Path) -> None:
    if os.name == "posix" and path.exists() and not path.is_symlink():
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def _refuse_symlink_file(path: Path) -> None:
    if path.is_symlink():
        raise DataLayerError(f"refusing symlink database file {path}")


def _table_name(base: str, collection: str) -> str:
    if not COLLECTION_NAME_RE.fullmatch(collection):
        raise CollectionNotFoundError(f'invalid collection name "{collection}"')
    prefix = "kv_" if base == "LensKV" else "col_"
    return f"{prefix}{collection}"


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _index_name(collection: str, fields: tuple[str, ...], unique: bool) -> str:
    digest = hashlib.sha256(f"{collection}:{','.join(fields)}:{int(unique)}".encode("utf-8")).hexdigest()[:12]
    kind = "uniq" if unique else "idx"
    return f"{kind}_{collection}_{digest}"


def _column_expr(base: str, field_path: str) -> str:
    clean = validate_field_path(field_path)
    if base == "LensRecord":
        if clean in _RECORD_SYSTEM_COLS:
            return f"t.{_RECORD_SYSTEM_COLS[clean]}"
        return f"json_extract(t.data_json, '$.{clean}')"
    if base == "LensLink":
        if clean in _LINK_SYSTEM_COLS:
            return f"t.{_LINK_SYSTEM_COLS[clean]}"
        return f"json_extract(t.data_json, '$.{clean}')"
    if base == "LensEvent":
        if clean in _EVENT_SYSTEM_COLS:
            return f"t.{_EVENT_SYSTEM_COLS[clean]}"
        if clean.startswith("payload."):
            sub = clean[len("payload."):]
            return f"json_extract(t.payload_json, '$.{sub}')"
        return f"json_extract(t.payload_json, '$.{clean}')"
    raise InvalidFilterError(f'collection base "{base}" does not support structured queries')


def _index_column_expr(base: str, field_name: str) -> str:
    if not FIELD_NAME_RE.fullmatch(field_name):
        raise InvalidFilterError(f'invalid index field "{field_name}"')
    if base == "LensRecord" and field_name in _RECORD_SYSTEM_COLS:
        return _RECORD_SYSTEM_COLS[field_name]
    if base == "LensLink" and field_name in _LINK_SYSTEM_COLS:
        return _LINK_SYSTEM_COLS[field_name]
    if base == "LensEvent" and field_name in _EVENT_SYSTEM_COLS:
        return _EVENT_SYSTEM_COLS[field_name]
    json_col = "payload_json" if base == "LensEvent" else "data_json"
    return f"json_extract({json_col}, '$.{field_name}')"


def _compile_where(
    base: str,
    collection: str,
    filters: list[Filter] | tuple[Filter, ...] | None,
    ext_filters: list[ExtFilter] | tuple[ExtFilter, ...] | None,
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    for flt in filters or ():
        expr = _column_expr(base, flt.field)
        if flt.op == "eq":
            if flt.value is None:
                clauses.append(f"{expr} IS NULL")
            else:
                clauses.append(f"{expr} = ?")
                params.append(flt.value)
        elif flt.op == "ne":
            if flt.value is None:
                clauses.append(f"{expr} IS NOT NULL")
            else:
                clauses.append(f"({expr} IS NULL OR {expr} != ?)")
                params.append(flt.value)
        elif flt.op == "in":
            seq = list(flt.value)
            if not seq:
                clauses.append("0 = 1")
            else:
                placeholders = ", ".join("?" for _ in seq)
                clauses.append(f"{expr} IN ({placeholders})")
                params.extend(seq)
        elif flt.op == "gt":
            clauses.append(f"{expr} > ?")
            params.append(flt.value)
        elif flt.op == "gte":
            clauses.append(f"{expr} >= ?")
            params.append(flt.value)
        elif flt.op == "lt":
            clauses.append(f"{expr} < ?")
            params.append(flt.value)
        elif flt.op == "lte":
            clauses.append(f"{expr} <= ?")
            params.append(flt.value)
        elif flt.op == "prefix":
            clauses.append(f"CAST({expr} AS TEXT) LIKE ? ESCAPE '\\'")
            params.append(f"{_escape_like(str(flt.value))}%")
        elif flt.op == "contains":
            clauses.append(f"INSTR(LOWER(CAST({expr} AS TEXT)), LOWER(?)) > 0")
            params.append(str(flt.value))
        else:
            raise InvalidFilterError(f'unsupported filter operator "{flt.op}"')

    for ext in ext_filters or ():
        if ext.op == "eq":
            clauses.append(
                "EXISTS (SELECT 1 FROM _lens_ext_index ei "
                "WHERE ei.collection = ? AND ei.entity_id = t.id "
                "AND ei.plugin_id = ? AND ei.path = ? AND ei.value_text = ?)"
            )
            params.extend([collection, ext.plugin_id, ext.path, _stringify_index_value(ext.value)])
        elif ext.op == "ne":
            clauses.append(
                "EXISTS (SELECT 1 FROM _lens_ext_index ei "
                "WHERE ei.collection = ? AND ei.entity_id = t.id "
                "AND ei.plugin_id = ? AND ei.path = ? AND ei.value_text != ?)"
            )
            params.extend([collection, ext.plugin_id, ext.path, _stringify_index_value(ext.value)])
        elif ext.op == "in":
            seq = [_stringify_index_value(v) for v in ext.value]
            if not seq:
                clauses.append("0 = 1")
            else:
                placeholders = ", ".join("?" for _ in seq)
                clauses.append(
                    "EXISTS (SELECT 1 FROM _lens_ext_index ei "
                    "WHERE ei.collection = ? AND ei.entity_id = t.id "
                    f"AND ei.plugin_id = ? AND ei.path = ? AND ei.value_text IN ({placeholders}))"
                )
                params.extend([collection, ext.plugin_id, ext.path, *seq])
        elif ext.op == "prefix":
            clauses.append(
                "EXISTS (SELECT 1 FROM _lens_ext_index ei "
                "WHERE ei.collection = ? AND ei.entity_id = t.id "
                "AND ei.plugin_id = ? AND ei.path = ? "
                "AND ei.value_text LIKE ? ESCAPE '\\')"
            )
            params.extend([collection, ext.plugin_id, ext.path, f"{_escape_like(str(ext.value))}%"])
        else:
            raise InvalidFilterError(f'unsupported extension filter operator "{ext.op}"')

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    return where_sql, params


def _stringify_index_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return ""
    return str(value)


def _extract_dotted(payload: dict[str, Any], path: str) -> Any:
    current: Any = payload
    for part in path.split("."):
        if not isinstance(current, dict) or part not in current:
            return None
        current = current[part]
    return current


@dataclass
class _StoreRuntimeMeta:
    store_id: str
    owner_plugin: str
    slug: str
    db_path: Path
    durability: str
    collections: dict[str, CollectionDecl]
    exports: dict[str, ExportDecl]
    manifest_hash: str
    schema_version: int
    state: str
    storage_class: str = "durable"
    retention: str = "keep"
    shared_access: str = "none"
    kernel_range: str = ""
    tables: tuple[str, ...] = ()


_RETENTION_SECONDS: dict[str, float] = {
    "24h": 24.0 * 3600.0,
    "14d": 14.0 * 24.0 * 3600.0,
}

_LEGACY_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _pack_vector(values: list[float] | tuple[float, ...]) -> tuple[bytes, float]:
    if not values:
        raise DataLayerError("vector cannot be empty")
    floats = [float(v) for v in values]
    norm = math.sqrt(sum(v * v for v in floats))
    packed = struct.pack(f"<{len(floats)}f", *floats)
    return packed, norm


def _unpack_vector(blob: bytes) -> tuple[float, ...]:
    count = len(blob) // 4
    return struct.unpack(f"<{count}f", blob)


def _cosine_similarity(
    a: list[float] | tuple[float, ...],
    norm_a: float,
    b: tuple[float, ...],
    norm_b: float,
) -> float:
    if len(a) != len(b) or norm_a <= 0.0 or norm_b <= 0.0:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (norm_a * norm_b)


def _flock_fd(fd: int, *, exclusive: bool = True, nonblocking: bool = False) -> None:
    if fcntl is not None:
        flags = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        if nonblocking:
            flags |= fcntl.LOCK_NB
        fcntl.flock(fd, flags)
        return
    if msvcrt is not None:
        # Windows msvcrt.locking locks byte 0 exclusively; ensure at least 1 byte exists.
        if os.fstat(fd).st_size == 0:
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, b"\0")
        os.lseek(fd, 0, os.SEEK_SET)
        mode = msvcrt.LK_NBLCK if nonblocking else msvcrt.LK_LOCK
        try:
            msvcrt.locking(fd, mode, 1)
        except OSError as exc:
            if nonblocking:
                raise BlockingIOError(str(exc)) from exc
            raise


def _funlock_fd(fd: int) -> None:
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return
    if msvcrt is not None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)


class _ProcessFileLock:
    """In-process RLock + cross-process file lock for single-writer SQLite safety."""

    def __init__(self, lock_path: Path) -> None:
        self._lock_path = lock_path
        self._thread_lock = threading.RLock()
        self._depth = 0
        self._fd: int | None = None

    @contextlib.contextmanager
    def acquire(self) -> Iterator[None]:
        with self._thread_lock:
            if self._depth == 0:
                _ensure_private_dir(self._lock_path.parent)
                _refuse_symlink_file(self._lock_path)
                flags = os.O_CREAT | os.O_RDWR
                fd = os.open(str(self._lock_path), flags, 0o600)
                try:
                    _chmod_private_file(self._lock_path)
                    _flock_fd(fd, exclusive=True)
                except BaseException:
                    os.close(fd)
                    raise
                self._fd = fd
            self._depth += 1
            try:
                yield
            finally:
                self._depth -= 1
                if self._depth == 0 and self._fd is not None:
                    fd = self._fd
                    self._fd = None
                    try:
                        _funlock_fd(fd)
                    finally:
                        os.close(fd)


class _LegacyLockedConnection(sqlite3.Connection):
    """``sqlite3.Connection`` subclass that holds a shared file lock on the
    legacy store's open-lock file until ``close()`` so startup adoption refuses
    while any handle to the legacy DB is still open."""

    _legacy_lock_fd: int | None = None

    def attach_legacy_lock_fd(self, fd: int) -> None:
        self._legacy_lock_fd = fd

    def _release_legacy_lock(self) -> None:
        fd = self._legacy_lock_fd
        if fd is not None:
            self._legacy_lock_fd = None
            with contextlib.suppress(OSError):
                _funlock_fd(fd)
            with contextlib.suppress(OSError):
                os.close(fd)

    def close(self) -> None:
        try:
            super().close()
        finally:
            self._release_legacy_lock()

    def __del__(self) -> None:
        self._release_legacy_lock()


def _legacy_open_lock_path(candidate: Path) -> Path:
    return candidate.parent / f".{candidate.name}.open.lock"


class SQLiteDataEngine:
    """Internal host SQLite manager behind ``DataLayer`` (default local-first ``StorageBackend``)."""

    backend_kind: str = "sqlite"
    implemented: bool = True
    fts_strategy: str = "sqlite_like_json"
    vector_strategy: str = "sqlite_cosine"

    def __init__(self, data_root: Path) -> None:
        self._data_root = data_root.expanduser()
        self._registry_path = registry_db_path(self._data_root)
        self._locks_guard = threading.Lock()
        self._locks: dict[Path, _ProcessFileLock] = {}
        self._stores_guard = threading.RLock()
        self._stores: dict[str, _StoreRuntimeMeta] = {}
        self._ext_index_paths: dict[tuple[str, str, str], set[str]] = {}
        self._startup_adoption_lock = threading.Lock()
        self._startup_adoption_done = False
        self._init_registry()
        self._load_registry_cache()

    def _lock_for(self, db_path: Path) -> _ProcessFileLock:
        lock_file = db_path.parent / f".{db_path.name}.lock"
        key = lock_file.parent.resolve(strict=False) / lock_file.name
        with self._locks_guard:
            lock = self._locks.get(key)
            if lock is None:
                lock = _ProcessFileLock(lock_file)
                self._locks[key] = lock
            return lock

    def _open_conn(self, db_path: Path) -> sqlite3.Connection:
        _ensure_private_dir(db_path.parent)
        _refuse_symlink_file(db_path)
        conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")
        _chmod_private_file(db_path)
        _chmod_private_file(Path(f"{db_path}-wal"))
        _chmod_private_file(Path(f"{db_path}-shm"))
        return conn

    def _init_registry(self) -> None:
        with self._lock_for(self._registry_path).acquire():
            conn = self._open_conn(self._registry_path)
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS stores (
                        store_id TEXT PRIMARY KEY,
                        owner_plugin TEXT NOT NULL,
                        slug TEXT NOT NULL,
                        path TEXT NOT NULL,
                        schema_version INTEGER NOT NULL DEFAULT 1,
                        durability TEXT NOT NULL,
                        datatypes_json TEXT NOT NULL,
                        indexes_json TEXT NOT NULL,
                        exports_json TEXT NOT NULL DEFAULT '[]',
                        collections_meta_json TEXT NOT NULL DEFAULT '[]',
                        state TEXT NOT NULL DEFAULT 'active',
                        registered_at REAL NOT NULL,
                        updated_at REAL NOT NULL,
                        manifest_hash TEXT NOT NULL
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS audit_log (
                        id TEXT PRIMARY KEY,
                        at REAL NOT NULL,
                        caller_plugin TEXT NOT NULL,
                        actor TEXT NOT NULL,
                        store_id TEXT NOT NULL,
                        collection TEXT NOT NULL,
                        op TEXT NOT NULL,
                        entity_ids_json TEXT NOT NULL,
                        detail TEXT NOT NULL DEFAULT ''
                    )
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log(at DESC)"
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_audit_log_store ON audit_log(store_id, at DESC)"
                )
                conn.execute(
                    """
                    CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_update
                    BEFORE UPDATE ON audit_log
                    BEGIN
                        SELECT RAISE(ABORT, 'audit_log rows are immutable');
                    END
                    """
                )
                conn.execute(
                    """
                    CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_delete
                    BEFORE DELETE ON audit_log
                    BEGIN
                        SELECT RAISE(ABORT, 'audit_log rows are immutable');
                    END
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS grants (
                        caller_plugin TEXT NOT NULL,
                        store_id TEXT NOT NULL,
                        mode TEXT NOT NULL,
                        allowed INTEGER NOT NULL,
                        updated_at REAL NOT NULL,
                        PRIMARY KEY (caller_plugin, store_id, mode)
                    )
                    """
                )
                # additive unified storage registry columns + catalog tables.
                store_cols = {r[1] for r in conn.execute("PRAGMA table_info(stores)").fetchall()}
                for col_name, col_ddl in (
                    ("storage_class", "TEXT NOT NULL DEFAULT 'durable'"),
                    ("retention", "TEXT NOT NULL DEFAULT 'keep'"),
                    ("shared_access", "TEXT NOT NULL DEFAULT 'none'"),
                    ("backend_kind", "TEXT NOT NULL DEFAULT 'sqlite'"),
                    ("kernel_range", "TEXT NOT NULL DEFAULT ''"),
                    ("tables_json", "TEXT NOT NULL DEFAULT '[]'"),
                ):
                    if col_name not in store_cols:
                        conn.execute(f"ALTER TABLE stores ADD COLUMN {col_name} {col_ddl}")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS storage_collections (
                        store_id TEXT NOT NULL,
                        owner_plugin TEXT NOT NULL,
                        collection TEXT NOT NULL,
                        base TEXT NOT NULL,
                        retention TEXT NOT NULL DEFAULT 'keep',
                        shared_access TEXT NOT NULL DEFAULT 'none',
                        vector_dim INTEGER,
                        schema_version INTEGER NOT NULL DEFAULT 1,
                        updated_at REAL NOT NULL,
                        PRIMARY KEY (store_id, collection)
                    )
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS storage_files (
                        owner_plugin TEXT NOT NULL,
                        name TEXT NOT NULL,
                        storage_class TEXT NOT NULL,
                        retention TEXT NOT NULL DEFAULT 'keep',
                        description TEXT NOT NULL DEFAULT '',
                        state TEXT NOT NULL DEFAULT 'active',
                        registered_at REAL NOT NULL,
                        updated_at REAL NOT NULL,
                        PRIMARY KEY (owner_plugin, name)
                    )
                    """
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def _load_registry_cache(self) -> None:
        conn = self._open_conn(self._registry_path)
        try:
            rows = conn.execute("SELECT * FROM stores").fetchall()
        finally:
            conn.close()
        with self._stores_guard:
            for row in rows:
                cols = _deserialize_collections(row["collections_meta_json"], row["datatypes_json"], row["indexes_json"])
                exps = _deserialize_exports(row["exports_json"])
                keys = set(row.keys())
                raw_tables = json.loads(row["tables_json"]) if "tables_json" in keys and row["tables_json"] else []
                owner_plugin = row["owner_plugin"]
                slug = row["slug"]
                resolved_path = Path(row["path"])
                if owner_plugin != "core" and resolved_path in self._legacy_candidate_paths(owner_plugin, slug):
                    canonical = store_db_path(self._data_root, owner_plugin, slug)
                    if canonical.exists():
                        resolved_path = canonical
                self._stores[row["store_id"]] = _StoreRuntimeMeta(
                    store_id=row["store_id"],
                    owner_plugin=owner_plugin,
                    slug=slug,
                    db_path=resolved_path,
                    durability=row["durability"],
                    collections={c.name: c for c in cols},
                    exports={e.name: e for e in exps},
                    manifest_hash=row["manifest_hash"],
                    schema_version=int(row["schema_version"]),
                    state=row["state"],
                    storage_class=str(row["storage_class"]) if "storage_class" in keys and row["storage_class"] else "durable",
                    retention=str(row["retention"]) if "retention" in keys and row["retention"] else "keep",
                    shared_access=str(row["shared_access"]) if "shared_access" in keys and row["shared_access"] else "none",
                    kernel_range=str(row["kernel_range"]) if "kernel_range" in keys and row["kernel_range"] else "",
                    tables=tuple(str(t) for t in raw_tables),
                )

    # -- registration & migrations -----------------------------------------

    def register_store(
        self,
        owner_plugin: str,
        store: StoreDecl,
        manifest_hash: str,
        *,
        kernel_range: str | None = "",
        path_override: Path | None = None,
        extra_indexes: dict[str, list[tuple[tuple[str, ...], bool]]] | None = None,
    ) -> RegisteredStoreInfo:
        kernel_range = (kernel_range or "").strip()
        db_path = (
            path_override.expanduser()
            if path_override is not None
            else store_db_path(self._data_root, owner_plugin, store.slug)
        )
        if path_override is None and owner_plugin != "core" and not db_path.exists():
            db_path = self._adopt_legacy_plugin_sqlite(owner_plugin, store.slug, db_path)
        now = time.time()
        schema_version = max(1, int(store.schema_version))
        if store.collections:
            with self._lock_for(db_path).acquire():
                conn = self._open_conn(db_path)
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    schema_version = max(
                        schema_version,
                        self._apply_store_migrations(
                            conn,
                            store_id=store.store_id,
                            owner_plugin=owner_plugin,
                            store=store,
                            manifest_hash=manifest_hash,
                            now=now,
                            extra_indexes=extra_indexes or {},
                        ),
                    )
                    conn.execute("COMMIT")
                except BaseException:
                    conn.execute("ROLLBACK")
                    raise
                finally:
                    conn.close()
        else:
            with self._stores_guard:
                prev_meta = self._stores.get(store.store_id)
                if prev_meta is not None:
                    schema_version = max(schema_version, prev_meta.schema_version)

        datatypes = {c.name: c.base for c in store.collections}
        indexes_map = {c.name: [list(idx) for idx in c.indexes] for c in store.collections}
        cols_meta = [
            {
                "name": c.name,
                "base": c.base,
                "extensible": c.extensible,
                "indexes": [list(idx) for idx in c.indexes],
                "writable_by": list(c.writable_by) if c.writable_by is not None else None,
                "immutable_delete_kinds": list(c.immutable_delete_kinds),
                "retention": c.retention,
                "vector_dim": c.vector_dim,
            }
            for c in store.collections
        ]
        exports_meta = [
            {
                "name": e.name,
                "collection": e.collection,
                "mode": e.mode,
                "allow": list(e.allow),
            }
            for e in store.exports
        ]

        with self._lock_for(self._registry_path).acquire():
            if path_override is None and owner_plugin != "core":
                canonical_target = store_db_path(self._data_root, owner_plugin, store.slug)
                if db_path != canonical_target and canonical_target.exists():
                    db_path = canonical_target
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                existing = reg.execute(
                    "SELECT registered_at, manifest_hash, schema_version FROM stores WHERE store_id = ?",
                    (store.store_id,),
                ).fetchone()
                reg_at = float(existing["registered_at"]) if existing else now
                is_new_or_changed = existing is None or str(existing["manifest_hash"]) != manifest_hash
                if existing is not None and not store.collections:
                    schema_version = max(schema_version, int(existing["schema_version"]))
                reg.execute(
                    """
                    INSERT INTO stores (
                        store_id, owner_plugin, slug, path, schema_version, durability,
                        datatypes_json, indexes_json, exports_json, collections_meta_json,
                        state, registered_at, updated_at, manifest_hash,
                        storage_class, retention, shared_access, backend_kind, kernel_range, tables_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(store_id) DO UPDATE SET
                        owner_plugin = excluded.owner_plugin,
                        slug = excluded.slug,
                        path = excluded.path,
                        schema_version = excluded.schema_version,
                        durability = excluded.durability,
                        datatypes_json = excluded.datatypes_json,
                        indexes_json = excluded.indexes_json,
                        exports_json = excluded.exports_json,
                        collections_meta_json = excluded.collections_meta_json,
                        state = 'active',
                        updated_at = excluded.updated_at,
                        manifest_hash = excluded.manifest_hash,
                        storage_class = excluded.storage_class,
                        retention = excluded.retention,
                        shared_access = excluded.shared_access,
                        backend_kind = excluded.backend_kind,
                        kernel_range = excluded.kernel_range,
                        tables_json = excluded.tables_json
                    """,
                    (
                        store.store_id,
                        owner_plugin,
                        store.slug,
                        str(db_path),
                        schema_version,
                        store.durability,
                        json.dumps(datatypes, sort_keys=True),
                        json.dumps(indexes_map, sort_keys=True),
                        json.dumps(exports_meta, sort_keys=True),
                        json.dumps(cols_meta, sort_keys=True),
                        reg_at,
                        now,
                        manifest_hash,
                        store.storage_class,
                        store.retention,
                        store.shared_access,
                        self.backend_kind,
                        kernel_range,
                        json.dumps(list(store.tables)),
                    ),
                )
                reg.execute("DELETE FROM storage_collections WHERE store_id = ?", (store.store_id,))
                for c in store.collections:
                    eff_ret = c.retention or store.retention or "keep"
                    reg.execute(
                        """
                        INSERT INTO storage_collections (
                            store_id, owner_plugin, collection, base, retention,
                            shared_access, vector_dim, schema_version, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            store.store_id,
                            owner_plugin,
                            c.name,
                            c.base,
                            eff_ret,
                            store.shared_access,
                            c.vector_dim,
                            schema_version,
                            now,
                        ),
                    )
                for tbl in store.tables:
                    if tbl in datatypes:
                        continue
                    reg.execute(
                        """
                        INSERT INTO storage_collections (
                            store_id, owner_plugin, collection, base, retention,
                            shared_access, vector_dim, schema_version, updated_at
                        ) VALUES (?, ?, ?, 'relational', ?, ?, NULL, ?, ?)
                        """,
                        (
                            store.store_id,
                            owner_plugin,
                            tbl,
                            store.retention or "keep",
                            store.shared_access,
                            schema_version,
                            now,
                        ),
                    )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()

        meta = _StoreRuntimeMeta(
            store_id=store.store_id,
            owner_plugin=owner_plugin,
            slug=store.slug,
            db_path=db_path,
            durability=store.durability,
            collections={c.name: c for c in store.collections},
            exports={e.name: e for e in store.exports},
            manifest_hash=manifest_hash,
            schema_version=schema_version,
            state="active",
            storage_class=store.storage_class,
            retention=store.retention,
            shared_access=store.shared_access,
            kernel_range=kernel_range,
            tables=store.tables,
        )
        with self._stores_guard:
            self._stores[store.store_id] = meta

        if is_new_or_changed:
            _emit_data_event(
                component="lens.plugin.data",
                event="data.store.registered",
                level="info",
                outcome="ok",
                summary=f"Registered storage {store.store_id} (owner={owner_plugin}, class={store.storage_class}, retention={store.retention})",
                data={
                    "store_id": store.store_id,
                    "owner_plugin": owner_plugin,
                    "storage_class": store.storage_class,
                    "retention": store.retention,
                    "shared_access": store.shared_access,
                    "backend_kind": self.backend_kind,
                    "schema_version": schema_version,
                    "collections": sorted(datatypes.keys()),
                    "tables": list(store.tables),
                },
            )

        return RegisteredStoreInfo(
            store_id=store.store_id,
            owner_plugin=owner_plugin,
            slug=store.slug,
            schema_version=schema_version,
            durability=store.durability,
            datatypes=datatypes,
            indexes=indexes_map,
            state="active",
            registered_at=reg_at,
            updated_at=now,
            manifest_hash=manifest_hash,
            storage_class=store.storage_class,
            retention=store.retention,
            shared_access=store.shared_access,
            backend_kind=self.backend_kind,
            kernel_range=kernel_range,
            tables=list(store.tables),
        )

    def register_file(
        self,
        owner_plugin: str,
        file_decl: FileDecl,
    ) -> RegisteredFileInfo:
        now = time.time()
        with self._lock_for(self._registry_path).acquire():
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                existing = reg.execute(
                    "SELECT registered_at FROM storage_files WHERE owner_plugin = ? AND name = ?",
                    (owner_plugin, file_decl.name),
                ).fetchone()
                reg_at = float(existing["registered_at"]) if existing else now
                reg.execute(
                    """
                    INSERT INTO storage_files (
                        owner_plugin, name, storage_class, retention, description,
                        state, registered_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
                    ON CONFLICT(owner_plugin, name) DO UPDATE SET
                        storage_class = excluded.storage_class,
                        retention = excluded.retention,
                        description = excluded.description,
                        state = 'active',
                        updated_at = excluded.updated_at
                    """,
                    (
                        owner_plugin,
                        file_decl.name,
                        file_decl.storage_class,
                        file_decl.retention,
                        file_decl.description,
                        reg_at,
                        now,
                    ),
                )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()
        return RegisteredFileInfo(
            owner_plugin=owner_plugin,
            name=file_decl.name,
            storage_class=file_decl.storage_class,
            retention=file_decl.retention,
            description=file_decl.description,
            state="active",
            registered_at=reg_at,
            updated_at=now,
        )

    def _apply_store_migrations(
        self,
        conn: sqlite3.Connection,
        *,
        store_id: str,
        owner_plugin: str,
        store: StoreDecl,
        manifest_hash: str,
        now: float,
        extra_indexes: dict[str, list[tuple[tuple[str, ...], bool]]],
    ) -> int:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS _lens_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS _lens_migrations (
                version INTEGER PRIMARY KEY,
                applied_at REAL NOT NULL,
                manifest_hash TEXT NOT NULL,
                description TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS _lens_extensions (
                collection TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                updated_by TEXT NOT NULL,
                updated_at REAL NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (collection, entity_id, plugin_id)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS _lens_ext_index (
                collection TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                path TEXT NOT NULL,
                value_text TEXT NOT NULL,
                PRIMARY KEY (collection, entity_id, plugin_id, path)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_lens_ext_lookup
            ON _lens_ext_index(collection, plugin_id, path, value_text)
            """
        )

        # Additive DDL only: never drop tables, columns, or data.
        for col in store.collections:
            table = _table_name(col.base, col.name)
            if col.base == "LensRecord":
                conn.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS "{table}" (
                        id TEXT PRIMARY KEY,
                        revision INTEGER NOT NULL DEFAULT 1,
                        created_at REAL NOT NULL,
                        updated_at REAL NOT NULL,
                        data_json TEXT NOT NULL
                    )
                    """
                )
            elif col.base == "LensLink":
                conn.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS "{table}" (
                        id TEXT PRIMARY KEY,
                        from_id TEXT NOT NULL,
                        to_type TEXT NOT NULL,
                        to_ref TEXT NOT NULL,
                        to_version TEXT,
                        kind TEXT NOT NULL,
                        state TEXT NOT NULL,
                        revision INTEGER NOT NULL DEFAULT 1,
                        created_at REAL NOT NULL,
                        updated_at REAL NOT NULL,
                        data_json TEXT NOT NULL
                    )
                    """
                )
                conn.execute(
                    f'CREATE INDEX IF NOT EXISTS "idx_{col.name}_from" '
                    f'ON "{table}"(from_id, kind, state)'
                )
                conn.execute(
                    f'CREATE INDEX IF NOT EXISTS "idx_{col.name}_to" '
                    f'ON "{table}"(to_type, to_ref, kind, state)'
                )
            elif col.base == "LensEvent":
                conn.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS "{table}" (
                        id TEXT PRIMARY KEY,
                        subject_kind TEXT NOT NULL,
                        subject_id TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        at REAL NOT NULL,
                        by_actor TEXT NOT NULL,
                        body TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        idempotency_key TEXT
                    )
                    """
                )
                conn.execute(
                    f'CREATE INDEX IF NOT EXISTS "idx_{col.name}_subject" '
                    f'ON "{table}"(subject_kind, subject_id, at)'
                )
                conn.execute(
                    f'CREATE UNIQUE INDEX IF NOT EXISTS "uniq_{col.name}_idem" '
                    f'ON "{table}"(subject_kind, subject_id, idempotency_key) '
                    "WHERE idempotency_key IS NOT NULL"
                )
                conn.execute(
                    f"""
                    CREATE TRIGGER IF NOT EXISTS "trg_{col.name}_no_update"
                    BEFORE UPDATE ON "{table}"
                    BEGIN
                        SELECT RAISE(ABORT, 'LensEvent rows are immutable');
                    END
                    """
                )
                conn.execute(
                    f"""
                    CREATE TRIGGER IF NOT EXISTS "trg_{col.name}_no_delete"
                    BEFORE DELETE ON "{table}"
                    BEGIN
                        SELECT RAISE(ABORT, 'LensEvent rows are immutable');
                    END
                    """
                )
            elif col.base == "LensKV":
                conn.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS "{table}" (
                        key TEXT PRIMARY KEY,
                        value_json TEXT NOT NULL,
                        updated_at REAL NOT NULL
                    )
                    """
                )

            if col.base != "LensKV":
                for idx_fields in col.indexes:
                    self._create_index(conn, col.base, col.name, idx_fields, unique=False)
                for idx_fields, is_unique in extra_indexes.get(col.name, ()):
                    self._create_index(conn, col.base, col.name, idx_fields, unique=is_unique)

        prev_hash_row = conn.execute(
            "SELECT value FROM _lens_meta WHERE key = 'manifest_hash'"
        ).fetchone()
        prev_ver_row = conn.execute(
            "SELECT value FROM _lens_meta WHERE key = 'schema_version'"
        ).fetchone()
        current_ver = int(prev_ver_row["value"]) if prev_ver_row else 0
        if prev_hash_row is None or prev_hash_row["value"] != manifest_hash:
            current_ver += 1
            conn.execute(
                "INSERT INTO _lens_migrations(version, applied_at, manifest_hash, description) "
                "VALUES (?, ?, ?, ?)",
                (current_ver, now, manifest_hash, f"additive sync ({len(store.collections)} collections)"),
            )

        for key, value in (
            ("store_id", store_id),
            ("owner_plugin", owner_plugin),
            ("durability", store.durability),
            ("schema_version", str(current_ver)),
            ("manifest_hash", manifest_hash),
            ("updated_at", str(now)),
        ):
            conn.execute(
                "INSERT INTO _lens_meta(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
        return current_ver

    def _create_index(
        self,
        conn: sqlite3.Connection,
        base: str,
        collection: str,
        fields: tuple[str, ...],
        *,
        unique: bool,
    ) -> None:
        table = _table_name(base, collection)
        idx_name = _index_name(collection, fields, unique)
        exprs = ", ".join(_index_column_expr(base, field) for field in fields)
        uniq_kw = "UNIQUE " if unique else ""
        conn.execute(f'CREATE {uniq_kw}INDEX IF NOT EXISTS "{idx_name}" ON "{table}"({exprs})')

    def ensure_indexes(
        self,
        store_id: str,
        collection: str,
        indexes: tuple[tuple[tuple[str, ...], bool], ...] | list[tuple[tuple[str, ...], bool]],
    ) -> None:
        if not indexes:
            return
        meta, decl = self._get_collection(store_id, collection)
        if decl.base == "LensKV":
            return
        with self._lock_for(meta.db_path).acquire():
            conn = self._open_conn(meta.db_path)
            try:
                conn.execute("BEGIN IMMEDIATE")
                for fields, is_unique in indexes:
                    self._create_index(conn, decl.base, collection, fields, unique=is_unique)
                conn.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def register_extension_index_paths(
        self,
        store_id: str,
        collection: str,
        plugin_id: str,
        paths: tuple[str, ...] | list[str],
    ) -> None:
        key = (store_id, collection, plugin_id)
        with self._stores_guard:
            bucket = self._ext_index_paths.setdefault(key, set())
            for p in paths:
                bucket.add(validate_field_path(p))

    def set_plugin_state(self, plugin_id: str, state: str) -> None:
        """Mark all stores owned by ``plugin_id`` (e.g. ``disabled``) without deleting data."""
        if state not in ("active", "disabled", "migrating", "archived"):
            raise ValueError(f'invalid store state "{state}"')
        now = time.time()
        with self._lock_for(self._registry_path).acquire():
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                reg.execute(
                    "UPDATE stores SET state = ?, updated_at = ? WHERE owner_plugin = ?",
                    (state, now, plugin_id),
                )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()
        with self._stores_guard:
            for meta in self._stores.values():
                if meta.owner_plugin == plugin_id:
                    meta.state = state

    def reconcile_kernel_version(self, kernel_version: str) -> list[str]:
        """Re-check every registered plugin against ``kernel_version``; mark any
        out-of-range plugins ``disabled`` while keeping all their data intact."""
        disabled_plugins: list[str] = []
        stores = self.list_stores()
        checked: set[str] = set()
        for info in stores:
            owner = info.owner_plugin
            if owner == "core" or owner in checked or info.state != "active":
                continue
            checked.add(owner)
            if info.kernel_range and not is_kernel_compatible(info.kernel_range, kernel_version):
                self.set_plugin_state(owner, "disabled")
                disabled_plugins.append(owner)
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.plugin.version_mismatch",
                    level="warn",
                    outcome="disabled",
                    summary=f"Disabled plugin {owner} storage after kernel upgrade to {kernel_version} (declared {info.kernel_range!r}); data preserved",
                    data={
                        "plugin_id": owner,
                        "kernel_version": kernel_version,
                        "kernel_range": info.kernel_range,
                    },
                )
        return disabled_plugins

    # -- registry queries --------------------------------------------------

    def _legacy_candidate_paths(self, owner_plugin: str, slug: str) -> tuple[Path, ...]:
        if owner_plugin == "core":
            return ()
        legacy_dir = self._data_root / "plugins" / owner_plugin
        candidates = [legacy_dir / f"{slug}.sqlite3"]
        if slug == "read-marks":
            candidates.insert(0, legacy_dir / "rail-read-marks.sqlite3")
        return tuple(candidates)

    def _is_legacy_fallback_meta(self, meta: _StoreRuntimeMeta) -> bool:
        if meta.owner_plugin == "core":
            return False
        canonical = store_db_path(self._data_root, meta.owner_plugin, meta.slug)
        if meta.db_path == canonical:
            return False
        return meta.db_path in self._legacy_candidate_paths(meta.owner_plugin, meta.slug)

    def _resolve_live_meta(self, meta: _StoreRuntimeMeta) -> _StoreRuntimeMeta:
        """Re-resolve stale cached legacy-fallback store paths once canonical exists."""
        if not self._is_legacy_fallback_meta(meta):
            return meta
        canonical = store_db_path(self._data_root, meta.owner_plugin, meta.slug)
        if not canonical.exists():
            return meta
        updated = replace(meta, db_path=canonical)
        with self._stores_guard:
            current = self._stores.get(meta.store_id)
            if current is None or current.db_path != canonical:
                self._stores[meta.store_id] = updated
        _emit_data_event(
            component="lens.plugin.data",
            event="data.store.path_refreshed",
            level="info",
            outcome="ok",
            summary=f"Refreshed stale legacy path for {meta.store_id} to promoted canonical store",
            data={
                "store_id": meta.store_id,
                "owner_plugin": meta.owner_plugin,
                "slug": meta.slug,
                "from_legacy": meta.db_path.name,
            },
        )
        return updated

    def adopt_legacy_stores_at_startup(self) -> dict[str, str]:
        """Adopt pre-plugin ``*.sqlite3`` files ONCE at Lens backend startup,
        before any plugin store is registered or opened.

        Returns a mapping ``{"<plugin>/<slug>": "adopted" | "already_canonical" | "deferred"}``.
        """
        with self._startup_adoption_lock:
            if self._startup_adoption_done:
                return {}
            self._startup_adoption_done = True

        outcomes: dict[str, str] = {}
        plugins_root = self._data_root / "plugins"
        if not plugins_root.is_dir() or plugins_root.is_symlink():
            return outcomes

        for plugin_dir in sorted(plugins_root.iterdir()):
            if not plugin_dir.is_dir() or plugin_dir.is_symlink():
                continue
            owner_plugin = plugin_dir.name
            for entry in sorted(plugin_dir.iterdir()):
                if entry.is_symlink() or not entry.is_file():
                    continue
                if not entry.name.endswith(".sqlite3"):
                    continue
                slug = "read-marks" if entry.name == "rail-read-marks.sqlite3" else entry.stem
                if not _LEGACY_SLUG_RE.fullmatch(slug):
                    continue
                canonical = store_db_path(self._data_root, owner_plugin, slug)
                existed_before = canonical.exists()
                result_path = self._adopt_legacy_plugin_sqlite(owner_plugin, slug, canonical)
                key = f"{owner_plugin}/{slug}"
                if result_path == canonical:
                    outcomes[key] = "already_canonical" if existed_before else "adopted"
                else:
                    outcomes[key] = "deferred"

        if outcomes:
            adopted_n = sum(1 for v in outcomes.values() if v == "adopted")
            deferred_n = sum(1 for v in outcomes.values() if v == "deferred")
            _emit_data_event(
                component="lens.plugin.data",
                event="data.store.startup_adoption",
                level="info" if deferred_n == 0 else "warn",
                outcome="ok" if deferred_n == 0 else "partial",
                summary=f"Startup legacy adoption complete: adopted={adopted_n} deferred={deferred_n}",
                data={"adopted": adopted_n, "deferred": deferred_n, "stores": outcomes},
            )
        return outcomes

    def _rename_legacy_to_migrated(
        self,
        candidate: Path,
        *,
        owner_plugin: str,
        slug: str,
    ) -> Path | None:
        """Rename an adopted legacy SQLite file to ``<name>.migrated`` as a rollback
        copy without changing its permissions. Never reverts publication."""
        if not candidate.exists() or candidate.is_symlink():
            return None
        migrated = candidate.with_name(f"{candidate.name}.migrated")
        if migrated.exists():
            migrated = candidate.with_name(
                f"{candidate.name}.migrated.{os.getpid()}.{uuid.uuid4().hex[:8]}"
            )
        try:
            os.rename(candidate, migrated)
        except OSError as exc:
            _emit_data_event(
                component="lens.plugin.data",
                event="data.store.adopt_rename_failed",
                level="warn",
                outcome="warn",
                summary=f"Failed renaming adopted legacy store {owner_plugin}/{slug} to {migrated.name}: {type(exc).__name__}",
                data={
                    "owner_plugin": owner_plugin,
                    "slug": slug,
                    "legacy_name": candidate.name,
                    "target_name": migrated.name,
                    "error_type": type(exc).__name__,
                },
            )
            return None
        _emit_data_event(
            component="lens.plugin.data",
            event="data.store.legacy_renamed",
            level="info",
            outcome="ok",
            summary=f"Renamed adopted legacy store {owner_plugin}/{slug} to {migrated.name} (rollback copy preserved)",
            data={
                "owner_plugin": owner_plugin,
                "slug": slug,
                "legacy_name": candidate.name,
                "migrated_name": migrated.name,
            },
        )
        return migrated

    def get_store_meta(self, store_id: str) -> _StoreRuntimeMeta:
        with self._stores_guard:
            meta = self._stores.get(store_id)
        if meta is None:
            self._load_registry_cache()
            with self._stores_guard:
                meta = self._stores.get(store_id)
        if meta is None:
            raise StoreNotFoundError(f'store "{store_id}" is not registered')
        return self._resolve_live_meta(meta)

    def list_stores(self, *, owner_plugin: str | None = None) -> list[RegisteredStoreInfo]:
        conn = self._open_conn(self._registry_path)
        try:
            if owner_plugin is not None:
                rows = conn.execute(
                    "SELECT * FROM stores WHERE owner_plugin = ? ORDER BY store_id",
                    (owner_plugin,),
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM stores ORDER BY store_id").fetchall()
        finally:
            conn.close()
        return [_row_to_store_info(r) for r in rows]

    def list_collections(
        self,
        *,
        store_id: str | None = None,
        owner_plugin: str | None = None,
    ) -> list[RegisteredCollectionInfo]:
        conn = self._open_conn(self._registry_path)
        try:
            clauses: list[str] = []
            params: list[Any] = []
            if store_id is not None:
                clauses.append("store_id = ?")
                params.append(store_id)
            if owner_plugin is not None:
                clauses.append("owner_plugin = ?")
                params.append(owner_plugin)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = conn.execute(
                f"SELECT * FROM storage_collections {where} ORDER BY store_id, collection",
                params,
            ).fetchall()
        finally:
            conn.close()
        return [
            RegisteredCollectionInfo(
                store_id=r["store_id"],
                owner_plugin=r["owner_plugin"],
                collection=r["collection"],
                base=r["base"],
                retention=r["retention"],
                shared_access=r["shared_access"],
                vector_dim=int(r["vector_dim"]) if r["vector_dim"] is not None else None,
                schema_version=int(r["schema_version"]),
            )
            for r in rows
        ]

    def list_files(self, *, owner_plugin: str | None = None) -> list[RegisteredFileInfo]:
        conn = self._open_conn(self._registry_path)
        try:
            if owner_plugin is not None:
                rows = conn.execute(
                    "SELECT * FROM storage_files WHERE owner_plugin = ? ORDER BY owner_plugin, name",
                    (owner_plugin,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM storage_files ORDER BY owner_plugin, name"
                ).fetchall()
        finally:
            conn.close()
        return [
            RegisteredFileInfo(
                owner_plugin=r["owner_plugin"],
                name=r["name"],
                storage_class=r["storage_class"],
                retention=r["retention"],
                description=r["description"],
                state=r["state"],
                registered_at=float(r["registered_at"]),
                updated_at=float(r["updated_at"]),
            )
            for r in rows
        ]

    # -- managed relational connections & external read-only ---------------

    def _adopt_legacy_plugin_sqlite(
        self,
        owner_plugin: str,
        slug: str,
        canonical_path: Path,
    ) -> Path:
        """Fail-closed, serialized one-time adoption of a pre-plugin SQLite
        file into its canonical C24 path.

        Properties:
        - Serialized per target path under ``_lock_for(canonical_path)`` (thread + flock).
        - Acquires SQLite ``PRAGMA locking_mode=EXCLUSIVE`` + ``BEGIN EXCLUSIVE``
          (``busy_timeout=0``) on the legacy DB and REFUSES adoption immediately if
          another connection/process holds the legacy DB open.
        - Stages an online backup into a unique ``.adopt.<pid>.<uuid>.tmp`` file,
          verifies ``PRAGMA integrity_check == 'ok'`` and non-empty size, and publishes
          atomically via non-clobbering ``os.link``.
        - Publication is final: once ``canonical_path`` is published on disk, renames
          the legacy file to ``<name>.migrated`` (keeping its original permissions as
          a rollback copy; no chmod) and NEVER reverts to the legacy path on cleanup
          or rename errors.
        - Fails closed before publish: on any pre-publish failure (including legacy DB
          held open), cleans up staging, NEVER creates an empty canonical DB, leaves
          the legacy file intact and authoritative, logs ``data.store.adopt_failed``,
          and returns the legacy candidate path so the next startup retries cleanly.
        """
        candidates = self._legacy_candidate_paths(owner_plugin, slug)
        candidate: Path | None = None
        for cand in candidates:
            if cand.exists() and not cand.is_symlink() and cand.is_file():
                candidate = cand
                break
        if candidate is None:
            return canonical_path

        _ensure_private_dir(canonical_path.parent)
        with self._lock_for(canonical_path).acquire():
            # Re-check inside lock: a concurrent adopter may have already promoted canonical_path.
            if canonical_path.exists():
                self._rename_legacy_to_migrated(candidate, owner_plugin=owner_plugin, slug=slug)
                return canonical_path

            tmp_dest = (
                canonical_path.parent
                / f".{canonical_path.name}.adopt.{os.getpid()}.{uuid.uuid4().hex}.tmp"
            )
            published = False
            already_existed = False
            src: sqlite3.Connection | None = None
            writable_src = False
            open_lock_path = _legacy_open_lock_path(candidate)
            open_lock_fd: int | None = None
            try:
                _refuse_symlink_file(candidate)
                _refuse_symlink_file(canonical_path)
                # Require non-blocking exclusive flock on the legacy open-lock file so
                # adoption refuses immediately if any Lens connection holds candidate open
                # (even idle before its first query, same-process or cross-process).
                if os.name == "posix":
                    open_lock_fd = os.open(open_lock_path, os.O_CREAT | os.O_RDWR, 0o600)
                    try:
                        _flock_fd(open_lock_fd, exclusive=True, nonblocking=True)
                    except BlockingIOError as lock_exc:
                        raise sqlite3.OperationalError("database is locked (legacy handle open)") from lock_exc
                # Also require exclusive SQLite access to candidate so adoption refuses
                # immediately if an external process holds the legacy DB open.
                if os.access(candidate, os.W_OK):
                    writable_src = True
                    src = sqlite3.connect(str(candidate), timeout=0.0, isolation_level=None)
                    src.execute("PRAGMA busy_timeout = 0")
                    src.execute("PRAGMA locking_mode = EXCLUSIVE")
                    src.execute("BEGIN EXCLUSIVE")
                    src.execute("COMMIT")
                else:
                    src = sqlite3.connect(f"file:{candidate}?mode=ro", uri=True, timeout=0.0)
                dst = sqlite3.connect(str(tmp_dest), timeout=5.0)
                try:
                    src.backup(dst)
                    check_row = dst.execute("PRAGMA integrity_check").fetchone()
                    if check_row is None or str(check_row[0]).lower() != "ok":
                        raise DataLayerError(
                            f"integrity_check failed during legacy adoption: {check_row!r}"
                        )
                finally:
                    dst.close()
                if not tmp_dest.is_file() or tmp_dest.stat().st_size == 0:
                    raise DataLayerError("staged legacy adoption file is empty")
                _chmod_private_file(tmp_dest)
                # Publish atomically without clobbering an existing canonical file.
                try:
                    os.link(tmp_dest, canonical_path)
                    published = True
                except FileExistsError:
                    published = True
                    already_existed = True
                except OSError:
                    # Filesystems without hardlink support: still protected by flock above.
                    if canonical_path.exists():
                        published = True
                        already_existed = True
                    else:
                        os.replace(tmp_dest, canonical_path)
                        published = True
            except Exception as exc:
                if src is not None:
                    with contextlib.suppress(sqlite3.Error):
                        src.execute("ROLLBACK")
                    with contextlib.suppress(sqlite3.Error):
                        src.close()
                    src = None
                if open_lock_fd is not None:
                    with contextlib.suppress(OSError):
                        _funlock_fd(open_lock_fd)
                    with contextlib.suppress(OSError):
                        os.close(open_lock_fd)
                    open_lock_fd = None
                if not published:
                    with contextlib.suppress(OSError):
                        tmp_dest.unlink(missing_ok=True)
                    reason = (
                        "legacy_in_use"
                        if isinstance(exc, sqlite3.OperationalError) and "locked" in str(exc).lower()
                        else type(exc).__name__
                    )
                    _emit_data_event(
                        component="lens.plugin.data",
                        event="data.store.adopt_failed",
                        level="warn",
                        outcome="fail",
                        summary=f"Failed adopting legacy plugin store {owner_plugin}/{slug}: {reason}",
                        data={
                            "owner_plugin": owner_plugin,
                            "slug": slug,
                            "reason": reason,
                            "error_type": type(exc).__name__,
                        },
                    )
                    # Fail closed: keep the legacy file authoritative so no data is lost
                    # and the next startup retries adoption cleanly.
                    return candidate

            # Publication is FINAL from here onward: checkpoint WAL so the rollback
            # copy is self-contained, rename legacy -> <name>.migrated (no chmod),
            # release exclusive lock, and run best-effort staging cleanup + logging.
            try:
                if src is not None and writable_src:
                    with contextlib.suppress(sqlite3.Error):
                        src.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                self._rename_legacy_to_migrated(candidate, owner_plugin=owner_plugin, slug=slug)
            finally:
                if src is not None:
                    with contextlib.suppress(sqlite3.Error):
                        src.close()
                if open_lock_fd is not None:
                    with contextlib.suppress(OSError):
                        _funlock_fd(open_lock_fd)
                    with contextlib.suppress(OSError):
                        os.close(open_lock_fd)
            for sidecar_suffix in ("-wal", "-shm"):
                with contextlib.suppress(OSError):
                    Path(f"{candidate}{sidecar_suffix}").unlink(missing_ok=True)
            with contextlib.suppress(OSError):
                open_lock_path.unlink(missing_ok=True)

            try:
                tmp_dest.unlink(missing_ok=True)
            except OSError as exc:
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.store.adopt_cleanup_failed",
                    level="warn",
                    outcome="warn",
                    summary=f"Staging cleanup failed after promoting {owner_plugin}/{slug}: {type(exc).__name__}",
                    data={
                        "owner_plugin": owner_plugin,
                        "slug": slug,
                        "staging_name": tmp_dest.name,
                        "error_type": type(exc).__name__,
                    },
                )

            try:
                _chmod_private_file(canonical_path)
            except OSError as exc:
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.store.adopt_cleanup_failed",
                    level="warn",
                    outcome="warn",
                    summary=f"Canonical chmod failed after promoting {owner_plugin}/{slug}: {type(exc).__name__}",
                    data={
                        "owner_plugin": owner_plugin,
                        "slug": slug,
                        "error_type": type(exc).__name__,
                    },
                )

            if not already_existed:
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.store.adopted",
                    level="info",
                    outcome="ok",
                    summary=f"Adopted legacy plugin store {owner_plugin}/{slug} into C24 storage",
                    data={"owner_plugin": owner_plugin, "slug": slug, "legacy_name": candidate.name},
                )
            return canonical_path

    def open_relational_connection(
        self,
        store_id: str,
        *,
        caller_plugin: str,
        actor: str,
        mode: str = "rw",
        timeout: float = 10.0,
        isolation_level: str | None = None,
        check_same_thread: bool = False,
        synchronous: str | None = None,
        journal_mode: str | None = "WAL",
        create: bool = True,
    ) -> sqlite3.Connection:
        meta = self.get_store_meta(store_id)
        if mode not in ("rw", "ro"):
            raise DataLayerError(f'invalid relational open mode "{mode}"')
        is_owner = caller_plugin == meta.owner_plugin or (
            caller_plugin == "lens.core" and meta.owner_plugin == "core"
        )
        if not is_owner:
            required_grant = "write" if mode == "rw" else "read"
            if self.is_grant_denied(caller_plugin, store_id, required_grant):
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.access_denied",
                    level="warn",
                    outcome="refused",
                    summary=f"Denied {mode} access on {store_id} for {caller_plugin} (grant denied)",
                    data={"store_id": store_id, "caller_plugin": caller_plugin, "mode": mode, "reason": "grant_denied"},
                )
                raise DataAccessDeniedError(
                    f'plugin "{caller_plugin}" is denied {required_grant} access to "{store_id}"'
                )
            if mode == "rw":
                if meta.shared_access != "read_write":
                    _emit_data_event(
                        component="lens.plugin.data",
                        event="data.access_denied",
                        level="warn",
                        outcome="refused",
                        summary=f"Denied write access on {store_id} for non-owner {caller_plugin}",
                        data={"store_id": store_id, "caller_plugin": caller_plugin, "owner_plugin": meta.owner_plugin, "reason": "not_shared_rw"},
                    )
                    raise DataAccessDeniedError(
                        f'plugin "{caller_plugin}" cannot write store "{store_id}" owned by "{meta.owner_plugin}"'
                    )
                if not self.has_grant(caller_plugin, store_id, "write"):
                    _emit_data_event(
                        component="lens.plugin.data",
                        event="data.access_denied",
                        level="warn",
                        outcome="refused",
                        summary=f"Denied shared write access on {store_id} for {caller_plugin} (missing explicit grant)",
                        data={"store_id": store_id, "caller_plugin": caller_plugin, "owner_plugin": meta.owner_plugin, "reason": "missing_grant"},
                    )
                    raise DataAccessDeniedError(
                        f'plugin "{caller_plugin}" requires an explicit write grant for shared store "{store_id}"'
                    )
            if mode == "ro" and meta.shared_access == "none" and caller_plugin != "lens.core":
                _emit_data_event(
                    component="lens.plugin.data",
                    event="data.access_denied",
                    level="warn",
                    outcome="refused",
                    summary=f"Denied read access on private store {store_id} for {caller_plugin}",
                    data={"store_id": store_id, "caller_plugin": caller_plugin, "owner_plugin": meta.owner_plugin, "reason": "private_store"},
                )
                raise DataAccessDeniedError(
                    f'store "{store_id}" does not declare shared read access for "{caller_plugin}"'
                )

        db_path = meta.db_path
        is_legacy_fallback = self._is_legacy_fallback_meta(meta)
        legacy_lock_fd: int | None = None
        if is_legacy_fallback and os.name == "posix":
            _ensure_private_dir(db_path.parent)
            lock_path = _legacy_open_lock_path(db_path)
            legacy_lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            _flock_fd(legacy_lock_fd, exclusive=False)
            # Re-check after acquiring shared open lock in case adoption just promoted canonical.
            meta = self._resolve_live_meta(meta)
            if meta.db_path != db_path:
                with contextlib.suppress(OSError):
                    _funlock_fd(legacy_lock_fd)
                with contextlib.suppress(OSError):
                    os.close(legacy_lock_fd)
                legacy_lock_fd = None
                db_path = meta.db_path
                is_legacy_fallback = False

        connect_factory = _LegacyLockedConnection if legacy_lock_fd is not None else sqlite3.Connection
        busy_ms = max(0, int(timeout * 1000))
        try:
            if mode == "ro":
                if not db_path.exists():
                    raise StoreNotFoundError(f'store "{store_id}" backing file does not exist yet')
                _refuse_symlink_file(db_path)
                conn = sqlite3.connect(
                    f"file:{db_path}?mode=ro",
                    uri=True,
                    timeout=timeout,
                    isolation_level=isolation_level,
                    check_same_thread=check_same_thread,
                    factory=connect_factory,
                )
                conn.execute("PRAGMA query_only=ON")
                conn.execute(f"PRAGMA busy_timeout={busy_ms}")
            else:
                if create:
                    _ensure_private_dir(db_path.parent)
                    _refuse_symlink_file(db_path)
                    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
                    if hasattr(os, "O_NOFOLLOW"):
                        flags |= os.O_NOFOLLOW
                    try:
                        fd = os.open(db_path, flags, 0o600)
                    except FileExistsError:
                        _refuse_symlink_file(db_path)
                    else:
                        os.close(fd)
                    conn = sqlite3.connect(
                        str(db_path),
                        timeout=timeout,
                        isolation_level=isolation_level,
                        check_same_thread=check_same_thread,
                        factory=connect_factory,
                    )
                else:
                    _refuse_symlink_file(db_path)
                    conn = sqlite3.connect(
                        f"{db_path.resolve().as_uri()}?mode=rw",
                        uri=True,
                        timeout=timeout,
                        isolation_level=isolation_level,
                        check_same_thread=check_same_thread,
                        factory=connect_factory,
                    )
                conn.execute(f"PRAGMA busy_timeout={busy_ms}")
                if journal_mode:
                    conn.execute(f"PRAGMA journal_mode={journal_mode}")
                if synchronous:
                    conn.execute(f"PRAGMA synchronous={synchronous}")
                if create:
                    _chmod_private_file(db_path)
                    _chmod_private_file(Path(f"{db_path}-wal"))
                    _chmod_private_file(Path(f"{db_path}-shm"))
            if isinstance(conn, _LegacyLockedConnection) and legacy_lock_fd is not None:
                conn.attach_legacy_lock_fd(legacy_lock_fd)
                legacy_lock_fd = None
        except BaseException:
            if legacy_lock_fd is not None:
                with contextlib.suppress(OSError):
                    _funlock_fd(legacy_lock_fd)
                with contextlib.suppress(OSError):
                    os.close(legacy_lock_fd)
            raise

        if not is_owner:
            self.record_audit(
                caller_plugin=caller_plugin,
                actor=actor,
                store_id=store_id,
                collection="*",
                op=f"relational.open:{mode}",
            )
        return conn

    def open_external_readonly(
        self,
        db_path: Path,
        *,
        caller_plugin: str,
        actor: str,
        reason: str,
        timeout: float = 2.0,
    ) -> sqlite3.Connection:
        """Audited read-only opener for external SQLite files outside Lens's managed stores
        (for example Nexus's ``logs.db`` or read-only inspection targets)."""
        return self.open_external_connection(
            db_path,
            caller_plugin=caller_plugin,
            actor=actor,
            reason=reason,
            mode="ro",
            timeout=timeout,
        )

    def open_external_connection(
        self,
        db_path: Path | str,
        *,
        caller_plugin: str,
        actor: str,
        reason: str,
        mode: str = "ro",
        timeout: float = 2.0,
        isolation_level: str | None = "",
        check_same_thread: bool = False,
    ) -> sqlite3.Connection:
        """Audited opener for external SQLite files (e.g. Nexus ``logs.db``,
        external analytics sources, legacy Nexus ``db_url``, or ``:memory:``)."""
        raw = str(db_path)
        if raw == ":memory:":
            return sqlite3.connect(
                ":memory:",
                timeout=timeout,
                isolation_level=isolation_level,
                check_same_thread=check_same_thread,
            )
        resolved = Path(raw).expanduser()
        busy_ms = max(0, int(timeout * 1000))
        if mode == "ro":
            uri = f"file:{resolved}?mode=ro"
            conn = sqlite3.connect(
                uri,
                uri=True,
                timeout=timeout,
                isolation_level=isolation_level,
                check_same_thread=check_same_thread,
            )
            conn.execute("PRAGMA query_only=ON")
            conn.execute(f"PRAGMA busy_timeout={busy_ms}")
            return conn
        if mode == "rw":
            _refuse_symlink_file(resolved)
            conn = sqlite3.connect(
                str(resolved),
                timeout=timeout,
                isolation_level=isolation_level,
                check_same_thread=check_same_thread,
            )
            conn.execute(f"PRAGMA busy_timeout={busy_ms}")
            return conn
        raise DataLayerError(f'invalid external open mode "{mode}"')

    def record_relational_migration(
        self,
        store_id: str,
        *,
        schema_version: int,
        owner_plugin: str,
    ) -> None:
        meta = self.get_store_meta(store_id)
        if owner_plugin != meta.owner_plugin and not (owner_plugin == "lens.core" and meta.owner_plugin == "core"):
            raise DataAccessDeniedError(
                f'only owner "{meta.owner_plugin}" may migrate store "{store_id}"'
            )
        now = time.time()
        with self._lock_for(self._registry_path).acquire():
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                reg.execute(
                    "UPDATE stores SET schema_version = ?, updated_at = ? WHERE store_id = ?",
                    (int(schema_version), now, store_id),
                )
                reg.execute(
                    "UPDATE storage_collections SET schema_version = ?, updated_at = ? WHERE store_id = ?",
                    (int(schema_version), now, store_id),
                )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()
        with self._stores_guard:
            meta.schema_version = int(schema_version)
        _emit_data_event(
            component="lens.plugin.data",
            event="data.store.migrated",
            level="info",
            outcome="ok",
            summary=f"Migrated {store_id} to schema_version={schema_version}",
            data={
                "store_id": store_id,
                "owner_plugin": owner_plugin,
                "schema_version": int(schema_version),
            },
        )

    def find_stores_for_plugin(self, plugin_id: str) -> list[_StoreRuntimeMeta]:
        with self._stores_guard:
            matches = [m for m in self._stores.values() if m.owner_plugin == plugin_id]
        if not matches:
            self._load_registry_cache()
            with self._stores_guard:
                matches = [m for m in self._stores.values() if m.owner_plugin == plugin_id]
        return sorted(matches, key=lambda m: m.store_id)

    def set_grant(self, caller_plugin: str, store_id: str, mode: str, allowed: bool) -> None:
        now = time.time()
        with self._lock_for(self._registry_path).acquire():
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                reg.execute(
                    """
                    INSERT INTO grants(caller_plugin, store_id, mode, allowed, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(caller_plugin, store_id, mode) DO UPDATE SET
                        allowed = excluded.allowed,
                        updated_at = excluded.updated_at
                    """,
                    (caller_plugin, store_id, mode, 1 if allowed else 0, now),
                )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()

    def has_grant(self, caller_plugin: str, store_id: str, mode: str) -> bool:
        """Return True ONLY when an explicit ``allowed = 1`` grant row exists."""
        conn = self._open_conn(self._registry_path)
        try:
            row = conn.execute(
                "SELECT allowed FROM grants WHERE caller_plugin = ? AND store_id = ? AND mode = ?",
                (caller_plugin, store_id, mode),
            ).fetchone()
        finally:
            conn.close()
        return row is not None and int(row["allowed"]) == 1

    def is_grant_denied(self, caller_plugin: str, store_id: str, mode: str) -> bool:
        conn = self._open_conn(self._registry_path)
        try:
            row = conn.execute(
                "SELECT allowed FROM grants WHERE caller_plugin = ? AND store_id = ? AND mode = ?",
                (caller_plugin, store_id, mode),
            ).fetchone()
        finally:
            conn.close()
        return row is not None and int(row["allowed"]) == 0

    # -- audit log ---------------------------------------------------------

    def record_audit(
        self,
        *,
        caller_plugin: str,
        actor: str,
        store_id: str,
        collection: str,
        op: str,
        entity_ids: list[str] | tuple[str, ...] = (),
        detail: str = "",
    ) -> AuditEvent:
        evt = AuditEvent(
            id=generate_record_id("aud"),
            at=time.time(),
            caller_plugin=caller_plugin,
            actor=actor,
            store_id=store_id,
            collection=collection,
            op=op,
            entity_ids=list(entity_ids),
            detail=detail,
        )
        with self._lock_for(self._registry_path).acquire():
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                reg.execute(
                    """
                    INSERT INTO audit_log(
                        id, at, caller_plugin, actor, store_id, collection, op, entity_ids_json, detail
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        evt.id,
                        evt.at,
                        evt.caller_plugin,
                        evt.actor,
                        evt.store_id,
                        evt.collection,
                        evt.op,
                        json.dumps(evt.entity_ids),
                        evt.detail,
                    ),
                )
                reg.execute("COMMIT")
            except BaseException:
                reg.execute("ROLLBACK")
                raise
            finally:
                reg.close()
        return evt

    def list_audit_events(
        self,
        *,
        store_id: str | None = None,
        caller_plugin: str | None = None,
        limit: int = 100,
    ) -> list[AuditEvent]:
        clauses: list[str] = []
        params: list[Any] = []
        if store_id is not None:
            clauses.append("store_id = ?")
            params.append(store_id)
        if caller_plugin is not None:
            clauses.append("caller_plugin = ?")
            params.append(caller_plugin)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(max(1, min(int(limit), 1000)))
        conn = self._open_conn(self._registry_path)
        try:
            rows = conn.execute(
                f"SELECT * FROM audit_log {where} ORDER BY at DESC, id DESC LIMIT ?",
                params,
            ).fetchall()
        finally:
            conn.close()
        return [
            AuditEvent(
                id=r["id"],
                at=float(r["at"]),
                caller_plugin=r["caller_plugin"],
                actor=r["actor"],
                store_id=r["store_id"],
                collection=r["collection"],
                op=r["op"],
                entity_ids=json.loads(r["entity_ids_json"]),
                detail=r["detail"],
            )
            for r in rows
        ]

    # -- transactions ------------------------------------------------------

    @contextlib.contextmanager
    def write_session(
        self,
        store_id: str,
        existing_conn: sqlite3.Connection | None = None,
    ) -> Iterator[sqlite3.Connection]:
        if existing_conn is not None:
            yield existing_conn
            return
        meta = self.get_store_meta(store_id)
        with self._lock_for(meta.db_path).acquire():
            conn = self._open_conn(meta.db_path)
            try:
                conn.execute("BEGIN IMMEDIATE")
                yield conn
                conn.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    @contextlib.contextmanager
    def read_session(
        self,
        store_id: str,
        existing_conn: sqlite3.Connection | None = None,
    ) -> Iterator[sqlite3.Connection]:
        if existing_conn is not None:
            yield existing_conn
            return
        meta = self.get_store_meta(store_id)
        conn = self._open_conn(meta.db_path)
        try:
            yield conn
        finally:
            conn.close()

    # -- CRUD primitives ---------------------------------------------------

    def _get_collection(self, store_id: str, collection: str) -> tuple[_StoreRuntimeMeta, CollectionDecl]:
        meta = self.get_store_meta(store_id)
        decl = meta.collections.get(collection)
        if decl is None:
            raise CollectionNotFoundError(
                f'collection "{collection}" is not declared on store "{store_id}"'
            )
        return meta, decl

    def _load_extensions_for(
        self, conn: sqlite3.Connection, collection: str, entity_ids: list[str]
    ) -> dict[str, dict[str, dict[str, Any]]]:
        if not entity_ids:
            return {}
        out: dict[str, dict[str, dict[str, Any]]] = {}
        chunk_size = 500
        for start in range(0, len(entity_ids), chunk_size):
            batch = entity_ids[start : start + chunk_size]
            placeholders = ", ".join("?" for _ in batch)
            rows = conn.execute(
                f"SELECT entity_id, plugin_id, payload_json FROM _lens_extensions "
                f"WHERE collection = ? AND entity_id IN ({placeholders})",
                [collection, *batch],
            ).fetchall()
            for row in rows:
                out.setdefault(row["entity_id"], {})[row["plugin_id"]] = json.loads(
                    row["payload_json"]
                )
        return out

    def _hydrate_row(
        self,
        base: str,
        row: sqlite3.Row,
        extensions: dict[str, dict[str, Any]],
    ) -> dict[str, Any]:
        if base == "LensRecord":
            data = json.loads(row["data_json"])
            data["id"] = row["id"]
            data["revision"] = int(row["revision"])
            data["created_at"] = float(row["created_at"])
            data["updated_at"] = float(row["updated_at"])
            data["extensions"] = extensions
            return data
        if base == "LensLink":
            data = json.loads(row["data_json"])
            data["id"] = row["id"]
            data["from_id"] = row["from_id"]
            data["to"] = {
                "type": row["to_type"],
                "ref": row["to_ref"],
                "version": row["to_version"],
            }
            data["kind"] = row["kind"]
            data["state"] = row["state"]
            data["revision"] = int(row["revision"])
            data["created_at"] = float(row["created_at"])
            data["updated_at"] = float(row["updated_at"])
            data["extensions"] = extensions
            return data
        if base == "LensEvent":
            return {
                "id": row["id"],
                "subject_kind": row["subject_kind"],
                "subject_id": row["subject_id"],
                "kind": row["kind"],
                "at": float(row["at"]),
                "by": row["by_actor"],
                "body": row["body"],
                "payload": json.loads(row["payload_json"]),
                "idempotency_key": row["idempotency_key"],
                "extensions": extensions,
            }
        raise DataLayerError(f'unsupported base "{base}"')

    def create_row(
        self,
        store_id: str,
        collection: str,
        item_dict: dict[str, Any],
        *,
        id_prefix: str = "rec",
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base == "LensEvent":
            return self.append_event(store_id, collection, item_dict, id_prefix=id_prefix, conn=conn)
        if decl.base == "LensKV":
            raise DataLayerError("use KV methods for LensKV collections")

        table = _table_name(decl.base, collection)
        now = time.time()
        entity_id = item_dict.get("id") or generate_record_id(id_prefix)
        created_at = float(item_dict.get("created_at") or now)
        updated_at = float(item_dict.get("updated_at") or now)
        revision = 1

        with self.write_session(store_id, conn) as c:
            if decl.base == "LensRecord":
                payload = {
                    k: v
                    for k, v in item_dict.items()
                    if k not in ("id", "revision", "created_at", "updated_at", "extensions")
                }
                c.execute(
                    f'INSERT INTO "{table}"(id, revision, created_at, updated_at, data_json) '
                    "VALUES (?, ?, ?, ?, ?)",
                    (entity_id, revision, created_at, updated_at, json.dumps(payload, sort_keys=True)),
                )
            elif decl.base == "LensLink":
                to = item_dict["to"]
                payload = {
                    k: v
                    for k, v in item_dict.items()
                    if k
                    not in (
                        "id",
                        "from_id",
                        "to",
                        "kind",
                        "state",
                        "revision",
                        "created_at",
                        "updated_at",
                        "extensions",
                    )
                }
                c.execute(
                    f'INSERT INTO "{table}"('
                    "id, from_id, to_type, to_ref, to_version, kind, state, "
                    "revision, created_at, updated_at, data_json"
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        entity_id,
                        item_dict["from_id"],
                        to["type"],
                        to["ref"],
                        to.get("version"),
                        item_dict["kind"],
                        item_dict.get("state", "active"),
                        revision,
                        created_at,
                        updated_at,
                        json.dumps(payload, sort_keys=True),
                    ),
                )
            row = c.execute(f'SELECT * FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            assert row is not None
            return self._hydrate_row(decl.base, row, {})

    def append_event(
        self,
        store_id: str,
        collection: str,
        event_dict: dict[str, Any],
        *,
        id_prefix: str = "evt",
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base != "LensEvent":
            raise DataLayerError(f'collection "{collection}" is {decl.base}, not LensEvent')
        table = _table_name(decl.base, collection)
        now = time.time()
        entity_id = event_dict.get("id") or generate_record_id(id_prefix)
        at = float(event_dict.get("at") or now)
        idem = event_dict.get("idempotency_key")

        with self.write_session(store_id, conn) as c:
            if idem is not None:
                existing = c.execute(
                    f'SELECT * FROM "{table}" '
                    "WHERE subject_kind = ? AND subject_id = ? AND idempotency_key = ?",
                    (event_dict["subject_kind"], event_dict["subject_id"], idem),
                ).fetchone()
                if existing is not None:
                    exts = self._load_extensions_for(c, collection, [existing["id"]])
                    return self._hydrate_row(decl.base, existing, exts.get(existing["id"], {}))

            c.execute(
                f'INSERT INTO "{table}"('
                "id, subject_kind, subject_id, kind, at, by_actor, body, payload_json, idempotency_key"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    entity_id,
                    event_dict["subject_kind"],
                    event_dict["subject_id"],
                    event_dict["kind"],
                    at,
                    event_dict.get("by", "system"),
                    event_dict.get("body", ""),
                    json.dumps(event_dict.get("payload", {}), sort_keys=True),
                    idem,
                ),
            )
            row = c.execute(f'SELECT * FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            assert row is not None
            return self._hydrate_row(decl.base, row, {})

    def get_row(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any] | None:
        _, decl = self._get_collection(store_id, collection)
        if decl.base == "LensKV":
            raise DataLayerError("use KV methods for LensKV collections")
        table = _table_name(decl.base, collection)
        with self.read_session(store_id, conn) as c:
            row = c.execute(f'SELECT * FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            if row is None:
                return None
            exts = self._load_extensions_for(c, collection, [entity_id])
            return self._hydrate_row(decl.base, row, exts.get(entity_id, {}))

    def query_rows(
        self,
        store_id: str,
        collection: str,
        *,
        filters: list[Filter] | tuple[Filter, ...] | None = None,
        ext_filters: list[ExtFilter] | tuple[ExtFilter, ...] | None = None,
        order_by: list[OrderBy] | tuple[OrderBy, ...] | None = None,
        limit: int | None = None,
        offset: int = 0,
        conn: sqlite3.Connection | None = None,
    ) -> list[dict[str, Any]]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base == "LensKV":
            raise DataLayerError("use KV methods for LensKV collections")
        table = _table_name(decl.base, collection)
        where_sql, params = _compile_where(decl.base, collection, filters, ext_filters)

        order_parts: list[str] = []
        for ob in order_by or ():
            expr = _column_expr(decl.base, ob.field)
            order_parts.append(f"{expr} {'DESC' if ob.desc else 'ASC'}")
        if not order_parts:
            default_col = "t.at ASC, t.id ASC" if decl.base == "LensEvent" else "t.created_at ASC, t.id ASC"
            order_sql = f"ORDER BY {default_col}"
        else:
            order_sql = f"ORDER BY {', '.join(order_parts)}"

        limit_sql = ""
        if limit is not None:
            limit_sql = "LIMIT ? OFFSET ?"
            params.extend([max(0, int(limit)), max(0, int(offset))])
        elif offset:
            limit_sql = "LIMIT -1 OFFSET ?"
            params.append(max(0, int(offset)))

        sql = f'SELECT t.* FROM "{table}" t {where_sql} {order_sql} {limit_sql}'
        with self.read_session(store_id, conn) as c:
            rows = c.execute(sql, params).fetchall()
            ids = [r["id"] for r in rows]
            exts = self._load_extensions_for(c, collection, ids)
            return [self._hydrate_row(decl.base, r, exts.get(r["id"], {})) for r in rows]

    def update_row(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        patch: dict[str, Any],
        *,
        expected_revision: int,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base == "LensEvent":
            raise ImmutableEventError(
                f'cannot update immutable LensEvent "{entity_id}" in "{collection}"'
            )
        if decl.base == "LensKV":
            raise DataLayerError("use KV methods for LensKV collections")
        table = _table_name(decl.base, collection)
        now = time.time()

        with self.write_session(store_id, conn) as c:
            row = c.execute(f'SELECT * FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            if row is None:
                raise RevisionConflictError(entity_id, expected_revision, None)
            actual_rev = int(row["revision"])
            if actual_rev != expected_revision:
                raise RevisionConflictError(entity_id, expected_revision, actual_rev)
            next_rev = actual_rev + 1

            if decl.base == "LensRecord":
                data = json.loads(row["data_json"])
                for k, v in patch.items():
                    if k not in ("id", "revision", "created_at", "updated_at", "extensions"):
                        data[k] = v
                c.execute(
                    f'UPDATE "{table}" SET revision = ?, updated_at = ?, data_json = ? '
                    "WHERE id = ? AND revision = ?",
                    (next_rev, now, json.dumps(data, sort_keys=True), entity_id, expected_revision),
                )
            elif decl.base == "LensLink":
                data = json.loads(row["data_json"])
                from_id = patch.get("from_id", row["from_id"])
                to = patch.get("to")
                to_type = to["type"] if isinstance(to, dict) else row["to_type"]
                to_ref = to["ref"] if isinstance(to, dict) else row["to_ref"]
                to_version = to.get("version") if isinstance(to, dict) else row["to_version"]
                kind = patch.get("kind", row["kind"])
                state = patch.get("state", row["state"])
                for k, v in patch.items():
                    if k not in (
                        "id",
                        "from_id",
                        "to",
                        "kind",
                        "state",
                        "revision",
                        "created_at",
                        "updated_at",
                        "extensions",
                    ):
                        data[k] = v
                c.execute(
                    f'UPDATE "{table}" SET '
                    "from_id = ?, to_type = ?, to_ref = ?, to_version = ?, kind = ?, state = ?, "
                    "revision = ?, updated_at = ?, data_json = ? "
                    "WHERE id = ? AND revision = ?",
                    (
                        from_id,
                        to_type,
                        to_ref,
                        to_version,
                        kind,
                        state,
                        next_rev,
                        now,
                        json.dumps(data, sort_keys=True),
                        entity_id,
                        expected_revision,
                    ),
                )

            updated = c.execute(f'SELECT * FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            assert updated is not None
            exts = self._load_extensions_for(c, collection, [entity_id])
            return self._hydrate_row(decl.base, updated, exts.get(entity_id, {}))

    def delete_row(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        *,
        expected_revision: int | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        _, decl = self._get_collection(store_id, collection)
        if decl.base == "LensEvent":
            raise ImmutableEventError(
                f'cannot delete immutable LensEvent "{entity_id}" in "{collection}"'
            )
        if decl.base == "LensKV":
            raise DataLayerError("use KV methods for LensKV collections")
        table = _table_name(decl.base, collection)

        with self.write_session(store_id, conn) as c:
            row = c.execute(f'SELECT revision FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            if row is None:
                if expected_revision is not None:
                    raise RevisionConflictError(entity_id, expected_revision, None)
                return False
            actual_rev = int(row["revision"])
            if expected_revision is not None and actual_rev != expected_revision:
                raise RevisionConflictError(entity_id, expected_revision, actual_rev)
            c.execute(f'DELETE FROM "{table}" WHERE id = ?', (entity_id,))
            c.execute(
                "DELETE FROM _lens_extensions WHERE collection = ? AND entity_id = ?",
                (collection, entity_id),
            )
            c.execute(
                "DELETE FROM _lens_ext_index WHERE collection = ? AND entity_id = ?",
                (collection, entity_id),
            )
            return True

    # -- extensions --------------------------------------------------------

    def set_extension(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        plugin_id: str,
        payload: dict[str, Any],
        *,
        updated_by: str,
        index_paths: tuple[str, ...] | list[str] = (),
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        _, decl = self._get_collection(store_id, collection)
        if not decl.extensible:
            raise DataLayerError(
                f'collection "{collection}" on store "{store_id}" is not extensible'
            )
        table = _table_name(decl.base, collection)
        now = time.time()
        clean_payload = {
            k: v
            for k, v in payload.items()
            if k not in ("entity_id", "plugin_id", "revision", "updated_by", "updated_at")
        }

        registered_paths: set[str] = set()
        with self._stores_guard:
            registered_paths.update(self._ext_index_paths.get((store_id, collection, plugin_id), set()))
        for p in index_paths:
            registered_paths.add(validate_field_path(p))

        with self.write_session(store_id, conn) as c:
            exists = c.execute(f'SELECT 1 FROM "{table}" WHERE id = ?', (entity_id,)).fetchone()
            if exists is None:
                raise DataLayerError(
                    f'cannot attach extension to missing entity "{entity_id}" in "{collection}"'
                )
            prev = c.execute(
                "SELECT revision FROM _lens_extensions "
                "WHERE collection = ? AND entity_id = ? AND plugin_id = ?",
                (collection, entity_id, plugin_id),
            ).fetchone()
            next_rev = (int(prev["revision"]) + 1) if prev else 1
            c.execute(
                """
                INSERT INTO _lens_extensions(
                    collection, entity_id, plugin_id, revision, updated_by, updated_at, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(collection, entity_id, plugin_id) DO UPDATE SET
                    revision = excluded.revision,
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json
                """,
                (
                    collection,
                    entity_id,
                    plugin_id,
                    next_rev,
                    updated_by,
                    now,
                    json.dumps(clean_payload, sort_keys=True),
                ),
            )
            c.execute(
                "DELETE FROM _lens_ext_index "
                "WHERE collection = ? AND entity_id = ? AND plugin_id = ?",
                (collection, entity_id, plugin_id),
            )
            for path in sorted(registered_paths):
                val = _extract_dotted(clean_payload, path)
                if val is not None:
                    c.execute(
                        "INSERT INTO _lens_ext_index(collection, entity_id, plugin_id, path, value_text) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (collection, entity_id, plugin_id, path, _stringify_index_value(val)),
                    )

        return {
            **clean_payload,
            "entity_id": entity_id,
            "plugin_id": plugin_id,
            "revision": next_rev,
            "updated_by": updated_by,
            "updated_at": now,
        }

    def get_extension(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        plugin_id: str,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any] | None:
        self._get_collection(store_id, collection)
        with self.read_session(store_id, conn) as c:
            row = c.execute(
                "SELECT revision, updated_by, updated_at, payload_json FROM _lens_extensions "
                "WHERE collection = ? AND entity_id = ? AND plugin_id = ?",
                (collection, entity_id, plugin_id),
            ).fetchone()
            if row is None:
                return None
            payload = json.loads(row["payload_json"])
            return {
                **payload,
                "entity_id": entity_id,
                "plugin_id": plugin_id,
                "revision": int(row["revision"]),
                "updated_by": row["updated_by"],
                "updated_at": float(row["updated_at"]),
            }

    # -- LensKV ------------------------------------------------------------

    def kv_get(
        self,
        store_id: str,
        collection: str,
        key: str,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> tuple[bool, Any]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base != "LensKV":
            raise DataLayerError(f'collection "{collection}" is not LensKV')
        table = _table_name(decl.base, collection)
        with self.read_session(store_id, conn) as c:
            row = c.execute(f'SELECT value_json FROM "{table}" WHERE key = ?', (key,)).fetchone()
            if row is None:
                return False, None
            return True, json.loads(row["value_json"])

    def kv_set(
        self,
        store_id: str,
        collection: str,
        key: str,
        value: Any,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> None:
        _, decl = self._get_collection(store_id, collection)
        if decl.base != "LensKV":
            raise DataLayerError(f'collection "{collection}" is not LensKV')
        table = _table_name(decl.base, collection)
        now = time.time()
        with self.write_session(store_id, conn) as c:
            c.execute(
                f'INSERT INTO "{table}"(key, value_json, updated_at) VALUES (?, ?, ?) '
                "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
                (key, json.dumps(value, sort_keys=True), now),
            )

    def kv_delete(
        self,
        store_id: str,
        collection: str,
        key: str,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        _, decl = self._get_collection(store_id, collection)
        if decl.base != "LensKV":
            raise DataLayerError(f'collection "{collection}" is not LensKV')
        table = _table_name(decl.base, collection)
        with self.write_session(store_id, conn) as c:
            cur = c.execute(f'DELETE FROM "{table}" WHERE key = ?', (key,))
            return cur.rowcount > 0

    def kv_list(
        self,
        store_id: str,
        collection: str,
        *,
        prefix: str = "",
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        _, decl = self._get_collection(store_id, collection)
        if decl.base != "LensKV":
            raise DataLayerError(f'collection "{collection}" is not LensKV')
        table = _table_name(decl.base, collection)
        with self.read_session(store_id, conn) as c:
            if prefix:
                rows = c.execute(
                    f'SELECT key, value_json FROM "{table}" WHERE key LIKE ? ESCAPE \'\\\' ORDER BY key',
                    (f"{_escape_like(prefix)}%",),
                ).fetchall()
            else:
                rows = c.execute(f'SELECT key, value_json FROM "{table}" ORDER BY key').fetchall()
            return {r["key"]: json.loads(r["value_json"]) for r in rows}

    # -- Lens-wide search, integrity check, backup -------------------------

    def search(
        self,
        query: str,
        *,
        store_ids: list[str] | tuple[str, ...] | None = None,
        limit: int = 50,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> list[SearchHit]:
        needle = query.strip()
        if not needle:
            return []
        needle_lower = needle.lower()
        max_hits = max(1, min(int(limit), 200))
        self._load_registry_cache()

        with self._stores_guard:
            targets = list(self._stores.values())
        if store_ids is not None:
            allowed = set(store_ids)
            targets = [m for m in targets if m.store_id in allowed]
        targets = [m for m in targets if m.state == "active" and m.db_path.is_file()]
        targets.sort(key=lambda m: m.store_id)

        hits: list[SearchHit] = []
        for meta in targets:
            if (
                caller_plugin != "lens.core"
                and caller_plugin != meta.owner_plugin
                and self.is_grant_denied(caller_plugin, meta.store_id, "read")
            ):
                continue
            store_hits: list[SearchHit] = []
            conn = self._open_conn(meta.db_path)
            try:
                for col in meta.collections.values():
                    if col.base == "LensKV":
                        continue
                    remaining = max_hits - len(hits)
                    if remaining <= 0:
                        break
                    table = _table_name(col.base, col.name)
                    if col.base == "LensEvent":
                        rows = conn.execute(
                            f'SELECT id, body, payload_json FROM "{table}" '
                            "WHERE INSTR(LOWER(body), ?) > 0 OR INSTR(LOWER(payload_json), ?) > 0 "
                            "ORDER BY at DESC LIMIT ?",
                            (needle_lower, needle_lower, remaining),
                        ).fetchall()
                        for r in rows:
                            text = r["body"] or r["payload_json"]
                            hit = SearchHit(
                                store_id=meta.store_id,
                                collection=col.name,
                                id=r["id"],
                                snippet=_make_snippet(text, needle_lower),
                            )
                            hits.append(hit)
                            store_hits.append(hit)
                            if len(hits) >= max_hits:
                                break
                    else:
                        rows = conn.execute(
                            f'SELECT id, data_json FROM "{table}" '
                            "WHERE INSTR(LOWER(data_json), ?) > 0 "
                            "ORDER BY updated_at DESC LIMIT ?",
                            (needle_lower, remaining),
                        ).fetchall()
                        for r in rows:
                            hit = SearchHit(
                                store_id=meta.store_id,
                                collection=col.name,
                                id=r["id"],
                                snippet=_make_snippet(r["data_json"], needle_lower),
                            )
                            hits.append(hit)
                            store_hits.append(hit)
                            if len(hits) >= max_hits:
                                break
            finally:
                conn.close()
            if (
                store_hits
                and caller_plugin != "lens.core"
                and caller_plugin != meta.owner_plugin
            ):
                self.record_audit(
                    caller_plugin=caller_plugin,
                    actor=actor,
                    store_id=meta.store_id,
                    collection="*",
                    op="search",
                    entity_ids=[h.id for h in store_hits[:25]],
                )
            if len(hits) >= max_hits:
                return hits
        return hits

    def check_store(self, store_id: str) -> StoreCheckReport:
        meta = self.get_store_meta(store_id)
        conn = self._open_conn(meta.db_path)
        try:
            row = conn.execute("PRAGMA integrity_check").fetchone()
            integrity_ok = bool(row is not None and str(row[0]).lower() == "ok")
            counts: dict[str, int] = {}
            for col in meta.collections.values():
                table = _table_name(col.base, col.name)
                cnt = conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()
                counts[col.name] = int(cnt[0]) if cnt else 0
        finally:
            conn.close()
        return StoreCheckReport(
            store_id=meta.store_id,
            integrity_ok=integrity_ok,
            schema_version=meta.schema_version,
            durability=meta.durability,  # type: ignore[arg-type]
            collections=counts,
        )

    def backup_store(self, store_id: str, dest_dir: Path) -> str:
        """Online SQLite backup into ``dest_dir``; returns the backup filename (not host DB path)."""
        meta = self.get_store_meta(store_id)
        _ensure_private_dir(dest_dir)
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        filename = f"{meta.store_id}.{stamp}.backup.db"
        dest_path = dest_dir / filename
        _refuse_symlink_file(dest_path)

        with self._lock_for(meta.db_path).acquire():
            src = self._open_conn(meta.db_path)
            dst = sqlite3.connect(str(dest_path), timeout=30.0)
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()
        _chmod_private_file(dest_path)
        return filename

    # -- vector search (backend-mapped: SQLite local cosine / Postgres pgvector) --

    def _ensure_vectors_table(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS _vectors (
                collection TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                dim INTEGER NOT NULL,
                norm REAL NOT NULL,
                vector_blob BLOB NOT NULL,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                updated_at REAL NOT NULL,
                PRIMARY KEY (collection, entity_id)
            )
            """
        )

    def upsert_vector(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        vector: list[float] | tuple[float, ...],
        *,
        metadata: dict[str, Any] | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> None:
        meta, col = self._get_collection(store_id, collection)
        if col.vector_dim is not None and len(vector) != col.vector_dim:
            raise DataLayerError(
                f'vector dimension {len(vector)} does not match declared vectorDim {col.vector_dim} on "{store_id}.{collection}"'
            )
        blob, norm = _pack_vector(vector)
        now = time.time()
        meta_json = json.dumps(metadata or {}, sort_keys=True, separators=(",", ":"))
        if conn is not None:
            self._ensure_vectors_table(conn)
            conn.execute(
                """
                INSERT INTO _vectors(collection, entity_id, dim, norm, vector_blob, metadata_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(collection, entity_id) DO UPDATE SET
                    dim = excluded.dim,
                    norm = excluded.norm,
                    vector_blob = excluded.vector_blob,
                    metadata_json = excluded.metadata_json,
                    updated_at = excluded.updated_at
                """,
                (collection, entity_id, len(vector), norm, blob, meta_json, now),
            )
            return
        with self.write_session(store_id) as wconn:
            self.upsert_vector(store_id, collection, entity_id, vector, metadata=metadata, conn=wconn)

    def delete_vector(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        self._get_collection(store_id, collection)
        if conn is not None:
            self._ensure_vectors_table(conn)
            cur = conn.execute(
                "DELETE FROM _vectors WHERE collection = ? AND entity_id = ?",
                (collection, entity_id),
            )
            return cur.rowcount > 0
        with self.write_session(store_id) as wconn:
            return self.delete_vector(store_id, collection, entity_id, conn=wconn)

    def query_vectors(
        self,
        store_id: str,
        collection: str,
        query_vector: list[float] | tuple[float, ...],
        *,
        limit: int = 10,
        min_score: float = -1.0,
        conn: sqlite3.Connection | None = None,
    ) -> list[VectorHit]:
        self._get_collection(store_id, collection)
        _, query_norm = _pack_vector(query_vector)
        query_floats = [float(v) for v in query_vector]
        dim = len(query_floats)

        def _run(rconn: sqlite3.Connection) -> list[VectorHit]:
            exists = rconn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_vectors'"
            ).fetchone()
            if exists is None:
                return []
            rows = rconn.execute(
                "SELECT entity_id, norm, vector_blob, metadata_json FROM _vectors WHERE collection = ? AND dim = ?",
                (collection, dim),
            ).fetchall()
            scored: list[VectorHit] = []
            for r in rows:
                vec = _unpack_vector(bytes(r["vector_blob"]))
                score = _cosine_similarity(query_floats, query_norm, vec, float(r["norm"]))
                if score >= min_score:
                    scored.append(
                        VectorHit(
                            store_id=store_id,
                            collection=collection,
                            id=str(r["entity_id"]),
                            score=score,
                            metadata=json.loads(r["metadata_json"] or "{}"),
                        )
                    )
            scored.sort(key=lambda h: (-h.score, h.id))
            return scored[: max(1, int(limit))]

        if conn is not None:
            return _run(conn)
        with self.read_session(store_id) as rconn:
            return _run(rconn)

    # -- registry-driven batched retention pruner -----------------

    def prune_retention(
        self,
        *,
        now_s: float | None = None,
        batch_size: int = 250,
    ) -> RetentionPruneReport:
        """Prune expired rows from registry-declared ``14d`` / ``24h`` collections in
        bounded batches. Never scans folders; never prunes ``keep`` collections."""
        now = float(now_s) if now_s is not None else time.time()
        cap = max(1, int(batch_size))
        stores = self.list_stores()
        collections = self.list_collections()
        cols_by_store: dict[str, list[RegisteredCollectionInfo]] = {}
        for col in collections:
            cols_by_store.setdefault(col.store_id, []).append(col)

        stores_checked = 0
        collections_pruned = 0
        total_deleted = 0
        by_store: dict[str, int] = {}

        for sinfo in stores:
            if sinfo.state != "active":
                continue
            stores_checked += 1
            store_cols = cols_by_store.get(sinfo.store_id, [])
            prunable = [
                c for c in store_cols
                if c.retention in _RETENTION_SECONDS and c.base in ("LensRecord", "LensLink", "LensKV")
            ]
            if not prunable:
                continue
            meta = self.get_store_meta(sinfo.store_id)
            if not meta.db_path.exists():
                continue
            store_deleted = 0
            for cinfo in prunable:
                ttl = _RETENTION_SECONDS[cinfo.retention]
                cutoff = now - ttl
                table = _table_name(cinfo.base, cinfo.collection)
                with self.write_session(sinfo.store_id) as conn:
                    exists = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                        (table,),
                    ).fetchone()
                    if exists is None:
                        continue
                    if cinfo.base == "LensKV":
                        ids = [
                            r[0]
                            for r in conn.execute(
                                f"SELECT k FROM {table} WHERE updated_at < ? ORDER BY updated_at ASC LIMIT ?",
                                (cutoff, cap),
                            ).fetchall()
                        ]
                        if ids:
                            placeholders = ",".join("?" for _ in ids)
                            cur = conn.execute(f"DELETE FROM {table} WHERE k IN ({placeholders})", ids)
                            deleted = max(0, cur.rowcount)
                        else:
                            deleted = 0
                    else:
                        ids = [
                            r[0]
                            for r in conn.execute(
                                f"SELECT id FROM {table} WHERE updated_at < ? ORDER BY updated_at ASC LIMIT ?",
                                (cutoff, cap),
                            ).fetchall()
                        ]
                        if ids:
                            placeholders = ",".join("?" for _ in ids)
                            cur = conn.execute(f"DELETE FROM {table} WHERE id IN ({placeholders})", ids)
                            deleted = max(0, cur.rowcount)
                            if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_vectors'").fetchone():
                                conn.execute(
                                    f"DELETE FROM _vectors WHERE collection = ? AND entity_id IN ({placeholders})",
                                    [cinfo.collection, *ids],
                                )
                        else:
                            deleted = 0
                if deleted > 0:
                    collections_pruned += 1
                    store_deleted += deleted
                    total_deleted += deleted
                    _emit_data_event(
                        component="lens.plugin.data",
                        event="data.retention.pruned",
                        level="info",
                        outcome="ok",
                        summary=f"Pruned {deleted} expired row(s) from {sinfo.store_id}.{cinfo.collection} (retention={cinfo.retention})",
                        data={
                            "store_id": sinfo.store_id,
                            "collection": cinfo.collection,
                            "retention": cinfo.retention,
                            "rows_deleted": deleted,
                            "batch_size": cap,
                        },
                    )
            if store_deleted > 0:
                by_store[sinfo.store_id] = store_deleted

        return RetentionPruneReport(
            stores_checked=stores_checked,
            collections_pruned=collections_pruned,
            rows_deleted=total_deleted,
            by_store=by_store,
        )


def _make_snippet(text: str, needle_lower: str, radius: int = 80) -> str:
    idx = text.lower().find(needle_lower)
    if idx < 0:
        return text[: radius * 2]
    start = max(0, idx - radius)
    end = min(len(text), idx + len(needle_lower) + radius)
    prefix = "..." if start > 0 else ""
    suffix = "..." if end < len(text) else ""
    return f"{prefix}{text[start:end]}{suffix}"


def _deserialize_collections(
    cols_meta_json: str,
    datatypes_json: str,
    indexes_json: str,
) -> list[CollectionDecl]:
    if cols_meta_json:
        raw = json.loads(cols_meta_json)
        if isinstance(raw, list) and raw:
            out: list[CollectionDecl] = []
            for item in raw:
                wb = item.get("writable_by")
                out.append(
                    CollectionDecl(
                        name=item["name"],
                        base=item["base"],
                        extensible=bool(item.get("extensible", False)),
                        indexes=tuple(tuple(idx) for idx in item.get("indexes", [])),
                        writable_by=tuple(wb) if wb is not None else None,
                        immutable_delete_kinds=tuple(item.get("immutable_delete_kinds", ())),
                        retention=item.get("retention"),
                        vector_dim=item.get("vector_dim"),
                    )
                )
            return out
    datatypes = json.loads(datatypes_json)
    indexes = json.loads(indexes_json)
    return [
        CollectionDecl(
            name=name,
            base=base,
            indexes=tuple(tuple(idx) for idx in indexes.get(name, [])),
        )
        for name, base in datatypes.items()
    ]


def _deserialize_exports(exports_json: str) -> list[ExportDecl]:
    raw = json.loads(exports_json or "[]")
    if not isinstance(raw, list):
        return []
    return [
        ExportDecl(
            name=e["name"],
            collection=e["collection"],
            mode=e.get("mode", "read"),
            allow=tuple(e.get("allow", ("*",))),
        )
        for e in raw
    ]


def _row_to_store_info(row: sqlite3.Row) -> RegisteredStoreInfo:
    keys = set(row.keys())
    return RegisteredStoreInfo(
        store_id=row["store_id"],
        owner_plugin=row["owner_plugin"],
        slug=row["slug"],
        schema_version=int(row["schema_version"]),
        durability=row["durability"],
        datatypes=json.loads(row["datatypes_json"]),
        indexes=json.loads(row["indexes_json"]),
        state=row["state"],
        registered_at=float(row["registered_at"]),
        updated_at=float(row["updated_at"]),
        manifest_hash=row["manifest_hash"],
        storage_class=row["storage_class"] if "storage_class" in keys and row["storage_class"] else "durable",
        retention=row["retention"] if "retention" in keys and row["retention"] else "keep",
        shared_access=row["shared_access"] if "shared_access" in keys and row["shared_access"] else "none",
        backend_kind=row["backend_kind"] if "backend_kind" in keys and row["backend_kind"] else "sqlite",
        kernel_range=row["kernel_range"] if "kernel_range" in keys and row["kernel_range"] else "",
        tables=json.loads(row["tables_json"]) if "tables_json" in keys and row["tables_json"] else [],
    )
