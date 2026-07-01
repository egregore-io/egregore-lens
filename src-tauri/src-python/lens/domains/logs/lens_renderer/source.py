from __future__ import annotations

from pathlib import Path

from lens.domains.logs.core.registry import LogSourceDefinition
from lens.domains.logs.lens_renderer.parser import parse_renderer_line

RENDERER_LOG_FILE = "lens-renderer.ndjson"


def lens_renderer_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id="lens-renderer",
        label="Lens renderer",
        kind="file",
        parser=parse_renderer_line,
        path_factory=lambda: logs_root / RENDERER_LOG_FILE,
    )

