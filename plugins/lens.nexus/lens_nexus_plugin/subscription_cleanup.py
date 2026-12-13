"""Optional text-only dictation correction via the desktop provider login."""
import asyncio
import json
import os
import signal
from tempfile import TemporaryDirectory


TIMEOUT = 7
OUTPUT_LIMIT = 128 * 1024


def _command(provider, system):
    if provider == "claude":
        return [
            "claude", "--print", "--restricted", "--tools", "", "--strict-mcp-config",
            "--disable-slash-commands", "--no-session-persistence", "--model", "haiku",
            "--system-prompt", system, "--output-format", "json",
        ]
    if provider != "codex":
        raise ValueError("Unsupported cleanup provider")
    disabled = ("shell_tool", "unified_exec", "shell_snapshot", "apps", "plugins",
                "hooks", "multi_agent", "image_generation", "goals", "sleep_tool")
    return [
        "codex", "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config",
        "--ignore-rules", "--json", "--sandbox", "read-only", "--model", "gpt-5.4-mini",
        "-c", 'approval_policy="never"', "-c", 'forced_login_method="chatgpt"',
        "-c", 'model_reasoning_effort="low"', "-c", 'web_search="disabled"',
        "-c", "developer_instructions=" + json.dumps(system, ensure_ascii=False),
        *(arg for feature in disabled for arg in ("--disable", feature)), "-",
    ]


def _text(provider, output):
    if provider == "claude":
        result = json.loads(output)
        if (result.get("type") != "result" or result.get("subtype") != "success"
                or result.get("is_error") is not False or result.get("num_turns") != 1):
            raise ValueError("Cleanup failed")
        text = result.get("result")
    else:
        text = None
        complete = False
        for line in output.splitlines():
            event = json.loads(line)
            kind = event.get("type")
            if kind in ("item.started", "item.updated", "item.completed"):
                item = event["item"]
                if item["type"] not in ("agent_message", "reasoning"):
                    raise ValueError("Non-text cleanup")
                if kind == "item.completed" and item["type"] == "agent_message":
                    text = item["text"]
            elif kind == "turn.completed":
                complete = True
            elif kind not in ("thread.started", "turn.started"):
                raise ValueError("Unexpected cleanup event")
        if not complete:
            raise ValueError("Incomplete cleanup")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Empty cleanup")
    return text.strip()


async def cleanup(provider: str, messages: list[dict[str, str]]) -> str:
    """Raise on any failure so ModelHub can keep the unmodified transcript."""
    system, user = messages
    if system["role"] != "system" or user["role"] != "user":
        raise ValueError("Expected correction instructions and one dictation")
    command = _command(provider, system["content"] + " Do not use any tools.")
    # No inherited API keys, endpoint overrides, parent session or bridge handles.
    names = ("HOME", "PATH", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
             "CODEX_HOME" if provider == "codex" else "CLAUDE_CONFIG_DIR")
    env = {key: os.environ[key] for key in names if key in os.environ}
    with TemporaryDirectory(prefix="lens-dictation-") as cwd:
        proc = await asyncio.create_subprocess_exec(
            *command, cwd=cwd, env=env, start_new_session=True,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(TIMEOUT):
                proc.stdin.write(user["content"].encode())
                await proc.stdin.drain()
                proc.stdin.close()
                output = bytearray()
                while chunk := await proc.stdout.read(8192):
                    output.extend(chunk)
                    if len(output) > OUTPUT_LIMIT:
                        raise ValueError("Excessive cleanup output")
                if await proc.wait():
                    raise RuntimeError("Cleanup unavailable")
                return _text(provider, output)
        finally:
            if proc.returncode is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await proc.communicate()
