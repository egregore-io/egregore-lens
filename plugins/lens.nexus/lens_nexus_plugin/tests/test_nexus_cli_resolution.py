"""Tests for shared Nexus CLI binary resolution and plain-language terminal errors."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import stat
import sys

import pytest

from lens_nexus_plugin import harnesses
from lens_nexus_plugin.nexus_cli import (
    NexusCliError,
    parse_semver,
    resolve_nexus_executable,
    version_fits_daemon,
)
from lens_nexus_plugin.nexus_loops_runner import bus_context
from lens_nexus_plugin.terminal.local_agent import (
    LocalTerminalAgentError,
    read_local_terminal_agent,
)


def _write_fake_nexus(path: Path, body: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{sys.executable}\n{body}", encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def test_prefers_daemon_bundled_nexus_over_stale_older_copy_first_on_path_with_background_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """An old 0.2.4 nexus first on PATH that rejects background_process must never be picked
    when the daemon's 0.3.1 binary is available."""
    stale_dir = tmp_path / "stale-path"
    _write_fake_nexus(
        stale_dir / "nexus",
        """
import sys
if "--version" in sys.argv:
    print("nexus 0.2.4")
    raise SystemExit(0)
sys.stderr.write("error: unknown variant `background_process`, expected one of `claude_subagent`, `codex_thread`\\n")
raise SystemExit(1)
""",
    )

    bundled_dir = tmp_path / "bundled-nexus"
    good_bin = _write_fake_nexus(
        bundled_dir / "bin" / "nexus",
        """
import json, sys
if "--version" in sys.argv:
    print("nexus 0.3.1")
    raise SystemExit(0)
payload = {
    "agent": {"agentId": "a_live_agent", "name": "live-agent", "disabled": False},
    "runtimes": [{
        "agentId": "a_live_agent",
        "runtimeId": "s_live_runtime",
        "harness": "claude",
        "active": True,
        "presence": "busy",
        "subagents": [
            {"id": "bg-shell-1", "who": "shell", "kind": "background_process", "live": True}
        ],
    }],
}
print(json.dumps(payload))
""",
    )

    nexus_home = tmp_path / "custom-nexus-home"
    nexus_home.mkdir()
    monkeypatch.setenv("PATH", str(stale_dir) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(bundled_dir))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))
    monkeypatch.delenv("NEXUS_BIN", raising=False)

    resolved = resolve_nexus_executable(nexus_home=nexus_home)
    assert resolved == str(good_bin.resolve())

    result = asyncio.run(read_local_terminal_agent("a_live_agent", nexus_home=nexus_home))
    assert result["agent"]["agentId"] == "a_live_agent"
    assert result["runtimes"][0]["subagents"][0]["kind"] == "background_process"

    codex_cmd = harnesses.terminal_attach_command("codex", "worker", session_id="s_live_runtime", nexus_home=nexus_home)
    assert codex_cmd == [str(good_bin.resolve()), "pty-attach", "s_live_runtime"]

    ctx = bus_context({"bus": {"nexus_home": str(nexus_home)}})
    assert ctx["nexus_cli"] == str(good_bin.resolve())


def test_path_last_resort_rejects_older_cli_than_daemon_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    stale_dir = tmp_path / "only-stale-path"
    stale_bin = _write_fake_nexus(
        stale_dir / "nexus",
        """
import sys
if "--version" in sys.argv:
    print("nexus 0.2.4")
    raise SystemExit(0)
raise SystemExit(1)
""",
    )
    nexus_home = tmp_path / "isolated-home"
    nexus_home.mkdir()
    (nexus_home / "NEXUS-VERSION").write_text("0.3.1\n", encoding="utf-8")

    monkeypatch.delenv("LENS_BUNDLED_NEXUS_DIR", raising=False)
    monkeypatch.delenv("NEXUS_BIN", raising=False)
    monkeypatch.setenv("PATH", str(stale_dir))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    with pytest.raises(NexusCliError) as exc_info:
        resolve_nexus_executable(nexus_home=nexus_home)
    msg = str(exc_info.value)
    assert "0.2.4" in msg
    assert "0.3.1" in msg
    assert str(stale_bin.resolve()) in msg


def test_path_last_resort_accepts_matching_cli_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    good_dir = tmp_path / "good-path"
    good_bin = _write_fake_nexus(
        good_dir / "nexus",
        """
import sys
if "--version" in sys.argv:
    print("nexus 0.3.1")
    raise SystemExit(0)
raise SystemExit(0)
""",
    )
    nexus_home = tmp_path / "isolated-home-ok"
    nexus_home.mkdir()
    (nexus_home / "NEXUS-VERSION").write_text("0.3.1\n", encoding="utf-8")

    monkeypatch.delenv("LENS_BUNDLED_NEXUS_DIR", raising=False)
    monkeypatch.delenv("NEXUS_BIN", raising=False)
    monkeypatch.setenv("PATH", str(good_dir))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    assert resolve_nexus_executable(nexus_home=nexus_home) == str(good_bin.resolve())


def test_local_terminal_agent_surfaces_cli_stderr_in_plain_words(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    bad_dir = tmp_path / "failing-bin"
    bad_bin = _write_fake_nexus(
        bad_dir / "bin" / "nexus",
        """
import sys
sys.stderr.write("error: daemon is not running at /tmp/demo\\n")
raise SystemExit(1)
""",
    )
    nexus_home = tmp_path / "home-err"
    nexus_home.mkdir()
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(bad_dir))
    monkeypatch.delenv("NEXUS_BIN", raising=False)

    with pytest.raises(LocalTerminalAgentError) as exc_info:
        asyncio.run(read_local_terminal_agent("a_missing", nexus_home=nexus_home))
    assert "daemon is not running at /tmp/demo" in str(exc_info.value)
    assert bad_bin.is_file()


def test_semver_and_daemon_compatibility_rules():
    assert parse_semver("nexus 0.3.1\n") == (0, 3, 1)
    assert version_fits_daemon((0, 3, 1), (0, 3, 1)) is True
    assert version_fits_daemon((0, 3, 2), (0, 3, 1)) is True
    assert version_fits_daemon((0, 2, 4), (0, 3, 1)) is False
    assert version_fits_daemon((0, 3, 0), (0, 3, 1)) is False


def test_backend_local_terminal_member_preserves_plain_cli_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from types import SimpleNamespace
    from lens.plugin.host import PluginCommandError
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusTerminalAttachArgs

    bad_dir = tmp_path / "bad-cli"
    _write_fake_nexus(
        bad_dir / "bin" / "nexus",
        """
import sys
sys.stderr.write("error: unknown variant `background_process`\\n")
raise SystemExit(1)
""",
    )
    nexus_home = tmp_path / "home"
    nexus_home.mkdir()
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(bad_dir))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))
    monkeypatch.delenv("NEXUS_BIN", raising=False)

    backend = NexusBackend(SimpleNamespace())
    body = NexusTerminalAttachArgs(
        expectedGatewayUrl="http://127.0.0.1:4100",
        agentId="a_worker",
        sessionId="s_worker",
    )
    with pytest.raises(PluginCommandError) as exc_info:
        asyncio.run(backend._local_terminal_member(body))
    assert "background_process" in str(exc_info.value)
    assert "local daemon terminal agent/session is unavailable" not in str(exc_info.value)


def test_deployed_loop_runner_rejects_incompatible_path_when_recorded_cli_is_removed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import subprocess
    from lens_nexus_plugin.nexus_loops import LoopService
    from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter

    nexus_home = tmp_path / "loop-nexus-home"
    nexus_home.mkdir()
    (nexus_home / "NEXUS-VERSION").write_text("0.3.1\n", encoding="utf-8")

    recorded_dir = tmp_path / "recorded-nexus"
    recorded_cli = _write_fake_nexus(
        recorded_dir / "bin" / "nexus",
        """
import sys
if "--version" in sys.argv:
    print("nexus 0.3.1")
raise SystemExit(0)
""",
    )
    stale_marker = tmp_path / "stale-invoked"
    stale_dir = tmp_path / "stale-path"
    stale_cli = _write_fake_nexus(
        stale_dir / "nexus",
        f"""
from pathlib import Path
import sys
if "--version" in sys.argv:
    print("nexus 0.2.4")
    raise SystemExit(0)
Path({str(stale_marker)!r}).write_text("ran", encoding="utf-8")
raise SystemExit(0)
""",
    )

    def fake_runner(argv, *, input=None):
        program = Path(argv[0]).name
        if program == "systemd-analyze":
            return subprocess.CompletedProcess(argv, 0, "", "")
        if program == "nexus" and "source" in argv:
            return subprocess.CompletedProcess(argv, 0, '{"name":"src","token":"tok"}', "")
        if program == "systemctl":
            return subprocess.CompletedProcess(argv, 0, "", "")
        raise AssertionError(f"Unexpected runner call: {argv}")

    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(recorded_dir))
    monkeypatch.delenv("NEXUS_BIN", raising=False)

    units = tmp_path / "systemd" / "user"
    units.mkdir(parents=True)
    state_dir = tmp_path / "state"
    service = LoopService(state_dir=state_dir, adapter=SystemdAdapter(unit_dir=units, runner=fake_runner))
    loop_id = service.save(
        {
            "name": "Inbox check",
            "kind": "reminder",
            "target": "worker",
            "delivery": "quiet",
            "schedule": "hourly",
            "command": "Check status",
            "project": "project-demo",
        }
    )["id"]

    from lens_nexus_plugin.loop_programs import program_path

    deployed_runner = program_path(state_dir, loop_id)
    deployed_resolver = deployed_runner.parent / "nexus_cli.py"
    manifest_path = service._manifest(loop_id)
    assert deployed_runner.is_file()
    assert deployed_resolver.is_file()
    assert manifest_path.is_file()

    # Remove the previously recorded executable so the deployed runner must resolve anew.
    recorded_cli.unlink()

    env = {
        "HOME": str(tmp_path / "empty-home"),
        "PATH": str(stale_dir),
        "NEXUS_HOME": str(nexus_home),
    }
    Path(env["HOME"]).mkdir()

    # Execute in isolated mode (-I), matching the deployed systemd unit's ExecStart.
    result = subprocess.run(
        [sys.executable, "-I", str(deployed_runner)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert not stale_marker.exists(), "stale 0.2.4 CLI on PATH must never be executed"
    assert "0.2.4" in result.stderr
    assert "0.3.1" in result.stderr
    assert str(stale_cli.resolve()) in result.stderr

    # With a compatible 0.3.1 binary on PATH, the deployed -I runner succeeds.
    good_marker = tmp_path / "good-invoked"
    good_dir = tmp_path / "good-path"
    _write_fake_nexus(
        good_dir / "nexus",
        f"""
from pathlib import Path
import sys
if "--version" in sys.argv:
    print("nexus 0.3.1")
    raise SystemExit(0)
Path({str(good_marker)!r}).write_text(" ".join(sys.argv[1:]), encoding="utf-8")
raise SystemExit(0)
""",
    )
    env["PATH"] = str(good_dir)
    ok_result = subprocess.run(
        [sys.executable, "-I", str(deployed_runner)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok_result.returncode == 0, ok_result.stderr
    assert good_marker.is_file()
    assert "push " in good_marker.read_text(encoding="utf-8")
