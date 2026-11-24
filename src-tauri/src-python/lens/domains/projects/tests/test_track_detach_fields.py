"""Board split (a), Bravo 2026-11-24: the feature changed how deleting a track
detaches its tasks (a field patch of the stored item). The detach writes only
the track and the update time: the status (a column id), the completion, the
story parent and every unrelated stored byte, a key this version does not
know included, are kept, and the SQL mirrors agree."""
from __future__ import annotations

import json
from typing import Any

from lens.domains.projects.tests.test_action_tracks import (  # noqa: F401 - fixture
    _FakeHandle,
    _create,
    _db,
    _delete,
    _project,
    _run,
    events,
)


def _item(project_id: str, track_id: str, **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    item = ActionItem(id="", egregoreProjectId=project_id, trackId=track_id, createdAt=1, updatedAt=1, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _rows(tmp_path) -> dict[str, tuple[dict[str, Any], tuple[Any, ...]]]:
    conn = _db(tmp_path)
    try:
        return {
            str(row[0]): (json.loads(row[1]), tuple(row[2:]))
            for row in conn.execute(
                "SELECT id, item_json, status, completed_at, track_id, updated_at FROM action_items ORDER BY id"
            ).fetchall()
        }
    finally:
        conn.close()


def test_deleting_a_track_detaches_its_tasks_and_keeps_every_other_field(tmp_path, events):
    project = _project("Detach")
    track = _create(project.id, "Build")
    story = _item(project.id, track.id, title="Story", status="in_review", description="Why", priority="high",
                  labels=["ui"], acceptance_criteria="It works", dueDate="2026-12-01")
    subtask = _item(project.id, track.id, title="Subtask", status="done", parent_id=story.id)
    other = _item(project.id, None, title="Elsewhere", status="blocked")  # type: ignore[arg-type]
    # A key this version does not know, stored as another version wrote it.
    conn = _db(tmp_path)
    try:
        payload = json.loads(conn.execute("SELECT item_json FROM action_items WHERE id = ?", (story.id,)).fetchone()[0])
        payload["futureField"] = {"kept": True}
        conn.execute("UPDATE action_items SET item_json = ? WHERE id = ?", (json.dumps(payload), story.id))
        conn.commit()
    finally:
        conn.close()
    before = _rows(tmp_path)

    result = _delete(track.id)

    assert result.cleared_task_count == 2
    after = _rows(tmp_path)
    for item_id in (story.id, subtask.id):
        old_json, (old_status, old_completed, _old_track, _old_updated) = before[item_id]
        new_json, (new_status, new_completed, new_track, _new_updated) = after[item_id]
        changed = {key for key in {*old_json, *new_json} if old_json.get(key) != new_json.get(key)}
        assert changed <= {"trackId", "updatedAt"}, changed
        assert new_json.get("trackId") is None and new_track is None
        assert (new_status, new_completed) == (old_status, old_completed)
    assert after[story.id][0]["futureField"] == {"kept": True}
    assert after[subtask.id][0]["parent_id"] == story.id
    assert after[subtask.id][1][1] is not None  # the done subtask's completion is kept
    assert after[other.id] == before[other.id]
