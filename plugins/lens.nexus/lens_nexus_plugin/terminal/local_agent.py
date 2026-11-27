"""Bounded local daemon identity read through Nexus's existing read-only CLI."""
from __future__ import annotations

import asyncio
import json

_MAX_AGENT_BYTES = 1024 * 1024


async def read_local_terminal_agent(selector: str) -> dict:
    """Read daemon-owned agent/runtime identity without Gateway or DB access.

    Keep the host's existing CLI caller credentials. Never mint or replace an
    identity and never run `attach`, whose name path may revive a runtime.
    """
    process = await asyncio.create_subprocess_exec(
        "nexus", "--json", "agents", "show", "--", selector,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=_MAX_AGENT_BYTES + 1,
    )
    try:
        async with asyncio.timeout(3):
            assert process.stdout is not None
            try:
                raw = await process.stdout.readexactly(_MAX_AGENT_BYTES + 1)
            except asyncio.IncompleteReadError as error:
                raw = error.partial
            if len(raw) > _MAX_AGENT_BYTES:
                raise ValueError("local terminal identity response exceeds its limit")
            if await process.wait() != 0:
                raise ValueError("local daemon could not resolve the terminal agent")
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise ValueError("invalid local terminal identity response")
            return result
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
