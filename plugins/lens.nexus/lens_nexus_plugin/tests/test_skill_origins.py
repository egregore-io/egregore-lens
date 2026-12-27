import json
from pathlib import Path
import subprocess

from lens_nexus_plugin.skill_shelf import find_skills

COMMIT = "a" * 40


def _write(file: Path, said: object) -> None:
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(said if isinstance(said, str) else json.dumps(said), encoding="utf-8")


def _skill(folder: Path) -> Path:
    _write(folder / "SKILL.md", f"---\nname: {folder.name}\ndescription: d\n---\n{folder}")
    return folder


def _plugins(home: Path, plugins: dict[str, tuple[object, dict]]) -> None:
    """name -> what the marketplace says of its source, and what else the install wrote down"""
    root = home / ".claude/plugins"
    _write(home / ".claude/settings.json", {"enabledPlugins": {f"{name}@shop": True for name in plugins}})
    _write(root / "known_marketplaces.json", {"shop": {"source": {"source": "github", "repo": "some/shop"}, "installLocation": str(root / "shop")}})
    _write(root / "shop/.claude-plugin/marketplace.json", {"plugins": [{"name": name, "source": source} for name, (source, _) in plugins.items()]})
    _write(root / "installed_plugins.json", {"plugins": {
        f"{name}@shop": [{"scope": "user", "installPath": str(root / "cache" / name), **more}] for name, (_, more) in plugins.items()}})
    for name in plugins:
        _skill(root / "cache" / name / "skills" / f"of-{name}")


def _addresses(home: Path) -> dict[str, str | None]:
    return {skill.name: skill.url for skill in find_skills([], home)}


def test_a_plugin_skill_leads_to_its_folder_as_it_was_fetched(tmp_path: Path) -> None:
    sha = {"gitCommitSha": COMMIT}
    _plugins(tmp_path, {
        "beside": ("./plugins/beside", sha),
        "whole": ("./", sha),
        "elsewhere": ({"source": "url", "url": "https://name:key@github.com/other/one.git?token=key"}, sha),
        "part": ({"source": "git-subdir", "url": "https://github.com/other/many.git", "path": "tools/part"}, sha),
        "unversioned": ("./plugins/unversioned", {}),
        "outside": ("../outside", sha),
        "lab": ({"source": "url", "url": "https://git.example.com/a/b.git"}, sha),
    })
    assert _addresses(tmp_path) == {
        "of-beside": f"https://github.com/some/shop/tree/{COMMIT}/plugins/beside/skills/of-beside",
        "of-whole": f"https://github.com/some/shop/tree/{COMMIT}/skills/of-whole",
        "of-elsewhere": f"https://github.com/other/one/tree/{COMMIT}/skills/of-elsewhere",
        "of-part": f"https://github.com/other/many/tree/{COMMIT}/tools/part/skills/of-part",
        "of-unversioned": "https://github.com/some/shop",
        "of-outside": None,
        "of-lab": "https://git.example.com/a/b",
    }
    assert {skill.name for skill in find_skills([], tmp_path) if skill.origin == "web"} == {
        "of-beside", "of-whole", "of-elsewhere", "of-part", "of-unversioned", "of-lab"}


def test_a_plugin_nobody_lists_leads_to_the_repository_it_names(tmp_path: Path) -> None:
    _plugins(tmp_path, {"named": (None, {"gitCommitSha": COMMIT}), "silent": (None, {"gitCommitSha": COMMIT})})
    _write(tmp_path / ".claude/plugins/cache/named/.claude-plugin/plugin.json", {"repository": "https://github.com/some/named"})
    assert _addresses(tmp_path) == {"of-named": "https://github.com/some/named", "of-silent": None}


def test_a_linked_folder_is_followed_to_its_list_or_its_repository(tmp_path: Path) -> None:
    fetched, cloned = _skill(tmp_path / ".agents/skills/fetched"), _skill(tmp_path / "work/tools/cloned")
    _skill(tmp_path / ".agents/skills/own")
    _write(tmp_path / ".agents/.skill-lock.json", {"skills": {"fetched": {"source": "some/skills", "sourceType": "github", "skillPath": "skills/fetched/SKILL.md"}}})
    subprocess.run(["git", "init", "-q", str(tmp_path / "work")], check=True)
    subprocess.run(["git", "-C", str(tmp_path / "work"), "remote", "add", "origin", "git@github.com:me/tools.git"], check=True)
    (tmp_path / ".claude/skills").mkdir(parents=True)
    for folder in (fetched, cloned):
        (tmp_path / ".claude/skills" / folder.name).symlink_to(folder)
    assert _addresses(tmp_path) == {"fetched": "https://github.com/some/skills", "cloned": "https://github.com/me/tools", "own": None}


def test_broken_files_say_nothing(tmp_path: Path) -> None:
    _plugins(tmp_path, {"one": ("./", {"gitCommitSha": 7})})
    _write(tmp_path / ".claude/plugins/shop/.claude-plugin/marketplace.json", "{")
    _write(tmp_path / ".claude/plugins/known_marketplaces.json", "[]")
    assert _addresses(tmp_path) == {"of-one": None}
