"""Structured filter AST for the Host Data Layer (zero raw SQL strings)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Literal

from lens.plugin.data.errors import InvalidFilterError

FilterOp = Literal["eq", "ne", "in", "gt", "gte", "lt", "lte", "prefix", "contains"]
ExtFilterOp = Literal["eq", "ne", "in", "prefix"]

_SAFE_FIELD_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*){0,4}$")
_SAFE_PLUGIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$")
_VALID_OPS = frozenset({"eq", "ne", "in", "gt", "gte", "lt", "lte", "prefix", "contains"})
_VALID_EXT_OPS = frozenset({"eq", "ne", "in", "prefix"})


def validate_field_path(field: str) -> str:
    clean = field.strip() if isinstance(field, str) else ""
    if not clean or not _SAFE_FIELD_RE.fullmatch(clean):
        raise InvalidFilterError(f'invalid field path "{field}"')
    return clean


@dataclass(frozen=True)
class Filter:
    """Typed predicate on a collection's system or payload field."""

    field: str
    op: FilterOp = "eq"
    value: Any = None

    def __post_init__(self) -> None:
        validate_field_path(self.field)
        if self.op not in _VALID_OPS:
            raise InvalidFilterError(f'unsupported filter operator "{self.op}"')
        if self.op == "in" and not isinstance(self.value, (list, tuple, set, frozenset)):
            raise InvalidFilterError('filter operator "in" requires a sequence value')


@dataclass(frozen=True)
class ExtFilter:
    """Indexed predicate on an attached ``LensExtension`` path."""

    plugin_id: str
    path: str
    value: Any = None
    op: ExtFilterOp = "eq"

    def __post_init__(self) -> None:
        if not isinstance(self.plugin_id, str) or not _SAFE_PLUGIN_ID_RE.fullmatch(self.plugin_id):
            raise InvalidFilterError(f'invalid extension plugin_id "{self.plugin_id}"')
        validate_field_path(self.path)
        if self.op not in _VALID_EXT_OPS:
            raise InvalidFilterError(f'unsupported extension filter operator "{self.op}"')
        if self.op == "in" and not isinstance(self.value, (list, tuple, set, frozenset)):
            raise InvalidFilterError('extension filter operator "in" requires a sequence value')


def where_ext(
    plugin_id: str,
    path: str,
    *,
    eq: Any = None,
    ne: Any = None,
    in_: list[Any] | tuple[Any, ...] | None = None,
    prefix: str | None = None,
) -> ExtFilter:
    """Ergonomic constructor matching the T-1133 plan's ``where_ext(plugin, path, eq=...)``."""
    supplied = [
        ("eq", eq),
        ("ne", ne),
        ("in", in_),
        ("prefix", prefix),
    ]
    active = [(op, val) for op, val in supplied if val is not None]
    if len(active) != 1:
        raise InvalidFilterError("where_ext requires exactly one of eq, ne, in_, or prefix")
    op, val = active[0]
    return ExtFilter(plugin_id=plugin_id, path=path, value=val, op=op)  # type: ignore[arg-type]


@dataclass(frozen=True)
class OrderBy:
    """Structured sort specification."""

    field: str
    desc: bool = False

    def __post_init__(self) -> None:
        validate_field_path(self.field)
