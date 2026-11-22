"""The Lens ask-user MCP server (C44): ``lens_ask_user`` and ``lens_reply_to_question``.

A separate, minimal stdio server, deliberately apart from the ``lens-mcp``
devtools server: an agent that may ask the user questions must not also get
turn-control and log tools. It never constructs Lens services, never opens a
data home and never blocks: each call is validated and answered at once.

How an agent gets it (outside Lens, not done by Lens): add it to that agent's
MCP configuration, e.g. for Claude Code

    {"mcpServers": {"lens": {"command": "<lens venv>/bin/python", "args": ["-m", "lens.mcp.ask_server"]}}}

or run the ``lens-ask-mcp`` script of an installed Lens environment.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import TextContent, Tool

from lens.mcp.ask_user import (
    ASK_USER_DESCRIPTION,
    ASK_USER_SCHEMA,
    ASK_USER_TOOL,
    REPLY_TO_QUESTION_DESCRIPTION,
    REPLY_TO_QUESTION_SCHEMA,
    REPLY_TO_QUESTION_TOOL,
    AskUserInputError,
    ask_user_result,
    reply_to_question_result,
    validate_ask_user,
    validate_reply_to_question,
)

server = Server("lens")


@server.list_tools()
async def handle_list_tools() -> list[Tool]:
    return [
        Tool(name=ASK_USER_TOOL, description=ASK_USER_DESCRIPTION, inputSchema=ASK_USER_SCHEMA),
        Tool(
            name=REPLY_TO_QUESTION_TOOL,
            description=REPLY_TO_QUESTION_DESCRIPTION,
            inputSchema=REPLY_TO_QUESTION_SCHEMA,
        ),
    ]


def run_tool(name: str, arguments: Any) -> dict[str, Any]:
    """Validate and answer one call. Raises AskUserInputError on bad input."""
    if name == ASK_USER_TOOL:
        return ask_user_result(validate_ask_user(arguments))
    if name == REPLY_TO_QUESTION_TOOL:
        return reply_to_question_result(validate_reply_to_question(arguments))
    raise AskUserInputError(f"unknown tool {name!r}")


@server.call_tool()
async def handle_call_tool(name: str, arguments: dict[str, Any]) -> list[TextContent]:
    # A raised error becomes an MCP error result whose text the agent reads.
    result = run_tool(name, arguments)
    return [TextContent(type="text", text=json.dumps(result, ensure_ascii=False))]


async def _run() -> None:
    async with stdio_server() as (read_stream, write_stream):
        await server.run(read_stream, write_stream, server.create_initialization_options())


def main() -> None:
    asyncio.run(_run())


if __name__ == "__main__":
    main()
