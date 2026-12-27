"""The terminal identity adapter invokes only the bounded daemon-backed read CLI."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from lens_nexus_plugin.terminal import local_agent


def test_local_terminal_read_preserves_selector_and_uses_read_only_cli(monkeypatch):
    async def check():
        stdout = asyncio.StreamReader()
        expected = {"agent":{"agentId":"a_one"},"runtimes":[]}
        stdout.feed_data(json.dumps(expected).encode())
        stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        process = SimpleNamespace(stdout=stdout, stderr=stderr, returncode=0, wait=AsyncMock(return_value=0))
        spawn = AsyncMock(return_value=process)
        monkeypatch.setattr(local_agent, "resolve_nexus_executable", lambda **_kw: "/opt/nexus/bin/nexus")
        monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
        assert await local_agent.read_local_terminal_agent("--not-an-option") == expected
        assert spawn.call_args.args == ("/opt/nexus/bin/nexus","--json","agents","show","--","--not-an-option")
        assert "env" not in spawn.call_args.kwargs  # preserve host credentials; never impersonate
    asyncio.run(check())


def test_local_terminal_read_kills_oversize_response(monkeypatch):
    async def check():
        stdout = asyncio.StreamReader(limit=local_agent._MAX_AGENT_BYTES + 1)
        stdout.feed_data(b"x" * (local_agent._MAX_AGENT_BYTES + 1))
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        killed = []
        process = SimpleNamespace(stdout=stdout, stderr=stderr, returncode=None, kill=lambda:killed.append(True), wait=AsyncMock(return_value=-9))
        monkeypatch.setattr(local_agent, "resolve_nexus_executable", lambda **_kw: "/opt/nexus/bin/nexus")
        monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
        with pytest.raises(ValueError, match="exceeds"):
            await local_agent.read_local_terminal_agent("a_one")
        assert killed == [True]
        process.wait.assert_awaited_once()
    asyncio.run(check())


def test_local_terminal_read_cancellation_reaps_its_process(monkeypatch):
    async def check():
        started = asyncio.Event()
        process = SimpleNamespace(stdout=asyncio.StreamReader(), stderr=asyncio.StreamReader(), returncode=None,
            kill=lambda:started.set(), wait=AsyncMock(return_value=-9))
        spawn = AsyncMock(return_value=process)
        monkeypatch.setattr(local_agent, "resolve_nexus_executable", lambda **_kw: "/opt/nexus/bin/nexus")
        monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
        task = asyncio.create_task(local_agent.read_local_terminal_agent("a_one"))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert started.is_set()
        process.wait.assert_awaited_once()
    asyncio.run(check())
