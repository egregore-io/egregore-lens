"""Typed Host Data API (`DataLayer`, `PluginDataAPI`, handles) for C24 / T-1133 / T-1326.

Zero ``sqlite3`` imports, zero SQL strings, and zero ``.db`` filesystem paths
appear in this module or any value it returns.
"""

from __future__ import annotations

import contextlib
import os
import threading
from pathlib import Path
from typing import Any, Callable, Generic, Iterator, TypeVar

from lens.plugin.data.backend import StorageBackend, create_storage_backend
from lens.plugin.data.declarations import (
    FileDecl,
    LENS_KERNEL_VERSION,
    PluginDataDeclaration,
    RetentionClass,
    SharedAccess,
    StorageClass,
    StoreDecl,
    kernel_store_id,
    plugin_store_id,
)
from lens.plugin.data.engine import SQLiteDataEngine, _StoreRuntimeMeta
from lens.plugin.data.errors import (
    CollectionNotFoundError,
    DataAccessDeniedError,
    DataLayerError,
    ExportNotFoundError,
    ImmutableEventError,
    StoreNotFoundError,
)
from lens.plugin.data.models import (
    AuditEvent,
    LensDataModel,
    LensEvent,
    LensExtension,
    LensLink,
    LensRecord,
    RegisteredCollectionInfo,
    RegisteredFileInfo,
    RegisteredStoreInfo,
    RetentionPruneReport,
    SearchHit,
    StoreCheckReport,
    VectorHit,
)
from lens.plugin.data.query import ExtFilter, Filter, OrderBy, where_ext

# Lazy structured-event emitter (see engine.py).
emit_lens_nexus_event: Any = None


def _emit_api_event(**kwargs: Any) -> None:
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

T = TypeVar("T", bound=LensDataModel)
E = TypeVar("E", bound=LensExtension)


def _default_data_root() -> Path:
    override = os.environ.get("LENS_DATA_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".local" / "share" / "egregore-lens"


def _resolve_store_slug(
    engine: SQLiteDataEngine,
    owner_plugin: str,
    explicit_slug: str | None,
    collection: str | None = None,
) -> _StoreRuntimeMeta:
    if explicit_slug:
        sid = (
            f"lens.kernel.{explicit_slug}"
            if owner_plugin == "core"
            else plugin_store_id(owner_plugin, explicit_slug)
        )
        return engine.get_store_meta(sid)
    stores = engine.find_stores_for_plugin(owner_plugin)
    if collection is not None:
        matching = [s for s in stores if collection in s.collections]
        if len(matching) == 1:
            return matching[0]
        if len(matching) > 1:
            raise DataLayerError(
                f'collection "{collection}" exists in multiple stores for "{owner_plugin}"; '
                "specify __store__ or store="
            )
    if len(stores) == 1:
        return stores[0]
    if not stores:
        raise StoreNotFoundError(f'plugin "{owner_plugin}" has no registered data stores')
    raise DataLayerError(
        f'plugin "{owner_plugin}" declares multiple stores; specify store slug explicitly'
    )


def _deny_access(caller_plugin: str, store_id: str, collection: str, mode: str, message: str) -> None:
    _emit_api_event(
        component="lens.plugin.data",
        event="data.access_denied",
        level="warn",
        outcome="refused",
        summary=message,
        data={
            "caller_plugin": caller_plugin,
            "store_id": store_id,
            "collection": collection,
            "mode": mode,
        },
    )
    raise DataAccessDeniedError(message)


def _check_access(
    engine: StorageBackend,
    meta: _StoreRuntimeMeta,
    *,
    caller_plugin: str,
    collection: str,
    mode: str,
) -> None:
    if caller_plugin == meta.owner_plugin or caller_plugin == "lens.core":
        return
    if engine.is_grant_denied(caller_plugin, meta.store_id, mode):
        _deny_access(
            caller_plugin,
            meta.store_id,
            collection,
            mode,
            f'plugin "{caller_plugin}" is denied {mode} access to "{meta.store_id}"',
        )
    if mode == "write":
        decl = meta.collections.get(collection)
        if decl is None:
            raise CollectionNotFoundError(
                f'collection "{collection}" is not declared on store "{meta.store_id}"'
            )
        if meta.owner_plugin == "core":
            if decl.writable_by is None or caller_plugin not in decl.writable_by:
                _deny_access(
                    caller_plugin,
                    meta.store_id,
                    collection,
                    mode,
                    f'plugin "{caller_plugin}" cannot write to kernel store "{meta.store_id}.{collection}"',
                )
        elif decl.writable_by is not None:
            if "*" not in decl.writable_by and caller_plugin not in decl.writable_by:
                _deny_access(
                    caller_plugin,
                    meta.store_id,
                    collection,
                    mode,
                    f'plugin "{caller_plugin}" is not listed in writableBy for "{meta.store_id}.{collection}"',
                )


def _check_transaction_write_access(
    engine: SQLiteDataEngine,
    meta: _StoreRuntimeMeta,
    *,
    caller_plugin: str,
) -> None:
    if caller_plugin == meta.owner_plugin or caller_plugin == "lens.core":
        return
    if engine.is_grant_denied(caller_plugin, meta.store_id, "write"):
        raise DataAccessDeniedError(
            f'plugin "{caller_plugin}" is denied write access to "{meta.store_id}"'
        )
    if meta.owner_plugin == "core":
        can_write_any = any(
            c.writable_by is not None and caller_plugin in c.writable_by
            for c in meta.collections.values()
        )
        if not can_write_any:
            raise DataAccessDeniedError(
                f'plugin "{caller_plugin}" cannot open write transaction on kernel store "{meta.store_id}"'
            )
        return
    if meta.collections and all(
        c.writable_by is not None
        and "*" not in c.writable_by
        and caller_plugin not in c.writable_by
        for c in meta.collections.values()
    ):
        raise DataAccessDeniedError(
            f'plugin "{caller_plugin}" has no writable collections in "{meta.store_id}"'
        )


class CollectionHandle(Generic[T]):
    """Typed handle over a single ``LensRecord``, ``LensLink``, or ``LensEvent`` collection."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        meta: _StoreRuntimeMeta,
        model_cls: type[T],
        collection_name: str,
        *,
        caller_plugin: str,
        actor: str,
        conn: Any = None,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._model_cls = model_cls
        self._collection = collection_name
        self._caller_plugin = caller_plugin
        self._actor = actor
        self._conn = conn
        decl = meta.collections.get(collection_name)
        if decl is None:
            raise CollectionNotFoundError(
                f'collection "{collection_name}" is not declared on store "{meta.store_id}"'
            )
        expected_base = model_cls.base_kind()
        if decl.base != expected_base:
            raise DataLayerError(
                f'model {model_cls.__name__} ({expected_base}) does not match '
                f'declared base {decl.base} for "{meta.store_id}.{collection_name}"'
            )
        self._decl = decl
        if model_cls.__indexes__ and conn is None:
            self._engine.ensure_indexes(
                meta.store_id,
                collection_name,
                [(idx.fields, idx.unique) for idx in model_cls.__indexes__],
            )

    def _audit_if_cross_plugin(self, op: str, entity_ids: list[str] | tuple[str, ...] = ()) -> None:
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op=op,
                entity_ids=entity_ids,
            )

    def get(self, entity_id: str) -> T | None:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        row = self._engine.get_row(
            self._meta.store_id,
            self._collection,
            entity_id,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("get", [entity_id] if row else [])
        return self._model_cls.model_validate(row) if row is not None else None

    def list(
        self,
        *,
        order_by: list[OrderBy] | tuple[OrderBy, ...] | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[T]:
        return self.query(order_by=order_by, limit=limit, offset=offset)

    def query(
        self,
        *,
        filters: list[Filter] | tuple[Filter, ...] | None = None,
        ext_filters: list[ExtFilter] | tuple[ExtFilter, ...] | None = None,
        order_by: list[OrderBy] | tuple[OrderBy, ...] | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[T]:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        rows = self._engine.query_rows(
            self._meta.store_id,
            self._collection,
            filters=filters,
            ext_filters=ext_filters,
            order_by=order_by,
            limit=limit,
            offset=offset,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("query", [r["id"] for r in rows[:25]])
        return [self._model_cls.model_validate(r) for r in rows]

    def create(self, item: T) -> T:
        if not isinstance(item, self._model_cls):
            raise TypeError(f"expected instance of {self._model_cls.__name__}")
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        raw = self._engine.create_row(
            self._meta.store_id,
            self._collection,
            item.model_dump(mode="json"),
            id_prefix=self._model_cls.__id_prefix__,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("create", [raw["id"]])
        return self._model_cls.model_validate(raw)

    def append(self, event: T) -> T:
        if not isinstance(event, LensEvent) or not isinstance(event, self._model_cls):
            raise TypeError(f"append requires an instance of {self._model_cls.__name__} (LensEvent)")
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        raw = self._engine.append_event(
            self._meta.store_id,
            self._collection,
            event.model_dump(mode="json"),
            id_prefix=self._model_cls.__id_prefix__,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("append", [raw["id"]])
        return self._model_cls.model_validate(raw)

    def update(self, entity_id: str, *, expected_revision: int, **patch: Any) -> T:
        if issubclass(self._model_cls, LensEvent):
            raise ImmutableEventError(
                f'cannot update immutable LensEvent collection "{self._collection}"'
            )
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        # Validate patched shape via Pydantic and normalize typed models to JSON primitives.
        current = self._engine.get_row(
            self._meta.store_id, self._collection, entity_id, conn=self._conn
        )
        normalized_patch: dict[str, Any] = patch
        if current is not None:
            candidate = {**current, **patch}
            validated = self._model_cls.model_validate(candidate)
            dumped = validated.model_dump(mode="json")
            normalized_patch = {k: dumped[k] for k in patch if k in dumped}
        raw = self._engine.update_row(
            self._meta.store_id,
            self._collection,
            entity_id,
            normalized_patch,
            expected_revision=expected_revision,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("update", [entity_id])
        return self._model_cls.model_validate(raw)

    def delete(self, entity_id: str, *, expected_revision: int | None = None) -> bool:
        if issubclass(self._model_cls, LensEvent):
            raise ImmutableEventError(
                f'cannot delete immutable LensEvent "{entity_id}" in "{self._collection}"'
            )
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        deleted = self._engine.delete_row(
            self._meta.store_id,
            self._collection,
            entity_id,
            expected_revision=expected_revision,
            conn=self._conn,
        )
        if deleted:
            self._audit_if_cross_plugin("delete", [entity_id])
        return deleted


    def upsert_vector(
        self,
        entity_id: str,
        vector: list[float] | tuple[float, ...],
        *,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        self._engine.upsert_vector(
            self._meta.store_id,
            self._collection,
            entity_id,
            vector,
            metadata=metadata,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("vector.upsert", [entity_id])

    def delete_vector(self, entity_id: str) -> bool:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        deleted = self._engine.delete_vector(
            self._meta.store_id,
            self._collection,
            entity_id,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("vector.delete", [entity_id] if deleted else [])
        return deleted

    def search_vectors(
        self,
        query_vector: list[float] | tuple[float, ...],
        *,
        limit: int = 10,
        min_score: float = -1.0,
    ) -> list[VectorHit]:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        hits = self._engine.query_vectors(
            self._meta.store_id,
            self._collection,
            query_vector,
            limit=limit,
            min_score=min_score,
            conn=self._conn,
        )
        self._audit_if_cross_plugin("vector.search", [h.id for h in hits[:25]])
        return hits


class RelationalStoreHandle:
    """Host-managed relational door for declared plugin/core stores (T-1896).

    Plugins and domains never import ``sqlite3`` or construct ``.db`` paths;
    all connections, ownership checks, read-only enforcement, permissions,
    auditing, and migration version recording flow through ``StorageBackend``.
    """

    def __init__(
        self,
        engine: StorageBackend,
        meta: _StoreRuntimeMeta,
        *,
        caller_plugin: str,
        actor: str,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._caller_plugin = caller_plugin
        self._actor = actor

    @property
    def store_id(self) -> str:
        return self._meta.store_id

    @property
    def owner_plugin(self) -> str:
        return self._meta.owner_plugin

    @property
    def schema_version(self) -> int:
        return self._engine.get_store_meta(self._meta.store_id).schema_version

    def exists(self) -> bool:
        return self._engine.get_store_meta(self._meta.store_id).db_path.exists()

    def stat_key(self) -> tuple[str, int, int] | None:
        db_path = self._engine.get_store_meta(self._meta.store_id).db_path
        try:
            st = os.lstat(db_path)
        except OSError:
            return None
        return (str(db_path), st.st_dev, st.st_ino)

    def open(
        self,
        *,
        mode: str = "rw",
        timeout: float = 10.0,
        isolation_level: str | None = None,
        check_same_thread: bool = False,
        synchronous: str | None = None,
        journal_mode: str | None = "WAL",
        create: bool = True,
    ) -> Any:
        return self._engine.open_relational_connection(
            self._meta.store_id,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            mode=mode,
            timeout=timeout,
            isolation_level=isolation_level,
            check_same_thread=check_same_thread,
            synchronous=synchronous,
            journal_mode=journal_mode,
            create=create,
        )

    @contextlib.contextmanager
    def connect(
        self,
        *,
        mode: str = "rw",
        timeout: float = 10.0,
        isolation_level: str | None = None,
        check_same_thread: bool = False,
        synchronous: str | None = None,
        journal_mode: str | None = "WAL",
        create: bool = True,
    ) -> Iterator[Any]:
        conn = self.open(
            mode=mode,
            timeout=timeout,
            isolation_level=isolation_level,
            check_same_thread=check_same_thread,
            synchronous=synchronous,
            journal_mode=journal_mode,
            create=create,
        )
        try:
            yield conn
        finally:
            conn.close()

    def migrate(self, target_version: int, migrate_fn: Callable[[Any], None]) -> bool:
        """Run ``migrate_fn(conn)`` inside an immediate write transaction when
        ``schema_version < target_version``, then update the Storage Registry."""
        if target_version < 1:
            raise DataLayerError("target_version must be >= 1")
        current = self.schema_version
        if current >= target_version:
            return False
        with self.connect(mode="rw", isolation_level=None) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                migrate_fn(conn)
                conn.execute("COMMIT")
            except BaseException:
                if getattr(conn, "in_transaction", False):
                    conn.execute("ROLLBACK")
                raise
        self._engine.record_relational_migration(
            self._meta.store_id,
            schema_version=target_version,
            owner_plugin=self._caller_plugin,
        )
        return True


class KVHandle:
    """Typed handle over a ``LensKV`` collection."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        meta: _StoreRuntimeMeta,
        collection_name: str,
        *,
        caller_plugin: str,
        actor: str,
        conn: Any = None,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._collection = collection_name
        self._caller_plugin = caller_plugin
        self._actor = actor
        self._conn = conn
        decl = meta.collections.get(collection_name)
        if decl is None:
            raise CollectionNotFoundError(
                f'collection "{collection_name}" is not declared on store "{meta.store_id}"'
            )
        if decl.base != "LensKV":
            raise DataLayerError(f'collection "{collection_name}" is {decl.base}, not LensKV')

    def _audit_if_cross_plugin(self, op: str, keys: list[str] = ()) -> None:  # type: ignore[assignment]
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op=op,
                entity_ids=list(keys),
            )

    def get(self, key: str, default: Any = None) -> Any:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        found, value = self._engine.kv_get(
            self._meta.store_id, self._collection, key, conn=self._conn
        )
        self._audit_if_cross_plugin("kv.get", [key] if found else [])
        return value if found else default

    def set(self, key: str, value: Any) -> None:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        self._engine.kv_set(
            self._meta.store_id, self._collection, key, value, conn=self._conn
        )
        self._audit_if_cross_plugin("kv.set", [key])

    def delete(self, key: str) -> bool:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="write",
        )
        deleted = self._engine.kv_delete(
            self._meta.store_id, self._collection, key, conn=self._conn
        )
        if deleted:
            self._audit_if_cross_plugin("kv.delete", [key])
        return deleted

    def list(self, *, prefix: str = "") -> dict[str, Any]:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        items = self._engine.kv_list(
            self._meta.store_id, self._collection, prefix=prefix, conn=self._conn
        )
        self._audit_if_cross_plugin("kv.list", list(items.keys())[:25])
        return items


class ExtensionHandle(Generic[E]):
    """Typed handle for reading and attaching a ``LensExtension`` payload."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        target_meta: _StoreRuntimeMeta,
        ext_cls: type[E],
        *,
        caller_plugin: str,
        actor: str,
        conn: Any = None,
    ) -> None:
        self._engine = engine
        self._meta = target_meta
        self._ext_cls = ext_cls
        self._collection = ext_cls.__target_collection__
        self._caller_plugin = caller_plugin
        self._actor = actor
        self._conn = conn

    def get(self, entity_id: str, *, plugin_id: str | None = None) -> E | None:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        owner = plugin_id or self._caller_plugin
        raw = self._engine.get_extension(
            self._meta.store_id,
            self._collection,
            entity_id,
            owner,
            conn=self._conn,
        )
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op="extension.get",
                entity_ids=[entity_id] if raw else [],
            )
        return self._ext_cls.model_validate(raw) if raw is not None else None

    def set(self, entity_id: str, value: E) -> E:
        if not isinstance(value, self._ext_cls):
            raise TypeError(f"expected instance of {self._ext_cls.__name__}")
        if self._caller_plugin != self._meta.owner_plugin:
            if self._engine.is_grant_denied(self._caller_plugin, self._meta.store_id, "write"):
                raise DataAccessDeniedError(
                    f'plugin "{self._caller_plugin}" is denied write access to "{self._meta.store_id}"'
                )
        raw = self._engine.set_extension(
            self._meta.store_id,
            self._collection,
            entity_id,
            self._caller_plugin,
            value.model_dump(mode="json"),
            updated_by=self._actor,
            index_paths=tuple(self._ext_cls.__index_paths__),
            conn=self._conn,
        )
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op="extension.set",
                entity_ids=[entity_id],
            )
        return self._ext_cls.model_validate(raw)

    def query_entities(
        self,
        *,
        path: str,
        eq: Any = None,
        ne: Any = None,
        in_: list[Any] | tuple[Any, ...] | None = None,
        prefix: str | None = None,
        plugin_id: str | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Query target entities by an indexed extension path."""
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        ext_filter = where_ext(
            plugin_id or self._caller_plugin,
            path,
            eq=eq,
            ne=ne,
            in_=in_,
            prefix=prefix,
        )
        rows = self._engine.query_rows(
            self._meta.store_id,
            self._collection,
            ext_filters=[ext_filter],
            limit=limit,
            conn=self._conn,
        )
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op="extension.query",
                entity_ids=[r["id"] for r in rows[:25]],
            )
        return rows


class ExportReadHandle:
    """Audited read-only handle over another plugin's declared export."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        meta: _StoreRuntimeMeta,
        collection_name: str,
        export_name: str,
        *,
        caller_plugin: str,
        actor: str,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._collection = collection_name
        self._export_name = export_name
        self._caller_plugin = caller_plugin
        self._actor = actor

    def get(self, entity_id: str) -> dict[str, Any] | None:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        row = self._engine.get_row(self._meta.store_id, self._collection, entity_id)
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op=f"export.get:{self._export_name}",
                entity_ids=[entity_id] if row else [],
            )
        return row

    def query(
        self,
        *,
        filters: list[Filter] | tuple[Filter, ...] | None = None,
        ext_filters: list[ExtFilter] | tuple[ExtFilter, ...] | None = None,
        order_by: list[OrderBy] | tuple[OrderBy, ...] | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=self._collection,
            mode="read",
        )
        rows = self._engine.query_rows(
            self._meta.store_id,
            self._collection,
            filters=filters,
            ext_filters=ext_filters,
            order_by=order_by,
            limit=limit,
            offset=offset,
        )
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=self._collection,
                op=f"export.query:{self._export_name}",
                entity_ids=[r["id"] for r in rows[:25]],
            )
        return rows


class StoreAccessHandle:
    """Audited handle over any registered logical C24 store (same-plugin or cross-plugin)."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        meta: _StoreRuntimeMeta,
        *,
        caller_plugin: str,
        actor: str,
        conn: Any = None,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._caller_plugin = caller_plugin
        self._actor = actor
        self._conn = conn

    @property
    def store_id(self) -> str:
        return self._meta.store_id

    @property
    def owner_plugin(self) -> str:
        return self._meta.owner_plugin

    def collection(self, model_cls: type[T], *, name: str | None = None) -> CollectionHandle[T]:
        col_name = name or model_cls.__collection__
        if not col_name:
            raise DataLayerError(f"{model_cls.__name__} must define __collection__ or pass name=")
        return CollectionHandle(
            self._engine,
            self._meta,
            model_cls,
            col_name,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            conn=self._conn,
        )

    def kv(self, collection: str) -> KVHandle:
        return KVHandle(
            self._engine,
            self._meta,
            collection,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            conn=self._conn,
        )

    def query_raw_dicts(
        self,
        collection: str,
        *,
        filters: list[Filter] | tuple[Filter, ...] | None = None,
        ext_filters: list[ExtFilter] | tuple[ExtFilter, ...] | None = None,
        order_by: list[OrderBy] | tuple[OrderBy, ...] | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        _check_access(
            self._engine,
            self._meta,
            caller_plugin=self._caller_plugin,
            collection=collection,
            mode="read",
        )
        rows = self._engine.query_rows(
            self._meta.store_id,
            collection,
            filters=filters,
            ext_filters=ext_filters,
            order_by=order_by,
            limit=limit,
            offset=offset,
            conn=self._conn,
        )
        if self._caller_plugin != self._meta.owner_plugin:
            self._engine.record_audit(
                caller_plugin=self._caller_plugin,
                actor=self._actor,
                store_id=self._meta.store_id,
                collection=collection,
                op="store.query",
                entity_ids=[r["id"] for r in rows[:25]],
            )
        return rows


class TransactionHandle:
    """Atomic single-store write transaction yielded by ``host.data.transaction()``."""

    def __init__(
        self,
        engine: SQLiteDataEngine,
        meta: _StoreRuntimeMeta,
        conn: Any,
        *,
        caller_plugin: str,
        actor: str,
    ) -> None:
        self._engine = engine
        self._meta = meta
        self._conn = conn
        self._caller_plugin = caller_plugin
        self._actor = actor

    def collection(self, model_cls: type[T], *, name: str | None = None) -> CollectionHandle[T]:
        col_name = name or model_cls.__collection__
        if not col_name:
            raise DataLayerError(f"{model_cls.__name__} must define __collection__ or pass name=")
        return CollectionHandle(
            self._engine,
            self._meta,
            model_cls,
            col_name,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            conn=self._conn,
        )

    def kv(self, collection: str) -> KVHandle:
        return KVHandle(
            self._engine,
            self._meta,
            collection,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            conn=self._conn,
        )

    def extension(self, ext_cls: type[E]) -> ExtensionHandle[E]:
        if ext_cls.__target_plugin__ != self._meta.owner_plugin:
            raise DataLayerError(
                f"transaction targets store {self._meta.store_id} (owner {self._meta.owner_plugin}), "
                f"not {ext_cls.__target_plugin__}"
            )
        return ExtensionHandle(
            self._engine,
            self._meta,
            ext_cls,
            caller_plugin=self._caller_plugin,
            actor=self._actor,
            conn=self._conn,
        )


class PluginDataAPI:
    """``BackendHost.data`` — a plugin's ONLY door to persisted data (C24)."""

    def __init__(
        self,
        data_layer: "DataLayer",
        plugin_id: str,
        *,
        actor: str | None = None,
    ) -> None:
        self._layer = data_layer
        self._engine = data_layer._engine
        self._plugin_id = plugin_id
        self._actor = actor or plugin_id

    def collection(
        self,
        model_cls: type[T],
        *,
        store: str | None = None,
        name: str | None = None,
    ) -> CollectionHandle[T]:
        col_name = name or model_cls.__collection__
        if not col_name:
            raise DataLayerError(f"{model_cls.__name__} must define __collection__ or pass name=")
        slug = store or model_cls.__store__ or None
        meta = _resolve_store_slug(self._engine, self._plugin_id, slug, collection=col_name)
        return CollectionHandle(
            self._engine,
            meta,
            model_cls,
            col_name,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    def kv(self, collection: str, *, store: str | None = None) -> KVHandle:
        meta = _resolve_store_slug(self._engine, self._plugin_id, store, collection=collection)
        return KVHandle(
            self._engine,
            meta,
            collection,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    def extension(self, ext_cls: type[E]) -> ExtensionHandle[E]:
        target_plugin = ext_cls.__target_plugin__
        target_col = ext_cls.__target_collection__
        if not target_plugin or not target_col:
            raise DataLayerError(
                f"{ext_cls.__name__} must declare __target_plugin__ and __target_collection__"
            )
        target_meta = _resolve_store_slug(
            self._engine,
            target_plugin,
            ext_cls.__target_store__ or None,
            collection=target_col,
        )
        if ext_cls.__index_paths__:
            self._engine.register_extension_index_paths(
                target_meta.store_id,
                target_col,
                self._plugin_id,
                tuple(ext_cls.__index_paths__),
            )
        return ExtensionHandle(
            self._engine,
            target_meta,
            ext_cls,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    def export(
        self,
        target_plugin: str,
        export_name: str,
        *,
        store: str | None = None,
    ) -> ExportReadHandle:
        candidates = (
            [self._engine.get_store_meta(plugin_store_id(target_plugin, store))]
            if store
            else self._engine.find_stores_for_plugin(target_plugin)
        )
        for meta in candidates:
            exp = meta.exports.get(export_name)
            if exp is not None:
                if self._plugin_id != meta.owner_plugin and self._plugin_id != "lens.core":
                    if self._engine.is_grant_denied(self._plugin_id, meta.store_id, "read"):
                        raise DataAccessDeniedError(
                            f'plugin "{self._plugin_id}" is denied read access to "{meta.store_id}"'
                        )
                    if "*" not in exp.allow and self._plugin_id not in exp.allow:
                        raise DataAccessDeniedError(
                            f'plugin "{self._plugin_id}" is not allowed to read export '
                            f'"{target_plugin}:{export_name}"'
                        )
                return ExportReadHandle(
                    self._engine,
                    meta,
                    exp.collection,
                    export_name,
                    caller_plugin=self._plugin_id,
                    actor=self._actor,
                )
        raise ExportNotFoundError(
            f'export "{export_name}" is not declared by plugin "{target_plugin}"'
        )

    def store(self, store_id: str) -> StoreAccessHandle:
        meta = self._engine.get_store_meta(store_id)
        return StoreAccessHandle(
            self._engine,
            meta,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    @contextlib.contextmanager
    def transaction(
        self,
        *,
        store: str | None = None,
        store_id: str | None = None,
    ) -> Iterator[TransactionHandle]:
        meta = (
            self._engine.get_store_meta(store_id)
            if store_id
            else _resolve_store_slug(self._engine, self._plugin_id, store)
        )
        _check_transaction_write_access(
            self._engine,
            meta,
            caller_plugin=self._plugin_id,
        )
        with self._engine.write_session(meta.store_id) as conn:
            yield TransactionHandle(
                self._engine,
                meta,
                conn,
                caller_plugin=self._plugin_id,
                actor=self._actor,
            )

    def search(
        self,
        query: str,
        *,
        store_ids: list[str] | tuple[str, ...] | None = None,
        limit: int = 50,
    ) -> list[SearchHit]:
        return self._layer.search(
            query,
            store_ids=store_ids,
            limit=limit,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    def relational(self, store: str | None = None, *, store_id: str | None = None) -> RelationalStoreHandle:
        """Open a host-managed relational handle for a declared store (T-1896)."""
        meta = (
            self._engine.get_store_meta(store_id)
            if store_id
            else _resolve_store_slug(self._engine, self._plugin_id, store)
        )
        return RelationalStoreHandle(
            self._engine,
            meta,
            caller_plugin=self._plugin_id,
            actor=self._actor,
        )

    def stores(self) -> list[RegisteredStoreInfo]:
        return self._layer.list_stores(owner_plugin=self._plugin_id)

    def files(self) -> list[RegisteredFileInfo]:
        return self._layer.list_files(owner_plugin=self._plugin_id)


class DataLayer:
    """Host-level C24 / T-1896 Data Layer coordinator over a swappable ``StorageBackend``."""

    def __init__(
        self,
        data_root: Path | None = None,
        *,
        backend: StorageBackend | None = None,
        backend_kind: str | None = None,
        dsn: str | None = None,
    ) -> None:
        self._data_root = (data_root or _default_data_root()).expanduser()
        self._engine: StorageBackend = (
            backend
            if backend is not None
            else create_storage_backend(self._data_root, backend=backend_kind, dsn=dsn)
        )

    @property
    def backend_kind(self) -> str:
        return self._engine.backend_kind

    def adopt_legacy_stores_at_startup(self) -> dict[str, str]:
        """Adopt pre-T-1896 plugin SQLite files ONCE at startup before stores open (T-1896 r3)."""
        fn = getattr(self._engine, "adopt_legacy_stores_at_startup", None)
        if callable(fn):
            return fn()
        return {}

    def register_manifest_data(self, decl: PluginDataDeclaration) -> list[RegisteredStoreInfo]:
        registered: list[RegisteredStoreInfo] = []
        for store in decl.stores:
            info = self._engine.register_store(
                decl.plugin_id,
                store,
                decl.manifest_hash,
                kernel_range=decl.kernel_range,
            )
            registered.append(info)
        for file_decl in decl.files:
            self._engine.register_file(decl.plugin_id, file_decl)
        for ext in decl.extensions:
            if not ext.index_paths:
                continue
            try:
                target_meta = _resolve_store_slug(
                    self._engine,
                    ext.target_plugin,
                    ext.target_store,
                    collection=ext.target_collection,
                )
            except (StoreNotFoundError, DataLayerError):
                # Target plugin may load later; index paths also bind on extension(cls).
                continue
            self._engine.register_extension_index_paths(
                target_meta.store_id,
                ext.target_collection,
                decl.plugin_id,
                ext.index_paths,
            )
        return registered

    def register_kernel_store(
        self,
        store: StoreDecl,
        manifest_hash: str = "kernel-v1",
        *,
        path_override: Path | None = None,
    ) -> RegisteredStoreInfo:
        return self._engine.register_store(
            "core",
            store,
            manifest_hash,
            path_override=path_override,
        )

    def register_relational_store(
        self,
        owner_plugin: str,
        slug: str,
        *,
        tables: tuple[str, ...] | list[str],
        durability: str = "product",
        storage_class: StorageClass = "durable",
        retention: RetentionClass = "keep",
        shared_access: SharedAccess = "none",
        schema_version: int = 1,
        path_override: Path | None = None,
        manifest_hash: str = "relational-v1",
        kernel_range: str = "",
    ) -> RegisteredStoreInfo:
        sid = kernel_store_id(slug) if owner_plugin == "core" else plugin_store_id(owner_plugin, slug)
        decl = StoreDecl(
            slug=slug,
            store_id=sid,
            durability=durability,  # type: ignore[arg-type]
            collections=(),
            exports=(),
            storage_class=storage_class,
            retention=retention,
            schema_version=schema_version,
            shared_access=shared_access,
            tables=tuple(tables),
        )
        return self._engine.register_store(
            owner_plugin,
            decl,
            manifest_hash,
            kernel_range=kernel_range,
            path_override=path_override,
        )

    def relational(
        self,
        store_id: str,
        *,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> RelationalStoreHandle:
        meta = self._engine.get_store_meta(store_id)
        return RelationalStoreHandle(
            self._engine,
            meta,
            caller_plugin=caller_plugin,
            actor=actor,
        )

    def open_external_readonly(
        self,
        db_path: Path,
        *,
        caller_plugin: str = "lens.core",
        actor: str = "system",
        reason: str = "external_read",
        timeout: float = 2.0,
    ) -> Any:
        return self._engine.open_external_readonly(
            db_path,
            caller_plugin=caller_plugin,
            actor=actor,
            reason=reason,
            timeout=timeout,
        )

    def open_external_connection(
        self,
        db_path: Path | str,
        *,
        caller_plugin: str = "lens.core",
        actor: str = "system",
        reason: str = "external_access",
        mode: str = "ro",
        timeout: float = 2.0,
        isolation_level: str | None = "",
        check_same_thread: bool = False,
    ) -> Any:
        return self._engine.open_external_connection(
            db_path,
            caller_plugin=caller_plugin,
            actor=actor,
            reason=reason,
            mode=mode,
            timeout=timeout,
            isolation_level=isolation_level,
            check_same_thread=check_same_thread,
        )

    def set_plugin_state(self, plugin_id: str, state: str) -> None:
        self._engine.set_plugin_state(plugin_id, state)

    def reconcile_kernel_version(self, kernel_version: str = LENS_KERNEL_VERSION) -> list[str]:
        return self._engine.reconcile_kernel_version(kernel_version)

    def for_plugin(self, plugin_id: str, *, actor: str | None = None) -> PluginDataAPI:
        return PluginDataAPI(self, plugin_id, actor=actor)

    def list_stores(self, *, owner_plugin: str | None = None) -> list[RegisteredStoreInfo]:
        return self._engine.list_stores(owner_plugin=owner_plugin)

    def list_collections(
        self,
        *,
        store_id: str | None = None,
        owner_plugin: str | None = None,
    ) -> list[RegisteredCollectionInfo]:
        return self._engine.list_collections(store_id=store_id, owner_plugin=owner_plugin)

    def list_files(self, *, owner_plugin: str | None = None) -> list[RegisteredFileInfo]:
        return self._engine.list_files(owner_plugin=owner_plugin)

    def prune_retention(
        self,
        *,
        now_s: float | None = None,
        batch_size: int = 250,
    ) -> RetentionPruneReport:
        return self._engine.prune_retention(now_s=now_s, batch_size=batch_size)

    def search(
        self,
        query: str,
        *,
        store_ids: list[str] | tuple[str, ...] | None = None,
        limit: int = 50,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> list[SearchHit]:
        return self._engine.search(
            query,
            store_ids=store_ids,
            limit=limit,
            caller_plugin=caller_plugin,
            actor=actor,
        )

    def list_audit_events(
        self,
        *,
        store_id: str | None = None,
        caller_plugin: str | None = None,
        limit: int = 100,
    ) -> list[AuditEvent]:
        return self._engine.list_audit_events(
            store_id=store_id,
            caller_plugin=caller_plugin,
            limit=limit,
        )

    def set_grant(self, caller_plugin: str, store_id: str, mode: str, allowed: bool) -> None:
        self._engine.set_grant(caller_plugin, store_id, mode, allowed)

    def check_store(
        self,
        store_id: str,
        *,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> StoreCheckReport:
        report = self._engine.check_store(store_id)
        self._engine.record_audit(
            caller_plugin=caller_plugin,
            actor=actor,
            store_id=store_id,
            collection="*",
            op="store.check",
            detail=f"integrity_ok={report.integrity_ok}",
        )
        return report

    def backup_store(
        self,
        store_id: str,
        dest_dir: Path,
        *,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> str:
        filename = self._engine.backup_store(store_id, dest_dir)
        self._engine.record_audit(
            caller_plugin=caller_plugin,
            actor=actor,
            store_id=store_id,
            collection="*",
            op="store.backup",
            detail=filename,
        )
        return filename


_DEFAULT_LOCK = threading.Lock()
_DEFAULT_LAYERS: dict[Path, DataLayer] = {}


def default_data_layer(data_root: Path | None = None) -> DataLayer:
    """Process-shared ``DataLayer`` keyed by resolved data root."""
    root = (data_root or _default_data_root()).expanduser().resolve(strict=False)
    with _DEFAULT_LOCK:
        layer = _DEFAULT_LAYERS.get(root)
        if layer is None:
            layer = DataLayer(root)
            _DEFAULT_LAYERS[root] = layer
        return layer


def open_headless_data_layer(data_root: Path | None = None) -> DataLayer:
    """Headless entry point for CLI/tools when no Lens backend daemon is running.

    Runs the full Data Layer with validation, single-writer file locks, and
    registry auditing — never raw SQLite.
    """
    return DataLayer(data_root or _default_data_root())


def open_relational_handle(
    *,
    owner_plugin: str,
    slug: str,
    tables: tuple[str, ...] | list[str] = (),
    durability: str = "product",
    storage_class: StorageClass = "durable",
    retention: RetentionClass = "keep",
    shared_access: SharedAccess = "none",
    schema_version: int = 1,
    host_data: PluginDataAPI | None = None,
    path_override: Path | None = None,
    data_root: Path | None = None,
) -> RelationalStoreHandle:
    """Return a managed :class:`RelationalStoreHandle` backed by ``BackendHost.data``
    or the process-shared :class:`DataLayer` registry (T-1896).

    When ``host_data`` is provided (normal plugin runtime), this opens the
    manifest-declared store directly via ``host.data.relational(slug)``.
    When ``path_override`` is provided (core/domain stores or standalone tests
    with explicit paths), the store is registered in ``lens.kernel.registry.db``
    under ``owner_plugin`` without clobbering concurrent test paths.
    """
    if host_data is not None:
        return host_data.relational(slug)
    import hashlib

    layer = default_data_layer(data_root)
    resolved_override = path_override.expanduser() if path_override is not None else None
    effective_slug = slug
    base_sid = (
        kernel_store_id(slug)
        if owner_plugin == "core"
        else plugin_store_id(owner_plugin, slug)
    )
    if resolved_override is not None:
        try:
            existing = layer._engine.get_store_meta(base_sid)
        except StoreNotFoundError:
            existing = None
        if existing is not None and existing.db_path == resolved_override:
            caller = "lens.core" if owner_plugin == "core" else owner_plugin
            return layer.relational(base_sid, caller_plugin=caller, actor=caller)
        if existing is not None and existing.db_path != resolved_override:
            digest = hashlib.sha256(str(resolved_override).encode("utf-8")).hexdigest()[:8]
            effective_slug = f"{slug[:22]}-{digest}"
            alt_sid = (
                kernel_store_id(effective_slug)
                if owner_plugin == "core"
                else plugin_store_id(owner_plugin, effective_slug)
            )
            try:
                alt_existing = layer._engine.get_store_meta(alt_sid)
            except StoreNotFoundError:
                alt_existing = None
            if alt_existing is not None and alt_existing.db_path == resolved_override:
                caller = "lens.core" if owner_plugin == "core" else owner_plugin
                return layer.relational(alt_sid, caller_plugin=caller, actor=caller)
    else:
        try:
            existing = layer._engine.get_store_meta(base_sid)
        except StoreNotFoundError:
            existing = None
        if existing is not None:
            caller = "lens.core" if owner_plugin == "core" else owner_plugin
            return layer.relational(base_sid, caller_plugin=caller, actor=caller)
    info = layer.register_relational_store(
        owner_plugin,
        effective_slug,
        tables=tables,
        durability=durability,
        storage_class=storage_class,
        retention=retention,
        shared_access=shared_access,
        schema_version=schema_version,
        path_override=resolved_override,
    )
    caller = "lens.core" if owner_plugin == "core" else owner_plugin
    return layer.relational(info.store_id, caller_plugin=caller, actor=caller)


def open_external_sqlite(
    db_path: Path | str,
    *,
    caller_plugin: str = "lens.core",
    reason: str = "external_read",
    mode: str = "ro",
    timeout: float = 2.0,
    isolation_level: str | None = "",
    check_same_thread: bool = False,
) -> Any:
    """Open an external SQLite database (outside Lens's managed stores) through
    the host Data Layer engine."""
    return default_data_layer().open_external_connection(
        db_path,
        caller_plugin=caller_plugin,
        actor=caller_plugin,
        reason=reason,
        mode=mode,
        timeout=timeout,
        isolation_level=isolation_level,
        check_same_thread=check_same_thread,
    )


def open_memory_sqlite(
    *,
    caller_plugin: str = "lens.core",
    reason: str = "in_memory",
    isolation_level: str | None = "",
    check_same_thread: bool = False,
) -> Any:
    """Open an in-memory SQLite connection through the host Data Layer engine."""
    return open_external_sqlite(
        ":memory:",
        caller_plugin=caller_plugin,
        reason=reason,
        mode="rw",
        isolation_level=isolation_level,
        check_same_thread=check_same_thread,
    )
