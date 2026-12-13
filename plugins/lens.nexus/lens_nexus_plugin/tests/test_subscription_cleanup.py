import asyncio
import json
import os
import sys

import pytest

from lens_nexus_plugin import subscription_cleanup as sub


MESSAGES = [{"role": "system", "content": "Clean text."},
            {"role": "user", "content": "<transcript>private sample</transcript>"}]


@pytest.mark.parametrize("provider", ["codex", "claude"])
def test_cleanup_disposable_text_only(monkeypatch, provider):
    monkeypatch.setenv("OPENAI_API_KEY", "dummy")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "dummy")
    original = asyncio.create_subprocess_exec
    paths = []

    async def fake(*args, **kwargs):
        assert args[0] == provider
        assert "private sample" not in repr(args)
        assert not any("API_KEY" in k for k in kwargs["env"])
        paths.append(kwargs["cwd"])
        assert not os.listdir(paths[-1])
        if provider == "codex":
            assert {"--ephemeral", "--ignore-user-config", "read-only", "shell_tool",
                    "plugins", "apps", "hooks", "unified_exec"} <= set(args)
            output = '\n'.join(json.dumps(event) for event in [
                {"type": "thread.started"}, {"type": "turn.started"},
                {"type": "item.completed", "item": {"type": "agent_message", "text": "Clean!"}},
                {"type": "turn.completed"}])
        else:
            assert {"--restricted", "--strict-mcp-config", "--no-session-persistence"} <= set(args)
            assert args[args.index("--tools") + 1] == ""
            output = json.dumps({"type": "result", "subtype": "success", "is_error": False,
                                 "result": "Clean!", "num_turns": 1})
        script = f"import sys; assert 'private sample' in sys.stdin.read(); print({output!r})"
        return await original(sys.executable, "-c", script, **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake)
    assert asyncio.run(sub.cleanup(provider, MESSAGES)) == "Clean!"
    assert not os.path.exists(paths[0])


@pytest.mark.parametrize("provider,output", [
    ("codex", '{"type":"item.started","item":{"type":"command_execution"}}'),
    ("codex", '{"type":"turn.failed"}'),
    ("codex", '{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}'),
    ("claude", '{"type":"result","subtype":"success","is_error":true,"result":"failure"}'),
    ("claude", "malformed")])
def test_reject_non_text_or_incomplete(provider, output):
    with pytest.raises(ValueError):
        sub._text(provider, output.encode())


def test_timeout_reaps_process(monkeypatch):
    original = asyncio.create_subprocess_exec
    children = []

    async def fake(*args, **kwargs):
        proc = await original(sys.executable, "-c", "import time; time.sleep(60)", **kwargs)
        children.append(proc)
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake)
    monkeypatch.setattr(sub, "TIMEOUT", 0.2)
    with pytest.raises(TimeoutError):
        asyncio.run(sub.cleanup("codex", MESSAGES))
    assert children[0].returncode is not None


def test_no_other_cli():
    with pytest.raises(ValueError):
        asyncio.run(sub.cleanup("other", MESSAGES))
