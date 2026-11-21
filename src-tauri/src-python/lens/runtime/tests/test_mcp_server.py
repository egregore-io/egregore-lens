import pytest

from lens.mcp import server as mcp_server
from lens.runtime.tests._isolation import run_isolated


@pytest.mark.asyncio
async def test_mcp_lists_runtime_debug_tools():
    tools = await mcp_server.handle_list_tools()
    names = {tool.name for tool in tools}

    assert "lens_start_turn" in names
    assert "lens_inject" in names
    assert "lens_turn_status" in names
    assert "lens_logs_search" in names


def test_mcp_turn_status_uses_runtime_appspace_current_session(tmp_path):
    # Constructs the real services, so it runs in an isolated child process
    # (see _isolation): set current_session_id, run lens_turn_status, restore.
    child = run_isolated("mcp_turn_status", tmp_path / "run")
    assert child.home_changes == []
    result = child.result["scenario"]["run_tool"]

    assert result["ok"] is True
    assert result["result"]["session_id"] == "s-mcp"
    assert result["result"]["has_agent"] is False


@pytest.mark.asyncio
async def test_mcp_start_turn_dispatches_current_send_command(monkeypatch):
    calls = []

    async def fake_dispatch(command, args):
        calls.append((command, args))
        return {"task_id": "turn-1"}

    monkeypatch.setattr(mcp_server, "_dispatch_command", fake_dispatch)

    result = await mcp_server.run_tool(
        "lens_start_turn",
        {
            "message": "hello",
            "session_id": "s1",
            "mode": "stream",
            "queue_source": "mcp",
        },
    )

    assert result["ok"] is True
    assert result["result"] == {"task_id": "turn-1"}
    assert calls == [
        (
            "sessions.send_message",
            {
                "content": "hello",
                "session_id": "s1",
                "mode": "stream",
                "queue_source": "mcp",
            },
        )
    ]


@pytest.mark.asyncio
async def test_mcp_inject_dispatches_current_runtime_command(monkeypatch):
    calls = []

    async def fake_dispatch(command, args):
        calls.append((command, args))
        return {"queued": True, "in_flight": False, "priority": "now"}

    monkeypatch.setattr(mcp_server, "_dispatch_command", fake_dispatch)

    result = await mcp_server.run_tool(
        "lens_inject",
        {"text": "wake", "priority": "now", "session_id": "s2"},
    )

    assert result["ok"] is True
    assert calls == [
        (
            "sessions.inject_message",
            {"text": "wake", "priority": "now", "session_id": "s2"},
        )
    ]


@pytest.mark.asyncio
async def test_mcp_logs_search_dispatches_logs_command(monkeypatch):
    calls = []

    async def fake_dispatch(command, args):
        calls.append((command, args))
        return {"lines": [], "truncated": False}

    monkeypatch.setattr(mcp_server, "_dispatch_command", fake_dispatch)

    result = await mcp_server.run_tool(
        "lens_logs_search",
        {"pattern": "session.turn.started", "session_id": "s3", "limit": 25},
    )

    assert result["ok"] is True
    assert calls == [
        (
            "logs.search",
            {"pattern": "session.turn.started", "session_id": "s3", "limit": 25},
        )
    ]
