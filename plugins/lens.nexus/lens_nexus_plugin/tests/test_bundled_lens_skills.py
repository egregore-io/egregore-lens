"""Tests for bundled Lens skills delivered via launchConfig.skills."""
from __future__ import annotations

from pathlib import Path

from lens.plugin.host import _Storage as HostStorage
from lens_nexus_plugin.agent_config import (
    BUNDLED_LENS_SKILLS,
    MAX_LAUNCH_SKILL_BYTES,
    AgentConfigStore,
    load_bundled_lens_skills,
)


def test_bundled_skills_registry_loads_within_budget_without_sidecar_refs() -> None:
    assert BUNDLED_LENS_SKILLS == ("lens-commands", "lens-pages", "lens-mockups")
    empty_home = Path("/nonexistent-empty-home-for-test")
    skills = load_bundled_lens_skills("claude", home=empty_home)
    names = [s["name"] for s in skills]
    assert names == list(BUNDLED_LENS_SKILLS)
    by_name = {s["name"]: s["content"] for s in skills}
    for name, content in by_name.items():
        assert len(content.encode("utf-8")) < MAX_LAUNCH_SKILL_BYTES, f"{name} exceeds 64 KiB"
    assert "lens_command.py" not in by_name["lens-commands"]
    assert "lens-cmd ask" in by_name["lens-commands"]
    for heading in (
        "### RCA (`rca`)",
        "### Plan (`plan`)",
        "### Report (`report`)",
        "### Brief (`brief`)",
        "### Runbook (`runbook`)",
        "### Decision (`decision`)",
        "### Design review (`design-review`)",
    ):
        assert heading in by_name["lens-pages"]
    assert "### Report (`report`)\n\n````markdown" in by_name["lens-pages"]
    assert "### Runbook (`runbook`)\n\n````markdown" in by_name["lens-pages"]


def test_all_four_harnesses_receive_bundled_skills_and_user_skill_wins(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)

    # Clean home: all four harnesses receive all three bundled skills.
    for harness in ("claude", "codex", "agy", "opencode"):
        got = [s["name"] for s in load_bundled_lens_skills(harness)]
        assert got == ["lens-commands", "lens-pages", "lens-mockups"], harness

    # User owns lens-pages in Claude's folder only -> Claude skips it, others keep it.
    (home / ".claude" / "skills" / "lens-pages").mkdir(parents=True)
    assert [s["name"] for s in load_bundled_lens_skills("claude")] == [
        "lens-commands",
        "lens-mockups",
    ]
    assert [s["name"] for s in load_bundled_lens_skills("opencode")] == [
        "lens-commands",
        "lens-pages",
        "lens-mockups",
    ]

    # User owns lens-mockups in .agents/skills -> Codex, Agy, OpenCode skip it; Claude keeps it.
    (home / ".agents" / "skills" / "lens-mockups").mkdir(parents=True)
    assert "lens-mockups" not in [s["name"] for s in load_bundled_lens_skills("codex")]
    assert "lens-mockups" not in [s["name"] for s in load_bundled_lens_skills("agy")]
    assert "lens-mockups" not in [s["name"] for s in load_bundled_lens_skills("opencode")]
    assert "lens-mockups" in [s["name"] for s in load_bundled_lens_skills("claude")]

    # User owns lens-commands in .config/opencode/skills -> OpenCode skips it.
    (home / ".config" / "opencode" / "skills" / "lens-commands").mkdir(parents=True)
    assert [s["name"] for s in load_bundled_lens_skills("opencode")] == ["lens-pages"]


def test_store_resolve_includes_bundled_skills_and_respects_explicit_disable(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)

    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))
    cfg = store.resolve_launch_config(harness="claude")
    assert cfg is not None
    assert [s["name"] for s in cfg["skills"]] == [
        "lens-commands",
        "lens-pages",
        "lens-mockups",
    ]

    store.set_scope("defaults", skills={"lens-mockups": {"enabled": False}})
    cfg2 = store.resolve_launch_config(harness="claude")
    assert cfg2 is not None
    assert [s["name"] for s in cfg2["skills"]] == ["lens-commands", "lens-pages"]


def test_personal_lens_pages_copies_stay_distinct_own_skills_on_shelf(tmp_path: Path) -> None:
    from lens_nexus_plugin.skill_shelf import find_skills

    home = tmp_path / "home"
    claude_pages = home / ".claude" / "skills" / "lens-pages"
    codex_pages = home / ".codex" / "skills" / "lens-pages"
    claude_pages.mkdir(parents=True)
    codex_pages.mkdir(parents=True)
    (claude_pages / "SKILL.md").write_text(
        "---\nname: lens-pages\ndescription: Claude personal pages\n---\n# Claude\n",
        encoding="utf-8",
    )
    (codex_pages / "SKILL.md").write_text(
        "---\nname: lens-pages\ndescription: Codex personal pages\n---\n# Codex\n",
        encoding="utf-8",
    )
    found = [s for s in find_skills([], home=home) if s.name == "lens-pages"]
    assert len(found) == 2
    assert {s.origin for s in found} == {"own"}
    assert {s.description for s in found} == {"Claude personal pages", "Codex personal pages"}
