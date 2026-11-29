from __future__ import annotations

from datetime import datetime, timezone
import math
from typing import Any

from pydantic import Field, StrictBool, ValidationError, field_validator, model_validator

from .common import WireModel


def _strip_required(value: Any, field_name: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be a non-empty string")
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must be a non-empty string")
    return stripped


def _strip_optional(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped if stripped else None


def normalize_subagent_started_at(value: Any) -> int | float:
    """Normalize finite numbers or ISO-8601 strings to Unix ms."""
    if isinstance(value, bool):
        raise ValueError("startedAt cannot be a boolean")
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise ValueError("startedAt must be finite")
        return value
    if isinstance(value, str):
        text = value.strip()
        if len(text) >= 10 and ("-" in text or "T" in text):
            normalized = f"{text[:-1]}+00:00" if text.endswith("Z") else text
            try:
                parsed = datetime.fromisoformat(normalized)
            except ValueError as error:
                raise ValueError("startedAt must be a valid ISO timestamp") from error
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(round(parsed.timestamp() * 1000))
    raise ValueError("startedAt must be a finite number or ISO timestamp")


class Subagent(WireModel):
    """Canonical running/completed subagent or worker entry."""

    id: str
    who: str
    kind: str | None = Field(default=None, exclude_if=lambda value: value is None)
    task: str | None = Field(default=None, exclude_if=lambda value: value is None)
    started_at: int | float = Field(alias="startedAt")
    model: str | None = Field(default=None, exclude_if=lambda value: value is None)
    live: StrictBool

    @model_validator(mode="before")
    @classmethod
    def _normalize_aliases(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if "startedAt" not in out or out["startedAt"] is None:
            if "started_at" in out and out["started_at"] is not None:
                out["startedAt"] = out["started_at"]
        return out

    @field_validator("id", mode="before")
    @classmethod
    def _validate_id(cls, value: Any) -> str:
        return _strip_required(value, "id")

    @field_validator("who", mode="before")
    @classmethod
    def _validate_who(cls, value: Any) -> str:
        return _strip_required(value, "who")

    @field_validator("kind", "task", "model", mode="before")
    @classmethod
    def _validate_optional_text(cls, value: Any) -> str | None:
        return _strip_optional(value)

    @field_validator("started_at", mode="before")
    @classmethod
    def _validate_started_at(cls, value: Any) -> int | float:
        return normalize_subagent_started_at(value)


def parse_subagents_field(raw: Any) -> list[Subagent] | None:
    """Parse optional `subagents` list, dropping malformed entries safely."""
    if raw is None or not isinstance(raw, list):
        return None
    parsed: list[Subagent] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            parsed.append(Subagent.model_validate(item))
        except (ValidationError, ValueError, TypeError):
            continue
    return parsed
