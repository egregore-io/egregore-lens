"""Where a skill on this computer was taken from, as the programs that fetched it wrote it down.

Reads only files that lie here. What nobody wrote down stays unknown.
"""

from __future__ import annotations

import json
from pathlib import Path, PurePosixPath
import re
import subprocess
from typing import Any
from urllib.parse import quote, urlsplit

_COMMIT = re.compile(r"[0-9a-f]{40}")
_OWNER_AND_NAME = re.compile(r"[\w.-]+/[\w.-]+")


def web_address(remote: str) -> str | None:
    """The page of a git remote, without any name or key that stands in it."""
    remote = remote.strip()
    short = re.fullmatch(r"(?:[\w.-]+@)?([\w-]+(?:\.[\w-]+)+):(?!//)([\w./~-]+)", remote)
    if short:
        host, path = short.groups()
    else:
        try:
            parts = urlsplit(remote)
            host, path = parts.hostname, parts.path
        except ValueError:
            return None
        if parts.scheme not in ("https", "http", "ssh", "git") or not host:
            return None
    path = path.strip("/").removesuffix(".git")
    return f"https://{host}/{path}" if path else None


def read_object(file: Path) -> dict[str, Any]:
    try:
        said = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return said if isinstance(said, dict) else {}


def repository_of(said: Any) -> str | None:
    """A repository the way these files name one: an address, or an owner and a name on GitHub."""
    if isinstance(said, dict):
        said = said.get("repo") or said.get("url")
    if not isinstance(said, str):
        return None
    return f"https://github.com/{said}" if _OWNER_AND_NAME.fullmatch(said) else web_address(said)


def _inside(*parts: Any) -> str | None:
    """One path inside a repository, or nothing when it would lead out of it."""
    steps = [step for part in parts for step in PurePosixPath(str(part or "")).parts if step != "."]
    return None if any(step in ("..", "/") for step in steps) else "/".join(steps)


def page_of(repository: str, commit: Any, folder: str | None) -> str:
    """The folder as it was fetched; only the repository when that is not certain."""
    sure = folder and isinstance(commit, str) and _COMMIT.fullmatch(commit) and urlsplit(repository).hostname == "github.com"
    return f"{repository}/tree/{commit}/{quote(folder)}" if sure and folder else repository


def source_in_catalog(entry: Any, market: Any) -> tuple[str | None, str | None]:
    """The repository a plugin is taken from by the line its catalog has about it, and its folder in there."""
    source = entry.get("source") if isinstance(entry, dict) else None
    if isinstance(source, str) and _inside(source) is not None and isinstance(market, dict) and (repository := repository_of(market.get("source"))):
        return repository, _inside(source)
    if isinstance(source, dict) and (repository := repository_of(source)):
        return repository, _inside(source.get("path"))
    return None, None


class SkillOrigins:
    """The addresses for one look over the computer; every file is read once."""

    def __init__(self, home: Path) -> None:
        self._home = home
        self._remotes: dict[Path, str | None] = {}
        self._locks: dict[Path, dict[str, Any]] = {}
        self._plugins = self._claude_plugins()

    def address(self, skill: Path) -> str | None:
        """`skill`: its real folder, after every link was followed."""
        for plugin, (repository, commit, base) in self._plugins.items():
            if skill.is_relative_to(plugin):
                return page_of(repository, commit, _inside(base, skill.relative_to(plugin).as_posix())) if repository else None
        return self._locked(skill) or self._remote(skill)

    def _claude_plugins(self) -> dict[Path, tuple[str | None, Any, str]]:
        """Of the plugins of Claude only those that are installed and on: folder -> repository, commit, its place in there."""
        root = self._home / ".claude/plugins"
        known, on = read_object(root / "known_marketplaces.json"), read_object(self._home / ".claude/settings.json").get("enabledPlugins")
        installed = read_object(root / "installed_plugins.json").get("plugins")
        found: dict[Path, tuple[str | None, Any, str]] = {}
        if not isinstance(on, dict) or not isinstance(installed, dict):
            return found
        for full, places in installed.items():
            for place in places if on.get(full) and isinstance(places, list) else ():
                if not isinstance(place, dict) or place.get("scope") != "user" or not isinstance(place.get("installPath"), str):
                    continue
                name, _, market = full.rpartition("@")
                folder = Path(place["installPath"]).resolve()
                repository, base = self._plugin_source(name, known.get(market), folder)
                found[folder] = (repository, place.get("gitCommitSha"), base)
        return found

    def _plugin_source(self, name: str, market: Any, folder: Path) -> tuple[str | None, str]:
        """The repository a plugin was taken from, and its folder in there."""
        market = market if isinstance(market, dict) else {}
        listed = read_object(Path(str(market.get("installLocation") or "/nowhere")) / ".claude-plugin/marketplace.json").get("plugins")
        entry = next((one for one in listed if isinstance(one, dict) and one.get("name") == name), None) if isinstance(listed, list) else None
        repository, base = source_in_catalog(entry, market)
        if repository:
            return repository, ".." if base is None else base
        # Its own words name a repository, but not where in it the plugin lies: out of it, so that only the repository counts.
        return repository_of(read_object(folder / ".claude-plugin/plugin.json").get("repository")), ".."

    def _locked(self, skill: Path) -> str | None:
        """What an installer of skills wrote down beside the folder it put them into."""
        shelf = skill.parent
        for file in (shelf.parent / ".skill-lock.json", shelf.parent.parent / "skills-lock.json"):
            if file not in self._locks:
                said = read_object(file).get("skills")
                self._locks[file] = said if isinstance(said, dict) else {}
            entry = self._locks[file].get(skill.name)
            if isinstance(entry, dict) and (address := repository_of(entry.get("sourceUrl")) or (entry.get("sourceType") == "github" and repository_of(entry.get("source")))):
                return address
        return None

    def _remote(self, folder: Path) -> str | None:
        for root in (folder, *folder.parents):
            if root == self._home or root in self._home.parents:
                return None
            if (root / ".git").exists():
                if root not in self._remotes:
                    try:
                        said = subprocess.run(
                            ["git", "-C", str(root), "config", "--get", "remote.origin.url"],
                            capture_output=True, text=True, timeout=5, check=False,
                        ).stdout
                    except (OSError, subprocess.SubprocessError):
                        said = ""
                    self._remotes[root] = web_address(said)
                return self._remotes[root]
        return None
