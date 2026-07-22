"""Session-scoped model capability primitives owned by the Lens integration."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any, Protocol


class ModelSupport(str, Enum):
    SELECTABLE = "selectable"
    READ_ONLY = "read_only"
    UNSUPPORTED = "unsupported"


@dataclass(frozen=True, slots=True)
class ModelOption:
    id: str
    label: str
    provider: str


@dataclass(frozen=True, slots=True)
class ModelSelection:
    provider: str
    model_id: str


@dataclass(frozen=True, slots=True)
class ModelCatalog:
    support: ModelSupport
    models: tuple[ModelOption, ...] = ()
    active: ModelSelection | None = None
    revision: str | None = None
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class ModelAcknowledgement:
    selection: ModelSelection
    session_id: str


class SessionModelError(RuntimeError):
    """The exact session cannot truthfully perform the requested selection."""


class BoundSessionLike(Protocol):
    target: Any

    async def commands(self) -> Any: ...

    async def invoke(
        self,
        command: str,
        args: dict[str, Any] | None = None,
        *,
        client_command_id: str | None = None,
        timeout: float = 15.0,
    ) -> Any: ...


class SessionModelAdapter(Protocol):
    async def catalog(self, session: BoundSessionLike) -> ModelCatalog: ...

    async def apply(
        self,
        session: BoundSessionLike,
        selection: ModelSelection,
        *,
        client_command_id: str,
    ) -> ModelAcknowledgement: ...


class StructuredCommandModelAdapter:
    """Interpret an exact session's generic configured-turn command surface."""

    def __init__(self, provider: str) -> None:
        self.provider = provider

    async def catalog(self, session: BoundSessionLike) -> ModelCatalog:
        catalog = await session.commands()
        descriptor = next(
            (
                candidate
                for candidate in catalog.commands
                if candidate.name == "model"
                and candidate.invocation == "configured-turn"
            ),
            None,
        )
        if descriptor is None:
            return self._unsupported(
                "the exact session does not advertise configured-turn model control"
            )
        parameter = next(
            (
                candidate
                for candidate in descriptor.args
                if candidate.name == "model"
                and candidate.type == "string"
                and candidate.required
            ),
            None,
        )
        raw_values = parameter.enum if parameter is not None else None
        values = self._validated_values(raw_values)
        if not values:
            return self._unsupported(
                "the exact session did not supply a model catalog"
            )
        return ModelCatalog(
            support=ModelSupport.SELECTABLE,
            models=tuple(
                ModelOption(id=value, label=value, provider=self.provider)
                for value in values
            ),
            revision=str(catalog.catalog_version),
        )

    async def apply(
        self,
        session: BoundSessionLike,
        selection: ModelSelection,
        *,
        client_command_id: str,
    ) -> ModelAcknowledgement:
        if selection.provider != self.provider:
            raise SessionModelError(
                "model selection provider does not match the bound harness"
            )
        catalog = await self.catalog(session)
        if catalog.support is not ModelSupport.SELECTABLE:
            raise SessionModelError(catalog.reason or "model selection unsupported")
        if selection.model_id not in {model.id for model in catalog.models}:
            raise SessionModelError(
                f"model {selection.model_id!r} is not in the live catalog"
            )
        await session.invoke(
            "model",
            {"model": selection.model_id},
            client_command_id=client_command_id,
        )
        session_id = getattr(session.target, "session_id", None)
        if not isinstance(session_id, str) or not session_id:
            raise SessionModelError("model acknowledgement has no exact session id")
        return ModelAcknowledgement(
            selection=selection,
            session_id=session_id,
        )

    def _unsupported(self, reason: str) -> ModelCatalog:
        return ModelCatalog(support=ModelSupport.UNSUPPORTED, reason=reason)

    @staticmethod
    def _validated_values(raw_values: Any) -> tuple[str, ...]:
        if not isinstance(raw_values, list):
            return ()
        values: list[str] = []
        seen: set[str] = set()
        for raw in raw_values:
            if not isinstance(raw, str):
                return ()
            value = raw.strip()
            if not value or value in seen:
                return ()
            seen.add(value)
            values.append(value)
        return tuple(values)


class UnsupportedSessionModelAdapter:
    async def catalog(self, session: BoundSessionLike) -> ModelCatalog:
        del session
        return ModelCatalog(
            support=ModelSupport.UNSUPPORTED,
            reason="the harness has no registered exact-session model adapter",
        )

    async def apply(
        self,
        session: BoundSessionLike,
        selection: ModelSelection,
        *,
        client_command_id: str,
    ) -> ModelAcknowledgement:
        del session, selection, client_command_id
        raise SessionModelError(
            "the harness has no registered exact-session model adapter"
        )
