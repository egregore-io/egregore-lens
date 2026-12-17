"""T-1747: each project's own mock-ups folder.

Mock-ups live in ``<project internal workspace>/mockups/<topic>-mockups/``. The Mock-ups
pane reads that folder for the active project as a built-in root; agents learn the
path and create a topic folder through ``lens projects mockups path|new``. The folder
has no git history (Operator, 2026-12-17).
"""
from __future__ import annotations

import os
import re
from typing import TYPE_CHECKING

from pydantic import BaseModel

from lens.domains.projects._helpers import (
    _project_mockups_dir,
    _read_project,
    _validate_project_id,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

MOCKUP_OWNER_FILE = ".mockup-owner"
_TOPIC_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_TOPIC_MAX = 80
_OWNER_MAX = 120


class ProjectMockupsPathArgs(BaseModel):
    project_id: str


class ProjectMockupsPathResult(BaseModel):
    project_id: str
    path: str
    exists: bool = False


class ProjectMockupsNewArgs(BaseModel):
    project_id: str
    topic: str
    owner: str | None = None


class ProjectMockupsNewResult(BaseModel):
    project_id: str
    topic: str
    path: str
    created: bool
    owner: str | None = None


def normalize_mockup_topic(topic: str) -> str:
    """A kebab-case topic (``t1747-folder``), without a trailing ``-mockups``; else ValueError."""
    clean = str(topic or "").strip()
    if clean.endswith("-mockups"):
        clean = clean[: -len("-mockups")]
    if not clean or len(clean) > _TOPIC_MAX or not _TOPIC_RE.fullmatch(clean):
        raise ValueError(
            f"bad topic {topic!r}: use kebab-case (lowercase letters, digits and single hyphens, "
            f"at most {_TOPIC_MAX} characters), e.g. t1747-project-folder"
        )
    return clean


def _clean_owner(owner: str | None) -> str:
    text = str(owner or "").strip().lstrip("@").strip()
    if len(text) > _OWNER_MAX or any(ord(ch) < 32 or 127 <= ord(ch) < 160 for ch in text):
        raise ValueError(f"bad owner {owner!r}: one line, at most {_OWNER_MAX} characters")
    return text


def _require_project(project_id: str) -> str:
    project_id = _validate_project_id(project_id)
    if _read_project(project_id) is None:
        raise RuntimeError(f"project not found: {project_id}")
    return project_id


def project_mockups_path(project_id: str) -> ProjectMockupsPathResult:
    """Read-only: the project's mock-ups root. Creates nothing."""
    project_id = _require_project(project_id)
    root = _project_mockups_dir(project_id)
    return ProjectMockupsPathResult(
        project_id=project_id,
        path=str(root.resolve(strict=False)),
        exists=root.is_dir(),
    )


def project_mockups_new(project_id: str, topic: str, owner: str | None = None) -> ProjectMockupsNewResult:
    """Create ``<topic>-mockups/`` with ``.mockup-owner`` under the project's root. Idempotent.

    An existing folder keeps its ``.mockup-owner``; a missing one is written from ``owner``.
    """
    project_id = _require_project(project_id)
    clean_topic = normalize_mockup_topic(topic)
    clean_owner = _clean_owner(owner)
    root = _project_mockups_dir(project_id)
    folder = root / f"{clean_topic}-mockups"
    if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
        raise RuntimeError(f"{folder} exists and is not a folder")
    created = not folder.is_dir()
    marker = folder / MOCKUP_OWNER_FILE
    if marker.is_symlink():
        raise RuntimeError(f"{marker} is a symlink")
    recorded: str | None = None
    if marker.is_file():
        for line in marker.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.strip():
                recorded = line.strip()
                break
    if recorded is None and not clean_owner:
        raise ValueError("an owner is required for a new mock-up folder (--owner NAME, or LENS_WHO / NEXUS_NAME)")
    folder.mkdir(parents=True, exist_ok=True)
    if recorded is None:
        tmp = folder / f".{MOCKUP_OWNER_FILE}.{os.getpid()}.tmp"
        tmp.write_text(clean_owner + "\n", encoding="utf-8")
        os.replace(tmp, marker)
        recorded = clean_owner
    return ProjectMockupsNewResult(
        project_id=project_id,
        topic=clean_topic,
        path=str(folder.resolve(strict=False)),
        created=created,
        owner=recorded,
    )


async def project_mockups_path_impl(
    body: ProjectMockupsPathArgs, app_handle: "AppHandle"
) -> ProjectMockupsPathResult:
    return project_mockups_path(body.project_id)


async def project_mockups_new_impl(
    body: ProjectMockupsNewArgs, app_handle: "AppHandle"
) -> ProjectMockupsNewResult:
    return project_mockups_new(body.project_id, body.topic, body.owner)
