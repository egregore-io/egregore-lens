"""Typed exceptions for the Lens Plugin Data Layer (T-1133 / T-1326 / C24)."""

from __future__ import annotations


class DataLayerError(RuntimeError):
    """Base error raised by the Lens Plugin Data Layer."""


class RevisionConflictError(DataLayerError):
    """Optimistic concurrency check failed on update or delete."""

    def __init__(
        self,
        entity_id: str,
        expected_revision: int,
        actual_revision: int | None,
    ) -> None:
        self.entity_id = entity_id
        self.expected_revision = expected_revision
        self.actual_revision = actual_revision
        super().__init__(
            f'revision conflict on "{entity_id}": expected {expected_revision}, '
            f"found {actual_revision}"
        )


class ImmutableEventError(DataLayerError):
    """Raised when attempting to mutate or delete an append-only LensEvent."""


class StoreNotFoundError(DataLayerError):
    """Raised when a logical C24 store id is not registered or unavailable."""


class CollectionNotFoundError(DataLayerError):
    """Raised when a collection is not declared on the target store."""


class ExportNotFoundError(DataLayerError):
    """Raised when a named export view is not declared on the target plugin."""


class InvalidFilterError(DataLayerError):
    """Raised when a structured query filter or order expression is invalid."""


class DataAccessDeniedError(DataLayerError):
    """Raised when a caller is not permitted to perform a cross-plugin data operation."""


class BackendUnavailableError(DataLayerError):
    """Raised when a configured swappable storage backend (e.g. Postgres) is unavailable."""


class VersionIncompatibleError(DataLayerError):
    """Raised when a plugin manifest's kernel version range is incompatible with Lens."""
