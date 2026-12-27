"""General Action Board CLI projected from the bundled MCP manifest."""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import re


_TOOLS = {
    "list": "list_items",
    "get": "get_item",
    "create": "create_item",
    "update": "update_item",
    "label": "label_item",
    "close": "close_item",
    "comment": "comment_item",
    "add-update": "add_update",
    "link": "link_item",
    "delete": "delete_item",
    "request-attention": "request_attention",
    "resolve-attention": "resolve_attention",
}


def _manifest():
    path = (
        Path(__file__).resolve().parents[3]
        / "plugins/lens.action-board/lens-plugin.json"
    )
    return {
        tool["id"]: tool
        for tool in json.loads(path.read_text(encoding="utf-8"))["contributes"][
            "agentTools"
        ]
    }


def add_parser(plugins):
    group = plugins.add_parser(
        "task-board", help="General action items and operator attention",
        description="For tickets, use lens-cmd projects ticket."
    )
    verbs = group.add_subparsers(dest="verb", required=True)
    try:
        tools = _manifest()
    except (OSError, KeyError, ValueError):
        group.set_defaults(board_fields=None)
        for verb in _TOOLS:
            verbs.add_parser(verb)
        return
    for verb, tool_id in _TOOLS.items():
        spec = tools[tool_id]["inputSchema"]
        parser = verbs.add_parser(
            verb,
            description="General action items only. Use lens-cmd projects ticket for tickets.",
        )
        fields = []
        for key, field in spec["properties"].items():
            if key == "workShape" or (tool_id == "create_item" and key == "type"):
                continue
            fields.append(key)
            if key == "itemId":
                parser.add_argument("itemId", metavar="ITEM")
                continue
            option = "--" + re.sub(r"([A-Z])", r"-\1", key).lower()
            kwargs = dict(
                dest=key, required=key in spec.get("required", ()), default=None
            )
            kind = field["type"]
            if kind == "boolean":
                kwargs["action"] = argparse.BooleanOptionalAction
            elif kind == "array":
                kwargs.update(action="append", help="Repeat for multiple values")
            elif kind == "object":
                kwargs.update(type=json.loads, metavar="JSON")
            elif kind == "integer":
                kwargs["type"] = int
            if field.get("enum"):
                kwargs["choices"] = field["enum"]
            parser.add_argument(option, **kwargs)
        parser.add_argument(
            "--who",
            dest="legacy_who",
            help="Deprecated. Identity is determined by Lens.",
        )
        parser.set_defaults(board_fields=fields)


async def execute(args, client):
    if args.board_fields is None:
        raise ValueError(
            "The task-board manifest is missing from the installed release"
        )
    fields = {
        key: getattr(args, key)
        for key in args.board_fields
        if getattr(args, key) is not None
    }
    if args.legacy_who is not None and not args.legacy_who.strip():
        raise ValueError("--who cannot be blank")
    result = await client.invoke(
        "task_board.invoke", {"verb": args.verb, "fields": fields}
    )
    print(json.dumps(result, ensure_ascii=False))


async def invoke(request, app_handle, pid):
    """Allowlisted socket door into the same registry, permission checks and handlers as MCP."""
    from lens.domains.projects.ticket_caller import identify
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens.plugin.tools import default_tool_registry

    if set(request) != {"verb", "fields"} or not isinstance(
        request.get("fields"), dict
    ):
        raise ValueError("Invalid task-board command")
    verb = request["verb"]
    if not isinstance(verb, str) or verb not in _TOOLS or pid <= 0:
        raise ValueError("Unknown task-board command or missing socket peer")
    tool = _TOOLS[verb]
    fields = dict(request["fields"])
    if "workShape" in fields or (tool == "create_item" and "type" in fields):
        raise ValueError("Use lens-cmd projects ticket for ticket-shaped work")
    if not tool.endswith("_attention"):
        fields["workShape"] = "general"
    try:
        actor, role = await asyncio.to_thread(identify, pid, False)
    except ValueError:
        # The socket has already verified same UID. Keep an unmatched desktop
        # process distinct from the operator and all registered agent identities.
        actor, role = "local-cli", "agent"
    response = await default_tool_registry().call_tool(
        f"action_board__{tool}",
        fields,
        PluginToolCaller(agent_id=actor, name=actor, role=role),
        app_handle=app_handle,
    )
    return response["structuredContent"]
