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
    """A fresh install ships the bundled lineup: Void is the foundations
    default (no theme file); Starlight/Deco/Prism/Nocturne (inline cards) and Dracula/
    One Dark (More-presets modal) are bundled theme dirs."""
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    svc = ThemesService()
    res = _run(svc.discover(body=None, app_handle=object()))
    assert [t.id for t in res.themes] == [
        "dracula",
        "obsidian-deco",
        "obsidian-nocturne",
        "obsidian-prism",
        "obsidian-starlight",
        "one-dark",
    ]
    assert [t.name for t in res.themes] == [
        "Dracula",
        "Obsidian Deco",
        "Obsidian Nocturne",
        "Obsidian Prism",
        "Obsidian Starlight",
        "One Dark",
    ]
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


def test_starlight_inherits_obsidian_surfaces(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    asset = _run(ThemesService().read_css(
        body=ThemeAssetArgs(asset_id="obsidian-starlight"), app_handle=object()
    ))
    tokens = {line.strip().split(":", 1)[0] for line in asset.css.splitlines()
              if line.strip().startswith("--lens-")}
    assert "--lens-accent" in tokens
    assert not any(token.startswith(("--lens-bg-", "--lens-surface-", "--lens-plate-"))
                   for token in tokens)
    assert tokens.isdisjoint({"--lens-text-primary", "--lens-chrome-bg", "--lens-stage-base",
                              "--lens-border-default", "--lens-row-selected"})


def test_discover_reads_community_presets_and_skips_bad_entries(tmp_path, monkeypatch):
    """<config>/themes/presets.json feeds the settings picker; a broken entry
    is skipped, not fatal (hand-edited community files)."""
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    themes_dir = tmp_path / "themes"
    themes_dir.mkdir(parents=True)
    (themes_dir / "presets.json").write_text(json.dumps({
        "presets": [
            {
                "kind": "appearance",
                "id": "solar",
                "name": "Solar",
                "desc": "Community preset",
                "swatches": ["#fdf6e3", "#b58900", "#073642"],
                "settings": {"accent": "#b58900", "contrast": 52},
            },
            {"kind": "nonsense", "id": "broken"},
        ]
    }))
    svc = ThemesService()
    res = _run(svc.discover(body=None, app_handle=object()))
    assert [p.id for p in res.presets] == ["solar"]
    assert res.presets[0].settings == {"accent": "#b58900", "contrast": 52}


def test_discover_without_presets_file_returns_empty_list(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    svc = ThemesService()
    res = _run(svc.discover(body=None, app_handle=object()))
    assert res.presets == []


def test_every_dark_obsidian_theme_leaves_the_blacks_to_the_foundation():
    """One set of blacks for all of them: a theme brings its accents, its edges and its light version."""
    import re
    from pathlib import Path

    import lens.domains.themes as themes

    bundled = Path(themes.__file__).parent / "bundled"
    found = sorted(bundled.glob("obsidian-*/theme.css"))
    assert len(found) >= 4
    for sheet in found:
        text = re.sub(r"/\*.*?\*/", "", sheet.read_text(encoding="utf-8"), flags=re.S)
        for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", text):
            if selector.strip() != ":root":
                continue
            # What is raised or selected lies on the ground and may have the theme's own metal.
            own = re.findall(r"--lens-(?:bg|surface-(?!raised|selected)|stage|chrome-bg|plate-(?:rail|center|side))[\w-]*(?=\s*:)", body)
            assert own == [], f"{sheet.parent.name} sets blacks of its own: {own}"
