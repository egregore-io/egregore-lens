"""Project skill files with versions (Roles)."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

import lens.domains.projects._helpers as helpers
from lens.domains.projects import role_skills
from lens.domains.projects.role_skills import (
    SkillFileConflict,
    read_skill_file,
    read_skill_file_version,
    read_team_rules_file,
    save_skill_file,
    save_team_rules_file,
)
from lens.runtime.command import _REGISTRY


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(
        helpers,
        "_read_project",
        lambda project_id: SimpleNamespace(id=project_id) if project_id == "p1" else None,
    )
    return tmp_path


def test_service_registers_skill_file_commands():
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert {
        "projects.team_rules_file_read",
        "projects.team_rules_file_save",
        "projects.project_skill_file_read",
        "projects.project_skill_file_version",
        "projects.project_skill_file_save",
    } <= set(_REGISTRY)


def test_missing_file_reads_empty_with_no_versions(home):
    result = read_skill_file("p1", "lens-projects")
    assert result.exists is False
    assert result.body == ""
    assert result.versions == []
    assert result.path.endswith("projects/p1/skills/lens-projects/SKILL.md")


def test_every_changing_save_is_a_version_newest_first(home):
    first = save_skill_file("p1", "role-pm", "one\n", base_version=None, by="operator", now=1.0)
    assert first.exists and first.body == "one\n"
    assert [v.seq for v in first.versions] == [1]
    second = save_skill_file("p1", "role-pm", "two\n", base_version=first.versions[0].id, by="operator", now=2.0)
    assert [v.seq for v in second.versions] == [2, 1]
    assert second.versions[0].at == 2000 and second.versions[0].by == "operator"
    # Saving the same text again makes no new version.
    same = save_skill_file("p1", "role-pm", "two\n", base_version=second.versions[0].id)
    assert [v.seq for v in same.versions] == [2, 1]
    old = read_skill_file_version("p1", "role-pm", first.versions[0].id)
    assert old.body == "one\n"
    assert (home / "projects/p1/skills/role-pm/SKILL.md").read_text() == "two\n"


def test_a_stale_save_is_refused_and_writes_nothing(home):
    first = save_skill_file("p1", "lens-projects", "a", base_version=None)
    save_skill_file("p1", "lens-projects", "b", base_version=first.versions[0].id)
    with pytest.raises(SkillFileConflict):
        save_skill_file("p1", "lens-projects", "c", base_version=first.versions[0].id)
    assert read_skill_file("p1", "lens-projects").body == "b"


@pytest.mark.parametrize("name", ["../x", "role-", "role-PM", "nexus-bus", "lens-projects/x", ""])
def test_only_base_and_role_files_are_accepted(home, name):
    with pytest.raises(ValueError):
        read_skill_file("p1", name)


def test_unknown_project_is_refused(home):
    with pytest.raises(RuntimeError, match="project not found"):
        read_skill_file("nope", "lens-projects")


def test_oversized_body_is_refused(home):
    with pytest.raises(ValueError, match="256 KB"):
        save_skill_file("p1", "lens-projects", "x" * (role_skills.MAX_SKILL_BYTES + 1), base_version=None)


def test_team_rules_single_copy_disk_file_and_hand_edit_conflict_guard(home):
    initial = read_team_rules_file()
    assert initial.exists is False
    assert initial.body == ""
    assert initial.sha256 == ""
    assert initial.path.endswith("team-rules.md")

    saved = save_team_rules_file("# Team Rules\nRCA first.\n", base_sha256="")
    assert saved.exists is True
    assert len(saved.sha256) == 64
    assert (home / "team-rules.md").read_text(encoding="utf-8") == "# Team Rules\nRCA first.\n"

    # Simulate a manual hand edit on disk: stale Lens save is refused rather than clobbering.
    (home / "team-rules.md").write_text("# Team Rules\nHand edited.\n", encoding="utf-8")
    with pytest.raises(SkillFileConflict, match="changed on disk"):
        save_team_rules_file("# Team Rules\nStale Lens edit.\n", base_sha256=saved.sha256)

    reloaded = read_team_rules_file()
    assert reloaded.body == "# Team Rules\nHand edited.\n"
    updated = save_team_rules_file("# Team Rules\nMerged.\n", base_sha256=reloaded.sha256)
    assert updated.body == "# Team Rules\nMerged.\n"

    with pytest.raises(ValueError, match="64 KB"):
        save_team_rules_file("x" * (role_skills.MAX_INSTRUCTIONS_BYTES + 1), base_sha256=updated.sha256)
    with pytest.raises(ValueError, match="NUL"):
        save_team_rules_file("bad\x00byte", base_sha256=updated.sha256)


def test_skill_file_base_sha256_protects_manual_hand_edits_on_disk(home):
    first = save_skill_file("p1", "role-pm", "initial\n", base_version=None)
    assert len(first.sha256) == 64
    disk_path = home / "projects/p1/skills/role-pm/SKILL.md"
    disk_path.write_text("hand edited outside lens\n", encoding="utf-8")
    with pytest.raises(SkillFileConflict, match="edited on disk"):
        save_skill_file(
            "p1",
            "role-pm",
            "stale lens edit\n",
            base_version=first.versions[0].id,
            base_sha256=first.sha256,
        )
    assert disk_path.read_text(encoding="utf-8") == "hand edited outside lens\n"
