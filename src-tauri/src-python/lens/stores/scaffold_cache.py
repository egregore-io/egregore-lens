"""Scaffold/UI cache persistence helpers for Lens."""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import logging
import os
import shutil
import sqlite3
import threading
import time
import uuid
import zlib
from contextlib import closing
from pathlib import Path
from typing import Any

from lens.appspace import CACHE_ROOT, LENS_DATA_HOME
from lens.json_patch import _apply_json_patch, _make_json_patch
from lens.stores.action_board_schema import ensure_action_board_schema
from lens.stores.comment_threads_schema import (
    CommentStoreSchemaRefused,
    ensure_comment_threads_schema,
)
from lens.stores.comment_lifecycle import ensure_comment_lifecycle_schema
from lens.stores.file_comments_schema import ensure_file_comments_schema
from lens.stores.project_manager_schema import ensure_project_manager_schema

logger = logging.getLogger(__name__)

_COMPRESSED_CACHE_ENCODING = "zlib+base64+json"
_FILE_CACHE_ENCODING = "gzip-file+json"
_COMPRESSED_CACHE_KEY = "__lens_cache_encoding"
_COMPRESSED_CACHE_PAYLOAD_KEY = "payload"
_COMPRESSED_CACHE_PATH_KEY = "path"
_SCAFFOLD_PATCH_FILE_MIN_BYTES = 16 * 1024


UI_CACHE_DB_PATH = CACHE_ROOT / "ui-cache.sqlite3"


def _cache_json_path(kind: str, session_id: str) -> Path:
    safe = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))
    if not safe:
        raise RuntimeError("invalid session id for cache")
    return CACHE_ROOT / kind / f"{safe}.json"


def _read_cache_list(kind: str, session_id: str) -> list[dict[str, Any]] | None:
    path = _cache_json_path(kind, session_id)
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text())
    except Exception:
        logger.exception("[cache] failed to read %s cache for %s", kind, session_id)
        return None
    if not isinstance(raw, list):
        return None
    return [item for item in raw if isinstance(item, dict)]


def _write_cache_list(kind: str, session_id: str, items: list[dict[str, Any]]) -> bool:
    path = _cache_json_path(kind, session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.write_text(json.dumps(items))
        return True
    except Exception:
        logger.exception("[cache] failed to write %s cache for %s", kind, session_id)
        return False


def _delete_cache_list(kind: str, session_id: str) -> bool:
    path = _cache_json_path(kind, session_id)
    try:
        if path.exists():
            path.unlink()
        return True
    except Exception:
        logger.exception("[cache] failed to delete %s cache for %s", kind, session_id)
        return False


def _validate_cache_session_id(session_id: str) -> str:
    safe = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))
    if not safe:
        raise RuntimeError("invalid session id for cache")
    return session_id


def _decode_cached_payload_json(payload_json: str) -> dict[str, Any] | None:
    """Load cache JSON, transparently unpacking cold compressed rows."""
    try:
        payload = json.loads(payload_json)
    except Exception:
        logger.exception("[cache] invalid sqlite cache payload")
        return None
    if not isinstance(payload, dict):
        return None
    encoding = payload.get(_COMPRESSED_CACHE_KEY)
    if encoding is None:
        return payload
    if encoding == _FILE_CACHE_ENCODING:
        rel_path = payload.get(_COMPRESSED_CACHE_PATH_KEY)
        if not isinstance(rel_path, str):
            logger.warning("[cache] compressed payload missing path")
            return None
        try:
            path = _cache_payload_path_from_ref(rel_path)
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                unpacked = json.load(fh)
        except Exception:
            logger.exception("[cache] failed to read compressed cache payload at %s", rel_path)
            return None
        return unpacked if isinstance(unpacked, dict) else None
    if encoding != _COMPRESSED_CACHE_ENCODING:
        logger.warning("[cache] unknown compressed payload encoding: %s", encoding)
        return None
    packed = payload.get(_COMPRESSED_CACHE_PAYLOAD_KEY)
    if not isinstance(packed, str):
        logger.warning("[cache] compressed payload missing data")
        return None
    try:
        raw = zlib.decompress(base64.b64decode(packed.encode("ascii"))).decode("utf-8")
        unpacked = json.loads(raw)
    except Exception:
        logger.exception("[cache] failed to decompress sqlite cache payload")
        return None
    return unpacked if isinstance(unpacked, dict) else None


def _safe_cache_component(value: str) -> str:
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]
    safe = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in value)
    safe = safe.strip("._-") or "item"
    if len(safe) > 96:
        safe = safe[:96].rstrip("._-")
    return f"{safe}-{digest}"


def _scaffold_cache_payload_dir(session_id: str) -> Path:
    return CACHE_ROOT / "scaffold-payloads" / _safe_cache_component(session_id)


def _scaffold_cache_payload_path(session_id: str, scaffold_key: str) -> Path:
    return _scaffold_cache_payload_dir(session_id) / f"{_safe_cache_component(scaffold_key)}.json.gz"


def _scaffold_patch_payload_path(
    session_id: str,
    scaffold_key: str,
    revision: int,
) -> Path:
    return (
        CACHE_ROOT
        / "scaffold-patches"
        / _safe_cache_component(session_id)
        / _safe_cache_component(scaffold_key)
        / f"r{revision:08d}.patch.json.gz"
    )


def _cache_payload_path_from_ref(ref: str) -> Path:
    path = (CACHE_ROOT / ref).resolve()
    cache_root = CACHE_ROOT.resolve()
    if path != cache_root and cache_root not in path.parents:
        raise RuntimeError(f"cache payload path escapes cache root: {ref}")
    return path


def _cache_payload_ref(path: Path) -> str:
    return path.resolve().relative_to(CACHE_ROOT.resolve()).as_posix()


def _write_json_gzip_payload(path: Path, payload: dict[str, Any]) -> dict[str, Any]:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with gzip.open(tmp_path, "wb", compresslevel=6) as fh:
            fh.write(raw)
        os.replace(tmp_path, path)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            logger.debug("[cache] failed to remove temp cache payload %s", tmp_path)
    return {
        _COMPRESSED_CACHE_KEY: _FILE_CACHE_ENCODING,
        _COMPRESSED_CACHE_PATH_KEY: _cache_payload_ref(path),
        "raw_bytes": len(raw),
        "compressed_bytes": path.stat().st_size,
    }


def _encode_scaffold_cache_payload(
    item: dict[str, Any],
    *,
    compress: bool,
    session_id: str | None = None,
    scaffold_key: str | None = None,
) -> str:
    raw = json.dumps(item, separators=(",", ":"))
    raw_bytes = raw.encode("utf-8")
    if not compress:
        return raw
    if not session_id or not scaffold_key:
        raise RuntimeError("compressed scaffold cache payload needs session_id and scaffold_key")
    envelope = _write_json_gzip_payload(
        _scaffold_cache_payload_path(session_id, scaffold_key),
        item,
    )
    envelope["raw_bytes"] = len(raw_bytes)
    return json.dumps(envelope, separators=(",", ":"))


def _scaffold_cache_payload_is_compressed(payload_json: str) -> bool:
    try:
        payload = json.loads(payload_json)
    except Exception:
        return False
    return (
        isinstance(payload, dict)
        and payload.get(_COMPRESSED_CACHE_KEY)
        in {_COMPRESSED_CACHE_ENCODING, _FILE_CACHE_ENCODING}
    )


def _scaffold_cache_payload_is_file_backed(payload_json: str) -> bool:
    try:
        payload = json.loads(payload_json)
    except Exception:
        return False
    return (
        isinstance(payload, dict)
        and payload.get(_COMPRESSED_CACHE_KEY) == _FILE_CACHE_ENCODING
        and isinstance(payload.get(_COMPRESSED_CACHE_PATH_KEY), str)
    )


def _scaffold_key_for_item(item: dict[str, Any], index: int) -> str:
    return str(item.get("id") or item.get("type") or f"scaffold-{index}")


def _encode_scaffold_patch_payload(
    session_id: str,
    scaffold_key: str,
    revision: int,
    patch: dict[str, Any],
) -> str:
    raw = json.dumps(patch, separators=(",", ":"))
    if len(raw.encode("utf-8")) < _SCAFFOLD_PATCH_FILE_MIN_BYTES:
        return raw
    envelope = _write_json_gzip_payload(
        _scaffold_patch_payload_path(session_id, scaffold_key, revision),
        patch,
    )
    return json.dumps(envelope, separators=(",", ":"))


def _compress_cold_scaffold_cache_rows(
    conn: sqlite3.Connection,
    *,
    hot_session_id: str,
) -> None:
    """Keep the current scaffold cache hot; pack older rows in-place.

    Lens needs one current scaffold snapshot to hydrate immediately. Older
    scaffold snapshots are still useful for switching sessions, but they should
    not sit in SQLite as repeated multi-MB JSON blobs.
    """
    rows = conn.execute(
        """
        SELECT session_id, scaffold_key, payload_json
        FROM scaffold_cache
        WHERE session_id != ?
        """,
        (hot_session_id,),
    ).fetchall()
    compressed_count = 0
    saved_bytes = 0
    for session_id, scaffold_key, payload_json in rows:
        if not isinstance(payload_json, str):
            continue
        if _scaffold_cache_payload_is_file_backed(payload_json):
            continue
        payload = _decode_cached_payload_json(payload_json)
        if payload is None:
            continue
        encoded = _encode_scaffold_cache_payload(
            payload,
            compress=True,
            session_id=str(session_id),
            scaffold_key=str(scaffold_key),
        )
        if encoded == payload_json:
            continue
        conn.execute(
            """
            UPDATE scaffold_cache
            SET payload_json = ?
            WHERE session_id = ? AND scaffold_key = ?
            """,
            (encoded, session_id, scaffold_key),
        )
        compressed_count += 1
        saved_bytes += max(0, len(payload_json.encode("utf-8")) - len(encoded.encode("utf-8")))
    if compressed_count:
        logger.info(
            "[cache] compressed %d cold scaffold rows, saved about %.1f MiB",
            compressed_count,
            saved_bytes / (1024 * 1024),
        )


# Columns added to project_runtime_links after it first shipped. All are
# nullable: rows written before the migration keep NULL ("unresolved" source,
# no owner) and are never backfilled, deduplicated or rewritten.
_PROJECT_RUNTIME_LINK_ADDED_COLUMNS: tuple[tuple[str, str], ...] = (
    ("source", "TEXT"),
    ("provider_id", "TEXT"),
    ("integration_id", "TEXT"),
)
_PROJECT_RUNTIME_LINK_IDENTITY_INDEX = "idx_project_runtime_links_identity"


def _project_runtime_link_columns(conn: Any) -> set[str]:
    return {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(project_runtime_links)").fetchall()
    }


def _project_runtime_link_identity_index_exists(conn: Any) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?",
            (_PROJECT_RUNTIME_LINK_IDENTITY_INDEX,),
        ).fetchone()
        is not None
    )


def _ensure_project_runtime_link_columns(conn: Any) -> None:
    """Additively migrate ``project_runtime_links``; idempotent and race-safe.

    Adds the nullable ``source``, ``provider_id`` and ``integration_id``
    columns and the partial unique identity index
    ``(project_id, kind, source, target_id) WHERE source IS NOT NULL``.
    The index covers scoped rows only, so legacy rows (NULL source),
    including legacy duplicates, never block it.

    This store migrates on every connection, so first opens can race. When
    anything is missing the work runs inside ``BEGIN IMMEDIATE`` (the store's
    write lock), re-reads ``PRAGMA table_info`` under that lock, and only then
    alters. A "duplicate column name" error for the column being added is the
    one benign race and counts as success; every other error rolls back and
    propagates.
    """
    columns = _project_runtime_link_columns(conn)
    missing = [name for name, _spec in _PROJECT_RUNTIME_LINK_ADDED_COLUMNS if name not in columns]
    if not missing and _project_runtime_link_identity_index_exists(conn):
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        columns = _project_runtime_link_columns(conn)
        for name, spec in _PROJECT_RUNTIME_LINK_ADDED_COLUMNS:
            if name in columns:
                continue
            try:
                conn.execute(f"ALTER TABLE project_runtime_links ADD COLUMN {name} {spec}")
            except sqlite3.OperationalError as exc:
                if str(exc).strip().lower() != f"duplicate column name: {name}":
                    raise
        conn.execute(
            f"""
            CREATE UNIQUE INDEX IF NOT EXISTS {_PROJECT_RUNTIME_LINK_IDENTITY_INDEX}
            ON project_runtime_links (project_id, kind, source, target_id)
            WHERE source IS NOT NULL
            """
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


_UI_CACHE_SCHEMA_LOCK = threading.Lock()
_UI_CACHE_INITIALIZED: dict[tuple[str, int, int], tuple[int, tuple[Any, ...]]] = {}


def _ui_cache_schema_fingerprint() -> tuple[Any, ...]:
    """Identify the exact schema functions and step tuples active in this process."""
    from lens.stores import (
        action_board_schema,
        comment_lifecycle,
        comment_threads_schema,
        file_comments_schema,
        project_manager_schema,
    )

    return (
        id(ensure_action_board_schema),
        id(ensure_project_manager_schema),
        id(ensure_file_comments_schema),
        id(ensure_comment_lifecycle_schema),
        id(ensure_comment_threads_schema),
        id(action_board_schema._ACTION_BOARD_OBJECTS),
        id(project_manager_schema._PROJECT_MANAGER_OBJECTS),
        id(comment_threads_schema._COMMENT_THREAD_OBJECTS),
        id(file_comments_schema.FILE_COMMENT_OBJECTS),
        id(comment_lifecycle.COMMENT_LIFECYCLE_OBJECTS),
    )


def _ui_cache_file_key(path: Path) -> tuple[str, int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (str(path.resolve()), int(st.st_dev), int(st.st_ino))


def _repair_agent_assignee_types(conn: sqlite3.Connection) -> int:
    """T-1600: repair existing action_items rows where a durable agent id was stored with type != 'profile'.

    Uses an explicit BEGIN IMMEDIATE / commit transaction only when rows need repair so
    `conn.in_transaction` is guaranteed False on return (required by `ensure_comment_threads_schema`).
    """
    rows = conn.execute(
        """
        SELECT id, assignee_json, item_json
        FROM action_items
        WHERE COALESCE(json_extract(item_json, '$.assignee.type'), '') != 'profile'
          AND (
            json_extract(item_json, '$.assignee.id') LIKE 'a_s_%'
            OR json_extract(item_json, '$.assignee.id') LIKE 'agt_%'
          )
        """
    ).fetchall()
    if not rows:
        return 0
    updates: list[tuple[str, str, str]] = []
    for row_id, _assignee_json, raw_item_json in rows:
        try:
            item = json.loads(raw_item_json)
        except Exception:
            continue
        if not isinstance(item, dict):
            continue
        assignee = item.get("assignee")
        if not isinstance(assignee, dict):
            continue
        aid = str(assignee.get("id") or "")
        if not ((aid.startswith("a_s_") or aid.startswith("agt_")) and len(aid) > 4):
            continue
        if assignee.get("type") == "profile":
            continue
        assignee["type"] = "profile"
        updates.append(
            (
                json.dumps(assignee, separators=(",", ":"), sort_keys=True),
                json.dumps(item, separators=(",", ":"), sort_keys=True),
                row_id,
            )
        )
    if not updates:
        return 0
    started_tx = not conn.in_transaction
    if started_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        conn.executemany(
            "UPDATE action_items SET assignee_json = ?, item_json = ? WHERE id = ?",
            updates,
        )
        if started_tx:
            conn.commit()
    except BaseException:
        if started_tx and conn.in_transaction:
            conn.rollback()
        raise
    return len(updates)


def _connect_ui_cache_db() -> sqlite3.Connection:
    from lens.plugin.data import open_relational_handle

    handle = open_relational_handle(
        owner_plugin="core",
        slug="ui-cache",
        tables=("board_meta",),
        durability="product",
        storage_class="durable",
        retention="keep",
        path_override=Path(UI_CACHE_DB_PATH),
    )
    conn = handle.open(
        mode="rw",
        timeout=10.0,
        isolation_level="",
        journal_mode=None,
    )
    fingerprint = _ui_cache_schema_fingerprint()
    file_key = _ui_cache_file_key(UI_CACHE_DB_PATH)
    if file_key is not None:
        with _UI_CACHE_SCHEMA_LOCK:
            cached = _UI_CACHE_INITIALIZED.get(file_key)
        if cached is not None and cached[1] == fingerprint:
            expected_sv = cached[0]
            try:
                sv_row = conn.execute("PRAGMA schema_version").fetchone()
                if sv_row is not None and int(sv_row[0]) == expected_sv:
                    from lens.domains.comments import availability

                    comment_status = availability.status(availability.store_key(conn))
                    if comment_status is not None and comment_status.schema_version == expected_sv:
                        meta_rows = conn.execute(
                            "SELECT key, value FROM board_meta "
                            "WHERE key IN ('board_v2_migrated', 'board_v2_ts_repaired', 'board_v2_doc_links_synced', 'board_v2_jira_v3_multi', 'board_v2_jira_v4_check_ts', 'board_v2_perf_indexes_v1', 'board_v2_perf_indexes_v2')"
                        ).fetchall()
                        meta = {str(r[0]): str(r[1]) for r in meta_rows}
                        board_ready = (
                            meta.get("board_v2_migrated") == "1"
                            and meta.get("board_v2_ts_repaired") == "1"
                            and meta.get("board_v2_doc_links_synced") == "1"
                            and meta.get("board_v2_jira_v3_multi") == "1"
                            and meta.get("board_v2_jira_v4_check_ts") == "1"
                            and meta.get("board_v2_perf_indexes_v1") == "1"
                            and meta.get("board_v2_perf_indexes_v2") == "1"
                        )
                        catch_up_ready = (
                            not comment_status.available
                            or conn.execute("SELECT 1 FROM comment_lifecycle_catch_up WHERE id = 1").fetchone() is not None
                        )
                        refs_ready = (
                            conn.execute("SELECT 1 FROM action_items WHERE ref_number IS NULL LIMIT 1").fetchone() is None
                            and conn.execute("SELECT 1 FROM action_tracks WHERE ref_number IS NULL LIMIT 1").fetchone() is None
                        )
                        if board_ready and catch_up_ready and refs_ready:
                            conn.execute("PRAGMA synchronous=NORMAL")
                            return conn
            except sqlite3.Error:
                pass
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_cache_sessions (
            session_id TEXT PRIMARY KEY,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_cache (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            updated_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_cache_session_ordinal
        ON scaffold_cache (session_id, ordinal)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_bases (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_patches (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            revision INTEGER NOT NULL,
            patch_json TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key, revision)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_state_patches_order
        ON scaffold_state_patches (session_id, scaffold_key, revision)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scaffold_state_heads (
            session_id TEXT NOT NULL,
            scaffold_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL,
            PRIMARY KEY (session_id, scaffold_key)
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_scaffold_state_heads_session_ordinal
        ON scaffold_state_heads (session_id, ordinal)
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS session_ui (
            session_id TEXT PRIMARY KEY,
            title TEXT,
            title_source TEXT NOT NULL DEFAULT 'placeholder',
            project_id TEXT,
            archived_at REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    session_ui_columns = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(session_ui)").fetchall()
    }
    if "title" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN title TEXT")
    if "title_source" not in session_ui_columns:
        conn.execute(
            "ALTER TABLE session_ui ADD COLUMN title_source TEXT NOT NULL DEFAULT 'placeholder'"
        )
    if "project_id" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN project_id TEXT")
    if "archived_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN archived_at REAL")
    if "created_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN created_at REAL NOT NULL DEFAULT 0")
    if "updated_at" not in session_ui_columns:
        conn.execute("ALTER TABLE session_ui ADD COLUMN updated_at REAL NOT NULL DEFAULT 0")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    project_columns = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(projects)").fetchall()
    }
    project_column_specs = {
        "description": "TEXT NOT NULL DEFAULT ''",
        "status": "TEXT NOT NULL DEFAULT 'active'",
        "status_revision": "INTEGER NOT NULL DEFAULT 0",
        "color": "TEXT",
        "icon": "TEXT",
        "purpose": "TEXT NOT NULL DEFAULT ''",
        "instructions": "TEXT NOT NULL DEFAULT ''",
        "default_profile_id": "TEXT",
        "default_scaffold_profile_id": "TEXT",
        "trust_policy_json": "TEXT NOT NULL DEFAULT '{}'",
        "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
    }
    for column, spec in project_column_specs.items():
        if column not in project_columns:
            conn.execute(f"ALTER TABLE projects ADD COLUMN {column} {spec}")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS project_resources (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            label TEXT NOT NULL,
            uri TEXT NOT NULL,
            path TEXT,
            external_source TEXT,
            external_id TEXT,
            role TEXT NOT NULL DEFAULT 'supporting',
            trust_level TEXT NOT NULL DEFAULT 'ask',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS project_resource_relations (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            from_resource_id TEXT NOT NULL,
            to_resource_id TEXT NOT NULL,
            relation TEXT NOT NULL,
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS project_runtime_links (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'related',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            source TEXT,
            provider_id TEXT,
            integration_id TEXT
        )
        """
    )
    _ensure_project_runtime_link_columns(conn)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS project_work_links (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'task',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS action_items (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            priority TEXT NOT NULL,
            assignee_json TEXT NOT NULL DEFAULT '{}',
            acceptance_criteria TEXT NOT NULL DEFAULT '',
            origin_json TEXT NOT NULL DEFAULT '{}',
            parent_id TEXT,
            project_id TEXT,
            repo TEXT NOT NULL DEFAULT '',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            item_json TEXT NOT NULL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            completed_at REAL
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_updated_created
        ON action_items (updated_at DESC, created_at DESC)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_resources_project_kind
        ON project_resources (project_id, kind)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_resources_project_trust
        ON project_resources (project_id, trust_level)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_resources_path
        ON project_resources (path)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_runtime_links_project_kind
        ON project_runtime_links (project_id, kind)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_runtime_links_target
        ON project_runtime_links (kind, target_id)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_work_links_project_source
        ON project_work_links (project_id, source)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_project_work_links_target
        ON project_work_links (source, target_id)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_status
        ON action_items (status)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_project_status
        ON action_items (project_id, status)
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_action_items_parent
        ON action_items (parent_id)
        """
    )
    # Product tables: non-rebuildable user data, not cache.
    ensure_action_board_schema(conn)
    _repair_agent_assignee_types(conn)
    ensure_project_manager_schema(conn)
    ensure_file_comments_schema(conn)
    ensure_comment_lifecycle_schema(conn)
    # The comment step runs LAST. Its availability decision is cached against
    # the store's schema_version, so no later step may change the schema in
    # the same open (that would re-examine and re-log the refusal on the next
    # connection). Every other step is independent of the comment tables and
    # has already run, so a refused comment store degrades only comments.
    try:
        ensure_comment_threads_schema(conn)
        # Data only, never schema: closes, once, the discussions on tickets
        # and decisions that were already done before the lifecycle rules.
        from lens.domains.comments.lifecycle import run_catch_up

        run_catch_up(conn)
    except CommentStoreSchemaRefused:
        # Selective degradation: only the comments feature is unavailable,
        # recorded per store. The refusal is raised only after a confirmed
        # rollback, so the connection is idle and safe to return.
        if conn.in_transaction:
            conn.close()
            raise
    except BaseException:
        # I/O errors, corruption and a failed rollback propagate; the
        # connection is never returned.
        conn.close()
        raise
    post_key = _ui_cache_file_key(UI_CACHE_DB_PATH)
    if post_key is not None:
        try:
            sv_row = conn.execute("PRAGMA schema_version").fetchone()
            if sv_row is not None:
                with _UI_CACHE_SCHEMA_LOCK:
                    _UI_CACHE_INITIALIZED[post_key] = (int(sv_row[0]), fingerprint)
        except sqlite3.Error:
            pass
    return conn


def _read_cached_scaffolds_hot_sql(
    conn: sqlite3.Connection,
    session_id: str,
) -> list[dict[str, Any]] | None:
    exists = conn.execute(
        "SELECT 1 FROM scaffold_cache_sessions WHERE session_id = ?",
        (session_id,),
    ).fetchone()
    if exists is None:
        return None
    rows = conn.execute(
        """
        SELECT payload_json
        FROM scaffold_cache
        WHERE session_id = ?
        ORDER BY ordinal ASC
        """,
        (session_id,),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for (payload_json,) in rows:
        payload = _decode_cached_payload_json(payload_json)
        if payload is not None:
            out.append(payload)
    return out


def _materialize_scaffold_state_log_sql(
    conn: sqlite3.Connection,
    session_id: str,
) -> list[dict[str, Any]] | None:
    heads = conn.execute(
        """
        SELECT scaffold_key, ordinal, revision, deleted
        FROM scaffold_state_heads
        WHERE session_id = ?
        ORDER BY ordinal ASC
        """,
        (session_id,),
    ).fetchall()
    if not heads:
        return None
    out: list[dict[str, Any]] = []
    for scaffold_key, _ordinal, revision, deleted in heads:
        if int(deleted):
            continue
        base_row = conn.execute(
            """
            SELECT payload_json
            FROM scaffold_state_bases
            WHERE session_id = ? AND scaffold_key = ?
            """,
            (session_id, scaffold_key),
        ).fetchone()
        if base_row is None:
            logger.warning("[cache] missing scaffold base for %s/%s", session_id, scaffold_key)
            continue
        state = _decode_cached_payload_json(str(base_row[0]))
        if state is None:
            continue
        patch_rows = conn.execute(
            """
            SELECT patch_json
            FROM scaffold_state_patches
            WHERE session_id = ? AND scaffold_key = ? AND revision <= ?
            ORDER BY revision ASC
            """,
            (session_id, scaffold_key, int(revision)),
        ).fetchall()
        try:
            for (patch_json,) in patch_rows:
                patch = _decode_cached_payload_json(str(patch_json))
                if patch is None:
                    continue
                if patch.get("$delete"):
                    state = None
                    break
                state = _apply_json_patch(state, patch)
        except Exception:
            logger.exception("[cache] failed to apply scaffold patch log for %s/%s", session_id, scaffold_key)
            continue
        if isinstance(state, dict):
            out.append(state)
    return out


def _ensure_scaffold_base_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffold_key: str,
    ordinal: int,
    item: dict[str, Any],
    now: float,
) -> None:
    exists = conn.execute(
        """
        SELECT 1
        FROM scaffold_state_bases
        WHERE session_id = ? AND scaffold_key = ?
        """,
        (session_id, scaffold_key),
    ).fetchone()
    if exists is not None:
        return
    raw = json.dumps(item, separators=(",", ":")).encode("utf-8")
    payload_hash = hashlib.sha256(raw).hexdigest()
    payload_json = _encode_scaffold_cache_payload(
        item,
        compress=True,
        session_id=session_id,
        scaffold_key=scaffold_key,
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_bases (
            session_id,
            scaffold_key,
            ordinal,
            payload_json,
            payload_hash,
            raw_bytes,
            created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (session_id, scaffold_key, ordinal, payload_json, payload_hash, len(raw), now),
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_heads (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            deleted,
            updated_at
        )
        VALUES (?, ?, ?, 0, 0, ?)
        ON CONFLICT(session_id, scaffold_key) DO UPDATE SET
            ordinal = excluded.ordinal,
            deleted = 0,
            updated_at = excluded.updated_at
        """,
        (session_id, scaffold_key, ordinal, now),
    )


def _append_scaffold_patch_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffold_key: str,
    ordinal: int,
    patch: dict[str, Any],
    now: float,
) -> None:
    head = conn.execute(
        """
        SELECT revision
        FROM scaffold_state_heads
        WHERE session_id = ? AND scaffold_key = ?
        """,
        (session_id, scaffold_key),
    ).fetchone()
    revision = int(head[0]) + 1 if head is not None else 1
    patch_json = _encode_scaffold_patch_payload(session_id, scaffold_key, revision, patch)
    conn.execute(
        """
        INSERT INTO scaffold_state_patches (
            session_id,
            scaffold_key,
            revision,
            patch_json,
            created_at
        )
        VALUES (?, ?, ?, ?, ?)
        """,
        (session_id, scaffold_key, revision, patch_json, now),
    )
    conn.execute(
        """
        INSERT INTO scaffold_state_heads (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            deleted,
            updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, scaffold_key) DO UPDATE SET
            ordinal = excluded.ordinal,
            revision = excluded.revision,
            deleted = excluded.deleted,
            updated_at = excluded.updated_at
        """,
        (
            session_id,
            scaffold_key,
            ordinal,
            revision,
            1 if patch.get("$delete") else 0,
            now,
        ),
    )


def _update_scaffold_state_log_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    previous: list[dict[str, Any]] | None,
    current: list[dict[str, Any]],
    now: float,
) -> bool:
    previous_by_key = {
        _scaffold_key_for_item(item, index): item
        for index, item in enumerate(previous or [])
        if isinstance(item, dict)
    }
    current_by_key: dict[str, tuple[int, dict[str, Any]]] = {
        _scaffold_key_for_item(item, index): (index, item)
        for index, item in enumerate(current)
        if isinstance(item, dict)
    }
    changed = False
    for key, (index, item) in current_by_key.items():
        previous_item = previous_by_key.get(key)
        _ensure_scaffold_base_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=index,
            item=previous_item if previous_item is not None else item,
            now=now,
        )
        if previous_item is None:
            changed = True
            continue
        patch = _make_json_patch(previous_item, item)
        if patch is None:
            conn.execute(
                """
                UPDATE scaffold_state_heads
                SET ordinal = ?, updated_at = ?
                WHERE session_id = ? AND scaffold_key = ?
                """,
                (index, now, session_id, key),
            )
            continue
        _append_scaffold_patch_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=index,
            patch=patch,
            now=now,
        )
        changed = True
    for key, previous_item in previous_by_key.items():
        if key in current_by_key:
            continue
        ordinal = 0
        _ensure_scaffold_base_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=ordinal,
            item=previous_item,
            now=now,
        )
        _append_scaffold_patch_sql(
            conn,
            session_id=session_id,
            scaffold_key=key,
            ordinal=ordinal,
            patch={"$delete": True},
            now=now,
        )
        changed = True
    return changed


def _write_scaffold_hot_rows_sql(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    scaffolds: list[dict[str, Any]],
    now: float,
) -> None:
    conn.execute("DELETE FROM scaffold_cache WHERE session_id = ?", (session_id,))
    conn.execute(
        """
        INSERT INTO scaffold_cache_sessions (session_id, updated_at)
        VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at
        """,
        (session_id, now),
    )
    conn.executemany(
        """
        INSERT INTO scaffold_cache (
            session_id,
            scaffold_key,
            ordinal,
            payload_json,
            updated_at
        )
        VALUES (?, ?, ?, ?, ?)
        """,
        [
            (
                session_id,
                _scaffold_key_for_item(item, index),
                index,
                _encode_scaffold_cache_payload(item, compress=False),
                now,
            )
            for index, item in enumerate(scaffolds)
            if isinstance(item, dict)
        ],
    )


def _read_cached_scaffolds_sql(session_id: str) -> list[dict[str, Any]] | None:
    """Read Lens's UI-only scaffold snapshot cache.

    This is deliberately separate from Egregore scaffold persistence:
    Egregore owns durable scaffold state; Lens caches the last rendered
    panel payload so the UI can hydrate without waiting on agent restore.
    """
    session_id = _validate_cache_session_id(session_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            hot = _read_cached_scaffolds_hot_sql(conn, session_id)
            if hot is not None:
                return hot
            return _materialize_scaffold_state_log_sql(conn, session_id)
    except Exception:
        logger.exception("[cache] failed to read sqlite scaffold cache for %s", session_id)
        return None


def _write_cached_scaffolds_sql(
    session_id: str,
    scaffolds: list[dict[str, Any]],
) -> bool:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    normalized_scaffolds = [item for item in scaffolds if isinstance(item, dict)]
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            previous = _read_cached_scaffolds_hot_sql(conn, session_id)
            if previous is None:
                previous = _materialize_scaffold_state_log_sql(conn, session_id)
            changed = _update_scaffold_state_log_sql(
                conn,
                session_id=session_id,
                previous=previous,
                current=normalized_scaffolds,
                now=now,
            )
            if changed or previous is None:
                _write_scaffold_hot_rows_sql(
                    conn,
                    session_id=session_id,
                    scaffolds=normalized_scaffolds,
                    now=now,
                )
            _compress_cold_scaffold_cache_rows(conn, hot_session_id=session_id)
        return True
    except Exception:
        logger.exception("[cache] failed to write sqlite scaffold cache for %s", session_id)
        return False


def _delete_cached_scaffolds_sql(session_id: str) -> bool:
    session_id = _validate_cache_session_id(session_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            conn.execute("DELETE FROM scaffold_cache WHERE session_id = ?", (session_id,))
            conn.execute(
                "DELETE FROM scaffold_cache_sessions WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_patches WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_heads WHERE session_id = ?",
                (session_id,),
            )
            conn.execute(
                "DELETE FROM scaffold_state_bases WHERE session_id = ?",
                (session_id,),
            )
            shutil.rmtree(_scaffold_cache_payload_dir(session_id), ignore_errors=True)
            shutil.rmtree(CACHE_ROOT / "scaffold-patches" / _safe_cache_component(session_id), ignore_errors=True)
        return True
    except Exception:
        logger.exception("[cache] failed to delete sqlite scaffold cache for %s", session_id)
        return False
