from __future__ import annotations

from pathlib import Path

from lens.domains.logs.core.registry import LogSourceDefinition
from lens.domains.logs.lens_interactions.parser import parse_interaction_line

INTERACTION_LOG_FILE = "lens-interactions.ndjson"


def lens_interactions_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id="lens-interactions",
        label="Lens interactions",
        kind="file",
        parser=parse_interaction_line,
        path_factory=lambda: logs_root / INTERACTION_LOG_FILE,
    )

