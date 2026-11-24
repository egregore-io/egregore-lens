import sqlite3

import pytest
from lens.domains.projects.tests.test_action_columns import _create, _list, _update, events


def test_unchanged_legacy_parent_in_whole_item_edit(tmp_path, events):
    parent, child = _create("Story"), _create("Slice")
    stored = " " + parent.id + " "
    with sqlite3.connect(tmp_path / "ui-cache.sqlite3") as conn:
        conn.execute(
            "UPDATE action_items SET parent_id=?, item_json=json_set(item_json, '$.parent_id', ?) WHERE id=?",
            (stored, stored, child.id),
        )
    snapshot = _list()[child.id]
    updated = _update(child.id, {**snapshot.model_dump(), "title": "Renamed"})
    assert updated.parent_id == stored
    assert "parentChanged" not in events[-1][1]


def test_explicit_null_status_refuses_whole_edit(events):
    item = _create("Before")
    before = len(events)
    with pytest.raises(RuntimeError, match="unknown column"):
        _update(item.id, {"status": None, "title": "After"})
    assert _list()[item.id].title == "Before"
    assert len(events) == before
