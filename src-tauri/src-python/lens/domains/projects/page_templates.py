"""Nerve Center sections, page templates and page creation (iteration 6).

- **Sections** (C-038): ``<home>/sections.json``, per project, seeded with the
  seven Nerve Center sections. A section names the folder its
  new pages go to and the template "New" uses. A page belongs to a section by
  its ``section:`` header (``docs._page_section``), so a section is a view over
  the pages, never a folder of its own.
- **Templates** (C-039): built-in templates ship beside this module in
  ``templates/*.md``; a project's own templates are ``<home>/templates/*.md``
  (the ``templates`` doc kind) and win over a built-in with the same id. A
  template is a page: ``.md`` with a header (``template``, ``section``,
  ``plugins``) and component tags; ``{{title}}``, ``{{date}}`` and ``{{range}}``
  are filled in when a page is made from it. Any other ``{{name}}`` is a
  starter field (C-041): filled from the create call's ``fields``, else left
  empty, and a header line left with no value is dropped.
- **Create a page** (C-040): ``create_project_page`` writes the template into
  the section's folder under a free slug, checks the destination, and returns
  the saved page.

Refusals are ``docs.ProjectPageRefused`` (``[lens:<code>] message``).
"""
from __future__ import annotations

import asyncio
import getpass
import hashlib
from contextlib import closing
import json
import logging
import os
import re
import tempfile
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.project_document_rules import (
    local_template_lines,
    slug_from_title,
    TEMPLATE_ID as _ID_RE,
    TEMPLATE_MAX_BYTES as _TEMPLATE_MAX_BYTES,
)
from lens.stores.additive_schema import ensure_steps
from lens.stores.scaffold_cache import _connect_ui_cache_db
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.domains.projects.docs import (
    _PAGE_WRITE_LOCK,
    _PROJECT_DOC_INDEX_KINDS,
    ProjectPageRefused,
    _document_header,
    _emit_project_doc_bus_fact,
    _header_list,
    _path_is_relative_to,
    _project_doc_dir,
    _project_doc_summary,
    _project_pages,
    _slugify_project_doc_slug,
    _suffixed_project_doc_slug,
    _with_page_owners,
    _validate_page_text,
    _write_project_doc_indexes,
)
from lens.schemas import (
    ProjectPageCreateArgs,
    ProjectPageCreateResult,
    ProjectPageTemplate,
    ProjectPageTemplateReviewArgs,
    ProjectPageTemplatesArgs,
    ProjectPageTemplatesResult,
    ProjectSection,
    ProjectSectionAddArgs,
    ProjectSectionsArgs,
    ProjectSectionsResult,
    ProjectSectionUpdateArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

BUILT_IN_TEMPLATE_DIR = Path(__file__).resolve().parent / "templates"
SECTIONS_FILE = "sections.json"
SECTIONS_SCHEMA = "lens.project_sections.v1"

_LABEL_MAX = 60
_TITLE_MAX = 200
_FIELD_MAX = 500
_FIELDS_MAX = 8
_FIELD_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_PLACEHOLDER_RE = re.compile(r"\{\{([a-z][a-z0-9_]{0,31})\}\}")
_RESERVED_FIELDS = frozenset({"title", "date", "range"})
_SECTION_KINDS = frozenset(_PROJECT_DOC_INDEX_KINDS)

# id -> (label, description, icon); the text 's Create dialog shows.
BUILT_IN_TEMPLATES: dict[str, tuple[str, str, str]] = {
    "brief": ("Brief", "Where something stands, and what you need to do", "bookOpen"),
    "report": ("Report", "Technical findings in inverted-pyramid order", "activity"),
    "report-24h": ("24-hour report", "What happened over the last 24 hours", "activity"),
    "plan": ("Plan", "Goals, non-goals, design notes, tasks", "compass"),
    "design": ("Design", "A design with versions and verdicts", "layers"),
    "runbook": ("Runbook", "Run, undo, verify", "term"),
    "contract": ("Contract", "What a part of the system promises, and its tests", "shield"),
    "note": ("Document", "Notes and supporting material", "bookOpen"),
    "decision": ("Decision", "A ruling linked to its original question", "check"),
    "rca": ("Root cause analysis", "What happened and what will prevent it", "activity"),
    "design-review": ("Design review", "Review a design and record findings", "layers"),
    "install-steps": ("Install steps", "Prepare, install, check and roll back", "term"),
}

# Storage folders remain compatible with existing Markdown readers.
SEEDED_SECTIONS: tuple[tuple[str, str, str, str, str], ...] = (
    ("plans", "Plans", "plans", "plan", "compass"),
    ("specs", "Specs", "docs", "design", "layers"),
    ("briefs", "Briefs", "docs", "brief", "bookOpen"),
    ("reports", "Reports", "reports", "report", "activity"),
    ("documents", "Documents", "docs", "note", "bookOpen"),
    ("decisions", "Decisions", "docs", "decision", "check"),
    ("rcas", "RCAs", "docs", "rca", "activity"),
)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _project_home(project_id: str) -> Path:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    home = _project_internal_workspace_dir(project.id)
    if home.is_symlink():
        raise ProjectPageRefused("destination_refused", "Use the project’s own folder for this library.")
    _ensure_project_internal_workspace(project.id, getattr(project, "name", project.id))
    return home


def _clean_label(value: str | None) -> str:
    return " ".join(str(value or "").split())[:_LABEL_MAX]


def _local_person(value: str | None) -> str:
    cleaned = _clean_label(value)
    if cleaned:
        return cleaned
    try:
        return getpass.getuser()
    except Exception:  # noqa: BLE001 - no login name on this host
        return "you"


# --- templates ---------------------------------------------------------------


def _valid_template_id(value: str | None) -> str | None:
    cleaned = str(value or "").strip().lower()
    return cleaned if _ID_RE.match(cleaned) else None


def _approval_db():
    conn = _connect_ui_cache_db()
    name = "project_page_template_reviews"
    ensure_steps(conn, (("table", name, """
        CREATE TABLE IF NOT EXISTS project_page_template_reviews (
            project_id TEXT NOT NULL,
            template TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            approved_at INTEGER NOT NULL,
            PRIMARY KEY (project_id, template)
        )
    """),))
    return conn


def _approved(project_id: str, template_id: str, digest: str) -> bool:
    with closing(_approval_db()) as conn:
        return bool(conn.execute(
            "SELECT 1 FROM project_page_template_reviews WHERE project_id=? AND template=? AND sha256=?",
            (project_id, template_id, digest),
        ).fetchone())


async def project_page_template_review_impl(
    body: ProjectPageTemplateReviewArgs, app_handle: "AppHandle",
) -> ProjectPageTemplatesResult:
    project_id = _validate_project_id(body.project_id)
    path = _project_template_paths(project_id).get(body.template)
    if not body.confirmed or path is None:
        raise ProjectPageRefused("unknown_template", "Select a project template and confirm your review.")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != body.sha256:
        raise ProjectPageRefused("page_changed", "This template has changed. Review the current version first.")
    _validate_page_text(project_id, data.decode("utf-8"), starter_id=body.template)
    with closing(_approval_db()) as conn, conn:
        conn.execute(
            "INSERT OR REPLACE INTO project_page_template_reviews VALUES(?,?,?,?)",
            (project_id, body.template, body.sha256, _now_ms()),
        )
    emit_change(app_handle, "projects_changed", {"id": project_id, "template_review": body.template})
    return ProjectPageTemplatesResult(project_id=project_id, templates=list_page_templates(project_id))


def _template_from_file(project_id: str, template_id: str, path: Path, source: str) -> ProjectPageTemplate:
    data = path.read_bytes()
    text = data.decode("utf-8")
    digest = hashlib.sha256(data).hexdigest()
    approved = source == "built_in" or _approved(project_id, template_id, digest)
    header = _document_header(text)
    built_in = BUILT_IN_TEMPLATES.get(template_id)
    label = header.get("label")
    description = header.get("description")
    icon = header.get("icon")
    section = header.get("section")
    return ProjectPageTemplate(
        id=template_id,
        approved=approved,
        sha256=digest,
        pending_content=text if not approved else None,
        approved_content=text if approved and source == "project" and template_id.startswith("component-") else None,
        created_by=("Lens" if source == "built_in" else str(header.get("author", "")) or None),
        label=label if isinstance(label, str) and label else (built_in[0] if built_in else template_id.replace("-", " ").capitalize()),
        description=description if isinstance(description, str) else (built_in[1] if built_in else ""),
        icon=icon if isinstance(icon, str) and icon else (built_in[2] if built_in else None),
        section=section.strip().lower() if isinstance(section, str) and section.strip() else None,
        plugins=_header_list(header, "plugins"),
        source=source,  # type: ignore[arg-type]
        path=str(path.resolve(strict=False)),
    )


def _project_template_paths(project_id: str) -> dict[str, Path]:
    folder = _project_doc_dir(project_id, "templates")
    found: dict[str, Path] = {}
    for path in sorted(folder.glob("*.md")):
        template_id = _valid_template_id(path.stem)
        if (template_id and path.stem == template_id and not path.is_symlink()
                and path.is_file() and path.stat().st_size <= _TEMPLATE_MAX_BYTES):
            found[template_id] = path
    return found


def list_page_templates(project_id: str) -> list[ProjectPageTemplate]:
    """Built-in templates in their fixed order, then the project's own; a
    project template with a built-in's id replaces it in place."""
    project_id = _validate_project_id(project_id)
    own = _project_template_paths(project_id)
    templates: list[ProjectPageTemplate] = []
    for template_id in BUILT_IN_TEMPLATES:
        if template_id in own:
            templates.append(_template_from_file(project_id, template_id, own.pop(template_id), "project"))
        else:
            templates.append(_template_from_file(project_id, template_id, BUILT_IN_TEMPLATE_DIR / f"{template_id}.md", "built_in"))
    for template_id, path in own.items():
        try:
            templates.append(_template_from_file(project_id, template_id, path, "project"))
        except Exception:
            logger.exception("[projects] failed to read page template %s", path)
    return templates


def _template_text(project_id: str, template_id: str) -> str:
    own = _project_template_paths(project_id).get(template_id)
    path = own or (BUILT_IN_TEMPLATE_DIR / f"{template_id}.md" if template_id in BUILT_IN_TEMPLATES else None)
    if path is None or not path.is_file():
        raise ProjectPageRefused("unknown_template", "That template no longer exists.", template=template_id)
    data = path.read_bytes()
    if len(data) > _TEMPLATE_MAX_BYTES:
        raise ProjectPageRefused("unknown_template", "That template is too large to use.", template=template_id)
    if own and not _approved(project_id, template_id, hashlib.sha256(data).hexdigest()):
        raise ProjectPageRefused("unknown_template", "Review this version of the project template first.")
    return data.decode("utf-8")


def _require_template(project_id: str, template_id: str | None) -> str | None:
    if template_id is None or template_id == "":
        return None
    cleaned = _valid_template_id(template_id)
    if cleaned is None:
        raise ProjectPageRefused("unknown_template", "That template does not exist.", template=str(template_id)[:64])
    if cleaned not in BUILT_IN_TEMPLATES and cleaned not in _project_template_paths(project_id):
        raise ProjectPageRefused("unknown_template", "That template does not exist.", template=cleaned)
    return cleaned


# --- sections ----------------------------------------------------------------


def _seeded_sections(now: int = 0) -> list[ProjectSection]:
    return [
        ProjectSection(
            id=section_id,
            label=label,
            kind=kind,
            template=template,
            icon=icon,
            source="seeded",
            created_by="Lens",
            created_at=now,
        )
        for section_id, label, kind, template, icon in SEEDED_SECTIONS
    ]


def _sections_path(project_id: str) -> Path:
    return _project_home(project_id) / SECTIONS_FILE


def _section_from_record(record: Any) -> ProjectSection | None:
    if not isinstance(record, dict):
        return None
    section_id = str(record.get("id") or "").strip().lower()
    if not _ID_RE.match(section_id):
        return None
    kind = str(record.get("kind") or "docs")
    try:
        return ProjectSection(
            id=section_id,
            label=_clean_label(record.get("label")) or section_id,
            kind=kind if kind in _SECTION_KINDS else "docs",
            template=_valid_template_id(record.get("template")),
            icon=record.get("icon") if isinstance(record.get("icon"), str) else None,
            hidden=bool(record.get("hidden", False)),
            source="seeded" if record.get("source") == "seeded" else "project",
            created_by=_clean_label(record.get("created_by")) or "Lens",
            created_at=int(record.get("created_at") or 0),
        )
    except Exception:  # noqa: BLE001 - a hand-edited record that does not fit
        return None


def _read_section_records(path: Path) -> list[ProjectSection]:
    """Seed a new library only when there is no section file."""
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ProjectPageRefused("destination_refused", "Use a regular sections file inside this project.")
    if not path.exists():
        sections = _seeded_sections(_now_ms())
        _write_section_records(path, sections)
        return sections
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        records = payload.get("sections") if isinstance(payload, dict) else None
        if not isinstance(records, list):
            raise ValueError("no sections list")
    except Exception:
        logger.warning("[projects] %s is not readable; showing the seeded sections", path, exc_info=True)
        return _seeded_sections()
    sections: list[ProjectSection] = []
    seen: set[str] = set()
    for record in records:
        section = _section_from_record(record)
        if section is not None and section.id not in seen:
            seen.add(section.id)
            sections.append(section)
    return sections


def _write_section_records(path: Path, sections: list[ProjectSection]) -> None:
    payload = {
        "schema": SECTIONS_SCHEMA,
        "sections": [section.model_dump(exclude={"page_count"}) for section in sections],
    }
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(json.dumps(payload, indent=2) + "\n")
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _with_counts(project_id: str, sections: list[ProjectSection]) -> list[ProjectSection]:
    counts: dict[str, int] = {}
    for page in _project_pages(project_id):
        if page.section:
            counts[page.section] = counts.get(page.section, 0) + 1
    return [section.model_copy(update={"page_count": counts.get(section.id, 0)}) for section in sections]


def read_sections(project_id: str) -> ProjectSectionsResult:
    project_id = _validate_project_id(project_id)
    path = _sections_path(project_id)
    sections = _read_section_records(path)
    return ProjectSectionsResult(
        project_id=project_id,
        path=str(path.resolve(strict=False)),
        sections=_with_counts(project_id, sections),
    )


def add_section(
    project_id: str,
    label: str,
    template: str | None = None,
    icon: str | None = None,
    created_by: str | None = None,
) -> ProjectSectionsResult:
    project_id = _validate_project_id(project_id)
    cleaned = _clean_label(label)
    if not cleaned:
        raise ProjectPageRefused("invalid_section", "Give the section a name.")
    try:
        section_id = _slugify_project_doc_slug(cleaned)[:64].rstrip("-")
    except RuntimeError:
        section_id = ""
    if not _ID_RE.match(section_id):
        raise ProjectPageRefused("invalid_section", "Use letters or numbers in the section name.")
    template_id = _require_template(project_id, template)
    path = _sections_path(project_id)
    sections = _read_section_records(path)
    taken = {section.id for section in sections} | {section.label.lower() for section in sections}
    if section_id in taken or cleaned.lower() in taken:
        raise ProjectPageRefused("section_exists", "There is already a section with that name.", section=section_id)
    sections.append(ProjectSection(
        id=section_id,
        label=cleaned,
        kind="docs",
        template=template_id,
        icon=_clean_label(icon) or None,
        source="project",
        created_by=_local_person(created_by),
        created_at=_now_ms(),
    ))
    _write_section_records(path, sections)
    return read_sections(project_id)


def update_section(body: ProjectSectionUpdateArgs) -> ProjectSectionsResult:
    """Rename, hide or show a section, or change its template or icon."""
    project_id = _validate_project_id(body.project_id)
    path = _sections_path(project_id)
    sections = _read_section_records(path)
    section_id = str(body.section_id or "").strip().lower()
    index = next((i for i, section in enumerate(sections) if section.id == section_id), None)
    if index is None:
        raise ProjectPageRefused("unknown_section", "That section no longer exists.", section=section_id[:64])
    update: dict[str, Any] = {}
    if body.label is not None:
        cleaned = _clean_label(body.label)
        if not cleaned:
            raise ProjectPageRefused("invalid_section", "Give the section a name.")
        if any(other.label.lower() == cleaned.lower() for i, other in enumerate(sections) if i != index):
            raise ProjectPageRefused("section_exists", "There is already a section with that name.", section=section_id)
        update["label"] = cleaned
    if body.hidden is not None:
        update["hidden"] = bool(body.hidden)
    if body.clear_template:
        update["template"] = None
    elif body.template is not None:
        update["template"] = _require_template(project_id, body.template)
    if body.icon is not None:
        update["icon"] = _clean_label(body.icon) or None
    sections[index] = sections[index].model_copy(update=update)
    _write_section_records(path, sections)
    return read_sections(project_id)


# --- create a page -----------------------------------------------------------


def _fill(text: str, values: dict[str, str]) -> str:
    lines = text.splitlines(keepends=True)
    protected = local_template_lines(lines)
    for index, line in enumerate(lines):
        if index not in protected:
            for key, value in values.items():
                line = line.replace("{{" + key + "}}", value)
            lines[index] = line
    return "".join(lines)


def _set_header_keys(text: str, keys: dict[str, str]) -> str:
    """Set top-level header keys (replacing a line of the same key, else adding
    it at the end of the block); writes a header when the text has none."""
    lines = text.splitlines(keepends=True)
    if lines and lines[0].strip() == "---":
        end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
        if end is not None:
            header = lines[1:end]
            remaining = dict(keys)
            for i, line in enumerate(header):
                if line[:1] in (" ", "\t", "-") or ":" not in line:
                    continue
                key = line.split(":", 1)[0].strip().lower().replace("-", "_")
                if key in remaining:
                    header[i] = f"{key}: {remaining.pop(key)}\n"
            header.extend(f"{key}: {value}\n" for key, value in remaining.items())
            return "".join([lines[0], *header, *lines[end:]])
    block = "".join(f"{key}: {value}\n" for key, value in keys.items())
    return f"---\n{block}---\n\n{text}"


def _clean_fields(fields: dict[str, str] | None) -> dict[str, str]:
    """The create call's starter fields: known-shape names, one line each."""
    if not fields:
        return {}
    if len(fields) > _FIELDS_MAX:
        raise ProjectPageRefused("bad_field", f"A page takes at most {_FIELDS_MAX} starter fields.")
    cleaned: dict[str, str] = {}
    for name, value in fields.items():
        key = str(name or "").strip().lower()
        if not _FIELD_NAME_RE.match(key) or key in _RESERVED_FIELDS:
            raise ProjectPageRefused("bad_field", "That starter field is not one a template can take.", field=str(name)[:32])
        cleaned[key] = " ".join(str(value or "").split())[:_FIELD_MAX]
    return cleaned


def _fill_fields(text: str, fields: dict[str, str]) -> str:
    """Fill the starter-field placeholders left after the fixed values.

    A placeholder with no value is left empty; a header line whose value is
    then empty (or an empty ``[]`` list) is dropped, so an unused field
    leaves nothing behind.
    """
    def fill(line: str) -> str:
        return _PLACEHOLDER_RE.sub(
            lambda match: match.group(0) if match.group(1) in _RESERVED_FIELDS else fields.get(match.group(1), ""),
            line,
        )

    lines = text.splitlines(keepends=True)
    end = None
    if lines and lines[0].strip() == "---":
        end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
    out: list[str] = []
    protected = local_template_lines(lines)
    for index, line in enumerate(lines):
        if index in protected or not _PLACEHOLDER_RE.search(line):
            out.append(line)
            continue
        filled = fill(line)
        in_header = end is not None and 0 < index < end
        if in_header and ":" in filled:
            value = filled.split(":", 1)[1].strip()
            if value in ("", "[]", "''", '""'):
                continue
        out.append(filled)
    return "".join(out)


def _page_text(
    project_id: str,
    template_id: str | None,
    section_id: str,
    title: str,
    now: datetime,
    fields: dict[str, str] | None = None,
) -> str:
    values = {
        "title": title,
        "date": now.strftime("%Y-%m-%d"),
        "range": f"{(now - timedelta(hours=24)).isoformat(timespec='minutes')} / {now.isoformat(timespec='minutes')}",
    }
    keys = {"section": section_id}
    if template_id is None:
        return _set_header_keys(f"# {title}\n", keys)
    keys["template"] = template_id
    text = _fill_fields(_fill(_template_text(project_id, template_id), values), fields or {})
    if template_id == "report-24h":
        from lens.domains.projects.page_report import report_snapshot
        text = report_snapshot(project_id, now, values["range"], text)
    return _set_header_keys(text, keys)


def _clean_title(value: str | None) -> str:
    title = " ".join(str(value or "").split())
    if not title:
        raise ProjectPageRefused("empty_title", "Give the page a title.")
    return title[:_TITLE_MAX]


def _create_exclusive(
    folder: Path,
    base_slug: str,
    text: str,
    created_by: str | None,
    *,
    project_home: Path | None = None,
) -> Path:
    """Write ``text`` to the first free ``<slug>[-n].md`` in ``folder``; never
    replaces a file (``O_EXCL``), so two creates cannot take the same name."""
    from contextlib import nullcontext
    from lens.domains.projects.page_history import saving
    from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

    data = text.encode("utf-8")
    for index in range(1, 1000):
        slug = _suffixed_project_doc_slug(base_slug, index)
        candidate = folder / f"{slug}.md"
        if candidate.name == "index.md":
            continue
        if candidate.exists():
            continue
        rel_path = candidate.relative_to(project_home).as_posix() if project_home is not None else None
        reserve_ctx = (
            reserve_project_git_paths(project_home, (rel_path,))
            if project_home is not None and rel_path is not None
            else nullcontext()
        )
        with reserve_ctx:
            try:
                with saving(candidate, data, created_by):
                    fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
                    try:
                        with os.fdopen(fd, "wb") as handle:
                            handle.write(data)
                    except Exception:
                        candidate.unlink(missing_ok=True)
                        raise
            except FileExistsError:
                continue
            if project_home is not None and rel_path is not None:
                try:
                    schedule_project_git_commit(
                        project_home,
                        {rel_path: data},
                        author=created_by,
                        summary=f"Create {rel_path}",
                    )
                except Exception:  # noqa: BLE001 - git commit failure must never block page creation
                    pass
            return candidate
    raise ProjectPageRefused("destination_refused", "There is no free name for this page; choose another title.")


def create_project_page(
    project_id: str,
    section: str,
    title: str,
    template: str | None = None,
    *,
    created_by: str | None = None,
    session_id: str | None = None,
    profile_id: str | None = None,
    app_handle: Any = None,
    now: datetime | None = None,
    fields: dict[str, str] | None = None,
) -> ProjectPageCreateResult:
    project_id = _validate_project_id(project_id)
    clean_title = _clean_title(title)
    clean_fields = _clean_fields(fields)
    section_id = str(section or "").strip().lower()
    sections = _read_section_records(_sections_path(project_id))
    target = next((entry for entry in sections if entry.id == section_id), None)
    if target is None:
        raise ProjectPageRefused("unknown_section", "That section no longer exists.", section=section_id[:64])
    template_id = target.template if template is None else _require_template(project_id, template)
    if template_id is not None and template is None:
        # The section's own template may have been removed since it was chosen.
        template_id = _require_template(project_id, template_id)
    when = (now or datetime.now()).astimezone()
    text = _page_text(project_id, template_id, section_id, clean_title, when, clean_fields)
    header_patch: dict[str, str] = {"title": clean_title}
    if created_by and _clean_label(created_by):
        header_patch["author"] = _clean_label(created_by)
    text = _set_header_keys(text, header_patch)

    # Destination check: the section's folder must be a page folder inside this
    # project's home (not a link out of it).
    kind = target.kind
    if kind not in _SECTION_KINDS:
        raise ProjectPageRefused("destination_refused", "This section does not keep pages.", section=section_id)
    home = _project_home(project_id).resolve(strict=False)
    folder = _project_doc_dir(project_id, kind)
    if not _path_is_relative_to(folder.resolve(strict=False), home) or folder.resolve(strict=False) != home / kind:
        raise ProjectPageRefused("destination_refused", "This section's folder is outside the project.", section=section_id)
    base_slug = slug_from_title(clean_title) or section_id
    _validate_page_text(project_id, text, kind=kind)
    from lens.domains.projects.docs import _PAGE_WRITE_LOCK

    with _PAGE_WRITE_LOCK:
        path = _create_exclusive(folder, base_slug, text, created_by, project_home=home)

    _write_project_doc_indexes(project_id)
    page = _with_page_owners([_project_doc_summary(project_id, kind, path)])[0]
    _emit_project_doc_bus_fact(
        kind="doc.created",
        project_id=project_id,
        doc_kind=kind,
        slug=page.slug,
        author=created_by,
        session_id=session_id,
        profile_id=profile_id,
        section=section_id,
        template=template_id,
    )
    emit_change(app_handle, "projects_changed", {"id": project_id, "doc_kind": kind, "slug": page.slug, "created": True})
    return ProjectPageCreateResult(project_id=project_id, section=section_id, template=template_id, page=page)


# --- command implementations -------------------------------------------------


async def project_sections_read_impl(body: ProjectSectionsArgs, app_handle: "AppHandle") -> ProjectSectionsResult:
    return read_sections(body.project_id)


async def project_section_add_impl(body: ProjectSectionAddArgs, app_handle: "AppHandle") -> ProjectSectionsResult:
    result = add_section(body.project_id, body.label, body.template, body.icon, body.created_by)
    emit_change(app_handle, "projects_changed", {"id": result.project_id, "sections": True})
    return result


async def project_section_update_impl(body: ProjectSectionUpdateArgs, app_handle: "AppHandle") -> ProjectSectionsResult:
    result = update_section(body)
    emit_change(app_handle, "projects_changed", {"id": result.project_id, "sections": True})
    return result


async def project_page_templates_impl(body: ProjectPageTemplatesArgs, app_handle: "AppHandle") -> ProjectPageTemplatesResult:
    project_id = _validate_project_id(body.project_id)
    return ProjectPageTemplatesResult(project_id=project_id, templates=list_page_templates(project_id))


async def project_page_create_impl(body: ProjectPageCreateArgs, app_handle: "AppHandle") -> ProjectPageCreateResult:
    def create() -> ProjectPageCreateResult:
        with _PAGE_WRITE_LOCK:
            return create_project_page(
                body.project_id,
                body.section,
                body.title,
                body.template,
                created_by=body.created_by,
                session_id=body.session_id,
                profile_id=body.profile_id,
                app_handle=app_handle,
                fields=body.fields,
            )

    return await asyncio.to_thread(create)
