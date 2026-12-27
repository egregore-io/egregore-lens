"""Per-harness policy submodules: codex's terminal is a
Lens-hosted `nexus attach`; every other harness rides the daemon pty."""

from lens_nexus_plugin import harnesses
from lens_nexus_plugin.terminal import subprocess_env


def test_codex_terminal_is_hosted_nexus_attach(monkeypatch):
    from lens_nexus_plugin.harnesses import codex as codex_harness
    monkeypatch.setattr(codex_harness, "resolve_nexus_executable", lambda **_kw: "/opt/nexus/bin/nexus")
    assert harnesses.terminal_attach_command("codex", "codey3") == [
        "/opt/nexus/bin/nexus", "attach", "codey3",
    ]


def test_other_harnesses_use_the_daemon_pty_lane():
    for kind in ("claude", "hermes", "opencode", "human", None, "other"):
        assert harnesses.terminal_attach_command(kind, "x") is None


def test_hosted_cli_env_drops_agent_identity(monkeypatch):
    """`nexus attach` is operator/self-gated: an inherited agent key makes
    the CLI auth as that agent and get refused (bit us live)."""
    monkeypatch.setenv("NEXUS_CLIENT_KEY", "nexus_ck_x")
    monkeypatch.setenv("NEXUS_NAME", "requester")
    monkeypatch.setenv("NEXUS_AGENT", "claude")
    monkeypatch.setenv("NEXUS_PROJECT", "default")
    monkeypatch.setenv("NEXUS_HOME", "/home/x/.nexus")
    env = subprocess_env()
    assert "NEXUS_CLIENT_KEY" not in env
    assert "NEXUS_NAME" not in env
    assert "NEXUS_AGENT" not in env
    assert "NEXUS_PROJECT" not in env
    assert env.get("NEXUS_HOME") == "/home/x/.nexus"  # non-identity keys stay


def test_claude_steers_via_pty_others_do_not():
    assert harnesses.steers_via_pty("claude") is True
    for kind in ("codex", "hermes", "opencode", "human", None):
        assert harnesses.steers_via_pty(kind) is False


def test_only_claude_and_codex_expose_steer():
    assert harnesses.supports_steer("claude") is True
    assert harnesses.supports_steer("codex") is True
    assert harnesses.steers_via_webstream("codex") is True
    for kind in ("hermes", "opencode", "human", None, "other"):
        assert harnesses.supports_steer(kind) is False
