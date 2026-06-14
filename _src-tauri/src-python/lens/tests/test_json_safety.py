from __future__ import annotations

import json

from pydantic import BaseModel

from lens.electron_bridge import serialize
from lens.json_safety import json_dumps, to_jsonable


class ModelWithSet(BaseModel):
    values: set[str]


def test_to_jsonable_converts_sets_deterministically() -> None:
    assert to_jsonable({"values": {"b", "a"}}) == {"values": ["a", "b"]}


def test_json_dumps_accepts_nested_sets() -> None:
    assert json.loads(json_dumps({"values": {"b", "a"}})) == {"values": ["a", "b"]}


def test_electron_serializer_recurses_into_pydantic_models() -> None:
    assert serialize(ModelWithSet(values={"b", "a"})) == {"values": ["a", "b"]}
