"""The packs of skills on this computer, and those in the catalogs a program keeps here.

Reads what the programs wrote down themselves and what lies in a pack. Nothing of a pack is run, and a
path never leads out of its pack. Only `fetch_and_look` asks GitHub, for the one pack a person opened.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import tomllib
from typing import Any
import unicodedata
from urllib.parse import urlsplit

from lens_nexus_plugin.agent_skills import parse_skill_metadata
from lens_nexus_plugin.skill_pack_fetch import FetchProblem, Source, fetch, kept, source_of
from lens_nexus_plugin.skill_origins import page_of, read_object, repository_of, source_in_catalog

MAX_TEXT_BYTES = 512 * 1024
MAX_IN_FOLDER = 2000
MAX_PARTS = 500
MAX_LOOKED_AT = 4000
MAX_LINE = 600

# What is not the pack's own: what an installer fetched for it, and marks a program puts beside it.
_LEFT_OUT = frozenset({"node_modules", ".git", ".in_use", ".orphaned_at"})
_MANIFESTS = (".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "plugin.json")
_SCRIPTS = frozenset({".py", ".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".ps1", ".bat", ".cmd", ".rb", ".pl", ".php"})
_OTHER_FOLDERS = ("bin", "monitors", "output-styles", "themes")
# Words of a manifest that only describe the pack, or that are read below.
_KNOWN = frozenset({
    "$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "keywords", "category", "tags",
    "source", "strict", "interface", "logo", "icon", "skills", "agents", "commands", "hooks", "mcpServers", "lspServers",
    "bundledContentVariant", "types", "userConfig",
})


@dataclass(slots=True)
class Pack:
    id: str
    #: The program that uses it, or whose catalog lists it.
    program: str
    name: str
    title: str
    says: str
    kind: str
    url: str | None
    home: str | None
    have: bool = False
    on: bool = False
    version: str = ""
    commit: str = ""
    added: str = ""
    updated: str = ""
    #: Where it lies on this computer.
    folder: Path | None = None
    #: What its catalog says about it.
    listed: dict[str, Any] = field(default_factory=dict)
    #: Where it can be looked at while it is not here.
    source: Source | None = None
    #: Files of it that Lens did not take along.
    left_out: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "program": self.program, "name": self.name, "title": self.title, "says": self.says, "kind": self.kind,
            "url": self.url, "home": self.home, "have": self.have, "on": self.on, "version": self.version, "commit": self.commit,
            "added": self.added, "updated": self.updated, "here": self.folder is not None, "listed": bool(self.listed),
            "canFetch": self.folder is None and self.source is not None,
            "inside": inside(self) if self.have and self.folder else None,
        }


def _plain(said: Any, limit: int = MAX_LINE) -> str:
    """One line of somebody else's words, without signs that hide or turn text."""
    if not isinstance(said, str):
        return ""
    line = " ".join("".join(sign if unicodedata.category(sign) not in ("Cc", "Cf", "Cs") else " " if sign.isspace() else "" for sign in said).split())
    return line if len(line) <= limit else line[: limit - 1].rstrip() + "…"


def _web(said: Any) -> str | None:
    if not isinstance(said, str):
        return None
    try:
        parts = urlsplit(said.strip())
        return said.strip() if parts.scheme in ("http", "https") and parts.hostname and not parts.username else None
    except ValueError:
        return None


def _folder(said: Any) -> Path | None:
    if not isinstance(said, str) or not said:
        return None
    try:
        folder = Path(said).resolve(strict=True)
        return folder if folder.is_dir() else None
    except OSError:
        return None


def within(folder: Path, said: str) -> Path | None:
    """The real place of a path in a pack, or nothing when it is not there or leads out of the pack."""
    try:
        root = folder.resolve(strict=True)
        real = (root / said).resolve(strict=True)
        steps = real.relative_to(root).parts
    except (OSError, ValueError, RuntimeError):
        return None
    return None if _LEFT_OUT.intersection(steps) else real


def _manifest(folder: Path) -> dict[str, Any]:
    for name in _MANIFESTS:
        if (file := within(folder, name)) and (said := read_object(file)):
            return said
    return {}


def _entries(folder: Path) -> Iterator[os.DirEntry[str]]:
    try:
        with os.scandir(folder) as found:
            for count, entry in enumerate(found):
                if count >= MAX_LOOKED_AT:
                    return
                yield entry
    except OSError:
        return


# ---- which packs there are


def _catalogs(home: Path) -> Iterator[tuple[str, dict[str, Any], dict[str, Any]]]:
    """Every pack in the catalogs of Claude: the name of the catalog, what is known of it, and its line."""
    for market, known in read_object(home / ".claude/plugins/known_marketplaces.json").items():
        place = _folder(known.get("installLocation")) if isinstance(known, dict) else None
        listed = read_object(place / ".claude-plugin/marketplace.json").get("plugins") if place else None
        for entry in listed if isinstance(listed, list) else ():
            if isinstance(entry, dict) and isinstance(entry.get("name"), str):
                yield market, known, entry


def _described(program: str, full: str, folder: Path | None, listed: dict[str, Any], repository: str | None, base: str | None, commit: Any) -> Pack:
    own = _manifest(folder) if folder else {}
    shown = own.get("interface") if isinstance(own.get("interface"), dict) else {}
    name = _plain(listed.get("name") or own.get("name") or full.rpartition("@")[0] or full, 120)
    return Pack(
        id=f"{program}:{full}", program=program, name=name, folder=folder, listed=listed,
        title=_plain(listed.get("displayName") or own.get("displayName") or shown.get("displayName"), 120),
        says=_plain(listed.get("description") or own.get("description")),
        kind=_plain(listed.get("category") or own.get("category") or shown.get("category"), 60).lower() or "other",
        url=page_of(repository, commit, base) if repository else None,
        home=_web(listed.get("homepage") or own.get("homepage")),
        version=_plain(own.get("version") or listed.get("version"), 60),
        commit=commit if isinstance(commit, str) else "",
    )


def _of_claude(home: Path) -> Iterator[Pack]:
    root = home / ".claude/plugins"
    on = read_object(home / ".claude/settings.json").get("enabledPlugins")
    installed = read_object(root / "installed_plugins.json").get("plugins")
    here = {}
    for full, places in (installed.items() if isinstance(installed, dict) else ()):
        records = [place for place in places if isinstance(place, dict)] if isinstance(places, list) else []
        if records:
            here[full] = next((place for place in records if place.get("scope") == "user"), records[0])

    def one(full: str, known: dict[str, Any], entry: dict[str, Any]) -> Pack:
        record = here.pop(full, None)
        folder = _folder(record.get("installPath")) if record else None
        if not record and isinstance(entry.get("source"), str) and (place := _folder(known.get("installLocation"))):
            # It lies in the catalog itself, so it can be looked into before anybody has it.
            folder = within(place, entry["source"])
        repository, base = source_in_catalog(entry, known)
        if not repository and folder:
            repository, base = repository_of(_manifest(folder).get("repository")), None
        source = entry.get("source")
        commit = record.get("gitCommitSha") if record else source.get("sha") if isinstance(source, dict) else None
        pack = _described("claude", full, folder, entry, repository, base, commit)
        if record:
            pack.have, pack.on = True, isinstance(on, dict) and bool(on.get(full))
            pack.version = _plain(record.get("version"), 60) or pack.version
            pack.added, pack.updated = _plain(record.get("installedAt"), 40), _plain(record.get("lastUpdated"), 40)
        elif folder is None:
            pack.source = source_of(repository, commit, base)
        return pack

    seen = set()
    for market, known, entry in _catalogs(home):
        full = f"{entry['name']}@{market}"
        if full not in seen:
            seen.add(full)
            yield one(full, known, entry)
    # What its catalog has dropped since is still here.
    for full in list(here):
        yield one(full, {}, {})


def _of_codex(home: Path) -> Iterator[Pack]:
    """Codex writes down which ones are in use, and keeps each version it fetched in a folder of its own."""
    try:
        packs = tomllib.loads((home / ".codex/config.toml").read_text(encoding="utf-8")).get("plugins")
    except (OSError, ValueError):
        return
    for full, said in packs.items() if isinstance(packs, dict) else ():
        name, _, market = full.rpartition("@")
        place = within(home / ".codex/plugins/cache", f"{market}/{name}") if name and market else None
        versions = [entry for entry in _entries(place) if entry.is_dir(follow_symlinks=False) and entry.name not in _LEFT_OUT] if place else []
        if not versions:
            continue
        folder = Path(max(versions, key=lambda entry: entry.stat().st_mtime).path)
        pack = _described("codex", full, folder, {}, repository_of(_manifest(folder).get("repository")), None, None)
        pack.have, pack.on = True, isinstance(said, dict) and said.get("enabled") is not False
        yield pack


def _of_antigravity(home: Path) -> Iterator[Pack]:
    config = home / ".gemini/config"
    switched = read_object(config / "config.json").get("plugins")
    imports = read_object(config / "import_manifest.json").get("imports")
    since = {one.get("name"): one.get("importedAt") for one in imports if isinstance(one, dict)} if isinstance(imports, list) else {}
    for entry in _entries(config / "plugins"):
        if entry.name in _LEFT_OUT or not (folder := _folder(entry.path)):
            continue
        pack = _described("agy", entry.name, folder, {}, repository_of(_manifest(folder).get("repository")), None, None)
        said = switched.get(entry.name) if isinstance(switched, dict) else None
        pack.have, pack.on = True, not (isinstance(said, dict) and said.get("enabled") is False)
        pack.added = _plain(since.get(entry.name), 40)
        yield pack


def find_packs(home: Path | None = None) -> list[Pack]:
    home = (home or Path.home()).resolve()
    found = [*_of_claude(home), *_of_codex(home), *_of_antigravity(home)]
    return sorted(found, key=lambda pack: ((pack.title or pack.name).lower(), pack.id))


def _named(pack_id: str, home: Path | None) -> Pack:
    pack = next((pack for pack in find_packs(home) if pack.id == pack_id), None)
    if pack is None:
        raise ValueError("This pack is not on this computer any more.")
    return pack


def _one(pack_id: str, home: Path | None, cache: Path | None = None) -> tuple[Pack, Path]:
    pack = _named(pack_id, home)
    if pack.folder is None and pack.source and cache and (found := kept(pack.source, cache)):
        pack.folder, pack.left_out = found
    if pack.folder is None:
        raise ValueError("This pack is not on this computer any more.")
    return pack, pack.folder


# ---- what is in one


def _declared(sources: Iterable[dict[str, Any]], key: str) -> Iterator[Any]:
    for source in sources:
        said = source.get(key)
        yield from said if isinstance(said, list) else () if said is None else (said,)


def skill_files(pack: Pack) -> list[Path]:
    """The pages of its skills, at their real places."""
    folder = pack.folder
    if folder is None:
        return []
    own = [path for path in _declared((pack.listed,), "skills") if isinstance(path, str)]
    if pack.listed.get("strict") is False and own:
        # Several packs may share one folder; then only the catalog says which skills are whose.
        places = own
    else:
        places = ["skills", *(path for path in _declared((_manifest(folder),), "skills") if isinstance(path, str)), *own]
    found: dict[Path, None] = {}
    for place in places:
        at = within(folder, place)
        if at is None:
            continue
        for near in (at, *sorted(Path(entry.path) for entry in _entries(at))):
            page = within(folder, str(near / "SKILL.md"))
            if page and page.is_file() and len(found) < MAX_PARTS:
                found[page] = None
    if not found and (page := within(folder, "SKILL.md")):
        found[page] = None
    return list(found)


def _pages(folder: Path, sources: tuple[dict[str, Any], ...], key: str) -> list[Path]:
    found: dict[Path, None] = {}
    for place in (key, *_declared(sources, key)):
        at = within(folder, place) if isinstance(place, str) else None
        near = [at] if at and at.is_file() else sorted(Path(entry.path) for entry in _entries(at)) if at else []
        for file in near:
            page = within(folder, str(file)) if file.suffix.lower() == ".md" and file.name.lower() != "readme.md" else None
            if page and page.is_file() and len(found) < MAX_PARTS:
                found[page] = None
    return list(found)


def _said_in(page: Path, name: str) -> tuple[str, str]:
    try:
        with page.open("rb") as file:
            said = parse_skill_metadata(file.read(MAX_TEXT_BYTES).decode("utf-8", errors="replace"), name)
    except OSError:
        return name, ""
    return _plain(said.name, 120), _plain(said.description)


def _object(file: Path) -> dict[str, Any] | None:
    try:
        said = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return said if isinstance(said, dict) else None


def _objects(folder: Path, sources: tuple[dict[str, Any], ...], key: str, file: str, unread: list[str]) -> Iterator[tuple[dict[str, Any], str]]:
    """What a pack wrote down under `key`: in the file programs look for, in another one it names, or in place."""
    # A file it names again is the same one.
    looked: set[Path] = set()
    for said in (file, *_declared(sources, key)):
        if isinstance(said, dict):
            yield said, ""
            continue
        at = within(folder, said) if isinstance(said, str) else None
        if at in looked or (at is None and said == file):
            continue
        words = _object(at) if at and at.is_file() else None
        if at is None or words is None:
            unread.append(_plain(said, 200) or key)
            continue
        looked.add(at)
        yield words, at.relative_to(folder.resolve()).as_posix()


def _server(name: str, said: Any) -> dict[str, str]:
    """What it starts, or whom it talks to. Never what stands behind the host: a key may be in there."""
    said = said if isinstance(said, dict) else {}
    command, args = said.get("command"), said.get("args")
    if isinstance(command, str):
        words = [command, *(one for one in args if isinstance(one, str))] if isinstance(args, list) else [command]
        return {"name": _plain(name, 120), "starts": _plain(" ".join(words), 160), "host": ""}
    try:
        host = urlsplit(str(said.get("url") or said.get("serverUrl") or "")).hostname or ""
    except ValueError:
        host = ""
    return {"name": _plain(name, 120), "starts": "", "host": _plain(host, 160)}


def _scripts_beside(pages: Iterable[Path]) -> bool:
    left = MAX_LOOKED_AT
    waiting = [page.parent for page in pages]
    while waiting and left > 0:
        for entry in _entries(waiting.pop()):
            left -= 1
            if entry.name in _LEFT_OUT:
                continue
            if entry.is_dir(follow_symlinks=False):
                waiting.append(Path(entry.path))
            elif Path(entry.name).suffix.lower() in _SCRIPTS:
                return True
    # Too many to look at them all: said as if there were some.
    return left <= 0


def inside(pack: Pack) -> dict[str, Any]:
    """Everything a pack brings along, from its own files."""
    if pack.folder is None:
        raise ValueError("This pack is not on this computer any more.")
    folder = pack.folder.resolve()
    sources = (pack.listed,) if pack.listed.get("strict") is False else (_manifest(folder), pack.listed)
    unread: list[str] = [_plain(name, 200) for name in pack.left_out]
    skills = skill_files(pack)

    def parts(pages: list[Path], name_of: Any) -> list[dict[str, str]]:
        found = []
        for page in pages:
            name, says = _said_in(page, name_of(page))
            found.append({"name": name, "says": says, "path": page.relative_to(folder).as_posix(), "id": str(page)})
        return found

    hooks: dict[tuple[str, str], set[str]] = {}
    for said, path in _objects(folder, sources, "hooks", "hooks/hooks.json", unread):
        events = said.get("hooks") if isinstance(said.get("hooks"), dict) else said
        for event, groups in events.items():
            if not isinstance(groups, list):
                continue
            ways = hooks.setdefault((_plain(event, 60), path), set())
            for group in groups:
                for hook in group.get("hooks", ()) if isinstance(group, dict) and isinstance(group.get("hooks"), list) else ():
                    ways.add(_plain(hook.get("type"), 40) if isinstance(hook, dict) else "")
    servers = []
    for key, file in (("mcpServers", ".mcp.json"), ("lspServers", ".lsp.json")):
        for said, _path in _objects(folder, sources, key, file, unread):
            named = said.get(key) if isinstance(said.get(key), dict) else said
            servers += [{**_server(name, one), "mcp": key == "mcpServers"} for name, one in named.items() if isinstance(one, dict)]
    also = {_plain(key, 60) for source in sources for key in source if key not in _KNOWN and source is not pack.listed}
    also.update(name for name in _OTHER_FOLDERS if within(folder, name))
    return {
        "skills": parts(skills, lambda page: page.parent.name),
        "agents": parts(_pages(folder, sources, "agents"), lambda page: page.stem),
        "commands": parts(_pages(folder, sources, "commands"), lambda page: page.stem),
        "hooks": [{"event": event, "ways": sorted(ways), "path": path} for (event, path), ways in hooks.items()],
        "servers": servers[:MAX_PARTS],
        "scripts": _scripts_beside(skills),
        "also": sorted(also),
        "unread": unread,
    }


def look_into(pack_id: str, home: Path | None = None) -> dict[str, Any]:
    return inside(_one(pack_id, home)[0])


def fetch_and_look(pack_id: str, cache: Path, home: Path | None = None) -> dict[str, Any]:
    """Looks into a pack that is not here, from its public source. `problem` says why that did not work."""
    pack = _named(pack_id, home)
    if pack.folder is None:
        if pack.source is None:
            return {"inside": None, "problem": "failed"}
        try:
            # One more than is shown, so that a long file is still known to be too long.
            pack.folder, pack.left_out = fetch(pack.source, cache, MAX_TEXT_BYTES + 1)
        except FetchProblem as problem:
            return {"inside": None, "problem": problem.why}
    return {"inside": inside(pack), "problem": None}


def list_folder(pack_id: str, path: str, home: Path | None = None, cache: Path | None = None) -> dict[str, Any]:
    """One folder of a pack; the ones in it are read when they are opened."""
    folder = _one(pack_id, home, cache)[1].resolve()
    at = within(folder, path or ".")
    if at is None or not at.is_dir():
        raise ValueError("This folder is not in the pack.")
    found = []
    for entry in _entries(at):
        # A link that leads out of the pack is not shown at all.
        if entry.name in _LEFT_OUT or not entry.name.isprintable() or (entry.is_symlink() and within(folder, entry.path) is None):
            continue
        is_folder = entry.is_dir()
        if is_folder or entry.is_file():
            found.append({"name": entry.name, "path": "/".join(filter(None, (path.strip("/"), entry.name))), "folder": is_folder})
    found.sort(key=lambda one: (not one["folder"], one["name"].lower(), one["name"]))
    return {"entries": found[:MAX_IN_FOLDER], "more": max(0, len(found) - MAX_IN_FOLDER)}


def read_file(pack_id: str, path: str, home: Path | None = None, cache: Path | None = None) -> dict[str, Any]:
    """The words of one file. Pictures and programs have none."""
    file = within(_one(pack_id, home, cache)[1], path)
    if file is None or not file.is_file():
        raise ValueError("This file is not in the pack.")
    with file.open("rb") as opened:
        raw = opened.read(MAX_TEXT_BYTES + 1)
    if b"\0" in raw:
        return {"text": None, "why": "no words"}
    if len(raw) > MAX_TEXT_BYTES:
        return {"text": None, "why": "too long"}
    return {"text": raw.decode("utf-8", errors="replace"), "why": None}
