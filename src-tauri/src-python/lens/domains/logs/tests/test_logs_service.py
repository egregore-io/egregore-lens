import asyncio
from pathlib import Path

from lens.domains.logs.service import LogsService
from lens.domains.logs import service as logs_service_module
from lens.domains.logs.core.ingest import chunk_lines
from lens.domains.logs.core.records import LogParseContext
from lens.domains.logs.egregore.parser import parse_egregore_line
from lens.schemas import (
    LogAppendDataArgs,
    LogAppendInteractionsArgs,
    LogAppendRendererEventsArgs,
    LogColumnFilters,
    LogDataEntryDto,
    LogFacetArgs,
    LogIngestArgs,
    LogInteractionEntryDto,
    LogLineRecord,
    LogRendererEventDto,
    LogSearchArgs,
    LogSemanticSearchArgs,
)
from lens.stores.log_index import LogIndexStore
from lens.stores.log_index import LogIndexCapabilities


class FakeHandle:
    def emit(self, event, payload):
        return None


class FakeStore:
    def __init__(self, *, semantic_available=False):
        self.lines = []
        self.delete_calls = []
        self.embed_calls = 0
        self.semantic_available = semantic_available
        self.search_kwargs = None
        self.semantic_search_kwargs = None
        self.facets_kwargs = None

    def capabilities(self):
        return LogIndexCapabilities(
            driver_available=False,
            vector_available=self.semantic_available,
            semantic_available=self.semantic_available,
            reason=None
            if self.semantic_available
            else "vector SQL unavailable: no such function: vector32",
        )

    def capabilities_dto(self):
        caps = self.capabilities()
        from lens.schemas import LogIndexCapabilitiesDto

        return LogIndexCapabilitiesDto(**caps.__dict__)

    def ingest_lines(self, source_id, lines, chunks):
        self.lines.extend(lines)
        from lens.schemas import LogIngestResult

        return LogIngestResult(
            indexed_lines=len(lines),
            indexed_chunks=len(chunks),
            capabilities=self.capabilities_dto(),
        )

    def delete_lines(self, *, source_id, session_id):
        self.delete_calls.append((source_id, session_id))
        self.lines = [
            line
            for line in self.lines
            if line.source_id != source_id or line.session_id != session_id
        ]

    def lines_needing_parse_repair(self, source_id, *, limit=10000):
        return [
            line
            for line in self.lines
            if line.source_id == source_id
            and (
                not line.level
                or not line.component
                or not line.timestamp_text
                or not line.timestamp_sort
                or line.message == line.raw
            )
        ][:limit]

    def embed_pending_chunks(self, **kwargs):
        self.embed_calls += 1
        self.embed_kwargs = kwargs
        return 0

    def search(self, **kwargs):
        from lens.schemas import LogSearchResult

        self.search_kwargs = kwargs
        session_id = kwargs.get("session_id")
        pattern = kwargs.get("pattern")
        source = kwargs.get("source")
        lines = [
            line
            for line in self.lines
            if line.session_id == session_id
            and pattern in line.raw
            and (source in (None, "all") or line.source_id == source)
        ]
        return LogSearchResult(lines=lines, capabilities=self.capabilities_dto())

    def semantic_search(self, **kwargs):
        from lens.schemas import LogSemanticSearchResult

        self.semantic_search_kwargs = kwargs
        return LogSemanticSearchResult(
            hits=[],
            unavailable_reason="embedding provider is not configured",
            capabilities=self.capabilities_dto(),
        )

    def facets(self, **kwargs):
        from lens.schemas import LogFacetResult

        self.facets_kwargs = kwargs
        return LogFacetResult(
            sources=["egregore-lens"],
            levels=["INFO"],
            components=["lens.runtime"],
            min_time="2026-06-30T10:00:00.000",
            max_time="2026-06-30T10:00:00.000",
        )


def run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_sources_reports_egregore_file_first_and_capabilities(tmp_path: Path):
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=FakeStore(),
    )

    result = run(service.sources(FakeHandle()))

    assert result.sources[0].id == "egregore"
    assert result.sources[0].path.endswith("egregore-debug.log")
    assert result.sources[1].id == "egregore-lens"
    assert result.capabilities.driver_available is False


def test_sources_do_not_register_provider_specific_log(tmp_path: Path):
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=FakeStore(),
    )

    result = run(service.sources(FakeHandle()))

    assert "opencode" not in {source.id for source in result.sources}


def test_sources_are_registry_driven_without_provider_specific_entries(tmp_path: Path):
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        sessions_root=tmp_path / "sessions",
        store=FakeStore(),
    )

    result = run(service.sources(FakeHandle()))
    ids = [source.id for source in result.sources]

    assert ids[:6] == [
        "egregore",
        "egregore-lens",
        "lens-interactions",
        "lens-data",
        "lens-renderer",
        "session_pact",
    ]
    assert "opencode" not in ids


def test_ingest_then_search_reads_egregore_debug_log(tmp_path: Path):
    egregore_log = tmp_path / "egregore" / "state" / "logs" / "egregore-debug.log"
    egregore_log.parent.mkdir(parents=True)
    egregore_log.write_text(
        "18:28:55.255 INFO  egregore.core.agent.base: "
        "Agent 60e8d0bf initialized: ProviderInfo(name=egregore-provider:deepseek-v4-pro)\n",
        encoding="utf-8",
    )
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=FakeStore(),
    )

    ingest = run(service.ingest(LogIngestArgs(source="egregore"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="deepseek-v4-pro", source="egregore"),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].source_id == "egregore"
    assert result.lines[0].logger == "egregore.core.agent.base"


def test_ingest_repairs_stale_egregore_rows_when_file_is_empty(tmp_path: Path):
    raw = (
        "19:10:07.085 INFO  egregore.core.agent.base.controller: "
        "Ended execution for agent 6b0e55fb"
    )
    parsed = parse_egregore_line(
        LogParseContext(
            source_id="egregore",
            source_path=str(tmp_path / "egregore" / "state" / "logs" / "egregore-debug.log"),
            line_number=1,
            byte_offset=0,
            seen_at="2026-06-30T19:10:08Z",
        ),
        raw,
    )
    stale = LogLineRecord(**parsed.__dict__).model_copy(
        update={
            "message": raw,
            "level": None,
            "component": None,
            "logger": None,
            "timestamp_text": None,
            "timestamp_sort": None,
            "sent_at": None,
        }
    )
    store = LogIndexStore(tmp_path / "cache" / "logs.sqlite3")
    store.ingest_lines("egregore", [stale], chunk_lines([stale]))
    egregore_log = tmp_path / "egregore" / "state" / "logs" / "egregore-debug.log"
    egregore_log.parent.mkdir(parents=True)
    egregore_log.write_text("", encoding="utf-8")
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=store,
    )

    ingest = run(service.ingest(LogIngestArgs(source="egregore"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="Ended execution", source="egregore", scope="workspace"),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 0
    assert len(result.lines) == 1
    assert result.lines[0].timestamp_text == "19:10:07.085"
    assert result.lines[0].level == "INFO"
    assert result.lines[0].component == "egregore.core.agent.base.controller"
    assert result.lines[0].message == "Ended execution for agent 6b0e55fb"


def test_ingest_then_search_reads_lens_log(tmp_path: Path):
    logs_root = tmp_path / "logs"
    logs_root.mkdir()
    (logs_root / "lens.log").write_text(
        "2026-06-30 10:00:00,000 INFO lens.runtime: session_id=s1 provider bridge ready\n",
        encoding="utf-8",
    )
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=FakeStore(),
    )

    ingest = run(service.ingest(LogIngestArgs(source="egregore-lens"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="provider", session_id="s1"),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].session_id == "s1"


def test_lens_source_alias_ingests_and_searches_egregore_lens_log(tmp_path: Path):
    logs_root = tmp_path / "logs"
    logs_root.mkdir()
    (logs_root / "lens.log").write_text(
        "2026-06-30 10:00:00,000 INFO lens.runtime: session_id=s1 provider bridge ready\n",
        encoding="utf-8",
    )
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=FakeStore(),
    )

    ingest = run(service.ingest(LogIngestArgs(source="lens"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="provider", source="lens", session_id="s1"),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].source_id == "egregore-lens"


def test_append_interactions_writes_and_ingests_lens_interaction_source(tmp_path: Path):
    logs_root = tmp_path / "logs"
    store = FakeStore()
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=store,
    )

    append = run(
        service.append_interactions(
            LogAppendInteractionsArgs(
                entries=[
                    LogInteractionEntryDto(
                        t=1782813723456,
                        at="10:02:03.456",
                        category="click",
                        message="pointerdown",
                        session_id="s1",
                        details={"surfaceId": "logs"},
                    )
                ]
            ),
            FakeHandle(),
        )
    )
    ingest = run(service.ingest(LogIngestArgs(source="lens-interactions"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(
                pattern="pointerdown",
                source="lens-interactions",
                session_id="s1",
            ),
            FakeHandle(),
        )
    )

    assert append.appended == 1
    assert (logs_root / "lens-interactions.ndjson").is_file()
    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].source_id == "lens-interactions"
    assert result.lines[0].component == "lens.interaction.click"


def test_append_interactions_respects_backend_env_off(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("LENS_INTERACTION_LOGS", "off")
    logs_root = tmp_path / "logs"
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=FakeStore(),
    )

    append = run(
        service.append_interactions(
            LogAppendInteractionsArgs(
                entries=[
                    LogInteractionEntryDto(
                        t=1782813723456,
                        category="click",
                        message="pointerdown",
                        session_id="s1",
                    )
                ]
            ),
            FakeHandle(),
        )
    )

    assert append.appended == 0
    assert not (logs_root / "lens-interactions.ndjson").exists()


def test_append_data_writes_and_ingests_lens_data_source(tmp_path: Path):
    logs_root = tmp_path / "logs"
    store = FakeStore()
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=store,
    )

    append = run(
        service.append_data(
            LogAppendDataArgs(
                entries=[
                    LogDataEntryDto(
                        t=1782813723456,
                        at="10:02:03.456",
                        mono=123.4,
                        dir="recv",
                        channel="agui:RUN_STARTED",
                        corr="s1",
                        seq=12,
                        payload={"type": "RUN_STARTED"},
                    )
                ]
            ),
            FakeHandle(),
        )
    )
    ingest = run(service.ingest(LogIngestArgs(source="lens-data"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="RUN_STARTED", source="lens-data", session_id="s1"),
            FakeHandle(),
        )
    )

    assert append.appended == 1
    assert (logs_root / "lens-data.ndjson").is_file()
    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].component == "lens.data.agui.RUN_STARTED"


def test_append_renderer_events_writes_and_ingests_lens_renderer_source(
    tmp_path: Path,
):
    logs_root = tmp_path / "logs"
    store = FakeStore()
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=store,
    )

    append = run(
        service.append_renderer_events(
            LogAppendRendererEventsArgs(
                entries=[
                    LogRendererEventDto(
                        t=1782813723456,
                        at="10:02:03.456",
                        level="WARN",
                        component="lens.layout",
                        message="slot lock forced closed",
                        session_id="s1",
                        details={"region": "bottom"},
                    )
                ]
            ),
            FakeHandle(),
        )
    )
    ingest = run(service.ingest(LogIngestArgs(source="lens-renderer"), FakeHandle()))
    result = run(
        service.search(
            LogSearchArgs(pattern="slot lock", source="lens-renderer", session_id="s1"),
            FakeHandle(),
        )
    )

    assert append.appended == 1
    assert (logs_root / "lens-renderer.ndjson").is_file()
    assert ingest.indexed_lines == 1
    assert len(result.lines) == 1
    assert result.lines[0].level == "WARN"


def test_search_passes_canonicalized_filters_to_store(tmp_path: Path):
    store = FakeStore()
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        store=store,
    )

    run(
        service.search(
            LogSearchArgs(
                pattern="provider",
                source="lens",
                session_id="s1",
                filters=LogColumnFilters(
                    sources=["lens", "egregore"],
                    levels=["INFO"],
                    components=["lens.runtime"],
                    time_from="2026-06-30T10:00:00.000",
                    time_to="2026-06-30T10:00:01.000",
                ),
            ),
            FakeHandle(),
        )
    )

    assert store.search_kwargs == {
        "pattern": "provider",
        "flags": "",
        "scope": "current_session",
        "session_id": "s1",
        "source": "egregore-lens",
        "limit": 200,
        "filters": {
            "sources": ["egregore-lens", "egregore"],
            "levels": ["INFO"],
            "components": ["lens.runtime"],
            "time_from": "2026-06-30T10:00:00.000",
            "time_to": "2026-06-30T10:00:01.000",
        },
    }


def test_semantic_search_passes_canonicalized_filters_to_store(tmp_path: Path):
    store = FakeStore()
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        store=store,
    )

    run(
        service.semantic_search(
            LogSemanticSearchArgs(
                query="provider bridge",
                source="lens",
                session_id="s1",
                filters=LogColumnFilters(
                    sources=["lens"],
                    levels=["ERROR"],
                    components=["lens.runtime"],
                    time_from="2026-06-30T10:00:00.000",
                    time_to="2026-06-30T10:00:01.000",
                ),
            ),
            FakeHandle(),
        )
    )

    assert store.semantic_search_kwargs == {
        "query": "provider bridge",
        "scope": "current_session",
        "session_id": "s1",
        "source": "egregore-lens",
        "limit": 25,
        "filters": {
            "sources": ["egregore-lens"],
            "levels": ["ERROR"],
            "components": ["lens.runtime"],
            "time_from": "2026-06-30T10:00:00.000",
            "time_to": "2026-06-30T10:00:01.000",
        },
    }


def test_facets_passes_canonicalized_source_to_store(tmp_path: Path):
    store = FakeStore()
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        store=store,
    )

    result = run(
        service.facets(
            LogFacetArgs(source="lens", session_id="s1"),
            FakeHandle(),
        )
    )

    assert store.facets_kwargs == {
        "scope": "current_session",
        "session_id": "s1",
        "source": "egregore-lens",
    }
    assert result.sources == ["egregore-lens"]


def test_ingest_indexes_current_session_pact_tool_errors(tmp_path: Path, monkeypatch):
    def fake_projection(session_id, *, sessions_root, row_source="pact"):
        return {
            "schema": "lens.ui_projection.v1",
            "session_id": session_id,
            "head": {"pact_path": str(sessions_root / session_id / "session.pact")},
            "chat_rows": [
                {
                    "id": "m1",
                    "role": "assistant",
                    "content": "Let me check the scheduler.",
                    "timestamp": 1782800000000,
                }
            ],
            "tool_rows": [
                {
                    "id": "tool-1",
                    "kind": "tool_call",
                    "name": "file_manager_read",
                    "params": {
                        "path": "/home/developer/Projects/egregore-v2/egregore/core/messaging/scheduler.py"
                    },
                    "status": "error",
                    "error": "Error invoking remote method",
                    "timestamp": 1782800001000,
                    "taskId": "task-1",
                }
            ],
        }

    monkeypatch.setattr(
        logs_service_module,
        "lens_ui_projection_from_artifacts",
        fake_projection,
        raising=False,
    )
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        sessions_root=tmp_path / "sessions",
        store=FakeStore(),
    )

    ingest = run(
        service.ingest(
            LogIngestArgs(source="session_pact", session_id="s1"),
            FakeHandle(),
        )
    )
    result = run(
        service.search(
            LogSearchArgs(
                pattern="scheduler.py",
                session_id="s1",
                source="session_pact",
            ),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 2
    assert len(result.lines) == 1
    assert result.lines[0].source_id == "session_pact"
    assert result.lines[0].session_id == "s1"
    assert result.lines[0].level == "ERROR"
    assert result.lines[0].task_id == "task-1"
    assert "file_manager_read" in result.lines[0].message
    assert service._store.delete_calls == [("session_pact", "s1")]


def test_session_pact_lines_preserve_timestamp_order_for_interleaved_rows(
    tmp_path: Path,
    monkeypatch,
):
    def fake_projection(session_id, *, sessions_root, row_source="pact"):
        return {
            "schema": "lens.ui_projection.v1",
            "session_id": session_id,
            "head": {"pact_path": str(sessions_root / session_id / "session.pact")},
            "chat_rows": [
                {
                    "id": "m1",
                    "role": "user",
                    "content": "before tool",
                    "timestamp": 1000,
                },
                {
                    "id": "m2",
                    "role": "assistant",
                    "content": "after tool",
                    "timestamp": 2000,
                },
            ],
            "tool_rows": [
                {
                    "id": "tool-1",
                    "name": "timeline_tool",
                    "status": "error",
                    "error": "between chats",
                    "timestamp": 1500,
                }
            ],
        }

    monkeypatch.setattr(
        logs_service_module,
        "lens_ui_projection_from_artifacts",
        fake_projection,
        raising=False,
    )
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        sessions_root=tmp_path / "sessions",
        store=FakeStore(),
    )

    ingest = run(
        service.ingest(
            LogIngestArgs(source="session_pact", session_id="s1"),
            FakeHandle(),
        )
    )
    result = run(
        service.search(
            LogSearchArgs(
                pattern="timeline_tool",
                session_id="s1",
                source="session_pact",
            ),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 3
    assert [line.logger for line in service._store.lines] == [
        "session.chat",
        "session.tool",
        "session.chat",
    ]
    assert [line.line_number for line in service._store.lines] == [1, 2, 3]
    assert len(result.lines) == 1
    assert result.lines[0].line_number == 2


def test_ingest_all_can_skip_session_pact_projection(tmp_path: Path, monkeypatch):
    projection_calls = []

    def fake_projection(session_id, *, sessions_root, row_source="pact"):
        projection_calls.append(session_id)
        return {
            "schema": "lens.ui_projection.v1",
            "session_id": session_id,
            "chat_rows": [{"id": "m1", "role": "user", "content": "slow"}],
            "tool_rows": [],
        }

    monkeypatch.setattr(
        logs_service_module,
        "lens_ui_projection_from_artifacts",
        fake_projection,
        raising=False,
    )
    logs_root = tmp_path / "logs"
    logs_root.mkdir()
    (logs_root / "lens.log").write_text(
        "2026-06-30 10:00:00,000 INFO lens.runtime: session_id=s1 provider bridge ready\n",
        encoding="utf-8",
    )
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        sessions_root=tmp_path / "sessions",
        store=FakeStore(),
    )

    ingest = run(
        service.ingest(
            LogIngestArgs(
                source="all",
                session_id="s1",
                include_session_pact=False,
            ),
            FakeHandle(),
        )
    )

    assert ingest.indexed_lines == 1
    assert projection_calls == []
    assert service._store.delete_calls == []


def test_ingest_embeds_pending_chunks_after_indexing(tmp_path: Path):
    logs_root = tmp_path / "logs"
    logs_root.mkdir()
    (logs_root / "lens.log").write_text(
        "2026-06-30 10:00:00,000 INFO lens.runtime: session_id=s1 provider bridge ready\n",
        encoding="utf-8",
    )
    store = FakeStore(semantic_available=True)
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        store=store,
    )

    async def _run_ingest_and_wait() -> None:
        try:
            await service.ingest(LogIngestArgs(source="egregore-lens"), FakeHandle())
            await service.wait_for_background_embedding(timeout=2.0)
        finally:
            await service.close()

    run(_run_ingest_and_wait())

    assert store.embed_calls == 1
    assert store.embed_kwargs == {"limit": 8}


def test_semantic_search_returns_unavailable_without_embedding_provider(
    tmp_path: Path,
):
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        store=FakeStore(),
    )

    result = run(
        service.semantic_search(
            LogSemanticSearchArgs(query="provider bridge", session_id="s1"),
            FakeHandle(),
        )
    )

    assert result.hits == []
    assert result.unavailable_reason == "embedding provider is not configured"
