from __future__ import annotations

import re
from typing import Protocol

from lens.schemas import LogChunkRecord

SECRET_KEYS = (
    "api_key",
    "apiKey",
    "token",
    "access_token",
    "accessToken",
    "auth_token",
    "client_secret",
    "clientSecret",
    "password",
    "secret",
)
SECRET_KEY_RE = "|".join(re.escape(key) for key in SECRET_KEYS)
QUOTED_BEARER_RE = re.compile(
    r"(?P<prefix>(?P<key_quote>[\"']?)Authorization(?P=key_quote)\s*:\s*)"
    r"(?P<value_quote>[\"'])Bearer\s+.*?(?P=value_quote)",
    re.IGNORECASE,
)
PLAIN_BEARER_RE = re.compile(
    r"(?P<prefix>Authorization\s*:\s*Bearer\s+)[^\s,;}]+",
    re.IGNORECASE,
)
QUOTED_SECRET_RE = re.compile(
    rf"(?P<prefix>(?P<key_quote>[\"']?)(?:{SECRET_KEY_RE})(?P=key_quote)\s*[:=]\s*)"
    r"(?P<value_quote>[\"']).*?(?P=value_quote)",
    re.IGNORECASE,
)
UNQUOTED_SECRET_RE = re.compile(
    rf"(?P<prefix>(?P<key_quote>[\"']?)(?:{SECRET_KEY_RE})(?P=key_quote)\s*[:=]\s*)"
    r"(?P<value>[^\"'\s,;}]+)",
    re.IGNORECASE,
)
BARE_SECRET_RE = re.compile(r"sk-[A-Za-z0-9_-]{8,}")


class ChunkableLogLine(Protocol):
    id: str
    source_id: str
    session_id: str | None
    message: str


def redact_for_embedding(text: str) -> str:
    redacted = QUOTED_BEARER_RE.sub(
        lambda match: (
            f"{match.group('prefix')}{match.group('value_quote')}"
            f"Bearer [redacted]{match.group('value_quote')}"
        ),
        text,
    )
    redacted = PLAIN_BEARER_RE.sub(
        lambda match: f"{match.group('prefix')}[redacted]",
        redacted,
    )
    redacted = QUOTED_SECRET_RE.sub(
        lambda match: (
            f"{match.group('prefix')}{match.group('value_quote')}"
            f"[redacted]{match.group('value_quote')}"
        ),
        redacted,
    )
    redacted = UNQUOTED_SECRET_RE.sub(
        lambda match: f"{match.group('prefix')}[redacted]",
        redacted,
    )
    redacted = BARE_SECRET_RE.sub("[redacted]", redacted)
    return redacted


def normalized_content_key(message: str) -> str:
    return " ".join(message.strip().split()).lower()


def chunk_lines(
    lines: list[ChunkableLogLine],
    *,
    max_lines: int = 20,
    max_chars: int = 4000,
    redaction_version: int = 1,
) -> list[LogChunkRecord]:
    chunks: list[LogChunkRecord] = []
    current: list[ChunkableLogLine] = []

    def flush() -> None:
        if not current:
            return
        first = current[0]
        last = current[-1]
        text = redact_for_embedding("\n".join(line.message for line in current))
        chunks.append(
            LogChunkRecord(
                id=f"{first.id}:{last.id}:chunk",
                session_id=first.session_id,
                source_id=first.source_id,
                start_line_id=first.id,
                end_line_id=last.id,
                text=text,
                redaction_version=redaction_version,
            )
        )

    for line in lines:
        size = sum(len(item.message) + 1 for item in current)
        boundary = bool(
            current
            and (
                line.session_id != current[-1].session_id
                or line.source_id != current[-1].source_id
                or len(current) >= max_lines
                or size + len(line.message) > max_chars
            )
        )
        if boundary:
            flush()
            current = []
        current.append(line)
    flush()
    return chunks
