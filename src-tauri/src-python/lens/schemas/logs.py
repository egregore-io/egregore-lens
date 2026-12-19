from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class LogIndexCapabilitiesDto(BaseModel):
    driver_available: bool
    vector_available: bool
    semantic_available: bool
    reason: str | None = None


class LogSourceInfo(BaseModel):
    id: str
    label: str
    path: str | None = None
    kind: str
    available: bool
    live: bool = False
    error: str | None = None


class LogSourcesResult(BaseModel):
    sources: list[LogSourceInfo]
    capabilities: LogIndexCapabilitiesDto


class LogLineRecord(BaseModel):
    id: str
    source_id: str
    source_path: str | None = None
    line_number: int | None = None
    byte_offset: int | None = None
    raw: str
    raw_hash: str
    content_hash: str | None = None
    message: str
    level: str | None = None
    component: str | None = None
    logger: str | None = None
    session_id: str | None = None
    agent_id: str | None = None
    task_id: str | None = None
    branch_id: str | None = None
    timestamp_text: str | None = None
    timestamp_sort: str | None = None
    sent_at: str | None = None
    seen_at: str
    event: str | None = None
    trace_id: str | None = None
    outcome: str | None = None
    duration_ms: int | None = None


class LogChunkRecord(BaseModel):
    id: str
    session_id: str | None = None
    source_id: str
    start_line_id: str
    end_line_id: str
    text: str
    redaction_version: int = 1
    embedding_model: str | None = None
    embedded_at: str | None = None


class LogIngestArgs(BaseModel):
    source: str = "all"
    max_bytes: int = Field(default=1_000_000, ge=4096, le=20_000_000)
    session_id: str | None = None
    include_session_pact: bool = True


class LogIngestResult(BaseModel):
    indexed_lines: int
    indexed_chunks: int
    errors: list[str] = []
    capabilities: LogIndexCapabilitiesDto


class LogInteractionEntryDto(BaseModel):
    t: int | float
    at: str | None = None
    category: str
    message: str
    details: dict[str, Any] | None = None
    session_id: str | None = None
    agent_id: str | None = None
    task_id: str | None = None
    branch_id: str | None = None


class LogAppendInteractionsArgs(BaseModel):
    entries: list[LogInteractionEntryDto] = Field(default_factory=list, max_length=500)


class LogAppendInteractionsResult(BaseModel):
    appended: int
    path: str


class LogDataEntryDto(BaseModel):
    t: int | float
    at: str | None = None
    mono: int | float | None = None
    dir: str
    channel: str
    corr: str | None = None
    seq: int | None = None
    payload: Any | None = None
    session_id: str | None = None
    agent_id: str | None = None
    task_id: str | None = None
    branch_id: str | None = None


class LogAppendDataArgs(BaseModel):
    entries: list[LogDataEntryDto] = Field(default_factory=list, max_length=500)


class LogAppendDataResult(BaseModel):
    appended: int
    path: str


class LogRendererEventDto(BaseModel):
    t: int | float
    at: str | None = None
    level: str = "LOG"
    component: str = "lens.renderer"
    message: str
    details: dict[str, Any] | None = None
    session_id: str | None = None
    agent_id: str | None = None
    task_id: str | None = None
    branch_id: str | None = None


class LogAppendRendererEventsArgs(BaseModel):
    entries: list[LogRendererEventDto] = Field(default_factory=list, max_length=500)


class LogAppendRendererEventsResult(BaseModel):
    appended: int
    path: str


class LogNexusEventDto(BaseModel):
    event: str
    summary: str
    level: str = "info"
    component: str = "lens"
    outcome: str | None = None
    trace_id: str | None = None
    agent: str | None = None
    session_id: str | None = None
    client_message_id: str | None = None
    duration_ms: int | None = None
    error: dict[str, Any] | None = None
    data: dict[str, Any] | None = None


class LogAppendNexusEventsArgs(BaseModel):
    entries: list[LogNexusEventDto] = Field(default_factory=list, max_length=200)


class LogAppendNexusEventsResult(BaseModel):
    appended: int
    path: str


class LogPerfMarkDto(BaseModel):
    schemaVersion: int = 1
    ts_ms: int
    kind: Literal[
        "cold_open",
        "chat_switch",
        "refresh",
        "pane_first_paint",
        "interaction_paint",
        "history_load",
        "lifecycle_ready",
        "ui_stall",
    ]
    duration_ms: float = Field(ge=0.0)
    target_ms: float = Field(gt=0.0)
    within_target: bool
    source: str = Field(default="lens", max_length=80)
    renderer: str = Field(default="", max_length=32)
    trace_id: str | None = None
    agent: str | None = None
    session_id: str | None = None
    details: dict[str, Any] | None = None


class LogAppendPerfMarksArgs(BaseModel):
    entries: list[LogPerfMarkDto] = Field(default_factory=list, max_length=200)


class LogAppendPerfMarksResult(BaseModel):
    appended: int
    path: str


class LogColumnFilters(BaseModel):
    sources: list[str] = []
    levels: list[str] = []
    components: list[str] = []
    agents: list[str] = []
    events: list[str] = []
    trace_id: str | None = None
    outcomes: list[str] = []
    time_from: str | None = None
    time_to: str | None = None


class LogFacetArgs(BaseModel):
    session_id: str | None = None
    source: str = "all"
    scope: str = "current_session"


class LogFacetResult(BaseModel):
    sources: list[str] = []
    levels: list[str] = []
    components: list[str] = []
    agents: list[str] = []
    events: list[str] = []
    outcomes: list[str] = []
    min_time: str | None = None
    max_time: str | None = None


class LogSearchArgs(BaseModel):
    pattern: str = ""
    flags: str = ""
    scope: str = "current_session"
    session_id: str | None = None
    source: str = "all"
    since: str | None = None
    limit: int = Field(default=200, ge=1, le=1000)
    filters: LogColumnFilters | None = None


class LogSearchResult(BaseModel):
    lines: list[LogLineRecord] = []
    truncated: bool = False
    error: str | None = None
    capabilities: LogIndexCapabilitiesDto | None = None
    fallback_scope: str | None = None


class LogSemanticSearchArgs(BaseModel):
    query: str
    scope: str = "current_session"
    session_id: str | None = None
    source: str = "all"
    limit: int = Field(default=25, ge=1, le=100)
    filters: LogColumnFilters | None = None


class LogSemanticSearchHit(BaseModel):
    chunk: LogChunkRecord
    lines: list[LogLineRecord]
    distance: float


class LogSemanticSearchResult(BaseModel):
    hits: list[LogSemanticSearchHit] = []
    unavailable_reason: str | None = None
    capabilities: LogIndexCapabilitiesDto
    fallback_scope: str | None = None


class LogWindowArgs(BaseModel):
    source_id: str
    line_number: int
    before: int = Field(default=40, ge=0, le=500)
    after: int = Field(default=40, ge=0, le=500)
    scope: str = "current_session"
    session_id: str | None = None


class LogWindowResult(BaseModel):
    lines: list[LogLineRecord] = []
    error: str | None = None
    fallback_scope: str | None = None
