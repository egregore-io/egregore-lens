"""Project-document admission for the workspace edit door.

A project's own pages live in the home Lens creates for it,
``LENS_DATA_HOME/projects/<id>/``. That home is an internal resource, so C44
workspace discovery (which excludes internal rows) never admits it. This is a
separate, host-owned admission for Files Save of those pages only. It grants
no general write to the internal folder and no Git authority.

A path qualifies only when all of these hold:

- its canonical target lies in the actual data home's ``projects`` folder,
  directly in ``<id>/<kind>/`` with ``kind`` one of the kinds the document view
  lists as pages (plans, docs, reports);
- the file is a page by the document view's own rule
  (``lens.domains.projects.docs.is_project_doc_page``): Markdown, not hidden,
  not the generated ``index.md``;
- the project exists and is not retired;
- its home is verified: the home and kind folders are real directories (no
  link), and the home resolves to itself;
- the project has a matching trusted internal folder record for exactly that
  home (``lens_internal`` workspace metadata), as Lens itself creates it.

Nothing here creates, ensures or registers anything; it only reads.
"""

from __future__ import annotations

import os
import sqlite3

class PolicyUnavailable(Exception):
    """A project or link policy read failed. Admission fails closed on it, with a
    retryable reason; it is never read as "no restriction"."""


# Statuses that retire a project for this purpose.
_RETIRED = {"archived", "retired", "deleted", "closed"}
_NOT_A_PAGE = (
    "Only a project's own pages in plans, docs or reports can be edited here; "
    "generated indexes, hidden files and other project files cannot."
)


def projects_root() -> str:
    """The actual data home's projects folder, canonical."""
    import lens.domains.projects._helpers as helpers

    return os.path.realpath(os.path.join(str(helpers.LENS_DATA_HOME), "projects"))


def project_document_reason(canonical: str, selected: str | None = None) -> tuple[bool, str | None]:
    """(inside the projects folder, why it is not an editable project page).

    ``(False, None)``: not this admission's concern.
    ``(True, None)``: an admitted project page. ``(True, reason)``: refused.
    """
    from pathlib import Path

    import lens.domains.projects._helpers as helpers
    from lens.domains.projects.docs import PROJECT_PAGE_KINDS, is_project_doc_page

    root = projects_root()
    prefix = root.rstrip(os.sep) + os.sep
    selected_rel: str | None = None
    if selected is not None:
        raw_root = os.path.normpath(os.path.join(str(helpers.LENS_DATA_HOME), "projects"))
        raw_prefix = raw_root.rstrip(os.sep) + os.sep
        norm_selected = os.path.normpath(selected)
        if norm_selected.startswith(prefix):
            selected_rel = norm_selected[len(prefix):]
        elif norm_selected.startswith(raw_prefix):
            selected_rel = norm_selected[len(raw_prefix):]
    if not canonical.startswith(prefix):
        if selected_rel is not None:
            return True, "Its project home could not be verified."
        return False, None
    canonical_rel = canonical[len(prefix):]
    if selected_rel is not None and canonical_rel != selected_rel:
        return True, "Its project home could not be verified."
    parts = canonical_rel.split(os.sep)
    if len(parts) != 3:
        return True, _NOT_A_PAGE
    project_id, kind, name = parts
    if kind not in PROJECT_PAGE_KINDS or not is_project_doc_page(Path(name)):
        return True, _NOT_A_PAGE
    try:
        helpers._validate_project_id(project_id)
    except Exception:
        return True, _NOT_A_PAGE
    try:
        project = helpers._read_project(project_id)
    except Exception as error:
        raise PolicyUnavailable(str(error)) from error
    if project is None or str(project.status or "active").strip().lower() in _RETIRED:
        return True, "Its project no longer exists or has been retired."
    home = os.path.join(root, project_id)
    kind_folder = os.path.join(home, kind)
    if (
        os.path.islink(home)
        or os.path.islink(kind_folder)
        or not os.path.isdir(home)
        or os.path.realpath(home) != home
    ):
        return True, "Its project home could not be verified."
    if not _has_matching_internal_record(project_id, home):
        return True, "Its project home does not match the project's own record."
    return True, None


def project_document_target(canonical: str) -> tuple[str, str, str] | None:
    """Return ``(project_id, kind, slug)`` when ``canonical`` is an admitted
    project page inside ``LENS_DATA_HOME/projects``; otherwise ``None``."""
    from pathlib import Path

    try:
        in_projects, reason = project_document_reason(canonical)
    except PolicyUnavailable:
        return None
    if not in_projects or reason is not None:
        return None
    root = projects_root()
    prefix = root.rstrip(os.sep) + os.sep
    if not canonical.startswith(prefix):
        return None
    parts = canonical[len(prefix):].split(os.sep)
    if len(parts) != 3:
        return None
    project_id, kind, name = parts
    return project_id, kind, Path(name).stem


def _has_matching_internal_record(project_id: str, home: str) -> bool:
    from contextlib import closing
    from lens.domains.projects._helpers import _json_object
    from lens.stores import scaffold_cache

    try:
        with closing(scaffold_cache._connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                """
                SELECT path, trust_level, metadata_json
                FROM project_resources
                WHERE project_id = ? AND kind = 'folder' AND role = 'internal' AND path IS NOT NULL
                """,
                (project_id,),
            ).fetchall()
    except sqlite3.Error as error:
        raise PolicyUnavailable(str(error)) from error
    for path, trust, metadata_json in rows:
        metadata = _json_object(metadata_json)
        if (
            os.path.realpath(str(path)) == home
            and str(trust or "") == "trusted"
            and metadata.get("lens_internal") is True
            and metadata.get("purpose") == "project_workspace"
        ):
            return True
    return False
