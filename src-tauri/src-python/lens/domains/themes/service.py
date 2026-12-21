"""Themes domain — community theme + snippet commands (Obsidian-style theming).

Themes live at ``<config>/themes/<id>/theme.css`` (+ ``manifest.json``); snippets at
``<config>/snippets/<id>.css``. The renderer injects their CSS into the
lens-theme / lens-user cascade layers.

Reshaped from the old ``commands/themes.py`` into a ``CommandService``: the nested
command fns became ``@register_command`` methods (namespace ``themes``), the helpers
moved to module level, the schemas to ``lens.schemas.themes``.
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.runtime.command import CommandService, register_command
from lens.schemas.themes import (
    SnippetMeta,
    ThemeAssetArgs,
    ThemeCssResult,
    ThemeListArgs,
    ThemeListResult,
    ThemeMeta,
    ThemePresetMeta,
    ThemesFolderResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

MAX_CSS_BYTES = 1_000_000
_ASSET_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$")


def _config_root() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".config" / "egregore-lens"


def _bundled_themes_root() -> Path:
    """Themes shipped WITH the app (Obsidian Prism / Nocturne — Operator's three-
    theme lineup; Obsidian Void is the foundations default, no theme file).
    Same ``<id>/theme.css`` shape as user themes; a user theme with the same
    id shadows the bundled one (Obsidian parity)."""
    return Path(__file__).parent / "bundled"


def _ensure_dirs() -> tuple[Path, Path]:
    root = _config_root()
    themes, snippets = root / "themes", root / "snippets"
    themes.mkdir(parents=True, exist_ok=True)
    snippets.mkdir(parents=True, exist_ok=True)
    return themes, snippets


def _safe_child(parent: Path, name: str) -> Path:
    if not _ASSET_ID_PATTERN.match(name):
        raise ValueError(f"invalid asset id: {name!r}")
    child = (parent / name).resolve()
    if not child.is_relative_to(parent.resolve()):
        raise ValueError(f"asset escapes root: {name!r}")
    return child


def _read_css(path: Path) -> str:
    data = path.read_bytes()
    if len(data) > MAX_CSS_BYTES:
        raise ValueError(f"css too large: {path.name} ({len(data)} bytes)")
    return data.decode("utf-8", errors="replace")


def _read_user_presets(path: Path) -> list[ThemePresetMeta]:
    """Community presets from ``<config>/themes/presets.json`` — the picker's
    source. Accepts ``{"presets": [...]}``, ``{"themes": [...]}`` or a bare
    list; bad entries are skipped loudly, never fatal (a hand-edited file must
    not take the whole discover call down)."""
    if not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text())
    except Exception:
        logger.warning("[themes] unparseable presets.json: %s", path)
        return []
    if isinstance(raw, dict):
        entries = raw.get("presets") or raw.get("themes") or []
    else:
        entries = raw
    if not isinstance(entries, list):
        logger.warning("[themes] presets.json is not a list: %s", path)
        return []
    presets: list[ThemePresetMeta] = []
    for entry in entries:
        try:
            presets.append(ThemePresetMeta.model_validate(entry))
        except Exception:
            logger.warning("[themes] bad preset entry skipped in %s: %r", path, entry)
    return presets


class ThemesService(CommandService):
    name = "themes"

    @register_command
    async def discover(self, body: ThemeListArgs, app_handle: "AppHandle") -> ThemeListResult:
        """Discover installed themes and snippets.  wire: themes.discover"""
        themes_dir, snippets_dir = _ensure_dirs()
        by_id: dict[str, ThemeMeta] = {}
        for root in (_bundled_themes_root(), themes_dir):
            if not root.is_dir():
                continue
            for entry in sorted(root.iterdir()):
                if not entry.is_dir() or not (entry / "theme.css").is_file():
                    continue
                meta: dict[str, Any] = {}
                manifest = entry / "manifest.json"
                if manifest.is_file():
                    try:
                        meta = json.loads(manifest.read_text())
                    except Exception:
                        logger.warning("[themes] bad manifest: %s", manifest)
                # Later root wins: a user theme shadows a bundled one.
                by_id[entry.name] = ThemeMeta(
                    id=entry.name,
                    name=str(meta.get("name") or entry.name),
                    version=meta.get("version"),
                    author=meta.get("author"),
                    min_lens_version=meta.get("minLensVersion"),
                )
        themes = sorted(by_id.values(), key=lambda t: t.name.lower())
        snippets = [
            SnippetMeta(id=entry.name, name=entry.stem)
            for entry in sorted(snippets_dir.iterdir())
            if entry.is_file() and entry.suffix == ".css"
        ]
        presets = _read_user_presets(themes_dir / "presets.json")
        return ThemeListResult(
            themes=themes,
            snippets=snippets,
            root=str(_config_root()),
            presets=presets,
        )

    @register_command
    async def read_css(self, body: ThemeAssetArgs, app_handle: "AppHandle") -> ThemeCssResult:
        """Read one theme's stylesheet by directory id (user shadows bundled).
        wire: themes.read_css"""
        themes_dir, _ = _ensure_dirs()
        user_dir = _safe_child(themes_dir, body.asset_id)
        if (user_dir / "theme.css").is_file():
            return ThemeCssResult(css=_read_css(user_dir / "theme.css"))
        bundled_dir = _safe_child(_bundled_themes_root(), body.asset_id)
        return ThemeCssResult(css=_read_css(bundled_dir / "theme.css"))

    @register_command
    async def read_snippet(self, body: ThemeAssetArgs, app_handle: "AppHandle") -> ThemeCssResult:
        """Read one snippet stylesheet by file name.  wire: themes.read_snippet"""
        _, snippets_dir = _ensure_dirs()
        snippet = _safe_child(snippets_dir, body.asset_id)
        if snippet.suffix != ".css":
            raise ValueError("snippets must be .css files")
        return ThemeCssResult(css=_read_css(snippet))

    @register_command
    async def open_folder(self, body: ThemeListArgs, app_handle: "AppHandle") -> ThemesFolderResult:
        """Reveal the themes/snippets root in the OS file manager.  wire: themes.open_folder"""
        _ensure_dirs()
        root = _config_root()
        if sys.platform == "darwin":
            opener = ["open", str(root)]
        elif sys.platform.startswith("win"):
            opener = ["explorer", str(root)]
        else:
            opener = ["xdg-open", str(root)]
        try:
            subprocess.Popen(opener)
        except Exception:
            logger.exception("[themes] failed to open folder")
        return ThemesFolderResult(path=str(root))
