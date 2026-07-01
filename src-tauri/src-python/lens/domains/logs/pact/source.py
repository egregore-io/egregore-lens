from __future__ import annotations

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.registry import LogSourceDefinition


def pact_source() -> LogSourceDefinition:
    return LogSourceDefinition(
        id="session_pact",
        label="Session PACT timeline",
        kind="session",
        parser=parse_generic_line,
        path_factory=None,
    )
