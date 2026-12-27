"""Shared ticket admission, project repair and work continuity."""

import pytest

from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_action_columns import (
    _create,
    _FakeHandle,
    _item,
    _list,
    _project,
    _run,
    events,  # noqa: F401
)
from lens.schemas import ActionItemCreateArgs, ActionItemUpdateArgs

pytestmark = pytest.mark.usefixtures("events")


def create(title="Example", project=None, ticket_type="issue", parent=None):
    metadata = {} if ticket_type is None else {"ticketType": ticket_type}
    fields = {} if project is None else {"egregoreProjectId": project}
    item = _item(title, metadata=metadata, parent_id=parent, **fields)
    return _run(
        ProjectsService().action_item_create(
            ActionItemCreateArgs(item=item), _FakeHandle()
        )
    )


@pytest.mark.parametrize(
    "title, project, kind, message",
    [
        ("Sample", "", "feature", "Lens"),
        ("Sample", "  ", "feature", "Lens"),
        ("Sample", "Lenx", "feature", "Lens"),
        (" ", "Lens", "feature", "title"),
        ("Sample", "Lens", None, "type"),
        ("Sample", "Lens", " ", "type"),
        ("Sample", "Lens", "bogus", "type"),
    ],
)
def test_create_refusal_is_atomic(title, project, kind, message):
    _project("Lens")
    with pytest.raises((RuntimeError, ValueError), match=message):
        create(title, project, kind)
    assert not _list()


def test_subtask_inherits_parent_project_and_type_is_projected():
    from lens.domains.board.store import get_item

    project = _project("Lens")
    parent = create(project="Lens")
    child = create("Child", parent=parent.id, ticket_type="bug")
    assert child.egregoreProjectId == project and child.project == "Lens"
    assert child.parent_id == parent.id
    assert get_item(child.id)["subtype"] == "bug"
    with pytest.raises((RuntimeError, ValueError), match="same project"):
        create("Other", _project("Elsewhere"), parent=parent.id)


def test_project_repair_cannot_clear_or_relabel_general_items():
    project = _project("Lens")
    item = _create("Legacy")

    def patch(target, fields):
        return _run(
            ProjectsService().action_item_update(
                ActionItemUpdateArgs(id=target.id, patch=fields), _FakeHandle()
            )
        )

    updated = patch(item, {"egregoreProjectId": project})
    assert updated.project == "Lens"
    with pytest.raises((ValueError, RuntimeError), match="project"):
        patch(item, {"egregoreProjectId": "  "})
    general = _create("Reminder", metadata={"workShape": "general"})
    with pytest.raises((ValueError, RuntimeError), match="task-board"):
        patch(general, {"metadata": {}, "title": "Oops"})


@pytest.mark.parametrize(
    "kind,target", [("branch", "fix/cache"), ("worktree", "/tmp/cache")]
)
def test_manual_work_link_roundtrips(kind, target):
    from lens.domains.board.attribution import _resolve_branch_continuity_conn
    from lens.domains.projects.action_items import _read_connection
    from lens.schemas.projects import TicketWorkLinkArgs

    item = create(project=_project("Lens"))
    body = TicketWorkLinkArgs(
        item_id=item.id,
        kind=kind,
        target=target,
        author="builder",
        expected_project_id=item.egregoreProjectId,
        expected_updated_at=item.updatedAt,
    )
    result = _run(ProjectsService().ticket_work_link(body, _FakeHandle()))
    assert result["toType"] == kind and result["toRef"] == target
    with _read_connection() as conn:
        assert _resolve_branch_continuity_conn(conn, **{kind: target})[0] == item.id


@pytest.mark.parametrize("projection", ["lens", ""])
def test_board_create_cannot_skip_project_or_type(projection):
    from lens.domains.board.service import BoardService, _AnyArgs

    project = _project("Lens")
    data = {"title": "Board", "type": "ticket", "projection": projection}
    if projection:
        data["item"] = _item("Board").model_dump()
    with pytest.raises((ValueError, RuntimeError), match="type"):
        _run(BoardService().item_create(_AnyArgs(**data), _FakeHandle()))
    if projection:
        data["item"]["metadata"] = {"ticketType": "issue"}
    else:
        data["subtype"] = "issue"
    with pytest.raises((ValueError, RuntimeError), match="project"):
        _run(BoardService().item_create(_AnyArgs(**data), _FakeHandle()))
    if projection:
        data["item"]["egregoreProjectId"] = project
    else:
        data["projectId"] = project
    result = _run(BoardService().item_create(_AnyArgs(**data), _FakeHandle()))
    assert result["title"] == "Board"


def test_general_items_are_excluded_from_ticket_dedupe_and_search():
    from lens.domains.projects.action_dedupe import load_ticket_records
    from lens.domains.projects.action_items import _read_connection
    from lens.domains.projects.ticket_search_index import _load_source_entries

    _create("Reminder", metadata={"workShape": "general"})
    valid = create(project=_project("Lens"))
    with _read_connection() as conn:
        assert {r.item_id for r in load_ticket_records(conn)} == {valid.id}
        assert {r.item_id for r in _load_source_entries(conn)} == {valid.id}


@pytest.mark.parametrize("explicit", ["", "  ", "\t"])
def test_explicit_blank_parent_or_project_is_not_inheritance(explicit):
    from lens.domains.board.service import BoardService, _AnyArgs

    project = _project("Lens")
    parent = create(project=project)
    with pytest.raises(ValueError, match="project"):
        create("Child", project=explicit, parent=parent.id)
    with pytest.raises(ValueError, match="parent"):
        create("Child", project=project, parent=explicit)
    with pytest.raises(ValueError, match="project"):
        _run(
            BoardService().item_create(
                _AnyArgs(
                    title="Child",
                    subtype="issue",
                    parentId=parent.id,
                    projectId=explicit,
                ),
                _FakeHandle(),
            )
        )
    assert set(_list()) == {parent.id}


def test_subtask_project_mismatch_precedes_dedupe_and_preserves_targets():
    from lens.schemas import ActionItemDedupeResolution

    parent = create(project=_project("Lens"))
    child = _item(
        "Child",
        egregoreProjectId=_project("Other"),
        metadata={"ticketType": "issue"},
        parent_id=parent.id,
    )
    with pytest.raises((ValueError, RuntimeError), match="same project"):
        _run(
            ProjectsService().action_item_create(
                ActionItemCreateArgs(
                    item=child,
                    dedupe_resolution=ActionItemDedupeResolution(
                        action="add_update", target_item_id=parent.id
                    ),
                ),
                _FakeHandle(),
            )
        )
    assert _list()[parent.id].updateCount == 0


@pytest.mark.parametrize("reverse", [False, True])
def test_work_reattribution_refuses_general_item_on_either_side(reverse):
    from lens.domains.board.attribution import _resolve_branch_continuity_conn
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.board.store import add_link
    from lens.domains.projects.action_items import _read_connection

    ticket = create(project=_project("Lens"))
    general = _create("Reminder", metadata={"workShape": "general"})
    source, dest = (general, ticket) if reverse else (ticket, general)
    link = add_link(
        from_id=source.id, kind="implemented_in", to_type="branch", to_ref="fix/tasks"
    )
    for args in (
        {"linkId": link["id"]},
        {"toRef": "fix/tasks", "fromItemRef": source.ref},
    ):
        result = _run(
            BoardService().link_reattribute(
                _AnyArgs(toItemRef=dest.ref, **args), _FakeHandle()
            )
        )
        assert result["ok"] is False and "task-board" in result["message"]
        with _read_connection() as conn:
            assert (
                _resolve_branch_continuity_conn(conn, branch="fix/tasks")[0]
                == source.id
            )
