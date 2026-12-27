"""Notes the build queue writes on a ticket: one when a run starts, one when it ends.

They say what was done and are no words about the ticket. So they do not count
towards the notes a ticket may have, and a full ticket takes them: a build waits
for its first note and would otherwise never start.
"""
from __future__ import annotations

import re
from typing import Any

_RUN = r"run [0-9a-f]{8,64}"
_FORMS = re.compile(
    rf"Build started: .+ at \S+ \(routing; {_RUN}\)\."
    rf"|Build finished: .+ \(.+; exit (?:-?\d+|unknown); duration \d+s(?:; over 30 min)?; {_RUN}\)\. Log: .+"
)

# The same two forms for SQLite.
_HEX = "[0-9a-f]" * 8
COUNTED_NOTE = (
    "NOT (kind = 'note' AND auto = 0 AND source = 'cli' AND ("
    f"body GLOB 'Build started: * at * (routing; run {_HEX}*).' OR "
    f"body GLOB 'Build finished: * (*; exit *; duration *s*; run {_HEX}*). Log: *'))"
)


def is_uncounted_note(kind: Any, body: Any, source: Any, auto: bool = False) -> bool:
    return kind == "note" and source == "cli" and not auto and isinstance(body, str) and _FORMS.fullmatch(body) is not None
