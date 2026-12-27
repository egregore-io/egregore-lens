import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lens_nexus_plugin.agent_skills import discover_agent_skills, is_local_gateway_url


def test_is_local_gateway_url_accepts_bridge_local_and_rejects_remote() -> None:
    assert is_local_gateway_url("bridge://local") is True
    assert is_local_gateway_url("http://127.0.0.1:4100") is True
    assert is_local_gateway_url("https://remote-node.example.com:4100") is False


def test_discover_agent_skills_finds_real_skill_md_under_bridge_local(tmp_path: Path) -> None:
    skill_dir = tmp_path / ".claude" / "skills" / "browser-check"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: browser-check\ndescription: Check pages in Playwright\n---\nUse playwright.\n",
        encoding="utf-8",
    )

    found = discover_agent_skills("claude", str(tmp_path), "bridge://local")
    names = [entry.get("name") for entry in found]
    assert "browser-check" in names

    remote = discover_agent_skills("claude", str(tmp_path), "https://remote-node.example.com:4100")
    assert remote == []
