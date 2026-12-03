"""Project skill files with versions (T-646 Roles, register R-007, R-010, R-011).

A project keeps two kinds of skill file in its Lens home
(``LENS_DATA_HOME/projects/<id>/skills/``): the base skill every agent loads,
``lens-projects/SKILL.md``, and one file per role, ``role-<role id>/SKILL.md``.
No other name is accepted.

Every save that changes the text is a version: the file's new bytes are kept
as ``.versions/<seq>.md`` beside it and one line is appended to
``.versions/log.jsonl`` (seq, id, time, author, size). A save names the
version it was edited from; if the file moved on since, the save is refused
and nothing is written. Git tracking of these files is not part of this
module: the version strip reads this log.
"""
from __future__ import annotations

import getpass
import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path

from pydantic import BaseModel

SKILL_FILE_NAME_RE = re.compile(r"^(lens-projects|role-[a-z0-9][a-z0-9-]{0,62})$")
MAX_SKILL_BYTES = 256 * 1024
_VERSIONS = ".versions"
_LOG = "log.jsonl"


class ProjectSkillFileArgs(BaseModel):
    project_id: str
    name: str


class ProjectSkillFileVersionArgs(BaseModel):
    project_id: str
    name: str
    version_id: str


class ProjectSkillFileSaveArgs(BaseModel):
    project_id: str
    name: str
    body: str
    #: The version the text was edited from; None when the file had none.
    base_version: str | None = None
    by: str | None = None


class ProjectSkillFileVersion(BaseModel):
    id: str
    seq: int
    at: int
    by: str
    size: int


class ProjectSkillFile(BaseModel):
    project_id: str
    name: str
    path: str
    exists: bool
    body: str
    versions: list[ProjectSkillFileVersion] = []


class ProjectSkillFileVersionBody(BaseModel):
    project_id: str
    name: str
    version_id: str
    body: str


class SkillFileConflict(RuntimeError):
    """The file changed since the editor opened it."""


def _validate_name(name: str) -> str:
    clean = (name or "").strip()
    if not SKILL_FILE_NAME_RE.match(clean):
        raise ValueError(
            "A project skill file is lens-projects or role-<role id>; "
            f"{name!r} is neither."
        )
    return clean


def _skill_dir(project_id: str, name: str) -> Path:
    from lens.domains.projects._helpers import (
        _project_internal_workspace_dir,
        _read_project,
        _validate_project_id,
    )

    project_id = _validate_project_id(project_id)
    if _read_project(project_id) is None:
        raise RuntimeError(f"project not found: {project_id}")
    home = _project_internal_workspace_dir(project_id)
    skills = home / "skills"
    for folder in (home, skills, skills / name):
        if folder.is_symlink():
            raise RuntimeError("The project's skills folder could not be verified.")
    return skills / _validate_name(name)


def _read_log(folder: Path) -> list[ProjectSkillFileVersion]:
    log = folder / _VERSIONS / _LOG
    if not log.is_file():
        return []
    versions: list[ProjectSkillFileVersion] = []
    for line in log.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            versions.append(ProjectSkillFileVersion.model_validate(json.loads(line)))
        except Exception:  # noqa: BLE001 - a damaged line is skipped, never fatal
            continue
    return versions


def _write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def _payload(project_id: str, name: str, folder: Path) -> ProjectSkillFile:
    path = folder / "SKILL.md"
    exists = path.is_file()
    body = path.read_text(encoding="utf-8") if exists else ""
    return ProjectSkillFile(
        project_id=project_id,
        name=name,
        path=str(path),
        exists=exists,
        body=body,
        versions=list(reversed(_read_log(folder))),
    )


def read_skill_file(project_id: str, name: str) -> ProjectSkillFile:
    name = _validate_name(name)
    return _payload(project_id, name, _skill_dir(project_id, name))


def read_skill_file_version(project_id: str, name: str, version_id: str) -> ProjectSkillFileVersionBody:
    name = _validate_name(name)
    folder = _skill_dir(project_id, name)
    match = next((v for v in _read_log(folder) if v.id == version_id), None)
    if match is None:
        raise ValueError(f"No version {version_id!r} of {name}.")
    data = (folder / _VERSIONS / f"{match.seq:05d}.md").read_bytes()
    return ProjectSkillFileVersionBody(
        project_id=project_id, name=name, version_id=version_id, body=data.decode("utf-8")
    )


def save_skill_file(
    project_id: str,
    name: str,
    body: str,
    *,
    base_version: str | None,
    by: str | None = None,
    now: float | None = None,
) -> ProjectSkillFile:
    name = _validate_name(name)
    data = body.encode("utf-8")
    if len(data) > MAX_SKILL_BYTES:
        raise ValueError("A skill file is limited to 256 KB.")
    folder = _skill_dir(project_id, name)
    versions = _read_log(folder)
    latest = versions[-1] if versions else None
    if (latest.id if latest else None) != (base_version or None):
        raise SkillFileConflict(
            f"{name}/SKILL.md changed since you opened it. Reload it, then save again."
        )
    path = folder / "SKILL.md"
    if path.is_file() and path.read_bytes() == data and latest is not None:
        return _payload(project_id, name, folder)
    seq = (latest.seq + 1) if latest else 1
    version = ProjectSkillFileVersion(
        id=f"v{seq}-{hashlib.sha256(data).hexdigest()[:10]}",
        seq=seq,
        at=int((now if now is not None else time.time()) * 1000),
        by=(by or "").strip() or getpass.getuser(),
        size=len(data),
    )
    _write_atomic(folder / _VERSIONS / f"{seq:05d}.md", data)
    _write_atomic(path, data)
    with open(folder / _VERSIONS / _LOG, "a", encoding="utf-8") as log:
        log.write(json.dumps(version.model_dump()) + "\n")
    return _payload(project_id, name, folder)


async def project_skill_file_read_impl(body: ProjectSkillFileArgs, app_handle: object) -> ProjectSkillFile:
    return read_skill_file(body.project_id, body.name)


async def project_skill_file_version_impl(
    body: ProjectSkillFileVersionArgs, app_handle: object
) -> ProjectSkillFileVersionBody:
    return read_skill_file_version(body.project_id, body.name, body.version_id)


async def project_skill_file_save_impl(body: ProjectSkillFileSaveArgs, app_handle: object) -> ProjectSkillFile:
    return save_skill_file(
        body.project_id, body.name, body.body, base_version=body.base_version, by=body.by
    )
