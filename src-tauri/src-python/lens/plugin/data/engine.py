"""Host-only SQLite storage engine for the Lens Plugin Data Layer (C24 / T-1133 / T-1326).

This module is the SOLE owner of ``sqlite3``, ``.db`` paths, PRAGMAs, locks,
migrations, and SQL execution inside ``lens/plugin/data/``. Nothing outside
``lens/plugin/data/`` receives raw connections, SQL strings, or ``.db`` paths.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

from lens.plugin.data.declarations import (
    COLLECTION_NAME_RE,
    FIELD_NAME_RE,
    CollectionDecl,
    ExportDecl,
    StoreDecl,
    registry_db_path,
    store_db_path,
)
from lens.plugin.data.errors import (
    CollectionNotFoundError,
    DataLayerError,
    ImmutableEventError,
    InvalidFilterError,
    RevisionConflictError,
    StoreNotFoundError,
)
from lens.plugin.data.models import (
    AuditEvent,
    RegisteredStoreInfo,
    SearchHit,
    StoreCheckReport,
    generate_record_id,
)
from lens.plugin.data.query import ExtFilter, Filter, OrderBy, validate_field_path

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
    path.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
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


class _ProcessFileLock:
    """In-process RLock + cross-process fcntl.flock for single-writer SQLite safety."""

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
                    fcntl.flock(fd, fcntl.LOCK_EX)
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
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    finally:
                        os.close(fd)


class SQLiteDataEngine:
    """Internal host SQLite manager behind ``DataLayer``."""

    def __init__(self, data_root: Path) -> None:
        self._data_root = data_root.expanduser()
        self._registry_path = registry_db_path(self._data_root)
        self._locks_guard = threading.Lock()
        self._locks: dict[Path, _ProcessFileLock] = {}
        self._stores_guard = threading.RLock()
        self._stores: dict[str, _StoreRuntimeMeta] = {}
        self._ext_index_paths: dict[tuple[str, str, str], set[str]] = {}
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
                self._stores[row["store_id"]] = _StoreRuntimeMeta(
                    store_id=row["store_id"],
                    owner_plugin=row["owner_plugin"],
                    slug=row["slug"],
                    db_path=Path(row["path"]),
                    durability=row["durability"],
                    collections={c.name: c for c in cols},
                    exports={e.name: e for e in exps},
                    manifest_hash=row["manifest_hash"],
                    schema_version=int(row["schema_version"]),
                    state=row["state"],
                )

    # -- registration & migrations -----------------------------------------

    def register_store(
        self,
        owner_plugin: str,
        store: StoreDecl,
        manifest_hash: str,
        *,
        extra_indexes: dict[str, list[tuple[tuple[str, ...], bool]]] | None = None,
    ) -> RegisteredStoreInfo:
        db_path = store_db_path(self._data_root, owner_plugin, store.slug)
        now = time.time()
        with self._lock_for(db_path).acquire():
            conn = self._open_conn(db_path)
            try:
                conn.execute("BEGIN IMMEDIATE")
                schema_version = self._apply_store_migrations(
                    conn,
                    store_id=store.store_id,
                    owner_plugin=owner_plugin,
                    store=store,
                    manifest_hash=manifest_hash,
                    now=now,
                    extra_indexes=extra_indexes or {},
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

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
            reg = self._open_conn(self._registry_path)
            try:
                reg.execute("BEGIN IMMEDIATE")
                existing = reg.execute(
                    "SELECT registered_at FROM stores WHERE store_id = ?",
                    (store.store_id,),
                ).fetchone()
                reg_at = float(existing["registered_at"]) if existing else now
                reg.execute(
                    """
                    INSERT INTO stores (
                        store_id, owner_plugin, slug, path, schema_version, durability,
                        datatypes_json, indexes_json, exports_json, collections_meta_json,
                        state, registered_at, updated_at, manifest_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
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
                        manifest_hash = excluded.manifest_hash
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
        )
        with self._stores_guard:
            self._stores[store.store_id] = meta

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

    # -- registry queries --------------------------------------------------

    def get_store_meta(self, store_id: str) -> _StoreRuntimeMeta:
        with self._stores_guard:
            meta = self._stores.get(store_id)
        if meta is None:
            self._load_registry_cache()
            with self._stores_guard:
                meta = self._stores.get(store_id)
        if meta is None:
            raise StoreNotFoundError(f'store "{store_id}" is not registered')
        return meta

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
    )
