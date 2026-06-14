"""Themes domain schemas (split from the old monolithic schemas surface)."""

from __future__ import annotations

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


class ThemeListResult(BaseModel):
    themes: list[ThemeMeta]
    snippets: list[SnippetMeta]
    root: str


class ThemeCssResult(BaseModel):
    css: str


class ThemesFolderResult(BaseModel):
    path: str
