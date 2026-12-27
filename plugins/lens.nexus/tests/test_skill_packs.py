from __future__ import annotations

import json
import os
from pathlib import Path
import sys

import pytest

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus_plugin.skill_packs import MAX_TEXT_BYTES, find_packs, list_folder, look_into, read_file
from lens_nexus_plugin.skill_shelf import find_skills

SHOP = "claude:shop@market"
COMMIT = "a" * 40


def _write(file: Path, said: object) -> Path:
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(said if isinstance(said, str) else json.dumps(said), encoding="utf-8")
    return file


def _skill(folder: Path, name: str) -> Path:
    return _write(folder / name / "SKILL.md", f"---\nname: {name}\ndescription: About {name}.\n---\n\nWhat to do.\n")


@pytest.fixture
def home(tmp_path: Path) -> Path:
    """A catalog with four packs. One is here, one lies in the catalog, one only on the web, one leads out of it."""
    home = tmp_path / "home"
    root = home / ".claude/plugins"
    catalog, shop = root / "marketplaces/market", root / "cache/market/shop/1.0.0"
    _write(home / ".claude/settings.json", {"enabledPlugins": {"shop@market": True}})
    _write(root / "known_marketplaces.json", {"market": {"source": {"source": "github", "repo": "some/market"}, "installLocation": str(catalog)}})
    _write(catalog / ".claude-plugin/marketplace.json", {"plugins": [
        {"name": "shop", "description": "Sells \u202ethings.\n", "category": "development", "source": {"source": "url", "url": "https://github.com/some/shop.git", "sha": COMMIT}},
        {"name": "near", "source": "./near", "strict": False, "skills": ["./skills/one"]},
        {"name": "far", "source": {"source": "url", "url": "https://github.com/some/far", "path": "packs/far", "sha": COMMIT}, "homepage": "javascript:alert(1)"},
        {"name": "out", "source": "../../../.."},
    ]})
    _skill(catalog / "near/skills", "one")
    _skill(catalog / "near/skills", "two")
    _write(root / "installed_plugins.json", {"plugins": {"shop@market": [{
        "scope": "user", "installPath": str(shop), "version": "1.0.0", "installedAt": "2026-01-02T03:04:05Z", "gitCommitSha": COMMIT,
    }]}})
    _skill(shop / "skills", "till")
    _write(shop / "README.md", "# Shop\n")
    return home


def _shop(home: Path) -> Path:
    return home / ".claude/plugins/cache/market/shop/1.0.0"


def test_packs_that_are_here_and_those_in_a_catalog(home: Path) -> None:
    packs = {pack.id: pack.to_dict() for pack in find_packs(home)}
    shop, near, far, out = (packs[f"claude:{name}@market"] for name in ("shop", "near", "far", "out"))
    assert (shop["have"], shop["on"], shop["version"], shop["kind"], shop["says"]) == (True, True, "1.0.0", "development", "Sells things.")
    assert shop["url"] == "https://github.com/some/shop"
    assert [skill["path"] for skill in shop["inside"]["skills"]] == ["skills/till/SKILL.md"]
    assert (near["have"], near["here"], near["inside"], near["url"]) == (False, True, None, "https://github.com/some/market")
    assert (far["here"], far["home"], far["url"]) == (False, None, f"https://github.com/some/far/tree/{COMMIT}/packs/far")
    assert not out["here"]
    assert [skill["name"] for skill in look_into("claude:near@market", home)["skills"]] == ["one"]
    with pytest.raises(ValueError, match="not on this computer"):
        look_into("claude:far@market", home)


def test_what_a_pack_brings(home: Path) -> None:
    shop = _shop(home)
    _write(shop / ".claude-plugin/plugin.json", {"name": "shop", "hooks": "./hooks/hooks.json", "monitors": "./watch.json", "mcpServers": "./gone.json"})
    _write(shop / "hooks/hooks.json", {"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "x"}]}]}})
    _write(shop / ".mcp.json", {"mcpServers": {"till": {"command": "npx", "args": ["till"], "env": {"KEY": "secret"}}, "far": {"url": "https://example.org/mcp?key=secret"}}})
    _write(shop / "agents/seller.md", "---\nname: seller\ndescription: Sells.\n---\n")
    _write(shop / "skills/till/count.py", "print(1)")
    found = look_into(SHOP, home)
    assert found["hooks"] == [{"event": "SessionStart", "ways": ["command"], "path": "hooks/hooks.json"}]
    assert [(one["name"], one["starts"], one["host"]) for one in found["servers"]] == [("till", "npx till", ""), ("far", "", "example.org")]
    assert "secret" not in json.dumps(found)
    assert [agent["path"] for agent in found["agents"]] == ["agents/seller.md"]
    assert (found["scripts"], found["also"], found["unread"]) == (True, ["monitors"], ["./gone.json"])


def test_files_never_lead_out_of_the_pack(home: Path) -> None:
    shop, secret = _shop(home), _write(home / "secret.md", "Mine.")
    for hidden in ("node_modules/a/index.js", ".git/config", "docs/b.md"):
        _write(shop / hidden, "x")
    (shop / "secret.md").symlink_to(secret)
    (shop / "all").symlink_to(home)
    assert [(one["path"], one["folder"]) for one in list_folder(SHOP, "", home)["entries"]] == [("docs", True), ("skills", True), ("README.md", False)]
    assert [one["path"] for one in list_folder(SHOP, "docs", home)["entries"]] == ["docs/b.md"]
    for path in ("..", "all", str(home), "node_modules", ".git"):
        with pytest.raises(ValueError, match="not in the pack"):
            list_folder(SHOP, path, home)
    for path in ("secret.md", "all/secret.md", "../../../../../../secret.md", str(secret), ".git/config", "docs"):
        with pytest.raises(ValueError, match="not in the pack"):
            read_file(SHOP, path, home)


def test_says_why_a_file_has_no_text(home: Path) -> None:
    shop = _shop(home)
    (shop / "picture.png").write_bytes(b"\x89PNG\0")
    (shop / "long.md").write_text("x" * (MAX_TEXT_BYTES + 1))
    assert read_file(SHOP, "README.md", home) == {"text": "# Shop\n", "why": None}
    assert read_file(SHOP, "picture.png", home) == {"text": None, "why": "no words"}
    assert read_file(SHOP, "long.md", home) == {"text": None, "why": "too long"}


def test_packs_of_other_programs_and_their_skills(home: Path) -> None:
    _write(home / ".codex/config.toml", '[plugins."desk@store"]\nenabled = true\n[plugins."gone@store"]\nenabled = true\n')
    for version in ("1", "2"):
        _skill(home / f".codex/plugins/cache/store/desk/{version}/skills", f"write-{version}")
    _write(home / ".codex/plugins/cache/store/desk/2/.codex-plugin/plugin.json", {"name": "desk", "version": "2", "interface": {"displayName": "The desk", "category": "Work"}})
    os.utime(home / ".codex/plugins/cache/store/desk/1", (1, 1))
    _write(home / ".gemini/config/plugins/lamp/plugin.json", {"name": "lamp"})
    _skill(home / ".gemini/config/plugins/lamp/skills", "light")
    _write(home / ".gemini/config/config.json", {"plugins": {"lamp": {"enabled": False}}})
    packs = {pack.id: pack for pack in find_packs(home) if pack.have}
    assert set(packs) == {SHOP, "codex:desk@store", "agy:lamp"}
    assert (packs["codex:desk@store"].title, packs["codex:desk@store"].version, packs["agy:lamp"].on) == ("The desk", "2", False)
    _skill(home / ".claude/skills", "house-style")
    # What is turned off gives nobody a skill.
    assert {skill.name: skill.in_pack for skill in find_skills([], home)} == {"till": True, "write-2": True, "house-style": False}
