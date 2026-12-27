"""Exercise the packaged task-board parser, live socket and real plugin registry."""

from __future__ import annotations

import json
import re

import pytest

from lens.domains.projects import ticket_caller
from lens.domains.projects.tests.test_ticket_cli_socket import run
from lens.plugin.tools import set_default_tool_registry
from .test_plugin_tools import action_board_registry, isolated_env


@pytest.mark.asyncio
async def test_general_commands_through_running_lens(
    action_board_registry, run, monkeypatch
):
    monkeypatch.setattr(
        ticket_caller, "identify", lambda pid, service: ("a_local", "agent")
    )
    set_default_tool_registry(action_board_registry)
    try:

        async def task(*words):
            return json.loads(await run("task-board", *words, ticket=False))

        assert (await task("list"))["total"] == 0
        created = await task(
            "create", "--title", "Buy groceries", "--due-date", "2027-01-01"
        )
        ref = created["item"]["ref"]
        assert created["item"]["metadata"]["workShape"] == "general"
        assert "task-board" in await run("show", ref, refused=True)
        ticket = await run(
            "create",
            "--title",
            "Shipping",
            "--project",
            "Desk",
            "--type",
            "feature",
            stdin="Ship when tests pass",
        )
        ticket_ref = re.search(r"T-\d+", ticket).group()
        assert "projects ticket" in await run(
            "task-board", "get", ticket_ref, ticket=False, refused=True
        )
        assert "projects ticket" in await run(
            "task-board",
            "link",
            ref,
            "--target-item-id",
            ticket_ref,
            ticket=False,
            refused=True,
        )
        assert (await task("list"))["total"] == 1
        assert (await task("get", ref))["item"]["dueDate"] == "2027-01-01"
        assert (await task("update", ref, "--title", "Buy food"))["item"][
            "title"
        ] == "Buy food"
        assert (await task("label", ref, "--action", "add", "--label", "food"))["item"][
            "labels"
        ] == ["food"]
        await task("comment", ref, "--body", "Remember the list")
        await task("add-update", ref, "--kind", "note", "--body", "one item left")
        await task(
            "link",
            ref,
            "--document-kind",
            "url",
            "--target",
            "https://example.org/list",
        )
        assert (await task("close", ref, "--note", "Purchased"))[
            "disposition"
        ] == "done"
        attention = await task(
            "request-attention",
            "--reason",
            "Choose a store",
            "--type",
            "decision",
            "--link",
            "lens://board",
        )
        assert (await task("resolve-attention", "--id", attention["item"]["id"]))[
            "cleared"
        ]
        assert (await task("delete", ref, "--delete-threads"))["deleted"]
        assert (await task("list"))["total"] == 0
    finally:
        set_default_tool_registry(None)


@pytest.mark.asyncio
async def test_mcp_ticket_and_task_board_scopes(action_board_registry, run):
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens.plugin.tools import PluginToolError

    async def create(**fields):
        response = await action_board_registry.call_tool(
            "action_board__create_item",
            fields,
            PluginToolCaller(agent_id="a_local", name="builder"),
        )
        return response["structuredContent"]["item"]

    for args, reason in (
        (dict(type="bug", title="Report"), "Desk"),
        (dict(type="bug", title="Report", projectId="   "), "Desk"),
        (dict(type="bug", title="Report", projectId="Desx"), "Desk"),
        (dict(type="bug", title="  ", projectId="Desk"), "title"),
        (dict(title="Report", projectId="Desk"), "type"),
    ):
        with pytest.raises(PluginToolError, match=reason):
            await create(**args)

    ticket = await create(type="bug", title="Main", projectId="Desk")
    child = await create(type="feature", title="Child", parentId=ticket["ref"])
    assert child["egregoreProjectId"] == ticket["egregoreProjectId"]
    assert child["metadata"]["ticketType"] == "feature"
    general = await create(workShape="general", title="Shopping")
    assert general["metadata"]["workShape"] == "general"
    with pytest.raises(PluginToolError, match="task-board"):
        await create(type="issue", title="Subtask", parentId=general["id"])


@pytest.mark.asyncio
@pytest.mark.parametrize("project", [None, "Desk"])
async def test_general_parent_create_and_move(action_board_registry, run, monkeypatch, project):
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_local", "agent"))
    set_default_tool_registry(action_board_registry)
    try:
        async def item(*args):
            return json.loads(await run("task-board", *args, ticket=False))["item"]

        scope = ["--project-id", project] if project else []
        parent = await item("create", "--title", "Supplies", *scope)
        other = await item("create", "--title", "Travel", *scope)
        child = await item("create", "--title", "Charger", "--parent-id", parent["ref"])
        assert child["parent_id"] == parent["id"]
        moved = await item("update", child["ref"], "--parent-id", other["ref"])
        assert moved["parent_id"] == other["id"]
        linked = await run(
            "task-board", "link", parent["ref"], "--target-item-id", other["ref"],
            ticket=False,
        )
        assert json.loads(linked)["itemId"] == parent["id"]
        ticket = await run("create", "--title", "Billing", "--type", "bug",
                           "--project", "Desk", stdin="Fix invoice rounding")
        ref = re.search(r"T-\d+", ticket).group()
        for args in (("create", "--title", "Receipts"), ("update", child["ref"])):
            error = await run("task-board", *args, "--parent-id", ref, ticket=False, refused=True)
            assert "lens-cmd projects ticket" in error
        assert (await item("get", child["ref"]))["parent_id"] == other["id"]
    finally:
        set_default_tool_registry(None)
