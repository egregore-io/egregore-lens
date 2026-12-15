"""Projects domain."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.domains.projects.service import ProjectsService

__all__ = ["ProjectsService"]


def __getattr__(name: str) -> Any:
    if name == "ProjectsService":
        from lens.domains.projects.service import ProjectsService

        return ProjectsService
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
