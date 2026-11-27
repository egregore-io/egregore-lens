"""The update door's optional expected-project precondition (board successor 4,
Bravo 2026-11-24): a project-scoped automation (the plan-comment sync) asserts
the project it expects INSIDE the update transaction, before any mutation or
event. A ticket now in another project (or with none, or the reverse) is
refused with a clear code; nothing is written and nothing is emitted."""

import pytest
from lens.domains.projects.tests.test_action_columns import _create, _list, _project, _run, _FakeHandle, events


def _update_expecting(item_id, patch, expected):
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(
        ActionItemUpdateArgs(id=item_id, patch=patch, expected_project_id=expected), _FakeHandle()))


def test_a_ticket_moved_to_another_project_refuses_the_expected_projects_write(events):
    p1, p2 = _project("One"), _project("Two")
    item = _create("Ticket", egregoreProjectId=p1)
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    _run(action_item_update_impl(ActionItemUpdateArgs(id=item.id, patch={"egregoreProjectId": p2}), _FakeHandle()))
    before = len(events)
    with pytest.raises(RuntimeError, match="action_item_project_mismatch") as raised:
        _update_expecting(item.id, {"status": "done"}, p1)
    assert getattr(raised.value, "code", None) == "action_item_project_mismatch"
    assert _list()[item.id].status != "done"
    assert _list()[item.id].egregoreProjectId == p2
    assert len(events) == before


def test_an_explicit_no_project_expectation_is_checked_too(events):
    p1 = _project("One")
    loose = _create("Loose")
    owned = _create("Owned", egregoreProjectId=p1)
    assert _update_expecting(loose.id, {"title": "Loose kept"}, "").title == "Loose kept"
    with pytest.raises(RuntimeError, match="action_item_project_mismatch"):
        _update_expecting(owned.id, {"title": "Not here"}, "")
    assert _list()[owned.id].title == "Owned"


def test_the_expected_project_writes_as_before(events):
    p1 = _project("One")
    item = _create("Ticket", egregoreProjectId=p1)
    assert _update_expecting(item.id, {"status": "done"}, p1).status == "done"


def test_no_expectation_keeps_the_door_unchanged(events):
    p1, p2 = _project("One"), _project("Two")
    item = _create("Ticket", egregoreProjectId=p1)
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    moved = _run(action_item_update_impl(ActionItemUpdateArgs(id=item.id, patch={"egregoreProjectId": p2}), _FakeHandle()))
    assert moved.egregoreProjectId == p2


def test_a_review_write_checks_the_displayed_version_and_records_feedback_atomically(events):
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    item = _create("Design")
    def review(stamp, note):
        return _run(action_item_update_impl(ActionItemUpdateArgs(
            id=item.id, patch={"status": "in_progress"}, expected_updated_at=stamp, update_note=note,
        ), _FakeHandle()))
    changed = review(item.updatedAt, "Please adjust the layout.")
    assert changed.latestUpdate.body == "Please adjust the layout."
    assert changed.updatedAt > item.updatedAt
    before = len(events)
    with pytest.raises(RuntimeError, match="changed"):
        review(item.updatedAt, "Old answer")
    assert _list()[item.id].latestUpdate.body == "Please adjust the layout."
    with pytest.raises((RuntimeError, ValueError), match="500"):
        review(changed.updatedAt, "x" * 501)
    assert _list()[item.id].updatedAt == changed.updatedAt
    assert len(events) == before
