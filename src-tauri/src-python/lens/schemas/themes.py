"""Themes domain schemas (split from the old monolithic schemas surface)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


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
