from __future__ import annotations

from pathlib import Path

from lens.domains.logs.core.registry import LogSourceDefinition
from lens.domains.logs.egregore_lens.parser import parse_lens_line


def egregore_lens_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id="egregore-lens",
        label="Egregore Lens",
        kind="file",
        parser=parse_lens_line,
        path_factory=lambda: logs_root / "lens.log",
    )
