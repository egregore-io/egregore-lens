"""Strict, bounded interop schemas. No references, resolution, or coercion.

See src/plugin/schema/README.md for the deliberately small supported subset.
The manifest descriptor definitions themselves are supplied by generated_schema.
"""
from __future__ import annotations

import json
import math
import re
from typing import Any

_KEYS = {
    "object": {"properties", "required", "additionalProperties"},
    "array": {"items", "minItems", "maxItems"},
    "string": {"minLength", "maxLength"},
    "number": {"minimum", "maximum"},
    "integer": {"minimum", "maximum"},
    "boolean": set(), "null": set(),
}
_MAX_SAFE_INTEGER = 9007199254740991
_RESERVED_KEYS = frozenset({"constructor", "prototype", "__proto__"})


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _number(value: Any) -> bool:
    if type(value) is int:
        return abs(value) <= _MAX_SAFE_INTEGER
    if type(value) is not float or not math.isfinite(value):
        return False
    if value == 0 and math.copysign(1, value) < 0:
        return False
    return not value.is_integer() or abs(value) <= _MAX_SAFE_INTEGER


def _matches(kind: str, value: Any) -> bool:
    return {
        "object": lambda: type(value) is dict,
        "array": lambda: type(value) is list,
        "string": lambda: type(value) is str,
        "number": lambda: _number(value),
        "integer": lambda: _number(value) and value % 1 == 0,
        "boolean": lambda: type(value) is bool,
        "null": lambda: value is None,
    }.get(kind, lambda: False)()


def _equal(a: Any, b: Any) -> bool:
    return a == b and (type(a) is type(b) or (_number(a) and _number(b)))


def _plain(value: Any, *, max_bytes: int = 262144) -> None:
    nodes = 0

    def walk(item: Any, depth: int) -> None:
        nonlocal nodes
        nodes += 1
        _require(depth <= 32 and nodes <= 10000, "JSON structure exceeds limits")
        if type(item) is dict:
            _require(all(type(k) is str for k in item), "JSON keys must be strings")
            _require(not (_RESERVED_KEYS & item.keys()), "reserved JSON object key")
            for key, v in item.items():
                walk(key, depth + 1)
                walk(v, depth + 1)
        elif type(item) is list:
            for v in item:
                walk(v, depth + 1)
        else:
            _require(item is None or type(item) in (str, bool) or _number(item), "plain finite JSON required")

    walk(value, 0)
    try:
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (UnicodeError, ValueError) as exc:
        raise ValueError("valid JSON Unicode required") from exc
    _require(len(encoded) <= max_bytes, "JSON bytes exceed limit")


def validate_schema(schema: Any) -> None:
    """Raise ValueError for anything outside the strict schema subset."""
    _plain(schema, max_bytes=65536)
    nodes = 0

    def walk(s: Any, depth: int) -> None:
        nonlocal nodes
        nodes += 1
        _require(depth <= 8 and nodes <= 256, "schema exceeds depth/node limit")
        _require(type(s) is dict and type(s.get("type")) is str and s["type"] in _KEYS, "schema needs one supported type")
        kind = s["type"]
        _require(not (s.keys() - (_KEYS[kind] | {"type", "enum"})), "unsupported schema keyword")
        if kind == "object":
            props = s.get("properties", {})
            _require(type(props) is dict and len(props) <= 64, "invalid schema properties")
            _require(all(0 < len(k) <= 128 for k in props), "invalid property name")
            required = s.get("required", [])
            _require(type(required) is list and all(type(k) is str for k in required), "invalid required keys")
            _require(len(set(required)) == len(required) and set(required) <= props.keys(), "required keys must be unique declared properties")
            _require(type(s.get("additionalProperties", True)) is bool, "additionalProperties must be boolean")
            for child in props.values():
                walk(child, depth + 1)
        if kind == "array":
            _require("items" in s, "array schema requires items")
            walk(s["items"], depth + 1)
        for low, high in (("minItems", "maxItems"), ("minLength", "maxLength")):
            for key in (low, high):
                if key in s:
                    _require(_matches("integer", s[key]) and 0 <= s[key] <= 1000000, "invalid schema size bound")
            _require(s.get(low, 0) <= s.get(high, 1000000), "reversed schema bounds")
        for key in ("minimum", "maximum"):
            if key in s:
                _require(_number(s[key]), "schema numeric bound must be finite")
        if "minimum" in s and "maximum" in s:
            _require(s["minimum"] <= s["maximum"], "reversed schema bounds")
        if "enum" in s:
            values = s["enum"]
            _require(type(values) is list and 1 <= len(values) <= 64, "invalid enum")
            for i, value in enumerate(values):
                _require(kind not in ("object", "array") and _matches(kind, value), "enum must contain matching scalar values")
                _require(not any(_equal(value, prior) for prior in values[:i]), "duplicate enum value")
                _validate(s, value, check_enum=False)

    walk(schema, 0)


def _validate(schema: dict, value: Any, *, check_enum: bool = True) -> None:
    kind = schema["type"]
    _require(_matches(kind, value), "value does not match schema type")
    if check_enum and "enum" in schema:
        _require(any(_equal(value, x) for x in schema["enum"]), "value not in enum")
    if kind == "object":
        props = schema.get("properties", {})
        _require(set(schema.get("required", [])) <= value.keys(), "missing required property")
        _require(schema.get("additionalProperties", True) or not (value.keys() - props.keys()), "undeclared property")
        for key in value.keys() & props.keys():
            _validate(props[key], value[key])
    elif kind == "array":
        _require(schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 1000000), "array size mismatch")
        for item in value:
            _validate(schema["items"], item)
    elif kind == "string":
        _require(schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 1000000), "string size mismatch")
    elif kind in ("number", "integer"):
        _require(value >= schema.get("minimum", -math.inf) and value <= schema.get("maximum", math.inf), "number outside bounds")


def validate_value(schema: dict, value: Any) -> None:
    """Validate a bounded plain-JSON value; no coercion or schema lookup."""
    validate_schema(schema)
    _plain(value)
    _validate(schema, value)


def validate_interop(value: Any, definitions: dict) -> str | None:
    """Validate neutral descriptor definitions plus cross-field invariants."""
    def walk(spec: dict, item: Any) -> None:
        if "$ref" in spec:
            name = spec["$ref"].rsplit("/", 1)[-1]
            if name == "interopValueSchema":
                validate_schema(item)
            else:
                walk(definitions[name], item)
            return
        kind = spec["type"]
        _require(_matches(kind, item), "invalid interop field type")
        if "enum" in spec:
            _require(item in spec["enum"], "invalid interop enum")
        if kind == "object":
            props = spec["properties"]
            _require(not (item.keys() - props.keys()), "unsupported interop field")
            _require(set(spec.get("required", [])) <= item.keys(), "missing interop field")
            if "oneOf" in spec:
                _require(("pluginId" in item) != ("provider" in item), "choose pluginId or provider")
            for key, child in item.items():
                walk(props[key], child)
        elif kind == "array":
            _require(spec.get("minItems", 0) <= len(item) <= spec["maxItems"], "invalid interop list size")
            for child in item:
                walk(spec["items"], child)
            if spec.get("uniqueItems"):
                _require(len(set(item)) == len(item), "duplicate requested operation")
        elif kind == "string":
            _require(spec.get("minLength", 0) <= len(item) <= spec.get("maxLength", 128), "invalid interop string size")
            if "pattern" in spec:
                _require(re.fullmatch(spec["pattern"], item) is not None, "invalid interop identifier")
        elif kind == "integer":
            _require(spec["minimum"] <= item <= spec["maximum"], "invalid interop version")

    try:
        _plain(value, max_bytes=65536)
        walk(definitions["interop"], value)
        exports: set[tuple] = set()
        for export in value.get("exports", []):
            key = (export["contractId"], export["majorVersion"])
            _require(key not in exports, "duplicate exported contract")
            exports.add(key)
            ids = [op["id"] for op in export["operations"]]
            _require(len(set(ids)) == len(ids), "duplicate exported operation")
        dependencies: set[tuple] = set()
        for dependency in value.get("dependencies", []):
            key = (dependency.get("pluginId"), dependency["contractId"], dependency["majorVersion"])
            _require(key not in dependencies, "duplicate dependency")
            dependencies.add(key)
    except (ValueError, TypeError, OverflowError, RecursionError) as exc:
        return str(exc)
    return None
