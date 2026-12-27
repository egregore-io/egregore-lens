"""Ticket writes must validate stored targets even for association-only IDs."""

import pytest

from lens import schemas
from lens.domains.projects.action_items import _write_transaction
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_action_columns import (
    _create,
    _FakeHandle,
    _project,
    _run,
    events,  # noqa: F401
)

pytestmark = pytest.mark.usefixtures("events")


def invoke(method, body):
    return _run(getattr(ProjectsService(), method)(body, _FakeHandle()))


def mark_general(item_id):
    # Simulate old rows created before the shape boundary existed.
    with _write_transaction() as conn:
        conn.execute(
            "UPDATE action_items SET item_json = json_set(item_json, '$.metadata', json(?)) WHERE id = ?",
            ('{"workShape":"general"}', item_id),
        )


@pytest.mark.parametrize(
    "operation", ["delete", "group", "document", "list", "source", "target"]
)
def test_ticket_commands_reject_general_item(operation):
    project = _project("Example")
    general = _create(
        "Reminder", egregoreProjectId=project, metadata={"workShape": "general"}
    )
    ticket = _create("Issue", egregoreProjectId=project)
    with pytest.raises(ValueError, match="lens-cmd task-board"):
        if operation == "delete":
            invoke("action_item_delete", schemas.ActionItemDeleteArgs(id=general.id))
        elif operation == "group":
            invoke(
                "action_items_group_into_story",
                schemas.ActionItemsGroupIntoStoryArgs(
                    project_id=project, title="Story", item_ids=[ticket.id, general.id]
                ),
            )
        elif operation == "document":
            invoke(
                "action_item_document_add",
                schemas.ActionItemDocumentAddArgs(
                    item_id=general.id, kind="url", target="https://example.org"
                ),
            )
        elif operation == "list":
            invoke(
                "action_item_associations_list",
                schemas.ActionItemAssociationsListArgs(item_id=general.id),
            )
        else:
            invoke(
                "action_item_link_add",
                schemas.ActionItemLinkAddArgs(
                    source_item_id=general.id if operation == "source" else ticket.id,
                    target_item_id=ticket.id if operation == "source" else general.id,
                    kind="blocks",
                ),
            )


@pytest.mark.parametrize("operation", ["remove", "preview"])
def test_document_id_cannot_hide_general_item(operation):
    item = _create("Document owner")
    doc = invoke(
        "action_item_document_add",
        schemas.ActionItemDocumentAddArgs(
            item_id=item.id, kind="url", target="https://example.org"
        ),
    )
    mark_general(item.id)
    with pytest.raises(ValueError, match="lens-cmd task-board"):
        if operation == "remove":
            invoke(
                "action_item_document_remove",
                schemas.ActionItemDocumentRemoveArgs(id=doc.id),
            )
        else:
            invoke(
                "action_item_document_read_image",
                schemas.ActionItemDocumentReadImageArgs(document_id=doc.id),
            )


@pytest.mark.parametrize("kind", ["blocks", "supersedes"])
@pytest.mark.parametrize("operation", ["update", "remove"])
def test_link_id_cannot_hide_general_endpoint(kind, operation):
    source, target = _create("Source"), _create("Target")
    link = invoke(
        "action_item_link_add",
        schemas.ActionItemLinkAddArgs(
            source_item_id=source.id, target_item_id=target.id, kind=kind
        ),
    )
    mark_general(target.id)
    with pytest.raises(ValueError, match="lens-cmd task-board"):
        if operation == "remove":
            invoke(
                "action_item_link_remove", schemas.ActionItemLinkRemoveArgs(id=link.id)
            )
        else:
            invoke(
                "action_item_link_update",
                schemas.ActionItemLinkUpdateArgs(id=link.id, kind="causes"),
            )
