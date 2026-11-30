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


@pytest.mark.asyncio
async def test_mcp_run_does_not_eagerly_construct_services(monkeypatch):
    called = []

    def fail_ensure():
        called.append(True)
        raise AssertionError("_run() must not eagerly construct services at startup")

    class FakeStdio:
        async def __aenter__(self):
            return ("read", "write")

        async def __aexit__(self, *_args):
            return None

    ran = []

    async def fake_server_run(read_stream, write_stream, init_opts):
        ran.append((read_stream, write_stream))

    monkeypatch.setattr(mcp_server, "_ensure_services", fail_ensure)
    monkeypatch.setattr(mcp_server, "stdio_server", lambda: FakeStdio())
    monkeypatch.setattr(mcp_server.server, "run", fake_server_run)

    await mcp_server._run()

    assert called == []
    assert ran == [("read", "write")]


def test_mcp_idle_and_readonly_tools_never_import_egregore_or_full_runtime(tmp_path):
    """Verify in a fresh isolated Python process that importing/starting lens.mcp.server
    and running logs.* or explicit-session read tools never imports egregore or
    lens.runtime.app (T-610)."""
    import json
    import os
    import subprocess
    import sys

    from lens.runtime.tests._isolation import ROOT_ENV_VARS, SRC_ROOT

    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(tmp_path / "home"),
        "PYTHON_DOTENV_DISABLED": "1",
    }
    for var in ROOT_ENV_VARS:
        env[var] = str(tmp_path / "roots" / var.lower())

    script = """
import asyncio, json, sys
sys.path.insert(0, %r)
from lens.mcp import server

async def main():
    tools = await server.handle_list_tools()
    logs_res = await server.run_tool("lens_logs_sources", {})
    sess_res = await server.run_tool("lens_session_events", {"session_id": "s-readonly"})
    return {
        "tool_count": len(tools),
        "logs_ok": logs_res["ok"],
        "sess_ok": sess_res["ok"],
        "egregore_loaded": "egregore" in sys.modules,
        "runtime_app_loaded": "lens.runtime.app" in sys.modules,
        "services_ready": server._SERVICES_READY,
        "constructed_domains": sorted(server._CONSTRUCTED_DOMAINS),
    }

print(json.dumps(asyncio.run(main())))
""" % (str(SRC_ROOT),)

    proc = subprocess.run(
        [sys.executable, "-I", "-B", "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    data = json.loads(proc.stdout.strip().splitlines()[-1])
    assert data["tool_count"] >= 16
    assert data["logs_ok"] is True
    assert data["sess_ok"] is True
    assert data["egregore_loaded"] is False
    assert data["runtime_app_loaded"] is False
    assert data["services_ready"] is False
    assert data["constructed_domains"] == ["logs", "sessions"]


def test_mcp_ensure_command_service_falls_back_to_full_services_for_live_or_unscoped_commands(monkeypatch):
    full_calls = []

    monkeypatch.setattr(mcp_server, "_SERVICES_READY", False)
    monkeypatch.setattr(mcp_server, "_CONSTRUCTED_DOMAINS", set())
    monkeypatch.setattr(mcp_server, "_ensure_services", lambda: full_calls.append(True))

    # Live turn command needs full services.
    mcp_server._ensure_command_service("sessions.send_message", {"content": "hi", "session_id": "s1"})
    assert len(full_calls) == 1

    # Read-only session command WITHOUT session_id needs appspace current_session_id -> full services.
    mcp_server._ensure_command_service("sessions.get_lens_ui_projection", {})
    assert len(full_calls) == 2

    # Whitespace-only session_id also falls back to full services.
    mcp_server._ensure_command_service("sessions.get_pact_stream", {"session_id": "   "})
    assert len(full_calls) == 3
