"""Base datatypes plugins inherit to persist state via the Host Data Layer (C24 / T-1133).

Plugins declare subclasses of ``LensRecord``, ``LensLink``, ``LensEvent``, or
``LensExtension`` (or use ``LensKV``) and never write raw SQL, open SQLite
connections, or handle ``.db`` file paths.
"""

from __future__ import annotations

import secrets
import time
from dataclasses import dataclass
from typing import Any, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field


def generate_record_id(prefix: str = "rec") -> str:
    """Generate a lexicographically time-sortable opaque ID (UUIDv7-style)."""
    clean_prefix = prefix.strip().lower() or "rec"
    ms = int(time.time() * 1000) & 0xFFFFFFFFFFFF
    rand = secrets.token_hex(8)
    return f"{clean_prefix}_{ms:012x}{rand}"


@dataclass(frozen=True)
class Index:
    """Declared collection index compiled to additive SQLite indexes by the host."""

    fields: tuple[str, ...]
    unique: bool = False

    def __init__(self, *fields: str, unique: bool = False) -> None:
        if len(fields) == 1 and isinstance(fields[0], (list, tuple)):
            normalized = tuple(str(f) for f in fields[0])
        else:
            normalized = tuple(str(f) for f in fields)
        if not normalized:
            raise ValueError("Index requires at least one field")
        object.__setattr__(self, "fields", normalized)
        object.__setattr__(self, "unique", bool(unique))


class Ref(BaseModel):
    """Typed target reference stored on ``LensLink`` edges."""

    model_config = ConfigDict(extra="forbid")

    type: str = Field(min_length=1, max_length=64)
    ref: str = Field(min_length=1, max_length=512)
    version: str | None = Field(default=None, max_length=128)


class LensDataModel(BaseModel):
    """Abstract base class for host-managed plugin collections."""

    model_config = ConfigDict(extra="forbid")

    __store__: ClassVar[str] = ""
    __collection__: ClassVar[str] = ""
    __indexes__: ClassVar[tuple[Index, ...] | list[Index]] = ()
    __extensible__: ClassVar[bool] = False
    __immutable_delete_kinds__: ClassVar[tuple[str, ...]] = ()
    __id_prefix__: ClassVar[str] = "rec"

    @classmethod
    def base_kind(cls) -> str:
        if issubclass(cls, LensLink):
            return "LensLink"
        if issubclass(cls, LensEvent):
            return "LensEvent"
        if issubclass(cls, LensRecord):
            return "LensRecord"
        raise TypeError(f"{cls.__name__} must inherit from LensRecord, LensLink, or LensEvent")


class LensRecord(LensDataModel):
    """Mutable entity with host-managed ID, optimistic CAS revision, and timestamps."""

    __id_prefix__: ClassVar[str] = "rec"

    id: str = Field(default="")
    revision: int = Field(default=1, ge=1)
    created_at: float = Field(default=0.0)
    updated_at: float = Field(default=0.0)
    extensions: dict[str, dict[str, Any]] = Field(default_factory=dict)


class LensLink(LensDataModel):
    """Typed directed edge connecting an entity to a typed ``Ref`` target."""

    __id_prefix__: ClassVar[str] = "lnk"

    id: str = Field(default="")
    from_id: str = Field(min_length=1, max_length=256)
    to: Ref
    kind: str = Field(min_length=1, max_length=64)
    state: Literal["active", "superseded", "pruned"] = "active"
    revision: int = Field(default=1, ge=1)
    created_at: float = Field(default=0.0)
    updated_at: float = Field(default=0.0)
    extensions: dict[str, dict[str, Any]] = Field(default_factory=dict)


class LensEvent(LensDataModel):
    """Append-only immutable fact enforced by host SQLite triggers."""

    __id_prefix__: ClassVar[str] = "evt"

    id: str = Field(default="")
    subject_kind: str = Field(min_length=1, max_length=64)
    subject_id: str = Field(min_length=1, max_length=256)
    kind: str = Field(min_length=1, max_length=64)
    at: float = Field(default=0.0)
    by: str = Field(default="system", min_length=1, max_length=256)
    body: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    idempotency_key: str | None = Field(default=None, max_length=256)
    extensions: dict[str, dict[str, Any]] = Field(default_factory=dict)


class LensExtension(BaseModel):
    """Typed payload attached to another plugin's ``__extensible__ = True`` collection."""

    model_config = ConfigDict(extra="forbid")

    __target_plugin__: ClassVar[str] = ""
    __target_collection__: ClassVar[str] = ""
    __target_store__: ClassVar[str] = ""
    __index_paths__: ClassVar[tuple[str, ...] | list[str]] = ()

    entity_id: str = Field(default="")
    plugin_id: str = Field(default="")
    revision: int = Field(default=1, ge=1)
    updated_by: str = Field(default="system")
    updated_at: float = Field(default=0.0)


class LensKV:
    """Marker datatype for manifest-declared key-value collections inside a plugin store."""


class RegisteredStoreInfo(BaseModel):
    """Public metadata for a registered store. Never exposes on-disk file paths."""

    model_config = ConfigDict(extra="forbid")

    store_id: str
    owner_plugin: str
    slug: str
    schema_version: int
    durability: Literal["product", "rebuildable"]
    datatypes: dict[str, str]
    indexes: dict[str, list[list[str]]]
    state: Literal["active", "disabled", "migrating", "archived"]
    registered_at: float
    updated_at: float
    manifest_hash: str
    storage_class: Literal["durable", "transport", "stream", "cache"] = "durable"
    retention: Literal["keep", "14d", "24h", "on_delivery"] = "keep"
    shared_access: Literal["none", "read", "read_write"] = "none"
    backend_kind: str = "sqlite"
    kernel_range: str = ""
    tables: list[str] = Field(default_factory=list)


class RegisteredCollectionInfo(BaseModel):
    """One row from the unified storage registry's collection/table catalog."""

    model_config = ConfigDict(extra="forbid")

    store_id: str
    owner_plugin: str
    collection: str
    base: str
    retention: Literal["keep", "14d", "24h", "on_delivery"] = "keep"
    shared_access: Literal["none", "read", "read_write"] = "none"
    vector_dim: int | None = None
    schema_version: int = 1


class RegisteredFileInfo(BaseModel):
    """Declared plugin storage file (e.g. ``lens-transport.db``) in the unified registry."""

    model_config = ConfigDict(extra="forbid")

    owner_plugin: str
    name: str
    storage_class: Literal["durable", "transport", "stream", "cache"]
    retention: Literal["keep", "14d", "24h", "on_delivery"] = "keep"
    description: str = ""
    state: Literal["active", "disabled", "archived"] = "active"
    registered_at: float
    updated_at: float


class SearchHit(BaseModel):
    """Typed result returned by Lens-wide Data Layer search."""

    model_config = ConfigDict(extra="forbid")

    store_id: str
    collection: str
    id: str
    snippet: str


class VectorHit(BaseModel):
    """Typed vector similarity result mapped per storage backend (SQLite cosine / Postgres pgvector)."""

    model_config = ConfigDict(extra="forbid")

    store_id: str
    collection: str
    id: str
    score: float
    metadata: dict[str, Any] = Field(default_factory=dict)


class RetentionPruneReport(BaseModel):
    """Summary of one registry-driven batched retention prune pass."""

    model_config = ConfigDict(extra="forbid")

    stores_checked: int = 0
    collections_pruned: int = 0
    rows_deleted: int = 0
    by_store: dict[str, int] = Field(default_factory=dict)


class AuditEvent(BaseModel):
    """Immutable audit record stored in ``lens.kernel.registry.db``."""

    model_config = ConfigDict(extra="forbid")

    id: str
    at: float
    caller_plugin: str
    actor: str
    store_id: str
    collection: str
    op: str
    entity_ids: list[str] = Field(default_factory=list)
    detail: str = ""


class StoreCheckReport(BaseModel):
    """Result of an audited ``DataLayer.check_store`` integrity check."""

    model_config = ConfigDict(extra="forbid")

    store_id: str
    integrity_ok: bool
    schema_version: int
    durability: Literal["product", "rebuildable"]
    collections: dict[str, int]
