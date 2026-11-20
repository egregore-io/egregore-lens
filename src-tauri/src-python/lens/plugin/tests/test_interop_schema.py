import pytest

from lens.plugin.interop_schema import validate_schema, validate_value
from lens.plugin.generated_schema import PluginManifest


@pytest.mark.parametrize("key", ["properties", "required", "additionalProperties"])
def test_rejects_explicit_null(key):
    with pytest.raises(ValueError):
        validate_schema({"type": "object", key: None})


def test_unicode_and_plain_json():
    validate_value({"type": "string", "minLength": 1, "maxLength": 1}, "😀")
    for schema, value in [({"type": "integer"}, True), ({"type": "number"}, float("inf")), ({"type": "object"}, {1: "not JSON"}), ({"type": "object"}, {"\ud800": 1})]:
        with pytest.raises(ValueError):
            validate_value(schema, value)


def test_nested_constraints():
    schema = {"type": "object", "properties": {"items": {"type": "array", "items": {"type": "integer", "minimum": 1, "maximum": 3}, "minItems": 1, "maxItems": 2}}, "required": ["items"], "additionalProperties": False}
    validate_value(schema, {"items": [1, 3]})
    for value in [{}, {"items": []}, {"items": [4]}, {"items": [1], "extra": 1}]:
        with pytest.raises(ValueError):
            validate_value(schema, value)


def test_direct_model_and_entire_descriptor_bound():
    operation = {"id": "read", "title": "Read", "description": "x" * 2048, "effect": "read", "permission": {"title": "Read", "description": "x" * 2048}, "inputSchema": {"type": "null"}, "outputSchema": {"type": "null"}, "handler": "backend"}
    raw = {"id": "lens.test", "name": "Test", "version": "1", "interop": {"exports": [{"contractId": "example.items", "majorVersion": 1, "title": "Items", "operations": [dict(operation, id=f"read{i}") for i in range(20)]}]}}
    with pytest.raises(ValueError):
        PluginManifest.model_validate(raw)


def test_direct_model_rejects_private_alias():
    with pytest.raises(ValueError):
        PluginManifest.model_validate({"id": "lens.test", "name": "Test", "version": "1", "interop": {"exports": [{"contract_id": "example.items"}]}})


def test_integral_number_schema_bounds_match_javascript():
    validate_schema({"type": "string", "minLength": 1.0})


def test_oversized_integer_is_a_validation_error():
    with pytest.raises(ValueError):
        validate_value({"type": "number"}, 10 ** 1000)
