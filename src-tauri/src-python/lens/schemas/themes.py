"""Themes domain schemas (split from the old monolithic schemas surface)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class ThemeListArgs(BaseModel):
    pass


class ThemeAssetArgs(BaseModel):
    asset_id: str


class ThemeAllowArgs(BaseModel):
    theme_id: str
    #: The installation the person was asked about.
    installation: str


class ThemeViewArgs(BaseModel):
    theme_id: str
    path: str
    installation: str


class ThemeViewResult(BaseModel):
    #: None: the name is fine, but there is no such file (yet).
    source: str | None


class ThemeMeta(BaseModel):
    id: str
    name: str
    version: str | None = None
    author: str | None = None
    min_lens_version: str | None = None
    builds_on: str | None = None
    #: Place in Lens -> MDX file in the folder of the theme.
    views: dict[str, str] = {}
    #: Comes with Lens, or the person agreed that this installation of it draws parts of Lens.
    allowed: bool = False
    #: Names this very installation. Another theme in a folder of the same name gets another one.
    installation: str = ""
    #: Where a theme of the person lies, so that Lens can see when a file is saved.
    folder: str | None = None


class SnippetMeta(BaseModel):
    id: str
    name: str


class ThemePresetMeta(BaseModel):
    """One entry of ``<config>/themes/presets.json`` (community presets).

    Same shape as the bundled lineup in the renderer's ``bundledThemes.json``:
    ``kind='theme'`` selects a spine theme by ``theme_id`` (None = the
    foundations Void base); ``kind='appearance'`` applies the knob deltas in
    ``settings``. The renderer re-validates ``settings`` before applying."""

    kind: Literal["theme", "appearance"]
    id: str
    name: str
    desc: str | None = None
    swatches: list[str] = []
    theme_id: str | None = None
    settings: dict[str, str | int | float | bool] | None = None


class ThemeListResult(BaseModel):
    themes: list[ThemeMeta]
    snippets: list[SnippetMeta]
    root: str
    presets: list[ThemePresetMeta] = []


class ThemeCssResult(BaseModel):
    css: str


class ThemesFolderResult(BaseModel):
    path: str
