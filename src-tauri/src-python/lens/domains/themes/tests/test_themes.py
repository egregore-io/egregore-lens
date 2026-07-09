"""Phase 1: themes domain registers + works headless (no egregore)."""
import asyncio
import json

from lens.domains.themes.service import ThemesService
from lens.runtime.command import _REGISTRY
from lens.schemas.themes import ThemeAssetArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_registers_under_themes_namespace():
    ThemesService()
    assert {"themes.discover", "themes.read_css", "themes.read_snippet", "themes.open_folder"} <= set(_REGISTRY)


def test_discover_empty_root_serves_the_bundled_lineup(tmp_path, monkeypatch):
    """A fresh install ships Earl's three-theme lineup: Void is the
    foundations default (no theme file), Prism and Nocturne are bundled."""
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    svc = ThemesService()
    res = _run(svc.discover(body=None, app_handle=object()))
    assert [t.id for t in res.themes] == ["obsidian-nocturne", "obsidian-prism"]
    assert [t.name for t in res.themes] == ["Obsidian Nocturne", "Obsidian Prism"]
    assert res.snippets == [] and res.root == str(tmp_path)


def test_user_theme_shadows_bundled(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    override = tmp_path / "themes" / "obsidian-prism"
    override.mkdir(parents=True)
    (override / "theme.css").write_text(":root { --lens-accent: #ff0000; }\n")
    (override / "manifest.json").write_text(json.dumps({"name": "My Prism"}))
    svc = ThemesService()

    res = _run(svc.discover(body=None, app_handle=object()))
    prism = next(t for t in res.themes if t.id == "obsidian-prism")
    assert prism.name == "My Prism"

    css = _run(svc.read_css(body=ThemeAssetArgs(asset_id="obsidian-prism"), app_handle=object()))
    assert "#ff0000" in css.css


def test_read_css_falls_back_to_bundled(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    svc = ThemesService()
    css = _run(svc.read_css(body=ThemeAssetArgs(asset_id="obsidian-nocturne"), app_handle=object()))
    assert "--lens-accent: #82a6e8" in css.css
    assert "!important" not in css.css
