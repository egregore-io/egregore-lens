from __future__ import annotations

from dataclasses import replace
import hashlib
import re

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.ingest import normalized_content_key
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine

LENS_RE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3}) "
    r"(?P<level>[A-Z]+) (?P<component>[^:]+): (?P<message>.*)$"
)


def parse_lens_line(ctx: LogParseContext, raw: str) -> ParsedLogLine:
    parsed = parse_generic_line(ctx, raw)
    match = LENS_RE.match(raw)
    if not match:
        return parsed

    timestamp_text = match.group("ts")
    component = match.group("component")
    message = match.group("message")
    return replace(
        parsed,
        timestamp_text=timestamp_text,
        timestamp_sort=timestamp_text.replace(" ", "T", 1).replace(",", "."),
        sent_at=timestamp_text,
        level=match.group("level"),
        component=component,
        logger=component,
        message=message,
        content_hash=_content_hash(message),
    )


def _content_hash(message: str) -> str:
    normalized = normalized_content_key(message)
    return hashlib.sha256(normalized.encode("utf-8", "replace")).hexdigest()
