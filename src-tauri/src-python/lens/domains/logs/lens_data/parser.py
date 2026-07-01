from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
import json
import re
from typing import Any

from lens.domains.logs.core.generic import clean_metadata_value, parse_generic_line
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine


def parse_data_line(ctx: LogParseContext, raw: str) -> ParsedLogLine:
    parsed = parse_generic_line(ctx, raw)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return parsed
    if not isinstance(data, dict):
        return parsed

    direction = _clean(data.get("dir")) or "log"
    channel = _clean(data.get("channel")) or "data"
    corr = _clean(data.get("corr"))
    seq = data.get("seq")
    message = f"{direction}/{channel}"
    if corr:
        message += f" corr={corr}"
    if seq is not None:
        message += f" seq={seq}"
    timestamp_sort = _timestamp_sort(data.get("t")) or parsed.timestamp_sort
    timestamp_text = _clean(data.get("at")) or timestamp_sort or parsed.timestamp_text

    return replace(
        parsed,
        content_hash=parsed.raw_hash,
        message=message,
        level=(_clean(data.get("level")) or "LOG").upper(),
        component=f"lens.data.{_component_part(channel)}",
        logger=f"lens.data.{_component_part(channel)}",
        session_id=_clean(data.get("session_id"))
        or _clean(data.get("sessionId"))
        or corr,
        agent_id=_clean(data.get("agent_id")) or _clean(data.get("agentId")),
        task_id=_clean(data.get("task_id")) or _clean(data.get("taskId")),
        branch_id=_clean(data.get("branch_id")) or _clean(data.get("branchId")),
        timestamp_text=timestamp_text,
        timestamp_sort=timestamp_sort,
        sent_at=timestamp_sort or timestamp_text,
    )


def _clean(value: object) -> str | None:
    return clean_metadata_value(value)


def _component_part(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", ".", value).strip(".") or "data"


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

