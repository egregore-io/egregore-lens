"""Themes domain — community theme + snippet commands (Obsidian-style theming).

Themes live at ``<config>/themes/<id>/theme.css`` (+ ``manifest.json``); snippets at
``<config>/snippets/<id>.css``. The renderer injects their CSS into the
lens-theme / lens-user cascade layers.

Reshaped from the old ``commands/themes.py`` into a ``CommandService``: the nested
command fns became ``@register_command`` methods (namespace ``themes``), the helpers
moved to module level, the schemas to ``lens.schemas.themes``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import stat
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.runtime.command import CommandService, register_command
from lens.schemas.themes import (
    SnippetMeta,
    ThemeAllowArgs,
    ThemeAssetArgs,
    ThemeCssResult,
    ThemeListArgs,
    ThemeListResult,
    ThemeMeta,
    ThemePresetMeta,
    ThemesFolderResult,
    ThemeViewArgs,
    ThemeViewResult,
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
    return _read_text(path.resolve())


def _read_text(path: Path) -> str:
    """A plain file of a sensible size. No link, pipe or device, and never more than the limit in RAM."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with open(os.open(path, flags), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError(f"not a plain file: {path.name}")
        data = file.read(MAX_CSS_BYTES + 1)
    if len(data) > MAX_CSS_BYTES:
        raise ValueError(f"file too large: {path.name} (more than {MAX_CSS_BYTES} bytes)")
    return data.decode("utf-8", errors="replace")


def _read_views(raw: Any, manifest: Path) -> dict[str, str]:
    """The ``views`` of a manifest. An entry that is no text is left out and named in the log."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        logger.warning("[themes] views is not an object: %s", manifest)
        return {}
    views = {place: path for place, path in raw.items() if isinstance(path, str)}
    if len(views) != len(raw):
        logger.warning("[themes] a view without a file name was left out: %s", manifest)
    return views


def _points_elsewhere(folder: Path) -> bool:
    """A link, or on Windows any kind of reparse point (a junction is no symlink there)."""
    info = folder.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _own_folder(parent: Path, name: str) -> Path:
    """The folder of one theme itself, never one that only points to another."""
    folder = parent / name
    if _points_elsewhere(folder):
        raise ValueError(f"the folder of a theme cannot be a link: {name!r}")
    return _safe_child(parent, name)


def _theme_dir(theme_id: str) -> tuple[Path, bool]:
    """The folder that is in use, and whether it came with Lens: a theme of the user hides the bundled one of the same name."""
    themes_dir, _ = _ensure_dirs()
    if (_safe_child(themes_dir, theme_id) / "theme.css").is_file():
        return themes_dir / theme_id, False
    return _safe_child(_bundled_themes_root(), theme_id), True


_MARK = ".lens-allowed"


def _permissions() -> dict[str, str]:
    """Theme -> which folder the person agreed to, and the mark that Lens left in it."""
    try:
        kept = json.loads((_config_root() / "theme-views.json").read_text())
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in kept.items() if isinstance(v, str)} if isinstance(kept, dict) else {}


def _installation(folder: Path, bundled: bool) -> tuple[str, bool]:
    """Names this very installation, and says whether it may draw parts of Lens.

    The permission is a mark that only this Lens knows, in the very folder it was given for. Neither another
    theme in its place nor a copy of it has both, while a file that is saved in the same theme changes nothing.
    """
    if bundled:
        return "bundled", True
    info = folder.stat()
    place = f"{info.st_dev} {info.st_ino}"
    try:
        mark = _read_text(folder / _MARK)
    except (OSError, ValueError):
        mark = ""
    if mark and secrets.compare_digest(f"{place} {mark}".encode(), _permissions().get(folder.name, "").encode()):
        return hashlib.sha256(f"allowed {mark}".encode()).hexdigest(), True
    manifest = (folder / "manifest.json").stat()
    return hashlib.sha256(f"asked {place} {manifest.st_ino} {manifest.st_mtime_ns}".encode()).hexdigest(), False


def _replace_file(path: Path, text: str) -> None:
    beside = path.with_name(f"{path.name}.{secrets.token_hex(4)}.new")
    try:
        beside.write_text(text)
        beside.replace(path)
    finally:
        beside.unlink(missing_ok=True)


def _view_file(folder: Path, name: str) -> Path:
    """An MDX file inside the folder of a theme. Nothing outside of it, not over a link either."""
    root = folder.resolve()
    path = (root / name).resolve()
    if path.suffix != ".mdx" or not path.is_relative_to(root):
        raise ValueError(f"not an MDX file of this theme: {name!r}")
    return path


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
                        read = json.loads(manifest.read_text())
                        meta = read if isinstance(read, dict) else {}
                    except Exception:
                        logger.warning("[themes] bad manifest: %s", manifest)
                views = _read_views(meta.get("views"), manifest)
                if views and _points_elsewhere(entry):
                    logger.warning("[themes] a folder that is a link cannot draw parts of Lens: %s", entry)
                    views = {}
                installation, allowed = _installation(entry, root != themes_dir) if views else ("", False)
                # Later root wins: a user theme shadows a bundled one.
                by_id[entry.name] = ThemeMeta(
                    id=entry.name,
                    name=str(meta.get("name") or entry.name),
                    version=meta.get("version"),
                    author=meta.get("author"),
                    min_lens_version=meta.get("minLensVersion"),
                    builds_on=meta["buildsOn"] if isinstance(meta.get("buildsOn"), str) else None,
                    views=views,
                    allowed=allowed,
                    installation=installation,
                    folder=str(entry) if root == themes_dir else None,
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
        return ThemeCssResult(css=_read_css(_theme_dir(body.asset_id)[0] / "theme.css"))

    @register_command
    async def allow_views(self, body: ThemeAllowArgs, app_handle: "AppHandle") -> None:
        """The person agrees that the installation they were asked about draws parts of Lens.  wire: themes.allow_views"""
        folder, bundled = _theme_dir(body.theme_id)
        if bundled:
            raise ValueError("a theme that comes with Lens needs no permission")
        folder = _own_folder(folder.parent, folder.name)
        installation, allowed = _installation(folder, False)
        if installation != body.installation:
            raise ValueError("this theme is not the one you were asked about any more")
        if allowed:
            return
        mark = secrets.token_hex(16)
        _replace_file(folder / _MARK, mark)
        info = folder.stat()
        granted = f"{info.st_dev} {info.st_ino} {mark}"
        _replace_file(_config_root() / "theme-views.json", json.dumps({**_permissions(), folder.name: granted}, indent=2))

    @register_command
    async def read_view(self, body: ThemeViewArgs, app_handle: "AppHandle") -> ThemeViewResult:
        """Read one MDX file of the installation that was listed.  wire: themes.read_view"""
        folder, bundled = _theme_dir(body.theme_id)
        if not bundled:
            folder = _own_folder(folder.parent, folder.name)
        installation, allowed = _installation(folder, bundled)
        if not allowed or installation != body.installation:
            raise ValueError("this theme has not been allowed to draw parts of Lens")
        try:
            return ThemeViewResult(source=_read_text(_view_file(folder, body.path)))
        except FileNotFoundError:
            return ThemeViewResult(source=None)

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
