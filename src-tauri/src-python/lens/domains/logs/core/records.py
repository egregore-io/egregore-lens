from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class LogParseContext:
    source_id: str
    source_path: str | None
    line_number: int | None
    byte_offset: int | None
    seen_at: str


@dataclass(frozen=True)
class ParsedLogLine:
    id: str
    source_id: str
    source_path: str | None
    line_number: int | None
    byte_offset: int | None
    raw: str
    raw_hash: str
    content_hash: str
    message: str
    level: str
    component: str | None
    logger: str | None
    session_id: str | None
    agent_id: str | None
    task_id: str | None
    branch_id: str | None
    timestamp_text: str | None
    timestamp_sort: str | None
    sent_at: str | None
    seen_at: str
    event: str | None = None
    trace_id: str | None = None
    outcome: str | None = None
    duration_ms: int | None = None
