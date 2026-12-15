"""C45 page approvals. One local reader, one immutable receipt per content revision."""
from __future__ import annotations

import asyncio
from contextlib import closing
import sys
import time

from lens.bridge_events import emit_change
from lens.domains.projects import nerve_history
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.docs import (
    _IMPECCABLE_CRITIQUE_SLUG_PREFIX, _PAGE_WRITE_LOCK, ProjectPageRefused,
)
from lens.domains.projects.page_reads import LOCAL_READER
from lens.schemas import ProjectPageApproveArgs, ProjectPageReviewArgs, ProjectPageReviewResult
from lens.stores.additive_schema import ensure_steps, schema_is_current
from lens.stores.scaffold_cache import _connect_ui_cache_db


_APPROVALS = (("table", "project_page_approvals", """
    CREATE TABLE IF NOT EXISTS project_page_approvals (
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        approved_by TEXT NOT NULL,
        PRIMARY KEY (project_id, path, sha256)
    )
"""),)


def _operator_host(handle: object) -> bool:
    # Dispatch supplies the handle independently of the request. The MCP
    # sidecar and CLI share the command registry but have no operator handle.
    # Electron can be imported by a host or launched with -m as __main__.
    host = type(handle)
    if host is getattr(sys.modules.get("pytauri"), "AppHandle", None):
        return True
    if host is getattr(sys.modules.get("lens.electron_bridge"), "ElectronAppHandle", None):
        return True
    main = sys.modules.get("__main__")
    return (getattr(getattr(main, "__spec__", None), "name", None) == "lens.electron_bridge"
            and host is getattr(main, "ElectronAppHandle", None))


def _check_revision(body: ProjectPageReviewArgs, path: str) -> None:
    if body.kind == "reports" and body.slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX):
        raise ProjectPageRefused("not_a_page", "Linked reports must be reviewed at their source.")
    try:
        page, digest = nerve_history.classify_revision(_project_internal_workspace_dir(body.project_id), path)
    except (nerve_history.InspectionFailed, OSError) as exc:
        raise ProjectPageRefused("page_changed", "Cannot verify this revision. Reload the page.") from exc
    if not page.tracked:
        raise ProjectPageRefused("not_a_page", "Select a complete Markdown page inside this project.")
    if digest != body.sha256:
        raise ProjectPageRefused("page_changed", "Review the current version of this page.", current=digest)


def _receipt(body: ProjectPageReviewArgs, *, approve: bool) -> tuple[ProjectPageReviewResult, bool]:
    path = f"{body.kind}/{body.slug}.md"
    key = (body.project_id, path, body.sha256)
    with _PAGE_WRITE_LOCK, closing(_connect_ui_cache_db()) as conn, conn:
        if approve:
            ensure_steps(conn, _APPROVALS)
        conn.execute("BEGIN IMMEDIATE" if approve else "BEGIN")
        if not conn.execute("SELECT 1 FROM projects WHERE id=?", (body.project_id,)).fetchone():
            raise ProjectPageRefused("not_a_page", "Project not found.")
        _check_revision(body, path)
        row = None
        if approve or schema_is_current(conn, _APPROVALS):
            row = conn.execute(
                "SELECT approved_at, approved_by FROM project_page_approvals "
                "WHERE project_id=? AND path=? AND sha256=?", key,
            ).fetchone()
        inserted = approve and row is None
        if inserted:
            row = (time.time_ns() // 1_000_000, LOCAL_READER)
            conn.execute(
                "INSERT INTO project_page_approvals(project_id, path, sha256, approved_at, approved_by) "
                "VALUES (?, ?, ?, ?, ?)", (*key, *row),
            )
            # A filesystem writer outside Lens can bypass the page lock.
            # Reopen from the project root and roll back if anything changed.
            _check_revision(body, path)
    result = ProjectPageReviewResult(
        project_id=body.project_id, kind=body.kind, slug=body.slug, sha256=body.sha256,
        approved=row is not None, approved_at=row[0] if row else None, approved_by=row[1] if row else None,
    )
    return result, inserted


def read_review(body: ProjectPageReviewArgs) -> ProjectPageReviewResult:
    return _receipt(body, approve=False)[0]


async def approve(body: ProjectPageApproveArgs, app_handle: object) -> ProjectPageReviewResult:
    if not _operator_host(app_handle) or not body.confirmed:
        raise ProjectPageRefused("bad_field", "Confirm this page revision in Lens to approve it.")
    result, inserted = await asyncio.to_thread(_receipt, body, approve=True)
    if inserted:
        emit_change(app_handle, "projects_changed", {
            "id": body.project_id, "page_review": f"{body.kind}/{body.slug}.md",
        })
    return result
