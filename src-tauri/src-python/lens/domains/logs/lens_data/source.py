from __future__ import annotations

from pathlib import Path

from lens.domains.logs.core.registry import LogSourceDefinition
from lens.domains.logs.lens_data.parser import parse_data_line

DATA_LOG_FILE = "lens-data.ndjson"


def lens_data_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id="lens-data",
        label="Lens data",
        kind="file",
        parser=parse_data_line,
        path_factory=lambda: logs_root / DATA_LOG_FILE,
    )

