from __future__ import annotations

from pathlib import Path

from lens.domains.logs.core.registry import LogSourceDefinition
from lens.domains.logs.egregore.parser import parse_egregore_line


def egregore_source(egregore_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id="egregore",
        label="Egregore debug",
        kind="file",
        parser=parse_egregore_line,
        path_factory=lambda: egregore_root / "state" / "logs" / "egregore-debug.log",
    )
