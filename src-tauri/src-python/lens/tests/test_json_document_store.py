from __future__ import annotations

import json

import pytest

from lens.json_document_store import read_object, write_object


def test_read_object_returns_copied_default_for_missing_malformed_and_non_object(tmp_path):
    default = {"items": []}

    missing = read_object(tmp_path / "missing.json", default=default)
    assert missing == {"items": []}
    assert missing is not default

    bad = tmp_path / "bad.json"
    bad.write_text("{", encoding="utf-8")
    assert read_object(bad, default=default, malformed_policy="default") == {"items": []}

    array_doc = tmp_path / "array.json"
    array_doc.write_text("[]", encoding="utf-8")
    assert read_object(array_doc, default=default, malformed_policy="default") == {"items": []}


def test_read_object_can_return_none_or_raise_for_malformed_documents(tmp_path):
    bad = tmp_path / "bad.json"
    bad.write_text("{", encoding="utf-8")

    assert read_object(bad, malformed_policy="none") is None

    with pytest.raises(json.JSONDecodeError):
        read_object(bad, malformed_policy="raise")

    non_object = tmp_path / "list.json"
    non_object.write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError, match="JSON document must be an object"):
        read_object(non_object, malformed_policy="raise")


def test_write_object_creates_parent_and_writes_sorted_newline_json(tmp_path):
    path = tmp_path / "nested" / "doc.json"

    write_object(path, {"z": 1, "a": {"b": 2}})

    assert path.read_text(encoding="utf-8") == '{\n  "a": {\n    "b": 2\n  },\n  "z": 1\n}\n'
    assert json.loads(path.read_text(encoding="utf-8")) == {"z": 1, "a": {"b": 2}}


def test_write_object_rejects_non_object_payloads(tmp_path):
    with pytest.raises(TypeError, match="JSON document payload must be an object"):
        write_object(tmp_path / "doc.json", ["not", "object"])  # type: ignore[arg-type]
