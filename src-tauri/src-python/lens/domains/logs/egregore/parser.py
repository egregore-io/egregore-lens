from __future__ import annotations

from dataclasses import replace
from datetime import datetime
import hashlib
import re

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.ingest import normalized_content_key
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine

EGREGORE_RE = re.compile(
    r"^(?P<time>\d{2}:\d{2}:\d{2}\.\d{3})\s+"
    r"(?P<level>[A-Z]+)\s+(?P<component>[^:]+):\s*(?P<message>.*)$"
)
EGREGORE_AGENT_RE = re.compile(
    r"\b(?:Agent\s+(?P<initialized>[A-Za-z0-9_.:-]+)\s+initialized|for\s+agent\s+(?P<for_agent>[A-Za-z0-9_.:-]+))\b"
)


def parse_egregore_line(ctx: LogParseContext, raw: str) -> ParsedLogLine:
    parsed = parse_generic_line(ctx, raw)
    match = EGREGORE_RE.match(raw)
    if not match:
        return parsed

    timestamp_text = match.group("time")
    date = _local_seen_at_date(ctx.seen_at)
    component = match.group("component")
    message = match.group("message")
    return replace(
        parsed,
        timestamp_text=timestamp_text,
        timestamp_sort=f"{date}T{timestamp_text}",
        sent_at=timestamp_text,
        level=match.group("level"),
        component=component,
        logger=component,
        agent_id=parsed.agent_id or _agent_id_from_message(message),
        message=message,
        content_hash=_content_hash(message),
    )


def _content_hash(message: str) -> str:
    normalized = normalized_content_key(message)
    return hashlib.sha256(normalized.encode("utf-8", "replace")).hexdigest()


def _agent_id_from_message(message: str) -> str | None:
    match = EGREGORE_AGENT_RE.search(message)
    if not match:
        return None
    return match.group("initialized") or match.group("for_agent")


def _local_seen_at_date(seen_at: str) -> str:
    try:
        parsed = datetime.fromisoformat(seen_at.replace("Z", "+00:00"))
    except ValueError:
        return seen_at.split("T", 1)[0]
    return parsed.astimezone().date().isoformat()
