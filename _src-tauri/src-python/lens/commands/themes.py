"""Community theme + snippet commands (Obsidian-style theming).

Themes live at <config>/themes/<id>/theme.css (+ manifest.json), snippets at
<config>/snippets/<id>.css. The renderer injects their CSS into the
lens-theme / lens-user cascade layers, which are declared last and therefore
override everything shipped.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

from pydantic import BaseModel

try:
    from pytauri import AppHandle
except (ImportError, RuntimeError):

    class AppHandle:  # type: ignore[no-redef]
        pass


MAX_CSS_BYTES = 1_000_000
_ASSET_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$")


def themes_config_root() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".config" / "egregore-lens"


def _ensure_dirs() -> tuple[Path, Path]:
    root = themes_config_root()
    themes = root / "themes"
    snippets = root / "snippets"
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


class ThemeListArgs(BaseModel):
    pass


class ThemeAssetArgs(BaseModel):
    asset_id: str


class ThemeMeta(BaseModel):
    id: str
    name: str
    version: str | None = None
    author: str | None = None
    min_lens_version: str | None = None


class SnippetMeta(BaseModel):
    id: str
    name: str


class ThemeListResult(BaseModel):
    themes: list[ThemeMeta]
    snippets: list[SnippetMeta]
    root: str


class ThemeCssResult(BaseModel):
    css: str


class ThemesFolderResult(BaseModel):
    path: str


def register(commands: Any, *, logger: Any) -> None:
    @commands.command()
    async def list_themes(
        body: ThemeListArgs,
        app_handle: AppHandle,
    ) -> ThemeListResult:
        """Discover installed themes and snippets."""
        themes_dir, snippets_dir = _ensure_dirs()
        themes: list[ThemeMeta] = []
        for entry in sorted(themes_dir.iterdir()):
            if not entry.is_dir() or not (entry / "theme.css").is_file():
                continue
            meta: dict[str, Any] = {}
            manifest = entry / "manifest.json"
            if manifest.is_file():
                try:
                    meta = json.loads(manifest.read_text())
                except Exception:
                    logger.warning("[themes] bad manifest: %s", manifest)
            themes.append(
                ThemeMeta(
                    id=entry.name,
                    name=str(meta.get("name") or entry.name),
                    version=meta.get("version"),
                    author=meta.get("author"),
                    min_lens_version=meta.get("minLensVersion"),
                )
            )
        snippets = [
            SnippetMeta(id=entry.name, name=entry.stem)
            for entry in sorted(snippets_dir.iterdir())
            if entry.is_file() and entry.suffix == ".css"
        ]
        return ThemeListResult(
            themes=themes,
            snippets=snippets,
            root=str(themes_config_root()),
        )

    @commands.command()
    async def read_theme_css(
        body: ThemeAssetArgs,
        app_handle: AppHandle,
    ) -> ThemeCssResult:
        """Read one theme's stylesheet by directory id."""
        themes_dir, _ = _ensure_dirs()
        theme_dir = _safe_child(themes_dir, body.asset_id)
        return ThemeCssResult(css=_read_css(theme_dir / "theme.css"))

    @commands.command()
    async def read_snippet_css(
        body: ThemeAssetArgs,
        app_handle: AppHandle,
    ) -> ThemeCssResult:
        """Read one snippet stylesheet by file name."""
        _, snippets_dir = _ensure_dirs()
        snippet = _safe_child(snippets_dir, body.asset_id)
        if snippet.suffix != ".css":
            raise ValueError("snippets must be .css files")
        return ThemeCssResult(css=_read_css(snippet))

    @commands.command()
    async def open_themes_folder(
        body: ThemeListArgs,
        app_handle: AppHandle,
    ) -> ThemesFolderResult:
        """Reveal the themes/snippets root in the OS file manager."""
        _ensure_dirs()
        root = themes_config_root()
        opener: list[str]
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
