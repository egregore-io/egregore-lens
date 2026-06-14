"""Phase 1: themes domain registers + works headless (no egregore)."""
import asyncio

from lens.domains.themes.service import ThemesService
from lens.runtime.command import _REGISTRY


def test_registers_under_themes_namespace():
    ThemesService()
    assert {"themes.discover", "themes.read_css", "themes.read_snippet", "themes.open_folder"} <= set(_REGISTRY)


def test_discover_empty_root(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    svc = ThemesService()
    res = asyncio.new_event_loop().run_until_complete(svc.discover(body=None, app_handle=object()))
    assert res.themes == [] and res.snippets == [] and res.root == str(tmp_path)
