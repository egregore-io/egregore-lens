from __future__ import annotations

import json
import logging
import math
import re
import sqlite3
import struct
import os
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

from lens.schemas import (
    LogChunkRecord,
    LogFacetResult,
    LogIndexCapabilitiesDto,
    LogIngestResult,
    LogLineRecord,
    LogSearchResult,
    LogSemanticSearchHit,
    LogSemanticSearchResult,
    LogWindowResult,
)


EMBEDDING_DIM = 1536
UNSCOPED_LEGACY_FALLBACK = "unscoped_legacy"
_MAX_EMBED_CALL_LIMIT = 64
_DEFAULT_SEMANTIC_FALLBACK_SCAN_LIMIT = 2000
_MAX_SEMANTIC_FALLBACK_SCAN_LIMIT = 20000


def _semantic_fallback_scan_limit() -> int:
    raw = os.getenv("LENS_LOG_SEMANTIC_MAX_SCAN", "").strip()
    if not raw:
        return _DEFAULT_SEMANTIC_FALLBACK_SCAN_LIMIT
    try:
        parsed = int(raw)
    except ValueError:
        return _DEFAULT_SEMANTIC_FALLBACK_SCAN_LIMIT
    return max(100, min(_MAX_SEMANTIC_FALLBACK_SCAN_LIMIT, parsed))


@dataclass(frozen=True)
class LogIndexCapabilities:
    driver_available: bool
    vector_available: bool
    semantic_available: bool
    reason: str | None = None


def _import_turso() -> Any | None:
    try:
        import turso
    except Exception:
        return None
    return turso


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _row_to_dict(row: Any) -> dict[str, Any]:
    if hasattr(row, "asdict"):
        return row.asdict()
    if hasattr(row, "keys"):
        return {key: row[key] for key in row.keys()}
    return dict(row)


def _filter_values(filters: dict[str, object] | None, key: str) -> list[str]:
    if not filters:
        return []
    return [str(value) for value in filters.get(key) or [] if str(value)]


def _dedupe_values(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        if value in seen:
            continue
        seen.add(value)
        out.append(value)
    return out


def _effective_sources(
    source: str,
    filters: dict[str, object] | None,
) -> list[str] | None:
    sources = _dedupe_values(_filter_values(filters, "sources"))
    if source != "all":
        if sources and source not in sources:
            return []
        return [source]
    if sources:
        return sources
    return None


def _append_effective_source_filter(
    clauses: list[str],
    params: list[object],
    *,
    column: str,
    sources: list[str] | None,
) -> None:
    if sources is None:
        return
    if not sources:
        clauses.append("0 = 1")
        return
    if len(sources) == 1:
        clauses.append(f"{column} = ?")
        params.append(sources[0])
        return
    clauses.append(f"{column} IN (" + ",".join("?" for _ in sources) + ")")
    params.extend(sources)


def _append_source_filter(
    clauses: list[str],
    params: list[object],
    *,
    column: str,
    source: str,
    filters: dict[str, object] | None,
) -> None:
    _append_effective_source_filter(
        clauses,
        params,
        column=column,
        sources=_effective_sources(source, filters),
    )


def _append_column_filters(
    clauses: list[str],
    params: list[object],
    filters: dict[str, object] | None,
) -> None:
    if not filters:
        return
    levels = _filter_values(filters, "levels")
    if levels:
        clauses.append("level IN (" + ",".join("?" for _ in levels) + ")")
        params.extend(levels)
    components = _filter_values(filters, "components")
    if components:
        clauses.append("component IN (" + ",".join("?" for _ in components) + ")")
        params.extend(components)
    time_from = filters.get("time_from")
    if time_from:
        clauses.append("timestamp_sort >= ?")
        params.append(str(time_from))
    time_to = filters.get("time_to")
    if time_to:
        clauses.append("timestamp_sort <= ?")
        params.append(str(time_to))


def _append_qualified_column_filters(
    clauses: list[str],
    params: list[object],
    filters: dict[str, object] | None,
    qualifier: str,
) -> None:
    if not filters:
        return
    levels = _filter_values(filters, "levels")
    if levels:
        clauses.append(f"{qualifier}.level IN (" + ",".join("?" for _ in levels) + ")")
        params.extend(levels)
    components = _filter_values(filters, "components")
    if components:
        clauses.append(
            f"{qualifier}.component IN (" + ",".join("?" for _ in components) + ")"
        )
        params.extend(components)
    time_from = filters.get("time_from")
    if time_from:
        clauses.append(f"{qualifier}.timestamp_sort >= ?")
        params.append(str(time_from))
    time_to = filters.get("time_to")
    if time_to:
        clauses.append(f"{qualifier}.timestamp_sort <= ?")
        params.append(str(time_to))


def _append_semantic_line_filter_exists(
    clauses: list[str],
    params: list[object],
    filters: dict[str, object] | None,
) -> None:
    if not filters:
        return
    line_clauses = ["membership.chunk_id = log_chunks.id"]
    line_params: list[object] = []
    _append_qualified_column_filters(line_clauses, line_params, filters, "candidate")
    if len(line_clauses) == 1:
        return
    clauses.append(
        """
        EXISTS (
            SELECT 1
            FROM log_chunk_lines membership
            JOIN log_lines candidate ON candidate.id = membership.line_id
            WHERE """
        + " AND ".join(line_clauses)
        + """
        )
        """
    )
    params.extend(line_params)


SCHEMA_STATEMENTS = [
    """
    CREATE TABLE IF NOT EXISTS log_sources (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        path TEXT,
        kind TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 0,
        live INTEGER NOT NULL DEFAULT 0,
        last_inode TEXT,
        last_size INTEGER,
        last_mtime REAL,
        last_offset INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS log_lines (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_path TEXT,
        line_number INTEGER,
        byte_offset INTEGER,
        raw TEXT NOT NULL,
        raw_hash TEXT NOT NULL,
        content_hash TEXT,
        message TEXT NOT NULL,
        level TEXT,
        component TEXT,
        logger TEXT,
        session_id TEXT,
        agent_id TEXT,
        task_id TEXT,
        branch_id TEXT,
        timestamp_text TEXT,
        timestamp_sort TEXT,
        sent_at TEXT,
        seen_at TEXT NOT NULL
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_log_lines_session_seen
    ON log_lines(session_id, seen_at)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_log_lines_seen_id
    ON log_lines(seen_at DESC, id DESC)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_log_lines_source_line
    ON log_lines(source_id, line_number)
    """,
    f"""
    CREATE TABLE IF NOT EXISTS log_chunks (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        source_id TEXT NOT NULL,
        start_line_id TEXT NOT NULL,
        end_line_id TEXT NOT NULL,
        text TEXT NOT NULL,
        redaction_version INTEGER NOT NULL DEFAULT 1,
        embedding F32_BLOB({EMBEDDING_DIM}),
        embedding_model TEXT,
        embedded_at TEXT
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_log_chunks_scope
    ON log_chunks(session_id, source_id)
    """,
    """
    CREATE TABLE IF NOT EXISTS log_chunk_lines (
        chunk_id TEXT NOT NULL,
        line_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (chunk_id, line_id)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_log_chunk_lines_line
    ON log_chunk_lines(line_id)
    """,
]


class LogIndexStore:
    def __init__(
        self,
        db_path: Path,
        *,
        embedding_provider: Any | None = None,
        embedding_configured: bool | None = None,
    ) -> None:
        from lens.domains.logs.embeddings import default_embedding_provider

        self.db_path = db_path
        self.embedding_provider = embedding_provider or default_embedding_provider()
        self._explicit_embedding_configured = embedding_configured
        provider_configured = self.embedding_provider.available_reason() is None
        self.embedding_configured = (
            provider_configured
            if embedding_configured is None
            else embedding_configured
        )

    def connect(self) -> Any:
        if self._should_use_turso():
            conn = self._connect_turso()
        else:
            conn = None
        if conn is None:
            conn = self._connect_sqlite()
        try:
            self._migrate(conn)
        except BaseException:
            close = getattr(conn, "close", None)
            if callable(close):
                close()
            raise
        return conn

    @contextmanager
    def _open(self):
        conn = self.connect()
        try:
            yield conn
        finally:
            close = getattr(conn, "close", None)
            if callable(close):
                close()

    def _should_use_turso(self) -> bool:
        driver = os.environ.get("LENS_LOG_INDEX_DRIVER")
        if driver:
            return driver.lower() in {"turso", "libsql"}
        return self.db_path.suffix == ".turso"

    def _connect_turso(self) -> Any | None:
        turso = _import_turso()
        if turso is None:
            return None
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            conn = turso.connect(str(self.db_path))
        except Exception:
            return None
        if hasattr(conn, "row_factory"):
            try:
                row_factory = getattr(turso, "Row", None)
                if row_factory is not None:
                    conn.row_factory = row_factory
            except Exception:
                pass
        return conn

    def _connect_sqlite(self) -> sqlite3.Connection:
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="core",
            slug="log-index",
            tables=("log_lines",),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            path_override=Path(self.db_path),
        )
        conn = handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level="",
            synchronous="NORMAL",
            journal_mode="WAL",
        )
        try:
            conn.row_factory = sqlite3.Row
        except BaseException:
            conn.close()
            raise
        return conn

    def _migrate(self, conn: Any) -> None:
        for statement in SCHEMA_STATEMENTS:
            conn.execute(statement)
        for statement in [
            "ALTER TABLE log_lines ADD COLUMN content_hash TEXT",
            "ALTER TABLE log_lines ADD COLUMN component TEXT",
            "ALTER TABLE log_lines ADD COLUMN timestamp_text TEXT",
            "ALTER TABLE log_lines ADD COLUMN timestamp_sort TEXT",
            "ALTER TABLE log_lines ADD COLUMN agent_id TEXT",
            "ALTER TABLE log_lines ADD COLUMN branch_id TEXT",
        ]:
            try:
                conn.execute(statement)
            except Exception:
                pass
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_log_lines_content_hash "
            "ON log_lines(source_id, content_hash)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_log_lines_level ON log_lines(level)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_log_lines_component ON log_lines(component)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_log_lines_timestamp_sort "
            "ON log_lines(timestamp_sort)"
        )
        try:
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS log_chunks_embedding_idx
                ON log_chunks(libsql_vector_idx(embedding))
                """
            )
        except Exception:
            pass
        conn.commit()

    def _has_native_vector_sql(self, conn: Any) -> bool:
        try:
            conn.execute(
                "CREATE TEMP TABLE IF NOT EXISTS lens_log_vector_probe (embedding F32_BLOB(4))"
            )
            conn.execute(
                "SELECT vector_distance_cos(vector32(?), vector32(?))",
                ("[0.1,0.2,0.3,0.4]", "[0.1,0.2,0.3,0.4]"),
            ).fetchone()
            return True
        except Exception:
            return False

    def capabilities(self) -> LogIndexCapabilities:
        try:
            with self._open() as conn:
                conn.execute("SELECT 1").fetchone()
        except Exception as exc:
            return LogIndexCapabilities(
                driver_available=False,
                vector_available=False,
                semantic_available=False,
                reason=f"log index unavailable: {exc}",
            )
        if self._explicit_embedding_configured is False:
            return LogIndexCapabilities(
                driver_available=True,
                vector_available=True,
                semantic_available=False,
                reason="embedding provider is not configured",
            )
        provider_reason = self.embedding_provider.available_reason()
        if not self.embedding_configured or provider_reason:
            return LogIndexCapabilities(
                driver_available=True,
                vector_available=True,
                semantic_available=False,
                reason=provider_reason or "embedding provider is not configured",
            )
        return LogIndexCapabilities(
            driver_available=True,
            vector_available=True,
            semantic_available=True,
        )

    def capabilities_dto(self) -> LogIndexCapabilitiesDto:
        caps = self.capabilities()
        return LogIndexCapabilitiesDto(
            driver_available=caps.driver_available,
            vector_available=caps.vector_available,
            semantic_available=caps.semantic_available,
            reason=caps.reason,
        )

    def ingest_lines(
        self,
        source_id: str,
        lines: list[LogLineRecord],
        chunks: list[LogChunkRecord],
    ) -> LogIngestResult:
        indexed_lines = 0
        indexed_chunks = 0
        with self._open() as conn:
            for line in lines:
                before = conn.execute(
                    "SELECT id FROM log_lines WHERE id = ?",
                    (line.id,),
                ).fetchone()
                conn.execute(
                    """
                    INSERT INTO log_lines (
                        id, source_id, source_path, line_number, byte_offset, raw,
                        raw_hash, content_hash, message, level, component, logger,
                        session_id, agent_id, task_id, branch_id, timestamp_text,
                        timestamp_sort, sent_at, seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        source_path=excluded.source_path,
                        byte_offset=excluded.byte_offset,
                        raw=excluded.raw,
                        raw_hash=excluded.raw_hash,
                        content_hash=excluded.content_hash,
                        message=excluded.message,
                        level=excluded.level,
                        component=excluded.component,
                        logger=excluded.logger,
                        session_id=excluded.session_id,
                        agent_id=excluded.agent_id,
                        task_id=excluded.task_id,
                        branch_id=excluded.branch_id,
                        timestamp_text=excluded.timestamp_text,
                        timestamp_sort=excluded.timestamp_sort,
                        sent_at=excluded.sent_at,
                        seen_at=excluded.seen_at
                    """,
                    (
                        line.id,
                        line.source_id,
                        line.source_path,
                        line.line_number,
                        line.byte_offset,
                        line.raw,
                        line.raw_hash,
                        line.content_hash,
                        line.message,
                        line.level,
                        line.component,
                        line.logger,
                        line.session_id,
                        line.agent_id,
                        line.task_id,
                        line.branch_id,
                        line.timestamp_text,
                        line.timestamp_sort,
                        line.sent_at,
                        line.seen_at,
                    ),
                )
                if before is None:
                    indexed_lines += 1
            for chunk in chunks:
                before = conn.execute(
                    "SELECT id FROM log_chunks WHERE id = ?",
                    (chunk.id,),
                ).fetchone()
                conn.execute(
                    """
                    INSERT INTO log_chunks (
                        id, session_id, source_id, start_line_id, end_line_id,
                        text, redaction_version, embedding_model, embedded_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        session_id=excluded.session_id,
                        source_id=excluded.source_id,
                        start_line_id=excluded.start_line_id,
                        end_line_id=excluded.end_line_id,
                        text=excluded.text,
                        redaction_version=excluded.redaction_version,
                        embedding_model=CASE
                            WHEN log_chunks.text = excluded.text THEN log_chunks.embedding_model
                            ELSE NULL
                        END,
                        embedded_at=CASE
                            WHEN log_chunks.text = excluded.text THEN log_chunks.embedded_at
                            ELSE NULL
                        END,
                        embedding=CASE
                            WHEN log_chunks.text = excluded.text THEN log_chunks.embedding
                            ELSE NULL
                        END
                    """,
                    (
                        chunk.id,
                        chunk.session_id,
                        chunk.source_id,
                        chunk.start_line_id,
                        chunk.end_line_id,
                        chunk.text,
                        chunk.redaction_version,
                        chunk.embedding_model,
                        chunk.embedded_at,
                    ),
                )
                if before is None:
                    indexed_chunks += 1
                conn.execute(
                    "DELETE FROM log_chunk_lines WHERE chunk_id = ?",
                    (chunk.id,),
                )
                for position, line_id in enumerate(_line_ids_for_chunk(lines, chunk)):
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO log_chunk_lines (
                            chunk_id, line_id, position
                        ) VALUES (?, ?, ?)
                        """,
                        (chunk.id, line_id, position),
                    )
            conn.execute(
                """
                INSERT INTO log_sources (id, label, kind, available, updated_at)
                VALUES (?, ?, 'file', 1, ?)
                ON CONFLICT(id) DO UPDATE SET
                    available=1,
                    updated_at=excluded.updated_at
                """,
                (source_id, source_id, _now_iso()),
            )
            conn.commit()
        return LogIngestResult(
            indexed_lines=indexed_lines,
            indexed_chunks=indexed_chunks,
            capabilities=self.capabilities_dto(),
        )

    def lines_needing_parse_repair(
        self,
        source_id: str,
        *,
        limit: int = 10_000,
    ) -> list[LogLineRecord]:
        with self._open() as conn:
            rows = conn.execute(
                """
                SELECT * FROM log_lines
                WHERE source_id = ?
                AND (
                    level IS NULL OR level = ''
                    OR component IS NULL OR component = ''
                    OR timestamp_text IS NULL OR timestamp_text = ''
                    OR timestamp_sort IS NULL OR timestamp_sort = ''
                    OR message = raw
                    OR (
                        agent_id IS NULL
                        AND (
                            raw LIKE '%agent_id=%'
                            OR raw LIKE '%agentId=%'
                            OR raw LIKE '%agent.id=%'
                            OR raw LIKE '%Agent % initialized%'
                            OR raw LIKE '%for agent %'
                        )
                    )
                    OR (
                        branch_id IS NULL
                        AND raw LIKE '%branch_id=%'
                    )
                )
                ORDER BY seen_at DESC
                LIMIT ?
                """,
                (source_id, limit),
            ).fetchall()
        return [self._row_to_line(row) for row in rows]

    def delete_lines(self, *, source_id: str, session_id: str) -> None:
        with self._open() as conn:
            conn.execute(
                """
                DELETE FROM log_chunk_lines
                WHERE chunk_id IN (
                    SELECT id FROM log_chunks WHERE source_id = ? AND session_id = ?
                )
                """,
                (source_id, session_id),
            )
            conn.execute(
                "DELETE FROM log_chunks WHERE source_id = ? AND session_id = ?",
                (source_id, session_id),
            )
            conn.execute(
                "DELETE FROM log_lines WHERE source_id = ? AND session_id = ?",
                (source_id, session_id),
            )
            conn.commit()

    def search(
        self,
        *,
        pattern: str,
        flags: str,
        scope: str,
        session_id: str | None,
        source: str,
        limit: int,
        filters: dict[str, object] | None = None,
    ) -> LogSearchResult:
        try:
            compiled = re.compile(pattern or ".*", re.IGNORECASE if "i" in flags else 0)
        except re.error as exc:
            return LogSearchResult(
                lines=[],
                error=str(exc),
                capabilities=self.capabilities_dto(),
            )
        effective_sources = _effective_sources(source, filters)
        if effective_sources == []:
            return LogSearchResult(
                lines=[],
                capabilities=self.capabilities_dto(),
            )
        with self._open() as conn:
            use_sql_regex = False
            try:
                conn.create_function(
                    "lens_regex_match",
                    1,
                    lambda raw: 1 if compiled.search(str(raw or "")) else 0,
                )
                use_sql_regex = True
            except Exception:
                use_sql_regex = False
            scope_mode, fallback_scope = self._scope_mode(
                conn,
                scope=scope,
                session_id=session_id,
                sources=effective_sources,
            )
            query = "SELECT * FROM log_lines"
            clauses: list[str] = []
            params: list[object] = []
            _append_effective_source_filter(
                clauses,
                params,
                column="source_id",
                sources=effective_sources,
            )
            if scope_mode == "strict":
                clauses.append("session_id = ?")
                params.append(session_id or "")
            elif scope_mode == "legacy":
                clauses.append("(session_id IS NULL OR session_id = '')")
            _append_column_filters(clauses, params, filters)
            if use_sql_regex:
                clauses.append("lens_regex_match(raw) = 1")
            base_query = query
            base_clauses = list(clauses)
            base_params = list(params)
            batch_size = max(limit * 10, 100)
            cursor: tuple[str, str] | None = None
            lines: list[LogLineRecord] = []
            deduped_lines: list[LogLineRecord] = []
            while len(deduped_lines) <= limit:
                batch_query = base_query
                batch_clauses = list(base_clauses)
                batch_params = list(base_params)
                if cursor is not None:
                    batch_clauses.append("(seen_at < ? OR (seen_at = ? AND id < ?))")
                    batch_params.extend([cursor[0], cursor[0], cursor[1]])
                if batch_clauses:
                    batch_query += " WHERE " + " AND ".join(batch_clauses)
                batch_query += " ORDER BY seen_at DESC, id DESC"
                batch_query += " LIMIT ?"
                batch_params.append(batch_size)
                rows = conn.execute(
                    batch_query,
                    tuple(batch_params),
                ).fetchall()
                if not rows:
                    break
                for row in rows:
                    data = _row_to_dict(row)
                    if use_sql_regex or compiled.search(str(data["raw"])):
                        lines.append(self._row_to_line(row))
                        deduped_lines = _dedupe_lines(lines)
                        if len(deduped_lines) > limit:
                            break
                last = _row_to_dict(rows[-1])
                cursor = (str(last["seen_at"]), str(last["id"]))
                if len(rows) < batch_size or len(deduped_lines) > limit:
                    break
        deduped_lines = _dedupe_lines(lines)
        return LogSearchResult(
            lines=deduped_lines[:limit],
            truncated=len(deduped_lines) > limit,
            capabilities=self.capabilities_dto(),
            fallback_scope=fallback_scope if deduped_lines else None,
        )

    def semantic_search(
        self,
        *,
        query: str,
        scope: str,
        session_id: str | None,
        source: str,
        limit: int,
        filters: dict[str, object] | None = None,
    ) -> LogSemanticSearchResult:
        caps = self.capabilities_dto()
        if not caps.semantic_available:
            return LogSemanticSearchResult(
                hits=[],
                unavailable_reason=caps.reason or "embedding provider is not configured",
                capabilities=caps,
            )
        effective_sources = _effective_sources(source, filters)
        if effective_sources == []:
            return LogSemanticSearchResult(
                hits=[],
                unavailable_reason=None,
                capabilities=caps,
            )
        try:
            query_embedding = self.embedding_provider.embed([query])[0]
        except Exception as exc:
            logger.warning("logs.semantic.query_embed_failed: %s", exc)
            return LogSemanticSearchResult(
                hits=[],
                unavailable_reason=f"embedding failed: {exc}",
                capabilities=caps,
            )
        active_model = str(getattr(self.embedding_provider, "model", "") or "")
        with self._open() as conn:
            scope_mode, fallback_scope = self._scope_mode(
                conn,
                scope=scope,
                session_id=session_id,
                sources=effective_sources,
            )
            native_vector = self._has_native_vector_sql(conn)
            clauses: list[str] = []
            params: list[object] = []
            if native_vector:
                vector = _vector_literal(query_embedding)
                sql = (
                    "SELECT *, vector_distance_cos(embedding, vector32(?)) AS distance "
                    "FROM log_chunks WHERE embedding IS NOT NULL"
                )
                params.append(vector)
            else:
                sql = "SELECT * FROM log_chunks WHERE embedding IS NOT NULL"
            if active_model:
                clauses.append("embedding_model = ?")
                params.append(active_model)
            _append_effective_source_filter(
                clauses,
                params,
                column="source_id",
                sources=effective_sources,
            )
            if scope_mode == "strict":
                clauses.append("session_id = ?")
                params.append(session_id or "")
            elif scope_mode == "legacy":
                clauses.append("(session_id IS NULL OR session_id = '')")
            _append_semantic_line_filter_exists(clauses, params, filters)
            if clauses:
                sql += " AND " + " AND ".join(clauses)
            if native_vector:
                sql += " ORDER BY distance ASC LIMIT ?"
                params.append(limit)
                rows = conn.execute(sql, tuple(params)).fetchall()
                scored_rows = [
                    (float(_row_to_dict(row).get("distance") or 0.0), row)
                    for row in rows
                ]
            else:
                scan_limit = max(limit * 50, _semantic_fallback_scan_limit())
                sql += " ORDER BY rowid DESC LIMIT ?"
                params.append(scan_limit)
                rows = conn.execute(sql, tuple(params)).fetchall()
                scored_rows = []
                for row in rows:
                    data = _row_to_dict(row)
                    stored = _unpack_embedding(data.get("embedding"))
                    if stored is None:
                        continue
                    dist = _cosine_distance(query_embedding, stored)
                    if dist is None:
                        continue
                    scored_rows.append((dist, row))
                scored_rows.sort(
                    key=lambda item: (item[0], str(_row_to_dict(item[1]).get("id") or ""))
                )
                scored_rows = scored_rows[:limit]
            hits = []
            for distance, row in scored_rows:
                chunk = self._row_to_chunk(row)
                lines = self._lines_for_chunk(conn, chunk, filters=filters)
                if not lines:
                    continue
                hits.append(
                    LogSemanticSearchHit(
                        chunk=chunk,
                        lines=lines,
                        distance=float(distance),
                    )
                )
        return LogSemanticSearchResult(
            hits=hits,
            unavailable_reason=None,
            capabilities=caps,
            fallback_scope=fallback_scope if hits else None,
        )

    def facets(
        self,
        *,
        scope: str,
        session_id: str | None,
        source: str,
    ) -> LogFacetResult:
        effective_sources = _effective_sources(source, None)
        if effective_sources == []:
            return LogFacetResult()
        with self._open() as conn:
            scope_mode, _fallback_scope = self._scope_mode(
                conn,
                scope=scope,
                session_id=session_id,
                sources=effective_sources,
            )
            clauses: list[str] = []
            params: list[object] = []
            _append_effective_source_filter(
                clauses,
                params,
                column="source_id",
                sources=effective_sources,
            )
            if scope_mode == "strict":
                clauses.append("session_id = ?")
                params.append(session_id or "")
            elif scope_mode == "legacy":
                clauses.append("(session_id IS NULL OR session_id = '')")
            where = " WHERE " + " AND ".join(clauses) if clauses else ""

            def distinct_values(column: str) -> list[str]:
                column_clause = f"{column} IS NOT NULL AND {column} != ''"
                query = f"SELECT DISTINCT {column} AS value FROM log_lines"
                if where:
                    query += where + f" AND {column_clause}"
                else:
                    query += f" WHERE {column_clause}"
                query += f" ORDER BY {column} ASC"
                rows = conn.execute(query, tuple(params)).fetchall()
                return [str(_row_to_dict(row)["value"]) for row in rows]

            time_query = (
                "SELECT MIN(NULLIF(timestamp_sort, '')) AS min_time, "
                "MAX(NULLIF(timestamp_sort, '')) AS max_time FROM log_lines"
                + where
            )
            time_row = conn.execute(time_query, tuple(params)).fetchone()
            time_data = _row_to_dict(time_row) if time_row is not None else {}
            return LogFacetResult(
                sources=distinct_values("source_id"),
                levels=distinct_values("level"),
                components=distinct_values("component"),
                min_time=time_data.get("min_time"),
                max_time=time_data.get("max_time"),
            )

    def embed_pending_chunks(self, *, limit: int = 8) -> int:
        if not self.capabilities().semantic_available:
            return 0
        effective_limit = max(1, min(int(limit), _MAX_EMBED_CALL_LIMIT))
        active_model = str(getattr(self.embedding_provider, "model", "") or "")
        # Phase 1: read newest pending chunks and close SQLite before CPU/HTTP embedding.
        with self._open() as conn:
            if active_model:
                rows = conn.execute(
                    """
                    SELECT id, text FROM log_chunks
                    WHERE embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?
                    ORDER BY rowid DESC LIMIT ?
                    """,
                    (active_model, effective_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT id, text FROM log_chunks WHERE embedding IS NULL ORDER BY rowid DESC LIMIT ?",
                    (effective_limit,),
                ).fetchall()
            pending = [(str(_row_to_dict(row)["id"]), str(_row_to_dict(row)["text"])) for row in rows]
        if not pending:
            return 0
        # Phase 2: compute embeddings outside any SQLite connection/transaction.
        embeddings = self.embedding_provider.embed([text for _, text in pending])
        # Phase 3: write vectors in one short transaction.
        with self._open() as conn:
            native_vector = self._has_native_vector_sql(conn)
            now_iso = _now_iso()
            for (chunk_id, _text), embedding in zip(pending, embeddings):
                if native_vector:
                    conn.execute(
                        """
                        UPDATE log_chunks
                        SET embedding = vector32(?), embedding_model = ?, embedded_at = ?
                        WHERE id = ?
                        """,
                        (
                            _vector_literal(embedding),
                            active_model,
                            now_iso,
                            chunk_id,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE log_chunks
                        SET embedding = ?, embedding_model = ?, embedded_at = ?
                        WHERE id = ?
                        """,
                        (
                            sqlite3.Binary(_pack_f32_blob(embedding)),
                            active_model,
                            now_iso,
                            chunk_id,
                        ),
                    )
            conn.commit()
            return len(pending)

    def window(
        self,
        *,
        source_id: str,
        line_number: int,
        before: int,
        after: int,
        scope: str,
        session_id: str | None,
    ) -> LogWindowResult:
        with self._open() as conn:
            scope_mode, fallback_scope = self._scope_mode(
                conn,
                scope=scope,
                session_id=session_id,
                sources=[source_id],
            )
            params: list[object] = [source_id, line_number - before, line_number + after]
            query = (
                "SELECT * FROM log_lines WHERE source_id = ? "
                "AND line_number BETWEEN ? AND ?"
            )
            if scope_mode == "strict":
                query += " AND session_id = ?"
                params.append(session_id or "")
            elif scope_mode == "legacy":
                query += " AND (session_id IS NULL OR session_id = '')"
            query += " ORDER BY line_number ASC"
            rows = conn.execute(query, tuple(params)).fetchall()
        lines = _dedupe_window_lines(
            [self._row_to_line(row) for row in rows],
            target_line_number=line_number,
        )
        return LogWindowResult(
            lines=lines,
            fallback_scope=fallback_scope if lines else None,
        )

    def _scope_mode(
        self,
        conn: Any,
        *,
        scope: str,
        session_id: str | None,
        sources: list[str] | None,
    ) -> tuple[str, str | None]:
        if scope != "current_session" or not session_id:
            return "none", None
        if self._has_session_rows(conn, session_id=session_id, sources=sources):
            return "strict", None
        return "legacy", UNSCOPED_LEGACY_FALLBACK

    def _has_session_rows(
        self,
        conn: Any,
        *,
        session_id: str,
        sources: list[str] | None,
    ) -> bool:
        if sources == []:
            return False
        query = "SELECT 1 FROM log_lines WHERE session_id = ?"
        params: list[object] = [session_id]
        if sources:
            query += " AND source_id IN (" + ",".join("?" for _ in sources) + ")"
            params.extend(sources)
        query += " LIMIT 1"
        return conn.execute(query, tuple(params)).fetchone() is not None

    def _row_to_line(self, row: Any) -> LogLineRecord:
        return LogLineRecord(**_row_to_dict(row))

    def _row_to_chunk(self, row: Any) -> LogChunkRecord:
        data = _row_to_dict(row)
        data.pop("embedding", None)
        data.pop("distance", None)
        return LogChunkRecord(**data)

    def _lines_for_chunk(
        self,
        conn: Any,
        chunk: LogChunkRecord,
        filters: dict[str, object] | None = None,
    ) -> list[LogLineRecord]:
        rows = conn.execute(
            """
            SELECT log_lines.*
            FROM log_chunk_lines membership
            JOIN log_lines ON log_lines.id = membership.line_id
            WHERE membership.chunk_id = ?
            ORDER BY membership.position ASC
            """,
            (chunk.id,),
        ).fetchall()
        return _dedupe_lines(
            [
                line
                for line in [self._row_to_line(row) for row in rows]
                if _line_matches_filters(line, filters)
            ]
        )


def _dedupe_lines(lines: list[LogLineRecord]) -> list[LogLineRecord]:
    seen: set[str] = set()
    out: list[LogLineRecord] = []
    for line in lines:
        key = line.content_hash or _normalized_message_key(line.message)
        if key in seen:
            continue
        seen.add(key)
        out.append(line)
    return out


def _dedupe_window_lines(
    lines: list[LogLineRecord],
    *,
    target_line_number: int,
) -> list[LogLineRecord]:
    prioritized = sorted(
        enumerate(lines),
        key=lambda item: (item[1].line_number != target_line_number, item[0]),
    )
    deduped = _dedupe_lines([line for _, line in prioritized])
    return sorted(deduped, key=lambda line: line.line_number or 0)


def _normalized_message_key(message: str) -> str:
    return " ".join(message.strip().split()).lower()


def _line_matches_filters(
    line: LogLineRecord,
    filters: dict[str, object] | None,
) -> bool:
    sources = _filter_values(filters, "sources")
    if sources and line.source_id not in sources:
        return False
    levels = _filter_values(filters, "levels")
    if levels and line.level not in levels:
        return False
    components = _filter_values(filters, "components")
    if components and line.component not in components:
        return False
    if filters:
        time_from = filters.get("time_from")
        if time_from and (
            not line.timestamp_sort or line.timestamp_sort < str(time_from)
        ):
            return False
        time_to = filters.get("time_to")
        if time_to and (not line.timestamp_sort or line.timestamp_sort > str(time_to)):
            return False
    return True


def _line_ids_for_chunk(
    lines: list[LogLineRecord],
    chunk: LogChunkRecord,
) -> list[str]:
    in_chunk = False
    out: list[str] = []
    for line in lines:
        if line.id == chunk.start_line_id:
            in_chunk = True
        if in_chunk:
            out.append(line.id)
        if in_chunk and line.id == chunk.end_line_id:
            break
    return out


def _vector_literal(values: list[float]) -> str:
    return "[" + ",".join(f"{value:.8f}" for value in values) + "]"


def _pack_f32_blob(values: list[float]) -> bytes:
    return struct.pack(f"<{len(values)}f", *(float(v) for v in values))


def _unpack_embedding(raw: Any) -> list[float] | None:
    if isinstance(raw, (bytes, bytearray, memoryview)):
        buf = bytes(raw)
        if not buf or len(buf) % 4 != 0:
            return None
        count = len(buf) // 4
        return list(struct.unpack(f"<{count}f", buf))
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return None
        try:
            parsed = json.loads(text)
        except Exception:
            return None
        if isinstance(parsed, list) and parsed and all(isinstance(x, (int, float)) for x in parsed):
            return [float(x) for x in parsed]
    return None


def _cosine_distance(a: list[float], b: list[float]) -> float | None:
    if not a or len(a) != len(b):
        return None
    dot = math.fsum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(math.fsum(x * x for x in a))
    norm_b = math.sqrt(math.fsum(y * y for y in b))
    if norm_a <= 0.0 or norm_b <= 0.0:
        return 1.0
    sim = dot / (norm_a * norm_b)
    if sim > 1.0:
        sim = 1.0
    elif sim < -1.0:
        sim = -1.0
    return 1.0 - sim
