import pytest

from lens.mcp import server as mcp_server


@pytest.mark.asyncio
async def test_mcp_lists_runtime_debug_tools():
    tools = await mcp_server.handle_list_tools()
    names = {tool.name for tool in tools}

    assert "lens_start_turn" in names
    assert "lens_inject" in names
    assert "lens_turn_status" in names
    assert "lens_logs_search" in names


@pytest.mark.asyncio
async def test_mcp_turn_status_uses_runtime_appspace_current_session():
    from egregore import appspace

    mcp_server._ensure_services()
    previous = appspace.current.store.get("current_session_id")
    appspace.current.store["current_session_id"] = "s-mcp"
    try:
        result = await mcp_server.run_tool("lens_turn_status", {})
    finally:
        if previous is None:
            appspace.current.store.pop("current_session_id", None)
        else:
            appspace.current.store["current_session_id"] = previous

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
