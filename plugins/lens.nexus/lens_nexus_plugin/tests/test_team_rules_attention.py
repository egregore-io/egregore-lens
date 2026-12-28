"""regression tests: default team-rules.md Needs-you rule and lens-commands skill doc."""
from __future__ import annotations

from pathlib import Path

from lens.domains.projects import role_skills
from lens_nexus_plugin.agent_config import compile_standing_instructions


def test_ensure_default_team_rules_seeds_once_and_compiles_at_boot(tmp_path: Path, monkeypatch) -> None:
    import lens.domains.projects._helpers as helpers_mod

    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)

    assert "action_board__request_attention" in role_skills.DEFAULT_TEAM_RULES
    assert "action_board__resolve_attention" in role_skills.DEFAULT_TEAM_RULES

    assert role_skills.ensure_default_team_rules() is True
    assert role_skills.ensure_default_team_rules() is False  # idempotent
    brief_path = tmp_path / "team-brief.md"
    assert brief_path.is_file()
    assert "# Team Brief" in brief_path.read_text(encoding="utf-8")

    compiled, sources = compile_standing_instructions(data_home=tmp_path)
    assert compiled is not None
    assert str(brief_path) in compiled["text"]
    assert "action_board__request_attention" in compiled["text"]
    assert "lens-cmd attention request" in compiled["text"]
    assert "lens-cmd attention resolve" in compiled["text"]
    assert sources[0]["tier"] == "team_rules"
    assert len(compiled["text"].encode("utf-8")) < 4096


def test_ensure_default_team_rules_never_clobbers_existing_or_empty_file(tmp_path: Path, monkeypatch) -> None:
    import lens.domains.projects._helpers as helpers_mod

    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    path = tmp_path / "team-rules.md"

    path.write_text("# Team Rules\nCustom rule only.\n", encoding="utf-8")
    assert role_skills.ensure_default_team_rules() is False
    assert path.read_text(encoding="utf-8") == "# Team Rules\nCustom rule only.\n"

    path.write_text("", encoding="utf-8")
    assert role_skills.ensure_default_team_rules() is False
    compiled, sources = compile_standing_instructions(data_home=tmp_path)
    assert compiled is None
    assert sources == []


def test_lens_commands_skill_documents_request_attention_within_budget() -> None:
    skill_md = Path(__file__).resolve().parents[2] / "skills" / "lens-commands" / "SKILL.md"
    text = skill_md.read_text(encoding="utf-8")
    assert "action_board__request_attention" in text
    assert "action_board__resolve_attention" in text
    assert "lens-cmd attention request" in text
    assert len(text) < 3000
