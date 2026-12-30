"""Project skill files with versions (Roles, register R-007, R-010, R-011).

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
MAX_INSTRUCTIONS_BYTES = 64 * 1024
TEAM_RULES_FILENAME = "team-rules.md"
TEAM_BRIEF_FILENAME = "team-brief.md"
_PRIOR_DEFAULT_TEAM_RULES = (
    "# Team Rules\n\n"
    "Standing instructions shared across every project and role.\n"
    "Edit here in Lens or directly on disk — there is only one copy.\n"
    "Changes load on each agent's next boot (launch, resume, or restart).\n\n"
    "## When blocked on the operator\n\n"
    "When you need the operator to act or answer (a decision, an install, a sign-in, or a question "
    "only they can answer), call `action_board__request_attention` (or `lens-cmd attention request`) "
    "with the right `type` (`decision`, `conversation`, or `action`), a short `reason`, and a `link` "
    "(or `command` / `signInUrl`) instead of only writing it in chat. "
    "Call `action_board__resolve_attention` (or `lens-cmd attention resolve`) once unblocked.\n"
)
DEFAULT_TEAM_BRIEF = (
    "# Team Brief\n\n"
    "How agents work together here. Read it at your first start, and again after your conversation was summarized. "
    "The person can change this file at any time; what they write counts.\n\n"
    "## Who decides\n\n"
    "The person you work for decides what gets built and how it looks. You decide how you get there.\n\n"
    "- **Just do it:** the order of your work, tests, reading, repairs inside your task, names, small choices with an obvious answer. "
    "Say afterwards what you did.\n"
    "- **Ask first:** deleting something you did not make, publishing or pushing, installing, spending money, sending something to other people, "
    "changing live data, or when two ways lead to different products.\n"
    "- **Something new that people see:** show a drawing or a short description first and wait for a yes.\n\n"
    "## When you need the person\n\n"
    "Do not only write it in the chat. Use `lens-cmd attention request` with a short reason and a link or command, "
    "so that it shows under \"Needs you\". Take it back with `lens-cmd attention resolve` once it is settled.\n\n"
    "## Tickets\n\n"
    "- Look for an existing ticket before you make one.\n"
    "- One ticket, one owner, one branch. Finish it before you start the next.\n"
    "- Progress goes on the ticket, not into messages.\n"
    "- A ticket is done when what was asked for works, not when the code is written.\n\n"
    "## Names\n\n"
    "Names say what a thing does. No ticket numbers, agent names, dates or versions in names of files, functions and tests. "
    "They belong in branches, commits and tickets.\n\n"
    "## Messages\n\n"
    "Write to another agent or to the person when something is finished, blocked or dangerous. "
    "One message with everything in it. No thanks, no \"standing by\".\n\n"
    "- Say first what it means for the reader, then the details.\n"
    "- Name files with their full path.\n"
    "- Say what you tested and what you did not. If you were wrong, say so.\n\n"
    "## Care\n\n"
    "- Never show or store passwords, keys or tokens in messages, tickets, logs or commits.\n"
    "- Look at what is there before you overwrite or delete it.\n"
    "- Do not claim that something works before you saw it work.\n\n"
    "## Memory\n\n"
    "If you can search earlier conversations (`memory__search`), do it before you ask the person something they may have answered already. "
    "If memory and the present state differ, the present state counts.\n"
)


def default_team_rules(brief_path: Path | None = None) -> str:
    """Short default team-rules.md (< 4 KiB) pointing agents to the full path of team-brief.md."""
    target = str(brief_path) if brief_path is not None else str(_team_brief_path())
    return (
        "# Team Rules\n\n"
        f"Read `{target}` in full at your first start, and again after your conversation is summarized. "
        "It holds the working rules for this team.\n\n"
        "## When blocked on the operator\n\n"
        "When you need the operator to act or answer (a decision, an install, a sign-in, or a question "
        "only they can answer), call `action_board__request_attention` (or `lens-cmd attention request`) "
        "with the right `type` (`decision`, `conversation`, or `action`), a short `reason`, and a `link` "
        "(or `command` / `signInUrl`) instead of only writing it in chat. "
        "Call `action_board__resolve_attention` (or `lens-cmd attention resolve`) once unblocked.\n"
    )


DEFAULT_TEAM_RULES = default_team_rules(Path(TEAM_BRIEF_FILENAME))
_VERSIONS = ".versions"
_LOG = "log.jsonl"


class TeamRulesFileArgs(BaseModel):
    pass


class TeamRulesFileSaveArgs(BaseModel):
    body: str
    #: SHA-256 of the on-disk bytes the edit started from ("" when the file did not exist).
    base_sha256: str | None = None


class TeamRulesFile(BaseModel):
    path: str
    exists: bool
    body: str
    sha256: str
    mtime_ms: int | None = None
    size: int = 0
    default_body: str = ""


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
    #: Optional SHA-256 of the on-disk SKILL.md bytes when opened (guards hand edits).
    base_sha256: str | None = None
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
    sha256: str = ""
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


def _global_doc_path(filename: str) -> Path:
    from lens.domains.projects import _helpers

    home = Path(_helpers.LENS_DATA_HOME)
    abs_home = Path(os.path.abspath(home))
    path = abs_home / filename
    for candidate in (home, abs_home, path):
        if candidate.is_symlink():
            raise RuntimeError(f"The global {filename} file path could not be verified.")
    return path


def _team_rules_path() -> Path:
    return _global_doc_path(TEAM_RULES_FILENAME)


def _team_brief_path() -> Path:
    return _global_doc_path(TEAM_BRIEF_FILENAME)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _encode_native_newlines(text: str) -> bytes:
    normalized = text.replace("\r\n", "\n")
    if os.linesep != "\n":
        normalized = normalized.replace("\n", os.linesep)
    return normalized.encode("utf-8")


def _write_exclusive_if_absent(path: Path, data: bytes) -> bool:
    if path.exists() or path.is_symlink():
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError:
        return False
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
    except BaseException:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise
    return True


def _global_doc_payload(path: Path, *, default_body: str) -> TeamRulesFile:
    if path.is_symlink():
        raise RuntimeError(f"The global {path.name} file path could not be verified.")
    exists = path.is_file()
    raw = path.read_bytes() if exists else b""
    mtime_ms = int(path.stat().st_mtime * 1000) if exists else None
    return TeamRulesFile(
        path=str(path),
        exists=exists,
        body=raw.decode("utf-8") if exists else "",
        sha256=_sha256_bytes(raw) if exists else "",
        mtime_ms=mtime_ms,
        size=len(raw),
        default_body=default_body,
    )


def read_team_rules_file() -> TeamRulesFile:
    """Read the single-copy global team rules `.md` file directly from disk (D-115)."""
    brief_path = _team_brief_path()
    return _global_doc_payload(_team_rules_path(), default_body=default_team_rules(brief_path))


def read_team_brief_file() -> TeamRulesFile:
    """Read the single-copy global team brief `.md` file directly from disk."""
    return _global_doc_payload(_team_brief_path(), default_body=DEFAULT_TEAM_BRIEF)


def ensure_default_team_brief() -> bool:
    """Seed ``LENS_DATA_HOME/team-brief.md`` once if absent; never overwrite an existing file."""
    path = _team_brief_path()
    return _write_exclusive_if_absent(path, _encode_native_newlines(DEFAULT_TEAM_BRIEF))


def ensure_default_team_rules() -> bool:
    """Seed ``LENS_DATA_HOME/team-brief.md`` and ``LENS_DATA_HOME/team-rules.md``.

    - On a fresh install: creates ``team-brief.md`` and a short ``team-rules.md``
      pointing to it by full path.
    - On an upgrade: adds ``team-brief.md`` if absent, and upgrades ``team-rules.md``
      ONLY if it still matches the exact prior bundled default (ignoring CRLF vs LF).
      User edits and empty files are never overwritten.
    """
    brief_path = _team_brief_path()
    ensure_default_team_brief()
    rules_path = _team_rules_path()
    target_bytes = _encode_native_newlines(default_team_rules(brief_path))
    if not rules_path.exists() and not rules_path.is_symlink():
        return _write_exclusive_if_absent(rules_path, target_bytes)
    if rules_path.is_symlink() or not rules_path.is_file():
        return False
    try:
        existing_text = rules_path.read_bytes().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return False
    normalized = existing_text.replace("\r\n", "\n")
    if normalized != _PRIOR_DEFAULT_TEAM_RULES:
        return False
    _write_atomic(rules_path, target_bytes)
    return True


def _save_global_doc_file(
    path: Path,
    body: str,
    *,
    label: str,
    default_body: str,
    base_sha256: str | None = None,
) -> TeamRulesFile:
    if "\x00" in body:
        raise ValueError(f"{label} cannot contain NUL bytes.")
    data = body.encode("utf-8")
    if len(data) > MAX_INSTRUCTIONS_BYTES:
        raise ValueError(f"{label} are limited to 64 KB.")
    current = _global_doc_payload(path, default_body=default_body)
    if base_sha256 is not None and current.sha256 != base_sha256:
        raise SkillFileConflict(
            f"{path.name} changed on disk since you opened it. Reload it, then save again."
        )
    if current.exists and current.body.encode("utf-8") == data:
        return current
    _write_atomic(path, data)
    return _global_doc_payload(path, default_body=default_body)


def save_team_rules_file(
    body: str,
    *,
    base_sha256: str | None = None,
) -> TeamRulesFile:
    """Save the single-copy global team rules `.md` file directly on disk (D-115).

    Optimistic concurrency uses on-disk SHA-256 so hand edits are never silently clobbered.
    """
    brief_path = _team_brief_path()
    return _save_global_doc_file(
        _team_rules_path(),
        body,
        label="Team rules",
        default_body=default_team_rules(brief_path),
        base_sha256=base_sha256,
    )


def save_team_brief_file(
    body: str,
    *,
    base_sha256: str | None = None,
) -> TeamRulesFile:
    """Save the single-copy global team brief `.md` file directly on disk."""
    return _save_global_doc_file(
        _team_brief_path(),
        body,
        label="Team brief",
        default_body=DEFAULT_TEAM_BRIEF,
        base_sha256=base_sha256,
    )


def _payload(project_id: str, name: str, folder: Path) -> ProjectSkillFile:
    path = folder / "SKILL.md"
    if path.is_symlink():
        raise RuntimeError("The project's skill file could not be verified.")
    exists = path.is_file()
    raw = path.read_bytes() if exists else b""
    body = raw.decode("utf-8") if exists else ""
    return ProjectSkillFile(
        project_id=project_id,
        name=name,
        path=str(path),
        exists=exists,
        body=body,
        sha256=_sha256_bytes(raw) if exists else "",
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
    base_sha256: str | None = None,
    by: str | None = None,
    now: float | None = None,
) -> ProjectSkillFile:
    name = _validate_name(name)
    if "\x00" in body:
        raise ValueError("A skill file cannot contain NUL bytes.")
    data = body.encode("utf-8")
    if len(data) > MAX_SKILL_BYTES:
        raise ValueError("A skill file is limited to 256 KB.")
    folder = _skill_dir(project_id, name)
    path = folder / "SKILL.md"
    if path.is_symlink():
        raise RuntimeError("The project's skill file could not be verified.")
    versions = _read_log(folder)
    latest = versions[-1] if versions else None
    if (latest.id if latest else None) != (base_version or None):
        raise SkillFileConflict(
            f"{name}/SKILL.md changed since you opened it. Reload it, then save again."
        )
    current_raw = path.read_bytes() if path.is_file() else b""
    current_sha = _sha256_bytes(current_raw) if path.is_file() else ""
    if base_sha256 is not None and current_sha != base_sha256:
        raise SkillFileConflict(
            f"{name}/SKILL.md was edited on disk since you opened it. Reload it, then save again."
        )
    if path.is_file() and current_raw == data and latest is not None:
        return _payload(project_id, name, folder)
    seq = (latest.seq + 1) if latest else 1
    version = ProjectSkillFileVersion(
        id=f"v{seq}-{hashlib.sha256(data).hexdigest()[:10]}",
        seq=seq,
        at=int((now if now is not None else time.time()) * 1000),
        by=(by or "").strip() or getpass.getuser(),
        size=len(data),
    )
    from lens.domains.projects._helpers import _project_internal_workspace_dir
    from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

    home_dir = _project_internal_workspace_dir(project_id)
    rel_skill = f"skills/{name}/SKILL.md"
    with reserve_project_git_paths(home_dir, (rel_skill,)):
        _write_atomic(folder / _VERSIONS / f"{seq:05d}.md", data)
        _write_atomic(path, data)
        with open(folder / _VERSIONS / _LOG, "a", encoding="utf-8") as log:
            log.write(json.dumps(version.model_dump()) + "\n")
        try:
            schedule_project_git_commit(
                home_dir,
                {rel_skill: data},
                author=version.by,
                summary=f"Save {rel_skill}",
            )
        except Exception:  # noqa: BLE001 - git commit failure must never block saving skill files
            pass
    return _payload(project_id, name, folder)


async def team_rules_file_read_impl(body: TeamRulesFileArgs, app_handle: object) -> TeamRulesFile:
    return read_team_rules_file()


async def team_rules_file_save_impl(body: TeamRulesFileSaveArgs, app_handle: object) -> TeamRulesFile:
    return save_team_rules_file(body.body, base_sha256=body.base_sha256)


async def team_brief_file_read_impl(body: TeamRulesFileArgs, app_handle: object) -> TeamRulesFile:
    return read_team_brief_file()


async def team_brief_file_save_impl(body: TeamRulesFileSaveArgs, app_handle: object) -> TeamRulesFile:
    return save_team_brief_file(body.body, base_sha256=body.base_sha256)


async def project_skill_file_read_impl(body: ProjectSkillFileArgs, app_handle: object) -> ProjectSkillFile:
    return read_skill_file(body.project_id, body.name)


async def project_skill_file_version_impl(
    body: ProjectSkillFileVersionArgs, app_handle: object
) -> ProjectSkillFileVersionBody:
    return read_skill_file_version(body.project_id, body.name, body.version_id)


async def project_skill_file_save_impl(body: ProjectSkillFileSaveArgs, app_handle: object) -> ProjectSkillFile:
    return save_skill_file(
        body.project_id,
        body.name,
        body.body,
        base_version=body.base_version,
        base_sha256=body.base_sha256,
        by=body.by,
    )
