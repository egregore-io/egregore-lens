from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
import json
from typing import Any

from lens.domains.logs.core.generic import clean_metadata_value, parse_generic_line
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine


def parse_interaction_line(ctx: LogParseContext, raw: str) -> ParsedLogLine:
    parsed = parse_generic_line(ctx, raw)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return parsed
    if not isinstance(data, dict):
        return parsed

    details = data.get("details") if isinstance(data.get("details"), dict) else {}
    category = _clean(data.get("category")) or "interaction"
    message = _clean(data.get("message")) or raw
    timestamp_sort = _timestamp_sort(data.get("t")) or parsed.timestamp_sort
    timestamp_text = _clean(data.get("at")) or timestamp_sort or parsed.timestamp_text
    level = (_clean(data.get("level")) or "INFO").upper()
    if level == "WARNING":
        level = "WARN"

    return replace(
        parsed,
        content_hash=parsed.raw_hash,
        message=f"{category} · {message}" if category and message else message,
        level=level,
        component=f"lens.interaction.{category}",
        logger=f"lens.interaction.{category}",
        session_id=_clean(data.get("session_id"))
        or _clean(data.get("sessionId"))
        or _clean(details.get("session_id"))
        or _clean(details.get("sessionId")),
        agent_id=_clean(data.get("agent_id"))
        or _clean(data.get("agentId"))
        or _clean(details.get("agent_id"))
        or _clean(details.get("agentId")),
        task_id=_clean(data.get("task_id"))
        or _clean(data.get("taskId"))
        or _clean(details.get("task_id"))
        or _clean(details.get("taskId")),
        branch_id=_clean(data.get("branch_id"))
        or _clean(data.get("branchId"))
        or _clean(details.get("branch_id"))
        or _clean(details.get("branchId")),
        timestamp_text=timestamp_text,
        timestamp_sort=timestamp_sort,
        sent_at=timestamp_sort or timestamp_text,
    )


def _clean(value: object) -> str | None:
    return clean_metadata_value(value)


def _timestamp_sort(value: Any) -> str | None:
    try:
        millis = float(value)
    except (TypeError, ValueError):
        return None
    return (
        datetime.fromtimestamp(millis / 1000, timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )

