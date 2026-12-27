from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys

import pytest

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus_plugin.skill_origins import web_address
from lens_nexus_plugin.skill_shelf import find_skills, read_skill, save_skill


def _skill(folder: Path, name: str, says: str = "One line.") -> Path:
    file = folder / name / "SKILL.md"
    file.parent.mkdir(parents=True)
    file.write_text(f"---\nname: {name}\ndescription: {says}\n---\n\nWhat to do.\n", encoding="utf-8")
    return file


def _repository(folder: Path, remote: str) -> None:
    subprocess.run(["git", "init", "-q", str(folder)], check=True)
    subprocess.run(["git", "-C", str(folder), "remote", "add", "origin", remote], check=True)


@pytest.fixture
def home(tmp_path: Path) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    return home


def test_web_address_drops_keys_and_refuses_what_is_no_page() -> None:
    assert web_address("https://name:secret@github.com/some/skills.git\n") == "https://github.com/some/skills"
    assert web_address("git@github.com:some/skills.git") == "https://github.com/some/skills"
    assert web_address("ssh://git@example.org:2222/some/skills") == "https://example.org/some/skills"
    for nothing in ("", "/srv/skills.git", "file:///srv/skills", "../skills"):
        assert web_address(nothing) is None


def test_one_skill_in_two_folders_is_one_and_says_who_finds_it(home: Path) -> None:
    real = _skill(home / ".agents/skills", "house-style")
    (home / ".claude/skills").mkdir(parents=True)
    (home / ".claude/skills/house-style").symlink_to(real.parent)
    [skill] = find_skills([], home)
    assert (skill.name, skill.origin, skill.id) == ("house-style", "own", str(real))
    assert set(skill.programs) == {"claude", "codex", "agy", "opencode"}


def test_where_a_skill_comes_from(home: Path, tmp_path: Path) -> None:
    _skill(home / ".claude/skills", "nexus-bus")
    _skill(home / ".codex/skills/.system", "pictures")
    downloaded = home / "downloads/skills"
    _skill(downloaded, "copywriting")
    _repository(downloaded, "git@github.com:some/skills.git")
    (home / ".claude/skills/copywriting").symlink_to(downloaded / "copywriting")
    work = tmp_path / "shop"
    _skill(work / ".claude/skills", "till")
    _repository(work, "/srv/shop.git")
    found = {skill.name: skill for skill in find_skills([str(work), str(work), str(tmp_path / "gone")], home)}
    assert {name: skill.origin for name, skill in found.items()} == {
        "nexus-bus": "lens", "pictures": "program", "copywriting": "web", "till": "project",
    }
    assert found["copywriting"].url == "https://github.com/some/skills"
    assert (found["till"].folders, found["till"].url) == (["shop"], None)


def test_only_plugins_that_are_on_count(home: Path) -> None:
    plugins = home / ".claude/plugins"
    for name in ("on", "off"):
        _skill(plugins / name / "skills", f"from-{name}")
    (plugins / "installed_plugins.json").write_text(json.dumps({"plugins": {
        name: [{"scope": "user", "installPath": str(plugins / name)}] for name in ("on", "off")
    }}))
    (home / ".claude/settings.json").write_text(json.dumps({"enabledPlugins": {"on": True, "off": False}}))
    assert [skill.name for skill in find_skills([], home)] == ["from-on"]


def test_saves_only_the_persons_own_and_never_over_a_change(home: Path) -> None:
    own = _skill(home / ".claude/skills", "house-style")
    twin = _skill(home / ".codex/skills", "house-style")
    theirs = _skill(home / ".codex/skills/.system", "pictures")
    before = read_skill(str(own), [], home)
    after = save_skill(str(own), before["text"] + "More.\n", before["sha256"], [], home)
    assert own.read_text() == twin.read_text() == after["text"]
    with pytest.raises(ValueError, match="changed"):
        save_skill(str(own), "Old.", before["sha256"], [], home)
    with pytest.raises(ValueError, match="Somebody else"):
        save_skill(str(theirs), "Mine.", read_skill(str(theirs), [], home)["sha256"], [], home)
    with pytest.raises(ValueError, match="not there"):
        read_skill(str(home / "secret/SKILL.md"), [], home)
