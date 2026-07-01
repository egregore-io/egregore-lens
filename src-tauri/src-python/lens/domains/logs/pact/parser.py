from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from typing import Any

from lens.domains.logs.core.ingest import normalized_content_key
from lens.domains.logs.core.records import ParsedLogLine


def session_pact_projection_lines(
    *,
    source_id: str,
    source_path: str | None,
    session_id: str,
    projection: dict[str, Any],
) -> list[ParsedLogLine]:
    candidates: list[tuple[float | None, int, str, dict[str, Any]]] = []
    fallback_order = 0
    for message in projection.get("chat_rows") or []:
        if isinstance(message, dict):
            candidates.append(
                (_timestamp_ms_for_chat(message), fallback_order, "chat", message)
            )
            fallback_order += 1
    for tool in projection.get("tool_rows") or []:
        if isinstance(tool, dict):
            candidates.append((_timestamp_ms_for_tool(tool), fallback_order, "tool", tool))
            fallback_order += 1

    rows: list[ParsedLogLine] = []
    line_number = 1
    for _, _, kind, payload in sorted(candidates, key=_candidate_sort_key):
        if kind == "chat":
            line = _session_chat_log_line(
                source_id=source_id,
                source_path=source_path,
                line_number=line_number,
                session_id=session_id,
                message=payload,
            )
        else:
            line = _session_tool_log_line(
                source_id=source_id,
                source_path=source_path,
                line_number=line_number,
                session_id=session_id,
                tool=payload,
            )
        if line is None:
            continue
        rows.append(line)
        line_number += 1
    return rows


def _candidate_sort_key(
    candidate: tuple[float | None, int, str, dict[str, Any]],
) -> tuple[int, float, int]:
    timestamp_ms, fallback_order, _, _ = candidate
    if timestamp_ms is None:
        return (1, 0, fallback_order)
    return (0, timestamp_ms, fallback_order)


def _session_chat_log_line(
    *,
    source_id: str,
    source_path: str | None,
    line_number: int,
    session_id: str,
    message: dict[str, Any],
) -> ParsedLogLine | None:
    role = str(message.get("role") or "message")
    content = str(message.get("content") or message.get("text") or "").strip()
    if not content:
        return None
    raw = f"chat role={role} message={content}"
    return _session_log_line(
        source_id=source_id,
        source_path=source_path,
        line_number=line_number,
        raw=raw,
        message=raw,
        level="INFO",
        component="session.chat",
        session_id=session_id,
        task_id=_metadata_value(message, "task_id", "taskId"),
        timestamp_ms=message.get("timestamp") or message.get("created_at_ms"),
    )


def _session_tool_log_line(
    *,
    source_id: str,
    source_path: str | None,
    line_number: int,
    session_id: str,
    tool: dict[str, Any],
) -> ParsedLogLine | None:
    name = str(tool.get("name") or tool.get("tool_name") or "tool")
    status = str(tool.get("status") or "").lower()
    params = tool.get("params") if isinstance(tool.get("params"), dict) else {}
    path = _metadata_value(params, "path", "file", "file_path", "target", "target_path")
    detail = str(tool.get("error") or tool.get("result") or "").strip()
    parts = [f"tool={name}", f"status={status or 'unknown'}"]
    if path:
        parts.append(f"path={path}")
    if detail:
        parts.append(f"detail={detail}")
    raw = "tool " + " ".join(parts)
    return _session_log_line(
        source_id=source_id,
        source_path=source_path,
        line_number=line_number,
        raw=raw,
        message=raw,
        level="ERROR" if status == "error" else "INFO",
        component="session.tool",
        session_id=session_id,
        task_id=_metadata_value(tool, "task_id", "taskId"),
        timestamp_ms=(
            tool.get("timestamp")
            or tool.get("startedAtMs")
            or tool.get("endedAtMs")
        ),
    )


def _timestamp_ms_for_chat(message: dict[str, Any]) -> float | None:
    return _timestamp_ms(message.get("timestamp") or message.get("created_at_ms"))


def _timestamp_ms_for_tool(tool: dict[str, Any]) -> float | None:
    return _timestamp_ms(
        tool.get("timestamp")
        or tool.get("startedAtMs")
        or tool.get("endedAtMs")
    )


def _timestamp_ms(value: object) -> float | None:
    if not isinstance(value, (int, float)) or value <= 0:
        return None
    return float(value)


def _session_log_line(
    *,
    source_id: str,
    source_path: str | None,
    line_number: int,
    raw: str,
    message: str,
    level: str,
    component: str,
    session_id: str,
    task_id: str | None,
    timestamp_ms: object,
) -> ParsedLogLine:
    raw_hash = hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()
    sent_at = _iso_from_ms(timestamp_ms)
    seen_at = sent_at or _now_iso()
    return ParsedLogLine(
        id=f"{source_id}:{session_id}:{line_number}:{raw_hash[:16]}",
        source_id=source_id,
        source_path=source_path,
        line_number=line_number,
        byte_offset=None,
        raw=raw,
        raw_hash=raw_hash,
        content_hash=_content_hash(message),
        message=message,
        level=level,
        component=component,
        logger=component,
        session_id=session_id,
        agent_id=None,
        task_id=task_id,
        branch_id=None,
        timestamp_text=sent_at,
        timestamp_sort=sent_at,
        sent_at=sent_at,
        seen_at=seen_at,
    )


def _metadata_value(data: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _iso_from_ms(value: object) -> str | None:
    if not isinstance(value, (int, float)) or value <= 0:
        return None
    return (
        datetime.fromtimestamp(float(value) / 1000, timezone.utc)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _content_hash(message: str) -> str:
    normalized = normalized_content_key(message)
    return hashlib.sha256(normalized.encode("utf-8", "replace")).hexdigest()
