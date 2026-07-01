from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.records import LogParseContext, ParsedLogLine
from lens.schemas import LogSourceInfo

Parser = Callable[[LogParseContext, str], ParsedLogLine]


@dataclass(frozen=True)
class LogSourceDefinition:
    id: str
    label: str
    kind: str
    parser: Parser
    path_factory: Callable[[], Path | None] | None = None
    live: bool = False
    error: str | None = None

    def info(self) -> LogSourceInfo:
        path = self.path_factory() if self.path_factory else None
        return LogSourceInfo(
            id=self.id,
            label=self.label,
            path=str(path) if path else None,
            kind=self.kind,
            available=True if self.kind == "session" else bool(path and path.is_file()),
            live=self.live,
            error=self.error,
        )


class LogSourceRegistry:
    def __init__(self, sources: list[LogSourceDefinition] | None = None) -> None:
        self._sources: dict[str, LogSourceDefinition] = {}
        for source in sources or []:
            self.register(source)

    def register(self, source: LogSourceDefinition) -> None:
        self._sources[source.id] = source

    def sources(self) -> list[LogSourceDefinition]:
        return list(self._sources.values())

    def parser_for(self, source_id: str) -> Parser:
        source = self._sources.get(source_id)
        return source.parser if source else parse_generic_line
