from __future__ import annotations

import asyncio
from pathlib import Path
import sys

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.agent_skills import (
    MAX_DESCRIPTION_CHARS,
    MAX_SKILLS,
    discover_agent_skills,
    is_local_gateway_url,
    parse_skill_markdown,
)
from lens_nexus_plugin.bridge_models import NexusSessionSkillsArgs


def _write_skill(root: Path, rel: str, content: str) -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


def test_local_gateway_security_invariant(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()
    _write_skill(
        cwd,
        ".claude/skills/local-only/SKILL.md",
        "---\nname: local-only\ndescription: Must stay local\n---\n",
    )

    for local_url in (
        None,
        "",
        "http://127.0.0.1:7777",
        "http://localhost:7777",
        "http://[::1]:7777",
        "https://localhost:8443/nexus",
    ):
        assert is_local_gateway_url(local_url) is True
        found = discover_agent_skills("claude", str(cwd), local_url, home=home)
        assert [s["name"] for s in found] == ["local-only"]

    for remote_url in (
        "https://nexus.example.com",
        "http://10.0.0.42:7777",
        "http://192.168.1.10:7777",
        "http://evil.localhost.attacker.com:7777",
        "http://127.0.0.2:7777",
        "not-a-valid-url",
    ):
        assert is_local_gateway_url(remote_url) is False
        assert discover_agent_skills("claude", str(cwd), remote_url, home=home) == []


def test_claude_roots_and_precedence(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()

    # Project roots
    _write_skill(
        cwd,
        ".claude/skills/deploy/SKILL.md",
        "---\nname: deploy\ndescription: Project deploy skill\nargument-hint: \"[env]\"\n---\n",
    )
    _write_skill(
        cwd,
        ".claude/commands/quick-check.md",
        "Run quick checks across the repo.\n",
    )
    _write_skill(
        cwd,
        ".agents/skills/shared-project/SKILL.md",
        "---\ndescription: Shared project agents skill\n---\nBody\n",
    )

    # User roots (deploy should lose to project deploy)
    _write_skill(
        home,
        ".claude/skills/deploy/SKILL.md",
        "---\nname: Deploy\ndescription: User deploy should lose\n---\n",
    )
    _write_skill(
        home,
        ".claude/commands/standup.md",
        "---\nargumentHint: \"[team]\"\n---\n# Heading\n\nSummarize yesterday and today.\n",
    )
    _write_skill(
        home,
        ".agents/skills/user-agent-skill/SKILL.md",
        "---\nname: user-agent-skill\ndescription: From ~/.agents\n---\n",
    )

    # Plugin root (depth <= 4; standup should lose to user, deep depth 5 ignored)
    _write_skill(
        home,
        ".claude/plugins/cache/mkt/my-plugin/1.0/skills/plugin-tool/SKILL.md",
        "---\nname: plugin-tool\ndescription: From plugin cache\n---\n",
    )
    _write_skill(
        home,
        ".claude/plugins/cache/mkt/my-plugin/1.0/skills/standup/SKILL.md",
        "---\nname: standup\ndescription: Plugin standup should lose\n---\n",
    )
    _write_skill(
        home,
        ".claude/plugins/a/b/c/d/e/skills/too-deep/SKILL.md",
        "---\nname: too-deep\ndescription: Exceeds depth 4\n---\n",
    )

    skills = discover_agent_skills("claude", str(cwd), "http://127.0.0.1:7777", home=home)
    by_name = {s["name"]: s for s in skills}

    assert by_name["deploy"] == {
        "name": "deploy",
        "description": "Project deploy skill",
        "source": "project",
        "argument": "[env]",
    }
    assert by_name["quick-check"] == {
        "name": "quick-check",
        "description": "Run quick checks across the repo.",
        "source": "project",
    }
    assert by_name["shared-project"]["source"] == "project"
    assert by_name["standup"] == {
        "name": "standup",
        "description": "Summarize yesterday and today.",
        "source": "user",
        "argument": "[team]",
    }
    assert by_name["user-agent-skill"]["source"] == "user"
    assert by_name["plugin-tool"]["source"] == "plugin"
    assert "too-deep" not in by_name


def test_codex_agy_opencode_hermes_and_unknown_harnesses(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()

    _write_skill(cwd, ".codex/skills/cx-proj/SKILL.md", "Codex project skill\n")
    _write_skill(home, ".codex/skills/cx-user/SKILL.md", "Codex user skill\n")
    _write_skill(cwd, ".gemini/skills/agy-proj/SKILL.md", "Gemini project skill\n")
    _write_skill(home, ".gemini/skills/agy-user/SKILL.md", "Gemini user skill\n")
    _write_skill(
        home,
        ".gemini/antigravity-cli/builtin/skills/agy-builtin/SKILL.md",
        "Antigravity builtin skill\n",
    )
    _write_skill(cwd, ".opencode/skills/oc-proj/SKILL.md", "OpenCode project skill\n")
    _write_skill(home, ".config/opencode/skills/oc-cfg/SKILL.md", "OpenCode XDG config skill\n")
    _write_skill(home, ".opencode/skills/oc-user/SKILL.md", "OpenCode user skill\n")
    _write_skill(cwd, ".hermes/skills/hm-proj/SKILL.md", "Hermes project skill\n")
    _write_skill(home, ".hermes/skills/hm-user/SKILL.md", "Hermes user skill\n")
    _write_skill(home, ".agents/skills/shared-u/SKILL.md", "Shared user skill\n")

    assert [s["name"] for s in discover_agent_skills("codex", str(cwd), None, home=home)] == [
        "cx-proj",
        "cx-user",
        "shared-u",
    ]
    agy_names = [s["name"] for s in discover_agent_skills("antigravity", str(cwd), None, home=home)]
    assert agy_names == ["agy-proj", "shared-u", "agy-user", "agy-builtin"]
    assert discover_agent_skills("agy", str(cwd), None, home=home) == discover_agent_skills(
        "antigravity", str(cwd), None, home=home
    )
    assert [s["name"] for s in discover_agent_skills("opencode", str(cwd), None, home=home)] == [
        "oc-proj",
        "oc-user",
        "oc-cfg",
        "shared-u",
    ]
    assert [s["name"] for s in discover_agent_skills("hermes", str(cwd), None, home=home)] == [
        "hm-proj",
        "hm-user",
    ]
    assert discover_agent_skills("", str(cwd), None, home=home) == []
    assert discover_agent_skills("unknown-harness", str(cwd), None, home=home) == []


def test_missing_cwd_still_scans_user_and_plugin_roots(tmp_path: Path) -> None:
    home = tmp_path / "home"
    _write_skill(home, ".claude/skills/my-skill/SKILL.md", "User level skill\n")

    skills = discover_agent_skills("claude", str(tmp_path / "does-not-exist"), None, home=home)
    assert [s["name"] for s in skills] == ["my-skill"]
    assert skills[0]["source"] == "user"


def test_frontmatter_parsing_multiline_quoted_and_truncation() -> None:
    long_desc = "Word " * 50
    md = (
        "---\n"
        "name: \"quoted-skill\"\n"
        "description: >-\n"
        f"  {long_desc}\n"
        "argument-hint: '[file]'\n"
        "---\n"
        "# Heading\n"
        "Ignored body\n"
    )
    name, desc, arg = parse_skill_markdown(md, "fallback")
    assert name == "quoted-skill"
    assert len(desc) <= MAX_DESCRIPTION_CHARS
    assert desc.endswith("…")
    assert arg == "[file]"


def test_symlink_escape_loops_and_size_and_entry_bounds(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    _write_skill(outside, "secret/SKILL.md", "---\nname: secret\ndescription: Outside root\n---\n")

    skills_root = cwd / ".claude" / "skills"
    skills_root.mkdir(parents=True)
    # Symlink escaping root
    (skills_root / "escape").symlink_to(outside / "secret")
    # Symlink loop
    (skills_root / "loop").symlink_to(skills_root / "loop")

    # Oversized file (>4 KiB) still parsed safely from first 4 KiB
    big = _write_skill(
        cwd,
        ".claude/skills/big-skill/SKILL.md",
        "---\nname: big-skill\ndescription: Head\n---\n" + ("x" * 10_000),
    )
    assert big.stat().st_size > 4096

    # >128 entries bounded cleanly
    for idx in range(MAX_SKILLS + 20):
        _write_skill(
            cwd,
            f".claude/skills/skill-{idx:03d}/SKILL.md",
            f"---\nname: skill-{idx:03d}\ndescription: Entry {idx}\n---\n",
        )

    found = discover_agent_skills("claude", str(cwd), None, home=home)
    names = {s["name"] for s in found}
    assert "secret" not in names
    assert "loop" not in names
    assert len(found) == MAX_SKILLS


def test_session_skills_rpc_wired_and_camel_case(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()
    _write_skill(
        cwd,
        ".codex/skills/repo-lint/SKILL.md",
        "---\nname: repo-lint\ndescription: Run repo lint checks\nargumentHint: \"[path]\"\n---\n",
    )
    monkeypatch.setenv("HOME", str(home))

    class _FakeHost:
        def __init__(self) -> None:
            self.commands = {}

        def command(self, fn) -> None:
            self.commands[fn.__name__] = fn

    host = _FakeHost()
    backend_module.register(host)
    assert "session_skills" in host.commands

    backend = backend_module.NexusBackend(host)
    local_res = asyncio.run(
        backend.session_skills(
            NexusSessionSkillsArgs(
                harness="codex",
                cwd=str(cwd),
                expectedGatewayUrl="http://127.0.0.1:7777",
            )
        )
    )
    dumped = local_res.model_dump()
    assert dumped == {
        "harness": "codex",
        "skills": [
            {
                "name": "repo-lint",
                "description": "Run repo lint checks",
                "source": "project",
                "argument": "[path]",
            }
        ],
    }

    remote_res = asyncio.run(
        backend.session_skills(
            NexusSessionSkillsArgs(
                harness="codex",
                cwd=str(cwd),
                expectedGatewayUrl="https://remote.example.com:7777",
            )
        )
    )
    assert remote_res.model_dump() == {"harness": "codex", "skills": []}


def test_repo_ancestor_discovery_precedence_and_outside_root_fence(tmp_path: Path) -> None:
    home = tmp_path / "home"
    outside = tmp_path / "outside"
    repo = outside / "repo"
    nested = repo / "packages" / "api"
    nested.mkdir(parents=True)
    (repo / ".git").mkdir()

    # Outside repo root must NEVER be discovered from nested cwd
    _write_skill(
        outside,
        ".agents/skills/leak/SKILL.md",
        "---\nname: leak\ndescription: Above repo root\n---\n",
    )
    # Repo-root skills (both .agents and .codex)
    _write_skill(
        repo,
        ".agents/skills/root-skill/SKILL.md",
        "---\nname: root-skill\ndescription: At repo root\n---\n",
    )
    _write_skill(
        repo,
        ".agents/skills/shared/SKILL.md",
        "---\nname: shared\ndescription: Ancestor version\n---\n",
    )
    # Closer nested cwd overrides repo root
    _write_skill(
        nested,
        ".agents/skills/shared/SKILL.md",
        "---\nname: shared\ndescription: Nested version wins\n---\n",
    )
    _write_skill(
        nested,
        ".claude/skills/claude-nested/SKILL.md",
        "---\nname: claude-nested\ndescription: Nested claude skill\n---\n",
    )
    _write_skill(
        repo,
        ".claude/commands/root-cmd.md",
        "Repo root claude command\n",
    )

    codex_found = discover_agent_skills("codex", str(nested), None, home=home)
    codex_by_name = {s["name"]: s for s in codex_found}
    assert set(codex_by_name) == {"shared", "root-skill"}
    assert codex_by_name["shared"]["description"] == "Nested version wins"
    assert codex_by_name["root-skill"]["source"] == "project"
    assert "leak" not in codex_by_name

    claude_found = discover_agent_skills("claude", str(nested), None, home=home)
    claude_by_name = {s["name"]: s for s in claude_found}
    assert set(claude_by_name) == {"claude-nested", "shared", "root-cmd", "root-skill"}
    assert claude_by_name["shared"]["description"] == "Nested version wins"
    assert "leak" not in claude_by_name


def test_git_worktree_file_stops_ancestor_walk(tmp_path: Path) -> None:
    home = tmp_path / "home"
    outside = tmp_path / "outside"
    worktree = outside / "wt"
    nested = worktree / "apps" / "web"
    nested.mkdir(parents=True)
    # Git worktrees have a .git file pointing at the common gitdir
    (worktree / ".git").write_text("gitdir: /tmp/main/.git/worktrees/wt\n", encoding="utf-8")

    _write_skill(
        outside,
        ".agents/skills/outside-leak/SKILL.md",
        "---\nname: outside-leak\ndescription: Must not escape worktree root\n---\n",
    )
    _write_skill(
        worktree,
        ".agents/skills/wt-skill/SKILL.md",
        "---\nname: wt-skill\ndescription: Discovered inside worktree root\n---\n",
    )

    found = discover_agent_skills("codex", str(nested), None, home=home)
    assert [s["name"] for s in found] == ["wt-skill"]


def test_non_git_dir_scans_only_cwd_without_walking_ancestors(tmp_path: Path) -> None:
    home = tmp_path / "home"
    parent = tmp_path / "workspace"
    cwd = parent / "sub"
    cwd.mkdir(parents=True)

    _write_skill(
        parent,
        ".agents/skills/parent-only/SKILL.md",
        "---\nname: parent-only\ndescription: Unrelated parent dir\n---\n",
    )
    _write_skill(
        cwd,
        ".agents/skills/cwd-only/SKILL.md",
        "---\nname: cwd-only\ndescription: Only cwd scanned\n---\n",
    )

    found = discover_agent_skills("codex", str(cwd), None, home=home)
    assert [s["name"] for s in found] == ["cwd-only"]


def test_session_skills_refuses_local_scan_when_configured_gateway_is_remote(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()
    _write_skill(
        cwd,
        ".codex/skills/local-secret/SKILL.md",
        "---\nname: local-secret\ndescription: Should not load on remote gateway\n---\n",
    )
    monkeypatch.setenv("HOME", str(home))

    class _Storage:
        def __init__(self, initial: dict[str, str]) -> None:
            self._data = initial

        def get(self, key: str):
            return self._data.get(key)

    class _RemoteHost:
        def __init__(self) -> None:
            self.commands = {}
            self.storage = _Storage({"gatewayUrl": "https://remote.nexus.example:8443"})

        def command(self, fn) -> None:
            self.commands[fn.__name__] = fn

    backend = backend_module.NexusBackend(_RemoteHost())

    spoofed = asyncio.run(
        backend.session_skills(
            NexusSessionSkillsArgs(
                harness="codex",
                cwd=str(cwd),
                expectedGatewayUrl="http://127.0.0.1:7777",
            )
        )
    )
    assert spoofed.model_dump() == {"harness": "codex", "skills": []}

    omitted = asyncio.run(
        backend.session_skills(
            NexusSessionSkillsArgs(
                harness="codex",
                cwd=str(cwd),
            )
        )
    )
    assert omitted.model_dump() == {"harness": "codex", "skills": []}


def test_allowed_tools_frontmatter_parsing_and_required_mcp_servers(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    cwd.mkdir()

    # 1. Comma-separated scalar with parentheses inside Bash(...)
    _write_skill(
        cwd,
        ".claude/skills/browser-qa/SKILL.md",
        "---\n"
        "name: browser-qa\n"
        "description: Run browser QA checks\n"
        "allowed-tools: Bash(git:*, npm:*), mcp__playwright__browser_click, mcp__playwright__browser_snapshot, mcp__pact_memory__search\n"
        "---\n",
    )
    # 2. Inline YAML flow array
    _write_skill(
        cwd,
        ".claude/skills/linear-triage/SKILL.md",
        "---\n"
        "name: linear-triage\n"
        "description: Triage Linear issues\n"
        'allowedTools: ["mcp__linear__list_issues", "mcp__github__*", "Read"]\n'
        "---\n",
    )
    # 3. Multi-line YAML bullet list
    _write_skill(
        cwd,
        ".claude/skills/release-bot/SKILL.md",
        "---\n"
        "name: release-bot\n"
        "description: Publish release\n"
        "allowed-tools:\n"
        "  - Bash(git tag:*)\n"
        "  - mcp__nexus-bus__dm\n"
        "  - mcp__github__create_release\n"
        "---\n",
    )
    # 4. Plain skill with no allowed-tools (must omit optional fields)
    _write_skill(
        cwd,
        ".claude/skills/plain-notes/SKILL.md",
        "---\nname: plain-notes\ndescription: Take notes\n---\n",
    )

    skills = discover_agent_skills("claude", str(cwd), "http://127.0.0.1:7777", home=home)
    by_name = {s["name"]: s for s in skills}

    assert by_name["browser-qa"]["allowedTools"] == [
        "Bash(git:*, npm:*)",
        "mcp__playwright__browser_click",
        "mcp__playwright__browser_snapshot",
        "mcp__pact_memory__search",
    ]
    assert by_name["browser-qa"]["requiredMcpServers"] == ["pact_memory", "playwright"]

    assert by_name["linear-triage"]["allowedTools"] == [
        "mcp__linear__list_issues",
        "mcp__github__*",
        "Read",
    ]
    assert by_name["linear-triage"]["requiredMcpServers"] == ["github", "linear"]

    assert by_name["release-bot"]["allowedTools"] == [
        "Bash(git tag:*)",
        "mcp__nexus-bus__dm",
        "mcp__github__create_release",
    ]
    assert by_name["release-bot"]["requiredMcpServers"] == ["github", "nexus-bus"]

    assert "allowedTools" not in by_name["plain-notes"]
    assert "requiredMcpServers" not in by_name["plain-notes"]
