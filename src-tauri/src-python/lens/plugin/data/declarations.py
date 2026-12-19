"""C24 naming invariants and manifest ``data`` declaration parser/gate (T-1133 / T-1326)."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from lens.plugin.gate import PluginGateError

STORE_SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{0,63}$")
COLLECTION_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
FIELD_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")
EXPORT_NAME_RE = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
PLUGIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$")

VALID_BASE_TYPES = frozenset({"LensRecord", "LensLink", "LensEvent", "LensKV"})
VALID_DURABILITIES = frozenset({"product", "rebuildable"})
VALID_STORAGE_CLASSES = frozenset({"durable", "transport", "stream", "cache"})
VALID_RETENTION_CLASSES = frozenset({"keep", "14d", "24h", "on_delivery"})
VALID_SHARED_ACCESS = frozenset({"none", "read", "read_write"})
FILE_NAME_RE = re.compile(r"^[a-z][a-z0-9._-]{0,63}$")
DATA_CAPABILITY = "storage:data"

LENS_KERNEL_VERSION = "1.0.0"

Durability = Literal["product", "rebuildable"]
StorageClass = Literal["durable", "transport", "stream", "cache"]
RetentionClass = Literal["keep", "14d", "24h", "on_delivery"]
SharedAccess = Literal["none", "read", "read_write"]


def _parse_semver(raw: str) -> tuple[int, int, int]:
    parts = [p.strip() for p in raw.strip().split(".")]
    if not parts or len(parts) > 3 or not all(p.isdigit() for p in parts):
        raise ValueError(f"invalid version {raw!r}")
    nums = [int(p) for p in parts]
    while len(nums) < 3:
        nums.append(0)
    return (nums[0], nums[1], nums[2])


_RANGE_TOKEN_RE = re.compile(r"^(>=|<=|>|<|==|=)?\s*(\d+(?:\.\d+){0,2})$")


def parse_kernel_range(range_spec: str) -> tuple[tuple[str, tuple[int, int, int]], ...]:
    """Parse a Lens manifest kernel version range such as ``'>=1 <2'``."""
    cleaned = (range_spec or "").strip()
    if not cleaned:
        return ()
    clauses: list[tuple[str, tuple[int, int, int]]] = []
    for token in cleaned.split():
        match = _RANGE_TOKEN_RE.fullmatch(token)
        if not match:
            raise ValueError(f"invalid kernel range token {token!r} in {range_spec!r}")
        op = match.group(1) or "=="
        if op == "=":
            op = "=="
        clauses.append((op, _parse_semver(match.group(2))))
    return tuple(clauses)


def is_kernel_compatible(range_spec: str, kernel_version: str = LENS_KERNEL_VERSION) -> bool:
    """Return True when ``kernel_version`` satisfies all clauses in ``range_spec``."""
    clauses = parse_kernel_range(range_spec)
    if not clauses:
        return True
    current = _parse_semver(kernel_version)
    for op, target in clauses:
        if op == ">=" and not (current >= target):
            return False
        if op == "<=" and not (current <= target):
            return False
        if op == ">" and not (current > target):
            return False
        if op == "<" and not (current < target):
            return False
        if op == "==" and not (current == target):
            return False
    return True


def plugin_store_id(plugin_id: str, slug: str) -> str:
    """Canonical C24 logical database name for a plugin store."""
    if not PLUGIN_ID_RE.fullmatch(plugin_id):
        raise ValueError(f'invalid plugin_id "{plugin_id}"')
    if not STORE_SLUG_RE.fullmatch(slug):
        raise ValueError(f'invalid store slug "{slug}"')
    return f"lens.plugins.{plugin_id}.{slug}"


def kernel_store_id(slug: str) -> str:
    """Canonical C24 logical database name for a kernel store."""
    if not STORE_SLUG_RE.fullmatch(slug):
        raise ValueError(f'invalid kernel store slug "{slug}"')
    return f"lens.kernel.{slug}"


def registry_db_path(data_root: Path) -> Path:
    """Internal host path for ``lens.kernel.registry.db`` (never exposed outside data layer)."""
    return data_root / "kernel" / "lens.kernel.registry.db"


def store_db_path(data_root: Path, owner_plugin: str, slug: str) -> Path:
    """Internal host path for a C24 plugin or kernel store (never exposed outside data layer)."""
    if owner_plugin == "core":
        sid = kernel_store_id(slug)
        return data_root / "kernel" / f"{sid}.db"
    sid = plugin_store_id(owner_plugin, slug)
    return data_root / "plugins" / owner_plugin / "data" / f"{sid}.db"


@dataclass(frozen=True)
class CollectionDecl:
    name: str
    base: str
    extensible: bool = False
    indexes: tuple[tuple[str, ...], ...] = ()
    writable_by: tuple[str, ...] | None = None
    immutable_delete_kinds: tuple[str, ...] = ()
    retention: RetentionClass | None = None
    vector_dim: int | None = None


@dataclass(frozen=True)
class ExportDecl:
    name: str
    collection: str
    mode: str = "read"
    allow: tuple[str, ...] = ("*",)


@dataclass(frozen=True)
class FileDecl:
    name: str
    storage_class: StorageClass
    retention: RetentionClass = "keep"
    description: str = ""


@dataclass(frozen=True)
class StoreDecl:
    slug: str
    store_id: str
    durability: Durability
    collections: tuple[CollectionDecl, ...] = ()
    exports: tuple[ExportDecl, ...] = ()
    storage_class: StorageClass = "durable"
    retention: RetentionClass = "keep"
    schema_version: int = 1
    shared_access: SharedAccess = "none"
    tables: tuple[str, ...] = ()

    def collection_map(self) -> dict[str, CollectionDecl]:
        return {c.name: c for c in self.collections}

    def export_map(self) -> dict[str, ExportDecl]:
        return {e.name: e for e in self.exports}


@dataclass(frozen=True)
class ExtensionDecl:
    target_plugin: str
    target_collection: str
    target_store: str | None = None
    index_paths: tuple[str, ...] = ()


@dataclass(frozen=True)
class PluginDataDeclaration:
    plugin_id: str
    stores: tuple[StoreDecl, ...] = ()
    extensions: tuple[ExtensionDecl, ...] = ()
    files: tuple[FileDecl, ...] = ()
    manifest_hash: str = ""
    requires: tuple[str, ...] = field(default_factory=tuple)
    kernel_range: str = ""

    def store_by_slug(self, slug: str) -> StoreDecl | None:
        for store in self.stores:
            if store.slug == slug:
                return store
        return None


def compute_manifest_data_hash(raw_data: dict[str, Any]) -> str:
    encoded = json.dumps(raw_data, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def parse_manifest_data(
    plugin_id: str,
    raw_data: Any,
    capabilities: list[str] | tuple[str, ...] | set[str] | frozenset[str],
    requires: list[str] | tuple[str, ...] = (),
    *,
    kernel_range: str | None = "",
) -> PluginDataDeclaration | None:
    """Validate a manifest's ``data`` block with the plugin-gate error contract."""
    clean_kernel_range = (kernel_range or "").strip()
    if raw_data is None:
        return None
    if not isinstance(raw_data, dict):
        raise PluginGateError(
            plugin_id,
            "lens-plugin.json#data",
            "data must be a JSON object",
            'Use { "stores": [...], "extensions": [...] }',
        )

    if DATA_CAPABILITY not in capabilities:
        raise PluginGateError(
            plugin_id,
            "lens-plugin.json#data",
            f'data block declared without "{DATA_CAPABILITY}" capability',
            f'Add "{DATA_CAPABILITY}" to capabilities in lens-plugin.json',
        )

    allowed_data_keys = {"stores", "extensions", "files"}
    for key in raw_data:
        if key not in allowed_data_keys:
            raise PluginGateError(
                plugin_id,
                f"lens-plugin.json#data.{key}",
                "extra fields are not allowed",
                'Only "stores", "extensions", and "files" are valid under data',
            )

    req_tuple = tuple(str(r) for r in requires)
    for idx, req_id in enumerate(req_tuple):
        if not PLUGIN_ID_RE.fullmatch(req_id):
            raise PluginGateError(
                plugin_id,
                f"lens-plugin.json#requires[{idx}]",
                f'invalid plugin id "{req_id}" in requires',
                'Use reverse-DNS plugin ids in requires, e.g. "lens.action-board"',
            )

    raw_stores = raw_data.get("stores", [])
    if not isinstance(raw_stores, list):
        raise PluginGateError(
            plugin_id,
            "lens-plugin.json#data.stores",
            "stores must be a JSON array",
            "Provide an array of store declarations under data.stores",
        )

    parsed_stores: list[StoreDecl] = []
    seen_slugs: set[str] = set()
    allowed_store_keys = {
        "slug",
        "durability",
        "storageClass",
        "retention",
        "schemaVersion",
        "sharedAccess",
        "collections",
        "tables",
        "exports",
    }
    allowed_col_keys = {
        "name",
        "base",
        "extensible",
        "retention",
        "vectorDim",
        "indexes",
        "writableBy",
        "immutableDeleteKinds",
    }
    allowed_export_keys = {"name", "collection", "mode", "allow"}

    for s_idx, raw_store in enumerate(raw_stores):
        locus = f"lens-plugin.json#data.stores[{s_idx}]"
        if not isinstance(raw_store, dict):
            raise PluginGateError(plugin_id, locus, "store declaration must be an object", "Use a JSON object for each store")
        for key in raw_store:
            if key not in allowed_store_keys:
                raise PluginGateError(plugin_id, f"{locus}.{key}", "extra fields are not allowed", "Remove the unsupported store field")

        slug = raw_store.get("slug")
        if not isinstance(slug, str) or not STORE_SLUG_RE.fullmatch(slug):
            raise PluginGateError(
                plugin_id,
                f"{locus}.slug",
                f'invalid C24 store slug "{slug}"',
                "Use a lowercase slug matching ^[a-z][a-z0-9-]{0,63}$",
            )
        if slug in seen_slugs:
            raise PluginGateError(
                plugin_id,
                f"{locus}.slug",
                f'duplicate store slug "{slug}"',
                "Store slugs must be unique within a plugin",
            )
        seen_slugs.add(slug)

        durability = raw_store.get("durability")
        if not isinstance(durability, str) or durability not in VALID_DURABILITIES:
            raise PluginGateError(
                plugin_id,
                f"{locus}.durability",
                f'invalid durability "{durability}"',
                'Set durability to "product" or "rebuildable"',
            )

        storage_class = raw_store.get("storageClass", "durable")
        if not isinstance(storage_class, str) or storage_class not in VALID_STORAGE_CLASSES:
            raise PluginGateError(
                plugin_id,
                f"{locus}.storageClass",
                f'invalid storageClass "{storage_class}"',
                'Set storageClass to "durable", "transport", "stream", or "cache"',
            )

        store_retention = raw_store.get("retention", "keep")
        if not isinstance(store_retention, str) or store_retention not in VALID_RETENTION_CLASSES:
            raise PluginGateError(
                plugin_id,
                f"{locus}.retention",
                f'invalid retention "{store_retention}"',
                'Set retention to "keep", "14d", "24h", or "on_delivery"',
            )

        schema_version = raw_store.get("schemaVersion", 1)
        if isinstance(schema_version, bool) or not isinstance(schema_version, int) or schema_version < 1:
            raise PluginGateError(
                plugin_id,
                f"{locus}.schemaVersion",
                f'invalid schemaVersion "{schema_version}"',
                "Set schemaVersion to an integer >= 1",
            )

        shared_access = raw_store.get("sharedAccess", "none")
        if not isinstance(shared_access, str) or shared_access not in VALID_SHARED_ACCESS:
            raise PluginGateError(
                plugin_id,
                f"{locus}.sharedAccess",
                f'invalid sharedAccess "{shared_access}"',
                'Set sharedAccess to "none", "read", or "read_write"',
            )

        raw_tables = raw_store.get("tables", [])
        if not isinstance(raw_tables, list) or not all(
            isinstance(t, str) and COLLECTION_NAME_RE.fullmatch(t) for t in raw_tables
        ):
            raise PluginGateError(
                plugin_id,
                f"{locus}.tables",
                "invalid tables declaration",
                "Use an array of lowercase snake_case table names matching ^[a-z][a-z0-9_]{0,63}$",
            )

        raw_cols = raw_store.get("collections", [])
        if not isinstance(raw_cols, list) or (not raw_cols and not raw_tables):
            raise PluginGateError(
                plugin_id,
                f"{locus}.collections",
                "store must declare at least one collection",
                "Add one or more collection entries to data.stores[].collections",
            )

        parsed_cols: list[CollectionDecl] = []
        seen_cols: set[str] = set()
        for c_idx, raw_col in enumerate(raw_cols):
            c_locus = f"{locus}.collections[{c_idx}]"
            if not isinstance(raw_col, dict):
                raise PluginGateError(plugin_id, c_locus, "collection must be an object", "Use a JSON object for each collection")
            for key in raw_col:
                if key not in allowed_col_keys:
                    raise PluginGateError(plugin_id, f"{c_locus}.{key}", "extra fields are not allowed", "Remove the unsupported collection field")

            col_name = raw_col.get("name")
            if not isinstance(col_name, str) or not COLLECTION_NAME_RE.fullmatch(col_name):
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.name",
                    f'invalid collection name "{col_name}"',
                    "Use lowercase snake_case matching ^[a-z][a-z0-9_]{0,63}$",
                )
            if col_name in seen_cols:
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.name",
                    f'duplicate collection "{col_name}" in store "{slug}"',
                    "Collection names must be unique within a store",
                )
            seen_cols.add(col_name)

            base = raw_col.get("base")
            if not isinstance(base, str) or base not in VALID_BASE_TYPES:
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.base",
                    f'unknown base datatype "{base}"',
                    'Use one of: "LensRecord", "LensLink", "LensEvent", "LensKV"',
                )

            extensible = raw_col.get("extensible", False)
            if not isinstance(extensible, bool):
                raise PluginGateError(plugin_id, f"{c_locus}.extensible", "extensible must be a boolean", "Use true or false")
            if extensible and base == "LensKV":
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.extensible",
                    "LensKV collections cannot be extensible",
                    "Set extensible to false or use LensRecord / LensLink / LensEvent",
                )

            raw_indexes = raw_col.get("indexes", [])
            if not isinstance(raw_indexes, list):
                raise PluginGateError(plugin_id, f"{c_locus}.indexes", "indexes must be an array", "Use an array of field-name arrays")
            parsed_indexes: list[tuple[str, ...]] = []
            for i_idx, idx_fields in enumerate(raw_indexes):
                if not isinstance(idx_fields, list) or not idx_fields:
                    raise PluginGateError(
                        plugin_id,
                        f"{c_locus}.indexes[{i_idx}]",
                        "each index must be a non-empty array of field names",
                        'Use e.g. ["status", "updated_at"]',
                    )
                for f_name in idx_fields:
                    if not isinstance(f_name, str) or not FIELD_NAME_RE.fullmatch(f_name):
                        raise PluginGateError(
                            plugin_id,
                            f"{c_locus}.indexes[{i_idx}]",
                            f'invalid index field "{f_name}"',
                            "Use identifier field names matching ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$",
                        )
                parsed_indexes.append(tuple(idx_fields))

            writable_by: tuple[str, ...] | None = None
            if "writableBy" in raw_col:
                raw_wb = raw_col["writableBy"]
                if not isinstance(raw_wb, list) or not all(isinstance(v, str) and (v == "*" or PLUGIN_ID_RE.fullmatch(v)) for v in raw_wb):
                    raise PluginGateError(
                        plugin_id,
                        f"{c_locus}.writableBy",
                        "writableBy must be an array of plugin ids or \"*\"",
                        'Use e.g. ["*"] or ["lens.project"]',
                    )
                writable_by = tuple(raw_wb)

            imm_kinds: tuple[str, ...] = ()
            if "immutableDeleteKinds" in raw_col:
                raw_ik = raw_col["immutableDeleteKinds"]
                if not isinstance(raw_ik, list) or not all(isinstance(v, str) and v.strip() for v in raw_ik):
                    raise PluginGateError(
                        plugin_id,
                        f"{c_locus}.immutableDeleteKinds",
                        "immutableDeleteKinds must be an array of non-empty strings",
                        "List event kind strings that cannot be deleted",
                    )
                imm_kinds = tuple(raw_ik)

            col_retention = raw_col.get("retention")
            if col_retention is not None and (
                not isinstance(col_retention, str) or col_retention not in VALID_RETENTION_CLASSES
            ):
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.retention",
                    f'invalid retention "{col_retention}"',
                    'Set retention to "keep", "14d", "24h", or "on_delivery"',
                )

            vector_dim = raw_col.get("vectorDim")
            if vector_dim is not None and (
                isinstance(vector_dim, bool) or not isinstance(vector_dim, int) or not (1 <= vector_dim <= 4096)
            ):
                raise PluginGateError(
                    plugin_id,
                    f"{c_locus}.vectorDim",
                    f'invalid vectorDim "{vector_dim}"',
                    "Set vectorDim to an integer between 1 and 4096",
                )

            parsed_cols.append(
                CollectionDecl(
                    name=col_name,
                    base=base,
                    extensible=extensible,
                    indexes=tuple(parsed_indexes),
                    writable_by=writable_by,
                    immutable_delete_kinds=imm_kinds,
                    retention=col_retention,  # type: ignore[arg-type]
                    vector_dim=vector_dim,
                )
            )

        raw_exports = raw_store.get("exports", [])
        if not isinstance(raw_exports, list):
            raise PluginGateError(plugin_id, f"{locus}.exports", "exports must be an array", "Use an array of export declarations")
        parsed_exports: list[ExportDecl] = []
        seen_exports: set[str] = set()
        for e_idx, raw_exp in enumerate(raw_exports):
            e_locus = f"{locus}.exports[{e_idx}]"
            if not isinstance(raw_exp, dict):
                raise PluginGateError(plugin_id, e_locus, "export must be an object", "Use a JSON object for each export")
            for key in raw_exp:
                if key not in allowed_export_keys:
                    raise PluginGateError(plugin_id, f"{e_locus}.{key}", "extra fields are not allowed", "Remove the unsupported export field")
            exp_name = raw_exp.get("name")
            if not isinstance(exp_name, str) or not EXPORT_NAME_RE.fullmatch(exp_name):
                raise PluginGateError(plugin_id, f"{e_locus}.name", f'invalid export name "{exp_name}"', 'Use e.g. "items.by_id"')
            if exp_name in seen_exports:
                raise PluginGateError(plugin_id, f"{e_locus}.name", f'duplicate export "{exp_name}"', "Export names must be unique per store")
            seen_exports.add(exp_name)
            exp_col = raw_exp.get("collection")
            if not isinstance(exp_col, str) or exp_col not in seen_cols:
                raise PluginGateError(
                    plugin_id,
                    f"{e_locus}.collection",
                    f'export "{exp_name}" references undeclared collection "{exp_col}"',
                    "Reference a collection declared in the same store",
                )
            mode = raw_exp.get("mode", "read")
            if mode != "read":
                raise PluginGateError(plugin_id, f"{e_locus}.mode", f'unsupported export mode "{mode}"', 'Set export mode to "read"')
            allow = raw_exp.get("allow", ["*"])
            if not isinstance(allow, list) or not allow or not all(isinstance(v, str) and (v == "*" or PLUGIN_ID_RE.fullmatch(v)) for v in allow):
                raise PluginGateError(plugin_id, f"{e_locus}.allow", 'allow must be a non-empty array of plugin ids or "*"', 'Use ["*"] or list allowed plugin ids')
            parsed_exports.append(ExportDecl(name=exp_name, collection=exp_col, mode=mode, allow=tuple(allow)))

        parsed_stores.append(
            StoreDecl(
                slug=slug,
                store_id=plugin_store_id(plugin_id, slug),
                durability=durability,  # type: ignore[arg-type]
                collections=tuple(parsed_cols),
                exports=tuple(parsed_exports),
                storage_class=storage_class,  # type: ignore[arg-type]
                retention=store_retention,  # type: ignore[arg-type]
                schema_version=schema_version,
                shared_access=shared_access,  # type: ignore[arg-type]
                tables=tuple(raw_tables),
            )
        )

    raw_files = raw_data.get("files", [])
    if not isinstance(raw_files, list):
        raise PluginGateError(
            plugin_id,
            "lens-plugin.json#data.files",
            "data.files must be a JSON array",
            "Provide an array of file declarations under data.files",
        )
    parsed_files: list[FileDecl] = []
    seen_files: set[str] = set()
    allowed_file_keys = {"name", "storageClass", "retention", "description"}
    for f_idx, raw_file in enumerate(raw_files):
        f_locus = f"lens-plugin.json#data.files[{f_idx}]"
        if not isinstance(raw_file, dict):
            raise PluginGateError(plugin_id, f_locus, "file declaration must be an object", "Use a JSON object for each entry in data.files")
        for key in raw_file:
            if key not in allowed_file_keys:
                raise PluginGateError(plugin_id, f"{f_locus}.{key}", "extra fields are not allowed", "Remove the unsupported file field")
        fname = raw_file.get("name")
        if not isinstance(fname, str) or not FILE_NAME_RE.fullmatch(fname):
            raise PluginGateError(plugin_id, f"{f_locus}.name", f'invalid storage file name "{fname}"', "Use a lowercase file name matching ^[a-z][a-z0-9._-]{0,63}$")
        if fname in seen_files:
            raise PluginGateError(plugin_id, f"{f_locus}.name", f'duplicate storage file "{fname}"', "File names must be unique within data.files")
        seen_files.add(fname)
        fclass = raw_file.get("storageClass")
        if not isinstance(fclass, str) or fclass not in VALID_STORAGE_CLASSES:
            raise PluginGateError(plugin_id, f"{f_locus}.storageClass", f'invalid storageClass "{fclass}"', 'Set storageClass to "durable", "transport", "stream", or "cache"')
        fret = raw_file.get("retention", "keep")
        if not isinstance(fret, str) or fret not in VALID_RETENTION_CLASSES:
            raise PluginGateError(plugin_id, f"{f_locus}.retention", f'invalid retention "{fret}"', 'Set retention to "keep", "14d", "24h", or "on_delivery"')
        fdesc = str(raw_file.get("description") or "")[:240]
        parsed_files.append(
            FileDecl(
                name=fname,
                storage_class=fclass,  # type: ignore[arg-type]
                retention=fret,  # type: ignore[arg-type]
                description=fdesc,
            )
        )

    raw_extensions = raw_data.get("extensions", [])
    if not isinstance(raw_extensions, list):
        raise PluginGateError(
            plugin_id,
            "lens-plugin.json#data.extensions",
            "extensions must be a JSON array",
            "Provide an array of extension declarations under data.extensions",
        )

    parsed_extensions: list[ExtensionDecl] = []
    allowed_ext_keys = {"targetPlugin", "targetCollection", "targetStore", "indexPaths"}
    for x_idx, raw_ext in enumerate(raw_extensions):
        x_locus = f"lens-plugin.json#data.extensions[{x_idx}]"
        if not isinstance(raw_ext, dict):
            raise PluginGateError(plugin_id, x_locus, "extension declaration must be an object", "Use a JSON object for each extension")
        for key in raw_ext:
            if key not in allowed_ext_keys:
                raise PluginGateError(plugin_id, f"{x_locus}.{key}", "extra fields are not allowed", "Remove the unsupported extension field")

        target_plugin = raw_ext.get("targetPlugin")
        if not isinstance(target_plugin, str) or not PLUGIN_ID_RE.fullmatch(target_plugin):
            raise PluginGateError(plugin_id, f"{x_locus}.targetPlugin", f'invalid targetPlugin "{target_plugin}"', "Use a valid reverse-DNS plugin id")
        if target_plugin != plugin_id and target_plugin not in req_tuple:
            raise PluginGateError(
                plugin_id,
                f"{x_locus}.targetPlugin",
                f'extension targets "{target_plugin}" which is not listed in requires',
                f'Add "{target_plugin}" to requires in lens-plugin.json',
            )

        target_col = raw_ext.get("targetCollection")
        if not isinstance(target_col, str) or not COLLECTION_NAME_RE.fullmatch(target_col):
            raise PluginGateError(plugin_id, f"{x_locus}.targetCollection", f'invalid targetCollection "{target_col}"', "Use a valid collection name")

        target_store = raw_ext.get("targetStore")
        if target_store is not None and (not isinstance(target_store, str) or not STORE_SLUG_RE.fullmatch(target_store)):
            raise PluginGateError(plugin_id, f"{x_locus}.targetStore", f'invalid targetStore "{target_store}"', "Use a valid store slug or omit targetStore")

        raw_paths = raw_ext.get("indexPaths", [])
        if not isinstance(raw_paths, list) or not all(isinstance(p, str) and FIELD_NAME_RE.fullmatch(p) for p in raw_paths):
            raise PluginGateError(
                plugin_id,
                f"{x_locus}.indexPaths",
                "indexPaths must be an array of field identifier strings",
                'Use e.g. ["projectId", "trackId"]',
            )

        parsed_extensions.append(
            ExtensionDecl(
                target_plugin=target_plugin,
                target_collection=target_col,
                target_store=target_store,
                index_paths=tuple(raw_paths),
            )
        )

    return PluginDataDeclaration(
        plugin_id=plugin_id,
        stores=tuple(parsed_stores),
        extensions=tuple(parsed_extensions),
        files=tuple(parsed_files),
        manifest_hash=compute_manifest_data_hash(raw_data),
        requires=req_tuple,
        kernel_range=clean_kernel_range,
    )
