"""Bounded local daemon identity read through Nexus's existing read-only CLI."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re

from lens_nexus_plugin.nexus_cli import NexusCliError, resolve_nexus_executable

_MAX_AGENT_BYTES = 1024 * 1024
_MAX_STDERR_BYTES = 8 * 1024
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class LocalTerminalAgentError(ValueError):
    """Plain-language error raised when the local Nexus CLI cannot resolve a terminal agent."""


def _format_cli_error(stderr_raw: bytes, stdout_raw: bytes, returncode: int) -> str:
    detail = ""
    for raw in (stderr_raw, stdout_raw):
        text = _ANSI_RE.sub("", raw.decode("utf-8", errors="replace")).strip()
        if not text:
            continue
        if raw is stdout_raw:
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    err = parsed.get("error")
                    if isinstance(err, dict) and isinstance(err.get("message"), str) and err["message"].strip():
                        detail = err["message"].strip()
                        break
                    if isinstance(parsed.get("message"), str) and parsed["message"].strip():
                        detail = parsed["message"].strip()
                        break
            except ValueError:
                pass
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if lines:
            detail = " — ".join(lines[:2])
            break
    if detail:
        if len(detail) > 280:
            detail = detail[:277].rstrip() + "..."
        return f"Could not inspect the local terminal agent: {detail}"
    return f"Could not inspect the local terminal agent (nexus exited with code {returncode})."


async def _read_bounded(stream: asyncio.StreamReader | None, limit: int) -> tuple[bytes, bool]:
    if stream is None:
        return b"", False
    try:
        data = await stream.readexactly(limit + 1)
        return data[:limit], True
    except asyncio.IncompleteReadError as error:
        return error.partial, False


async def read_local_terminal_agent(
    selector: str,
    *,
    nexus_home: Path | None = None,
) -> dict:
    """Read daemon-owned agent/runtime identity without Gateway or DB access.

    Keep the host's existing CLI caller credentials. Never mint or replace an
    identity and never run `attach`, whose name path may revive a runtime.
    """
    try:
        nexus_bin = resolve_nexus_executable(nexus_home=nexus_home)
    except NexusCliError as error:
        raise LocalTerminalAgentError(str(error)) from error

    process = await asyncio.create_subprocess_exec(
        nexus_bin, "--json", "agents", "show", "--", selector,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=_MAX_AGENT_BYTES + 1,
    )
    try:
        async with asyncio.timeout(3):
            (raw, stdout_overflow), (err_raw, _stderr_overflow) = await asyncio.gather(
                _read_bounded(process.stdout, _MAX_AGENT_BYTES),
                _read_bounded(process.stderr, _MAX_STDERR_BYTES),
            )
            if stdout_overflow:
                raise LocalTerminalAgentError("local terminal identity response exceeds its limit")
            returncode = await process.wait()
            if returncode != 0:
                raise LocalTerminalAgentError(_format_cli_error(err_raw, raw, returncode))
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise LocalTerminalAgentError("invalid local terminal identity response")
            return result
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
