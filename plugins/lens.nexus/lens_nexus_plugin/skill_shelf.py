"""The skills that lie on this computer, over all programs: where each comes from, what it says,
and saving the ones that are the person's own.

Reads only the folders a program really looks into. Nothing outside the skills found there can be
read or written through it.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
import hashlib
import os
from pathlib import Path
from typing import Any, Literal

from lens_nexus_plugin.agent_config import (
    DEFAULT_PROJECT_BASE_SKILLS,
    HARNESS_HOME_SKILL_DIRS,
)
from lens_nexus_plugin.agent_skills import _bounded_sorted_entries, _project_scan_dirs, parse_skill_metadata
from lens_nexus_plugin.skill_origins import SkillOrigins
from lens_nexus_plugin.skill_packs import find_packs, skill_files

SkillOrigin = Literal["lens", "own", "web", "project", "program"]
MAX_TEXT_BYTES = 256 * 1024
MAX_FOUND = 2000

# Where each program looks, in a folder it works in and in the person's own folder.
_IN_PROJECT = {
    "claude": (".claude/skills",),
    "codex": (".codex/skills", ".agents/skills"),
    "agy": (".agents/skills", ".gemini/skills"),
    "opencode": (".opencode/skills", ".agents/skills"),
    "hermes": (".hermes/skills",),
}
_IN_HOME = HARNESS_HOME_SKILL_DIRS
_COMES_WITH = {
    "codex": (".codex/skills/.system",),
    "agy": (".gemini/antigravity-cli/builtin/skills",),
}


@dataclass(slots=True)
class FoundSkill:
    name: str
    description: str
    origin: SkillOrigin
    text: str | None
    sha256: str
    url: str | None
    needs: tuple[str, ...]
    #: Other files of the skill that its page may point to.
    more_files: bool
    #: Somebody's pack brings it.
    in_pack: bool = False
    paths: list[Path] = field(default_factory=list)
    programs: list[str] = field(default_factory=list)
    #: The folders of work it lies in, by name.
    folders: list[str] = field(default_factory=list)

    @property
    def id(self) -> str:
        return str(self.paths[0])

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "origin": self.origin,
            "programs": self.programs,
            "folders": self.folders,
            "url": self.url,
            "needs": list(self.needs),
            "moreFiles": self.more_files,
            "inPack": self.in_pack,
        }


def find_skills(work: Iterable[str], home: Path | None = None) -> list[FoundSkill]:
    home = (home or Path.home()).resolve()
    origins = SkillOrigins(home)
    found: dict[tuple[str, ...], FoundSkill] = {}

    def take(file: Path, name: str, program: str, origin: SkillOrigin, work_folder: str | None = None, in_pack: bool = False) -> None:
        try:
            real = file.resolve(strict=True)
            if not real.is_file() or len(found) >= MAX_FOUND:
                return
            raw = real.read_bytes()
            more = any(not other.name.startswith(".") and other.name != "SKILL.md" for other in os.scandir(real.parent))
        except OSError:
            return
        text = raw.decode("utf-8", errors="replace")
        parsed = parse_skill_metadata(text, name)
        sha = hashlib.sha256(raw).hexdigest()
        ours = parsed.name in DEFAULT_PROJECT_BASE_SKILLS
        # The same page in two folders is one skill, but somebody else's stays theirs.
        key = (parsed.name,) if ours else (parsed.name, sha, origin, str(in_pack))
        skill = found.get(key)
        if skill is None:
            url = origins.address(real.parent)
            kind: SkillOrigin = "lens" if ours else "web" if origin in ("own", "program") and url else origin
            skill = found[key] = FoundSkill(
                name=parsed.name, description=parsed.description, origin=kind, text=text if len(raw) <= MAX_TEXT_BYTES else None,
                sha256=sha, url=url, needs=parsed.required_mcp_servers, more_files=more, in_pack=in_pack and not ours,
            )
        if real not in skill.paths:
            skill.paths.append(real)
        if program not in skill.programs:
            skill.programs.append(program)
        if work_folder and skill.origin == "project" and work_folder not in skill.folders:
            skill.folders.append(work_folder)

    def look(folder: Path, program: str, origin: SkillOrigin, work_folder: str | None = None) -> None:
        try:
            entries = _bounded_sorted_entries(folder)
        except OSError:
            return
        for entry in entries:
            take(entry / "SKILL.md", entry.name, program, origin, work_folder)

    for program, folders in _IN_HOME.items():
        for folder in folders:
            look(home / folder, program, "own")
    for program, folders in _COMES_WITH.items():
        for folder in folders:
            look(home / folder, program, "program")
    for pack in find_packs(home):
        for page in skill_files(pack) if pack.have and pack.on else ():
            take(page, page.parent.name, pack.program, "program", in_pack=True)
    looked: set[Path] = set()
    for path in work:
        try:
            start = Path(path).expanduser().resolve(strict=True)
        except OSError:
            continue
        if start == home or not start.is_dir():
            continue
        for near in _project_scan_dirs(start, home):
            if near in looked:
                continue
            looked.add(near)
            for program, folders in _IN_PROJECT.items():
                for folder in folders:
                    look(near / folder, program, "project", near.name)
    return sorted(found.values(), key=lambda skill: (skill.name.lower(), skill.id))


def _one(skill_id: str, work: Iterable[str], home: Path | None) -> FoundSkill:
    skill = next((skill for skill in find_skills(work, home) if skill.id == skill_id), None)
    if skill is None:
        raise ValueError("This skill is not there any more.")
    return skill


def read_skill(skill_id: str, work: Iterable[str], home: Path | None = None) -> dict[str, Any]:
    skill = _one(skill_id, work, home)
    return {"text": skill.text, "sha256": skill.sha256}


def save_skill(skill_id: str, text: str, sha256: str, work: Iterable[str], home: Path | None = None) -> dict[str, Any]:
    """Writes the person's own skill, everywhere the same page lies."""
    skill = _one(skill_id, work, home)
    if skill.origin != "own":
        raise ValueError("Somebody else keeps this skill up to date.")
    if skill.sha256 != sha256:
        raise ValueError("Somebody changed this skill while you were writing.")
    raw = text.encode("utf-8")
    if not text.strip() or len(raw) > MAX_TEXT_BYTES:
        raise ValueError("This text is empty or too long.")
    for path in skill.paths:
        beside = path.with_name(f".{path.name}.new")
        beside.write_bytes(raw)
        beside.chmod(path.stat().st_mode & 0o777)
        beside.replace(path)
    return {"text": text, "sha256": hashlib.sha256(raw).hexdigest()}
