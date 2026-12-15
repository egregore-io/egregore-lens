from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
from typing import TYPE_CHECKING

from lens.appspace import CACHE_ROOT, LENS_EGREGORE_ROOT, LOGS_ROOT, SESSIONS_ROOT
from lens.context_artifact_reader import lens_ui_projection_from_artifacts
from lens.domains.logs.core.ingest import chunk_lines
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine
from lens.domains.logs.core.registry import LogSourceRegistry
from lens.domains.logs.egregore.source import egregore_source
from lens.domains.logs.egregore_lens.source import egregore_lens_source
from lens.domains.logs.lens_data.source import DATA_LOG_FILE, lens_data_source
from lens.domains.logs.lens_interactions.source import (
    INTERACTION_LOG_FILE,
    lens_interactions_source,
)
from lens.domains.logs.lens_renderer.source import (
    RENDERER_LOG_FILE,
    lens_renderer_source,
)
from lens.domains.logs.nexus import (
    LENS_NEXUS_SOURCE_ID,
    NEXUS_SOURCE_ID,
    facets_nexus_logs_db,
    lens_nexus_source,
    nexus_source_info,
    query_nexus_logs_db,
)
from lens.domains.logs.pact.parser import session_pact_projection_lines
from lens.domains.logs.pact.source import pact_source
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    LogAppendDataArgs,
    LogAppendDataResult,
    LogAppendInteractionsArgs,
    LogAppendInteractionsResult,
    LogAppendNexusEventsArgs,
    LogAppendNexusEventsResult,
    LogAppendRendererEventsArgs,
    LogAppendRendererEventsResult,
    LogColumnFilters,
    LogFacetArgs,
    LogFacetResult,
    LogIngestArgs,
    LogIngestResult,
    LogLineRecord,
    LogSearchArgs,
    LogSearchResult,
    LogSemanticSearchArgs,
    LogSemanticSearchResult,
    LogSourceInfo,
    LogSourcesResult,
    LogWindowArgs,
    LogWindowResult,
)
from lens.stores.log_index import LogIndexStore
from lens.trace_context import LENS_NEXUS_LOG_FILE, emit_lens_nexus_event

if TYPE_CHECKING:
    from pytauri import AppHandle


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class LogsService(CommandService):
    name = "logs"
    SESSION_PACT_SOURCE = "session_pact"

    def __init__(
        self,
        *,
        logs_root: Path = LOGS_ROOT,
        cache_root: Path = CACHE_ROOT,
        egregore_root: Path = LENS_EGREGORE_ROOT,
        sessions_root: Path = SESSIONS_ROOT,
        store: LogIndexStore | None = None,
    ) -> None:
        self.logs_root = logs_root
        self.cache_root = cache_root
        self.egregore_root = egregore_root
        self.sessions_root = sessions_root
        self._store = store or LogIndexStore(cache_root / "logs.sqlite3")
        self._registry = LogSourceRegistry(
            [
                egregore_source(self.egregore_root),
                egregore_lens_source(self.logs_root),
                lens_interactions_source(self.logs_root),
                lens_data_source(self.logs_root),
                lens_renderer_source(self.logs_root),
                pact_source(),
                lens_nexus_source(self.logs_root),
            ]
        )

    def _sources(self) -> list[LogSourceInfo]:
        return [
            source.info()
            for source in self._registry.sources()
        ] + [
            nexus_source_info(),
        ] + [
            LogSourceInfo(
                id="renderer",
                label="Renderer console",
                kind="live",
                available=False,
                live=True,
                error="renderer log file is not available",
            ),
            LogSourceInfo(
                id="python_bridge",
                label="Python bridge",
                kind="live",
                available=False,
                live=True,
                error="bridge log file is not available",
            ),
        ]

    def _read_source_lines(
        self,
        source: LogSourceInfo,
        max_bytes: int,
    ) -> list[LogLineRecord]:
        if not source.path:
            return []
        path = Path(source.path)
        if not path.is_file():
            return []
        size = path.stat().st_size
        start = max(0, size - max_bytes)
        lines: list[LogLineRecord] = []
        parser = self._registry.parser_for(source.id)
        with path.open("rb") as handle:
            handle.seek(start)
            if start:
                handle.readline()
            byte_offset = handle.tell()
            line_number = 1
            for raw_bytes in handle:
                raw = raw_bytes.decode("utf-8", "replace").rstrip("\n")
                parsed = parser(
                    LogParseContext(
                        source_id=source.id,
                        source_path=str(path),
                        line_number=line_number,
                        byte_offset=byte_offset,
                        seen_at=_now_iso(),
                    ),
                    raw,
                )
                lines.append(_to_schema_line(parsed))
                byte_offset = handle.tell()
                line_number += 1
        return lines

    @register_command
    async def sources(self, app_handle: "AppHandle") -> LogSourcesResult:
        return LogSourcesResult(
            sources=self._sources(),
            capabilities=self._store.capabilities_dto(),
        )

    @register_command
    async def ingest(
        self,
        body: LogIngestArgs,
        app_handle: "AppHandle",
    ) -> LogIngestResult:
        total_lines = 0
        total_chunks = 0
        errors: list[str] = []
        requested_source = _canonical_source_id(body.source)
        for source in self._sources():
            if requested_source != "all" and source.id != requested_source:
                continue
            if (
                source.id == self.SESSION_PACT_SOURCE
                and requested_source == "all"
                and not body.include_session_pact
            ):
                continue
            if not source.available or source.id == NEXUS_SOURCE_ID:
                continue
            try:
                if source.id == self.SESSION_PACT_SOURCE:
                    lines = self._read_session_pact_lines(body.session_id)
                    if body.session_id:
                        self._store.delete_lines(
                            source_id=source.id,
                            session_id=str(body.session_id),
                        )
                else:
                    lines = self._read_source_lines(source, body.max_bytes)
                result = self._store.ingest_lines(source.id, lines, chunk_lines(lines))
                total_lines += result.indexed_lines
                total_chunks += result.indexed_chunks
                if source.id != self.SESSION_PACT_SOURCE:
                    repaired = self._repair_indexed_source(source)
                    if repaired:
                        repair_result = self._store.ingest_lines(
                            source.id,
                            repaired,
                            chunk_lines(repaired),
                        )
                        total_lines += repair_result.indexed_lines
                        total_chunks += repair_result.indexed_chunks
            except Exception as exc:
                errors.append(f"{source.id}: {exc}")
        try:
            if self._store.capabilities().semantic_available:
                self._store.embed_pending_chunks(limit=max(100, total_chunks))
        except Exception as exc:
            errors.append(f"embedding: {exc}")
        return LogIngestResult(
            indexed_lines=total_lines,
            indexed_chunks=total_chunks,
            errors=errors,
            capabilities=self._store.capabilities_dto(),
        )

    @register_command
    async def append_interactions(
        self,
        body: LogAppendInteractionsArgs,
        app_handle: "AppHandle",
    ) -> LogAppendInteractionsResult:
        path = self.logs_root / INTERACTION_LOG_FILE
        appended = _append_ndjson(path, body.entries, "INTERACTION")
        return LogAppendInteractionsResult(appended=appended, path=str(path))

    @register_command
    async def append_data(
        self,
        body: LogAppendDataArgs,
        app_handle: "AppHandle",
    ) -> LogAppendDataResult:
        path = self.logs_root / DATA_LOG_FILE
        appended = _append_ndjson(path, body.entries, "DATA")
        return LogAppendDataResult(appended=appended, path=str(path))

    @register_command
    async def append_renderer_events(
        self,
        body: LogAppendRendererEventsArgs,
        app_handle: "AppHandle",
    ) -> LogAppendRendererEventsResult:
        path = self.logs_root / RENDERER_LOG_FILE
        appended = _append_ndjson(path, body.entries, "RENDERER")
        return LogAppendRendererEventsResult(appended=appended, path=str(path))

    @register_command
    async def append_nexus_events(
        self,
        body: LogAppendNexusEventsArgs,
        app_handle: "AppHandle",
    ) -> LogAppendNexusEventsResult:
        path = self.logs_root / LENS_NEXUS_LOG_FILE
        appended = 0
        for entry in body.entries[:200]:
            emit_lens_nexus_event(
                event=entry.event,
                summary=entry.summary,
                level=entry.level,
                component=entry.component,
                outcome=entry.outcome,
                trace_id=entry.trace_id,
                agent=entry.agent,
                session_id=entry.session_id,
                client_message_id=entry.client_message_id,
                duration_ms=entry.duration_ms,
                error=entry.error,
                data=entry.data,
                logs_root=self.logs_root,
            )
            appended += 1
        return LogAppendNexusEventsResult(appended=appended, path=str(path))

    @register_command
    async def search(
        self,
        body: LogSearchArgs,
        app_handle: "AppHandle",
    ) -> LogSearchResult:
        canonical = _canonical_source_id(body.source)
        filter_sources = [
            _canonical_source_id(s) for s in (body.filters.sources if body.filters else [])
        ]
        if canonical == NEXUS_SOURCE_ID or (
            canonical == "all" and filter_sources == [NEXUS_SOURCE_ID]
        ):
            return query_nexus_logs_db(
                pattern=body.pattern,
                flags=body.flags,
                session_id=body.session_id,
                scope=body.scope,
                since=body.since,
                limit=body.limit,
                filters=body.filters,
            )
        result = self._store.search(
            pattern=body.pattern,
            flags=body.flags,
            scope=body.scope,
            session_id=body.session_id,
            source=canonical,
            limit=body.limit,
            filters=_filters_to_store(body.filters),
        )
        return _filter_structured_lines(result, body.filters)

    @register_command
    async def semantic_search(
        self,
        body: LogSemanticSearchArgs,
        app_handle: "AppHandle",
    ) -> LogSemanticSearchResult:
        return self._store.semantic_search(
            query=body.query,
            scope=body.scope,
            session_id=body.session_id,
            source=_canonical_source_id(body.source),
            limit=body.limit,
            filters=_filters_to_store(body.filters),
        )

    @register_command
    async def facets(
        self,
        body: LogFacetArgs,
        app_handle: "AppHandle",
    ) -> LogFacetResult:
        canonical = _canonical_source_id(body.source)
        if canonical == NEXUS_SOURCE_ID:
            return facets_nexus_logs_db(
                session_id=body.session_id,
                scope=body.scope,
            )
        return self._store.facets(
            scope=body.scope,
            session_id=body.session_id,
            source=canonical,
        )

    @register_command
    async def window(
        self,
        body: LogWindowArgs,
        app_handle: "AppHandle",
    ) -> LogWindowResult:
        return self._store.window(
            source_id=_canonical_source_id(body.source_id),
            line_number=body.line_number,
            before=body.before,
            after=body.after,
            scope=body.scope,
            session_id=body.session_id,
        )

    def _read_session_pact_lines(self, session_id: str | None) -> list[LogLineRecord]:
        if not session_id:
            return []
        projection = lens_ui_projection_from_artifacts(
            str(session_id),
            sessions_root=self.sessions_root,
            row_source="pact",
        )
        if not isinstance(projection, dict):
            return []
        head = projection.get("head") if isinstance(projection.get("head"), dict) else {}
        pact_path = head.get("pact_path") if isinstance(head, dict) else None
        parsed_rows = session_pact_projection_lines(
            source_id=self.SESSION_PACT_SOURCE,
            source_path=str(pact_path) if pact_path else None,
            session_id=str(session_id),
            projection=projection,
        )
        return [_to_schema_line(line) for line in parsed_rows]

    def _repair_indexed_source(self, source: LogSourceInfo) -> list[LogLineRecord]:
        stale_reader = getattr(self._store, "lines_needing_parse_repair", None)
        if stale_reader is None:
            return []
        parser = self._registry.parser_for(source.id)
        repaired: list[LogLineRecord] = []
        for stale in stale_reader(source.id):
            parsed = parser(
                LogParseContext(
                    source_id=source.id,
                    source_path=stale.source_path or source.path,
                    line_number=stale.line_number,
                    byte_offset=stale.byte_offset,
                    seen_at=stale.seen_at,
                ),
                stale.raw,
            )
            repaired.append(_to_schema_line(parsed))
        return repaired


def _to_schema_line(line: ParsedLogLine) -> LogLineRecord:
    schema_fields = getattr(LogLineRecord, "model_fields", None) or getattr(
        LogLineRecord,
        "__fields__",
        {},
    )
    return LogLineRecord(
        **{key: value for key, value in line.__dict__.items() if key in schema_fields}
    )


def _canonical_source_id(source_id: str) -> str:
    return "egregore-lens" if source_id == "lens" else source_id


DISABLED_ENV_VALUES = {"0", "false", "off", "no"}


def _append_ndjson(path: Path, entries: list[object], stream: str) -> int:
    if not _stream_appends_enabled(stream):
        return 0
    path.parent.mkdir(parents=True, exist_ok=True)
    appended = 0
    with path.open("a", encoding="utf-8") as handle:
        for entry in entries[:500]:
            payload = (
                entry.model_dump(exclude_none=True)
                if hasattr(entry, "model_dump")
                else dict(entry)
            )
            handle.write(
                json.dumps(
                    payload,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    default=str,
                )
            )
            handle.write("\n")
            appended += 1
    return appended


def _stream_appends_enabled(stream: str) -> bool:
    global_value = os.environ.get("LENS_DEV_LOGS", "")
    if global_value.strip().lower() in DISABLED_ENV_VALUES:
        return False
    value = os.environ.get(f"LENS_{stream}_LOGS", "")
    return value.strip().lower() not in DISABLED_ENV_VALUES


def _filters_to_store(filters: LogColumnFilters | None) -> dict[str, object] | None:
    if filters is None:
        return None
    data = filters.model_dump() if hasattr(filters, "model_dump") else filters.dict()
    data["sources"] = [
        _canonical_source_id(str(source_id))
        for source_id in data.get("sources") or []
        if str(source_id)
    ]
    for opt_key in ("agents", "events", "trace_id", "outcomes"):
        if not data.get(opt_key):
            data.pop(opt_key, None)
    return data


def _glob_match(value: str, pattern: str) -> bool:
    import fnmatch

    return fnmatch.fnmatchcase(value, pattern)


def _filter_structured_lines(
    result: LogSearchResult,
    filters: LogColumnFilters | None,
) -> LogSearchResult:
    if not filters or not result.lines:
        return result
    agents = {a.strip() for a in (filters.agents or []) if a.strip()}
    events = [e.strip() for e in (filters.events or []) if e.strip()]
    trace_id = (filters.trace_id or "").strip()
    outcomes = {o.strip().lower() for o in (filters.outcomes or []) if o.strip()}
    if not agents and not events and not trace_id and not outcomes:
        return result

    kept: list[LogLineRecord] = []
    for line in result.lines:
        ev = line.event or line.logger or ""
        tr = line.trace_id or ""
        oc = (line.outcome or "").lower()
        ag = line.agent_id or ""
        if not (ev and tr and oc and ag) and line.raw.startswith("{"):
            try:
                parsed = json.loads(line.raw)
                if isinstance(parsed, dict):
                    ev = ev or str(parsed.get("event") or "")
                    tr = tr or str(parsed.get("trace_id") or "")
                    oc = oc or str(parsed.get("outcome") or "").lower()
                    ag = ag or str(parsed.get("agent") or "")
            except Exception:
                pass
        if agents and ag not in agents:
            continue
        if events and not any(_glob_match(ev, pat) for pat in events):
            continue
        if trace_id and tr != trace_id:
            continue
        if outcomes and oc not in outcomes:
            continue
        kept.append(
            line.model_copy(
                update={
                    "event": ev or line.event,
                    "trace_id": tr or line.trace_id,
                    "outcome": oc or line.outcome,
                    "agent_id": ag or line.agent_id,
                }
            )
            if hasattr(line, "model_copy")
            else line
        )
    return LogSearchResult(
        lines=kept,
        truncated=result.truncated,
        error=result.error,
        capabilities=result.capabilities,
        fallback_scope=result.fallback_scope,
    )
