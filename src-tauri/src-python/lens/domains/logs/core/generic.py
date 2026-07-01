from __future__ import annotations

import hashlib
import json
import re
import shlex
from typing import Any

from lens.domains.logs.core.ingest import normalized_content_key
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine

COMMON_LINE_RE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[,.]\d{3,6})?(?:Z)?)\s+"
    r"(?P<level>[A-Za-z]+)\s+(?P<component>[^:]+):\s*(?P<message>.*)$"
)
SESSION_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:session_id|sessionId|current_session_id|session\.id)[=:]\s*[\"']?(?P<value>[A-Za-z0-9_.:-]+)"
)
TASK_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:task_id|taskId|active_task_id)[=:]\s*[\"']?(?P<value>[A-Za-z0-9_.:-]+)"
)
AGENT_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:agent_id|agentId|agent\.id)[=:]\s*[\"']?(?P<value>[A-Za-z0-9_.:-]+)"
)
BRANCH_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])(?:branch_id|branchId|branch\.id)[=:]\s*[\"']?(?P<value>[A-Za-z0-9_.:-]+)"
)
INVALID_METADATA_VALUES = frozenset(
    {
        "-",
        "Annotated",
        "Any",
        "FieldInfo",
        "Literal",
        "None",
        "Optional",
        "Union",
        "str",
        "string",
        "null",
        "typing.Annotated",
        "typing.Literal",
        "typing.Optional",
        "typing.Union",
    }
)


def parse_generic_line(ctx: LogParseContext, raw: str) -> ParsedLogLine:
    raw_hash = _hash(raw)
    parsed = _parse_json(raw) or _parse_logfmt(raw) or _parse_common_text(raw) or {}
    message = str(parsed.get("message") or raw)
    level = _normalize_level(parsed.get("level"))
    component = _clean_component(
        parsed.get("component") or parsed.get("logger") or parsed.get("module")
    )
    timestamp = _string_or_none(parsed.get("timestamp"))
    session_id = _string_or_none(parsed.get("session_id")) or _match_value(SESSION_RE, raw)
    agent_id = _string_or_none(parsed.get("agent_id")) or _match_value(AGENT_RE, raw)
    task_id = _string_or_none(parsed.get("task_id")) or _match_value(TASK_RE, raw)
    branch_id = _string_or_none(parsed.get("branch_id")) or _match_value(BRANCH_RE, raw)

    return ParsedLogLine(
        id=_line_id(ctx.source_id, ctx.line_number, raw_hash),
        source_id=ctx.source_id,
        source_path=ctx.source_path,
        line_number=ctx.line_number,
        byte_offset=ctx.byte_offset,
        raw=raw,
        raw_hash=raw_hash,
        content_hash=_hash(normalized_content_key(message)),
        message=message,
        level=level,
        component=component,
        logger=component,
        session_id=session_id,
        agent_id=agent_id,
        task_id=task_id,
        branch_id=branch_id,
        timestamp_text=timestamp,
        timestamp_sort=timestamp,
        sent_at=timestamp,
        seen_at=ctx.seen_at,
    )


def _parse_json(raw: str) -> dict[str, Any] | None:
    if not raw.lstrip().startswith("{"):
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None

    timestamp = data.get("timestamp") or data.get("time") or data.get("ts")
    message = data.get("message") or data.get("msg") or data.get("event")
    return {
        "timestamp": timestamp,
        "level": data.get("level") or data.get("severity"),
        "component": data.get("component") or data.get("logger") or data.get("module"),
        "message": message if message is not None else raw,
        "session_id": data.get("session_id") or data.get("sessionId"),
        "agent_id": data.get("agent_id") or data.get("agentId"),
        "task_id": data.get("task_id") or data.get("taskId"),
        "branch_id": data.get("branch_id") or data.get("branchId"),
    }


def _parse_logfmt(raw: str) -> dict[str, str] | None:
    stripped = raw.strip()
    if not stripped or "=" not in stripped.split(maxsplit=1)[0]:
        return None
    try:
        parts = shlex.split(stripped)
    except ValueError:
        return None

    fields: dict[str, str] = {}
    for part in parts:
        if "=" not in part:
            continue
        key, value = part.split("=", 1)
        fields[key] = value
    if not fields:
        return None

    details = [
        f"{key}={value}"
        for key, value in fields.items()
        if key not in {"timestamp", "time", "ts", "level", "message", "msg"}
    ]
    explicit_message = fields.get("message") or fields.get("msg")
    message = explicit_message or " ".join(details) or raw
    return {
        "timestamp": fields.get("timestamp") or fields.get("time") or fields.get("ts"),
        "level": fields.get("level") or fields.get("severity"),
        "component": fields.get("component") or fields.get("logger") or fields.get("module"),
        "message": f"{message} {' '.join(details)}" if explicit_message and details else message,
        "session_id": fields.get("session_id") or fields.get("session.id"),
        "agent_id": fields.get("agent_id") or fields.get("agent.id"),
        "task_id": fields.get("task_id") or fields.get("task.id"),
        "branch_id": fields.get("branch_id") or fields.get("branch.id"),
    }


def _parse_common_text(raw: str) -> dict[str, str] | None:
    match = COMMON_LINE_RE.match(raw)
    if not match:
        return None
    return {
        "timestamp": match.group("ts"),
        "level": match.group("level"),
        "component": match.group("component"),
        "message": match.group("message"),
    }


def _normalize_level(value: object) -> str:
    level = str(value or "LOG").upper()
    return "WARN" if level == "WARNING" else level


def _clean_component(value: object) -> str | None:
    component = _string_or_none(value)
    return component.strip() if component and component.strip() else None


def clean_metadata_value(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    text = str(value).strip()
    if not text:
        return None
    base = re.split(r"[\[\(]", text, 1)[0]
    if (
        text in INVALID_METADATA_VALUES
        or base in INVALID_METADATA_VALUES
    ):
        return None
    return text


def _string_or_none(value: object) -> str | None:
    return clean_metadata_value(value)


def _match_value(pattern: re.Pattern[str], raw: str) -> str | None:
    for match in pattern.finditer(raw):
        end = match.end("value")
        if end < len(raw) and raw[end] in "[(":
            continue
        value = _string_or_none(match.group("value"))
        if value is not None:
            return value
    return None


def _hash(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()


def _line_id(source_id: str, line_number: int | None, raw_hash: str) -> str:
    line_part = "unknown" if line_number is None else str(line_number)
    return f"{source_id}:{line_part}:{raw_hash[:16]}"
