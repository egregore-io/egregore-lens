"""Swappable StorageBackend contract and backend factory for the Lens Storage Standard (T-1896).

SQLite (``SQLiteDataEngine``) is the local-first default. Postgres
(``PostgresDataBackend``) plugs into the exact same ``StorageBackend`` protocol
for team/hosted setups, mapping full-text search to ``tsvector``/``tsquery``
and vector search to ``pgvector``.
"""

from __future__ import annotations

import contextlib
import os
from pathlib import Path
from typing import Any, Iterator, Protocol, runtime_checkable

from lens.plugin.data.declarations import FileDecl, StoreDecl
from lens.plugin.data.errors import BackendUnavailableError
from lens.plugin.data.models import (
    AuditEvent,
    RegisteredCollectionInfo,
    RegisteredFileInfo,
    RegisteredStoreInfo,
    RetentionPruneReport,
    SearchHit,
    StoreCheckReport,
    VectorHit,
)
from lens.plugin.data.query import ExtFilter, Filter, OrderBy


@runtime_checkable
class StorageBackend(Protocol):
    """Swappable storage engine protocol consumed by ``DataLayer`` (T-1896)."""

    backend_kind: str

    def register_store(
        self,
        owner_plugin: str,
        store: StoreDecl,
        manifest_hash: str,
        *,
        kernel_range: str = "",
        path_override: Path | None = None,
        extra_indexes: dict[str, list[tuple[tuple[str, ...], bool]]] | None = None,
    ) -> RegisteredStoreInfo: ...

    def register_file(
        self,
        owner_plugin: str,
        file_decl: FileDecl,
    ) -> RegisteredFileInfo: ...

    def set_plugin_state(self, plugin_id: str, state: str) -> None: ...

    def reconcile_kernel_version(self, kernel_version: str) -> list[str]: ...

    def get_store_meta(self, store_id: str) -> Any: ...

    def list_stores(self, *, owner_plugin: str | None = None) -> list[RegisteredStoreInfo]: ...

    def list_collections(self, *, store_id: str | None = None, owner_plugin: str | None = None) -> list[RegisteredCollectionInfo]: ...

    def list_files(self, *, owner_plugin: str | None = None) -> list[RegisteredFileInfo]: ...

    def find_stores_for_plugin(self, plugin_id: str) -> list[Any]: ...

    def set_grant(self, caller_plugin: str, store_id: str, mode: str, allowed: bool) -> None: ...

    def is_grant_denied(self, caller_plugin: str, store_id: str, mode: str) -> bool: ...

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
    ) -> None: ...

    def list_audit_events(
        self,
        *,
        store_id: str | None = None,
        caller_plugin: str | None = None,
        limit: int = 100,
    ) -> list[AuditEvent]: ...

    def write_session(self, store_id: str) -> contextlib.AbstractContextManager[Any]: ...

    def read_session(self, store_id: str) -> contextlib.AbstractContextManager[Any]: ...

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
    ) -> Any: ...

    def open_external_readonly(
        self,
        db_path: Path,
        *,
        caller_plugin: str,
        actor: str,
        reason: str,
        timeout: float = 2.0,
    ) -> Any: ...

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
    ) -> Any: ...

    def record_relational_migration(
        self,
        store_id: str,
        *,
        schema_version: int,
        owner_plugin: str,
    ) -> None: ...

    def ensure_indexes(
        self,
        store_id: str,
        collection: str,
        indexes: list[tuple[tuple[str, ...], bool]],
    ) -> None: ...

    def register_extension_index_paths(
        self,
        store_id: str,
        collection: str,
        plugin_id: str,
        paths: tuple[str, ...],
    ) -> None: ...

    def create_row(self, store_id: str, collection: str, payload: dict[str, Any], *, id_prefix: str = "rec", conn: Any = None) -> dict[str, Any]: ...

    def append_event(self, store_id: str, collection: str, payload: dict[str, Any], *, id_prefix: str = "evt", conn: Any = None) -> dict[str, Any]: ...

    def get_row(self, store_id: str, collection: str, entity_id: str, *, conn: Any = None) -> dict[str, Any] | None: ...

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
        conn: Any = None,
    ) -> list[dict[str, Any]]: ...

    def update_row(self, store_id: str, collection: str, entity_id: str, payload: dict[str, Any], *, expected_revision: int, conn: Any = None) -> dict[str, Any]: ...

    def delete_row(self, store_id: str, collection: str, entity_id: str, *, expected_revision: int | None = None, conn: Any = None) -> bool: ...

    def set_extension(self, store_id: str, collection: str, entity_id: str, plugin_id: str, payload: dict[str, Any], *, updated_by: str, index_paths: tuple[str, ...] = (), conn: Any = None) -> dict[str, Any]: ...

    def get_extension(self, store_id: str, collection: str, entity_id: str, plugin_id: str, *, conn: Any = None) -> dict[str, Any] | None: ...

    def kv_get(self, store_id: str, collection: str, key: str, *, conn: Any = None) -> Any | None: ...

    def kv_set(self, store_id: str, collection: str, key: str, value: Any, *, conn: Any = None) -> None: ...

    def kv_delete(self, store_id: str, collection: str, key: str, *, conn: Any = None) -> bool: ...

    def kv_list(self, store_id: str, collection: str, *, prefix: str | None = None, conn: Any = None) -> dict[str, Any]: ...

    def search(
        self,
        query: str,
        *,
        store_ids: list[str] | tuple[str, ...] | None = None,
        limit: int = 50,
        caller_plugin: str = "lens.core",
        actor: str = "system",
    ) -> list[SearchHit]: ...

    def upsert_vector(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        vector: list[float] | tuple[float, ...],
        *,
        metadata: dict[str, Any] | None = None,
        conn: Any = None,
    ) -> None: ...

    def delete_vector(
        self,
        store_id: str,
        collection: str,
        entity_id: str,
        *,
        conn: Any = None,
    ) -> bool: ...

    def query_vectors(
        self,
        store_id: str,
        collection: str,
        query_vector: list[float] | tuple[float, ...],
        *,
        limit: int = 10,
        min_score: float = -1.0,
        conn: Any = None,
    ) -> list[VectorHit]: ...

    def prune_retention(
        self,
        *,
        now_s: float | None = None,
        batch_size: int = 250,
    ) -> RetentionPruneReport: ...

    def check_store(self, store_id: str) -> StoreCheckReport: ...

    def backup_store(self, store_id: str, dest_dir: Path) -> str: ...


class PostgresDataBackend:
    """UNIMPLEMENTED placeholder for a future Postgres ``StorageBackend`` (T-1896).

    Postgres support is planned for a later hosted/team deployment phase; today
    only ``SQLiteDataEngine`` is implemented. Selecting ``postgres`` reserves
    the DSN configuration contract (``tsvector`` FTS + ``pgvector`` vectors)
    and fails closed with ``BackendUnavailableError`` (not implemented) on every
    storage operation.
    """

    backend_kind: str = "postgres"
    implemented: bool = False
    fts_strategy: str = "tsvector"
    vector_strategy: str = "pgvector"

    def __init__(self, dsn: str) -> None:
        cleaned = (dsn or "").strip()
        if not cleaned.startswith(("postgres://", "postgresql://")):
            raise BackendUnavailableError(
                "Postgres storage backend is not implemented yet and requires a valid "
                "postgres:// or postgresql:// DSN (set LENS_DATA_POSTGRES_DSN)."
            )
        self._dsn = cleaned

    @property
    def dsn_scheme(self) -> str:
        return self._dsn.split("://", 1)[0]

    def _unavailable(self, op: str) -> Any:
        raise BackendUnavailableError(
            f"PostgresDataBackend.{op} is not implemented yet; Lens currently implements "
            "SQLiteDataEngine only (Postgres backend is planned for a later team/hosted phase)."
        )

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        return lambda *args, **kwargs: self._unavailable(name)


def create_storage_backend(
    data_root: Path,
    *,
    backend: str | None = None,
    dsn: str | None = None,
) -> StorageBackend:
    """Instantiate the configured storage backend (SQLite implemented; Postgres unimplemented placeholder)."""
    selected = (backend or os.environ.get("LENS_DATA_BACKEND") or "sqlite").strip().lower()
    if selected == "sqlite":
        from lens.plugin.data.engine import SQLiteDataEngine

        return SQLiteDataEngine(data_root)
    if selected in ("postgres", "postgresql"):
        eff_dsn = dsn if dsn is not None else os.environ.get("LENS_DATA_POSTGRES_DSN", "")
        return PostgresDataBackend(eff_dsn)  # type: ignore[return-value]
    raise BackendUnavailableError(
        f'Unsupported Lens storage backend "{selected}". Choose "sqlite" or "postgres".'
    )
