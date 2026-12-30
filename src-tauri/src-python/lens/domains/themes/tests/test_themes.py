"""Phase 1: themes domain registers + works headless (no egregore)."""
import asyncio
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens.domains.themes.service import ThemesService
from lens.runtime.command import _REGISTRY
from lens.schemas.themes import ThemeAllowArgs, ThemeAssetArgs, ThemeViewArgs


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


def _harbour(root, name="harbour", say="# Boats"):
    theme = root / "themes" / name
    (theme / "views").mkdir(parents=True)
    (theme / "theme.css").write_text(":root {}")
    (theme / "views" / "board.mdx").write_text(say)
    (theme / "manifest.json").write_text(json.dumps(
        {"name": "Harbour", "buildsOn": "obsidian-deco", "views": {"board": "views/board.mdx", "chat": 3}}))
    return theme


def _listed(theme_id="harbour"):
    return next(t for t in _run(ThemesService().discover(body=None, app_handle=object())).themes if t.id == theme_id)


def _read(path="views/board.mdx", installation=None, theme_id="harbour"):
    args = ThemeViewArgs(theme_id=theme_id, path=path, installation=installation or _listed(theme_id).installation)
    return _run(ThemesService().read_view(body=args, app_handle=object())).source


def _allow(installation=None, theme_id="harbour"):
    args = ThemeAllowArgs(theme_id=theme_id, installation=installation or _listed(theme_id).installation)
    _run(ThemesService().allow_views(body=args, app_handle=object()))


def test_a_theme_names_its_views_and_shows_none_before_the_person_agreed(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = _harbour(tmp_path)
    listed = _listed()
    assert (listed.views, listed.builds_on, listed.allowed, listed.folder) == (
        {"board": "views/board.mdx"}, "obsidian-deco", False, str(theme))
    with pytest.raises(ValueError):
        _read()
    _allow()
    assert _listed().allowed and _read() == "# Boats"
    # Saving in the same theme goes on working, for the views and for the manifest.
    known = _listed().installation
    (theme / "views" / "board.mdx").write_text("# More boats")
    (theme / "manifest.json").write_text(json.dumps({"views": {"board": "views/board.mdx"}}))
    assert _read(installation=known) == "# More boats"


def test_another_theme_in_the_same_place_does_not_inherit_the_permission(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = _harbour(tmp_path)
    asked = _listed().installation
    _allow()
    known = _listed().installation
    mark = (theme / ".lens-allowed").read_text()
    shutil.rmtree(theme)
    _harbour(tmp_path, say="# Somebody else")
    assert not _listed().allowed
    for installation in (known, asked, _listed().installation):
        with pytest.raises(ValueError):
            _read(installation=installation)
    # A whole copy with its mark, put in the place of the theme that was allowed, asks again as well.
    _allow()
    known = _listed().installation
    shutil.copytree(theme, tmp_path / "copy-of-it")
    theme.rename(tmp_path / "away")
    (tmp_path / "copy-of-it").rename(theme)
    assert (theme / ".lens-allowed").is_file() and not _listed().allowed
    with pytest.raises(ValueError):
        _read(installation=known)
    # A mark of another theme does not help either.
    (_harbour(tmp_path, "copy") / ".lens-allowed").write_text(mark)
    assert not _listed("copy").allowed


def test_the_yes_counts_only_for_the_theme_one_was_asked_about(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = _harbour(tmp_path)
    asked = _listed().installation
    theme.rename(tmp_path / "old")
    _harbour(tmp_path, say="# Somebody else")
    with pytest.raises(ValueError):
        _allow(installation=asked)
    assert not _listed().allowed


@pytest.mark.skipif(os.name == "nt", reason="links and pipes need rights there")
def test_a_view_is_a_plain_file_of_its_own_theme(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = _harbour(tmp_path)
    _allow()
    (tmp_path / "secret.mdx").write_text("secret")
    (theme / "views" / "way-out.mdx").symlink_to(tmp_path / "secret.mdx")
    (theme / "views" / "folder.mdx").mkdir()
    (theme / "views" / "large.mdx").write_text("x" * 1_000_001)
    os.mkfifo(theme / "views" / "pipe.mdx")
    for path in ("../../secret.mdx", "views/way-out.mdx", "theme.css", str(tmp_path / "secret.mdx"),
                 "views/large.mdx", "views/pipe.mdx", "views/folder.mdx"):
        with pytest.raises((ValueError, OSError)):
            _read(path)
    assert _read("views/not-yet.mdx") is None


@pytest.mark.skipif(os.name == "nt", reason="links and pipes need rights there")
def test_a_folder_that_points_to_another_theme_draws_nothing(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = _harbour(tmp_path)
    _allow()
    known = _listed().installation
    (tmp_path / "themes" / "alias").symlink_to(theme, target_is_directory=True)
    assert _listed("alias").views == {}
    with pytest.raises(ValueError):
        _read(installation=known, theme_id="alias")


def test_a_theme_of_the_person_hides_the_bundled_one_and_its_permission(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    _harbour(tmp_path, "obsidian-deco")
    assert not _listed("obsidian-deco").allowed
    with pytest.raises(ValueError):
        _read(installation="bundled", theme_id="obsidian-deco")


def test_a_manifest_that_is_no_object_does_not_take_the_list_down(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    theme = tmp_path / "themes" / "odd"
    theme.mkdir(parents=True)
    (theme / "theme.css").write_text(":root {}")
    (theme / "manifest.json").write_text("[]")
    themes = _run(ThemesService().discover(body=None, app_handle=object())).themes
    assert next(t for t in themes if t.id == "odd").name == "odd"


def test_a_reparse_point_counts_as_a_link_also_where_python_has_no_word_for_it(tmp_path, monkeypatch):
    """A Windows junction, on a Python without Path.is_junction (3.11)."""
    monkeypatch.delattr(Path, "is_junction", raising=False)
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    _harbour(tmp_path)
    _allow()
    assert _read() == "# Boats"
    known = _listed().installation
    real = Path.lstat

    def lstat(self):
        info = real(self)
        return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=0x400) if self.name == "harbour" else info

    monkeypatch.setattr(Path, "lstat", lstat)
    assert _listed().views == {}
    with pytest.raises(ValueError):
        _read(installation=known)
