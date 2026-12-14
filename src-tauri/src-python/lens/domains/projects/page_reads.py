"""Mark read (C-043): durable read receipts for Nerve Center pages.

One local person reads Lens, so a receipt is keyed by the page's absolute path
alone (``reader`` is always ``local``; the column is there so a second reader
is an additive change). It stores when the page was marked read and the
SHA-256 of the bytes that were read, so a page that changed afterwards reads
as changed (``changed_since_read``) rather than read. Receipts live in the Lens
store (``ui-cache.sqlite3``, table ``project_page_reads``), never in the page.
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import _validate_project_id
from lens.domains.projects.docs import (
    ProjectPageRefused,
    _file_sha256,
    _project_pages,
)
from lens.schemas import (
    ProjectPageMarkReadArgs,
    ProjectPageMarkReadResult,
    ProjectPageRead,
    ProjectPageReadsArgs,
    ProjectPageReadsResult,
)
from lens.stores.additive_schema import ensure_steps
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

LOCAL_READER = "local"

PAGE_READ_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "project_page_reads",
        """
        CREATE TABLE IF NOT EXISTS project_page_reads (
            project_id TEXT NOT NULL,
            path TEXT NOT NULL,
            reader TEXT NOT NULL,
            read_at INTEGER NOT NULL,
            read_sha256 TEXT NOT NULL,
            PRIMARY KEY (project_id, path, reader)
        )
        """,
    ),
)


def _connect() -> Any:
    conn = _connect_ui_cache_db()
    ensure_steps(conn, PAGE_READ_OBJECTS)
    return conn


def _page_paths(project_id: str) -> set[str]:
    return {page.path for page in _project_pages(project_id)}


def _receipt(path: str, read_at: int, read_sha256: str) -> ProjectPageRead:
    current = _file_sha256(Path(path))
    return ProjectPageRead(
        path=path,
        read_at=int(read_at),
        read_sha256=read_sha256,
        changed_since_read=current != read_sha256,
    )


def list_page_reads(project_id: str) -> ProjectPageReadsResult:
    project_id = _validate_project_id(project_id)
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT path, read_at, read_sha256 FROM project_page_reads
            WHERE project_id = ? AND reader = ?
            ORDER BY read_at DESC
            """,
            (project_id, LOCAL_READER),
        ).fetchall()
    allowed = _page_paths(project_id) if rows else set()
    return ProjectPageReadsResult(
        project_id=project_id,
        reads=[_receipt(str(path), int(read_at), str(sha)) for path, read_at, sha in rows if path in allowed],
    )


def mark_page_read(project_id: str, path: str, read: bool = True, *, now: float | None = None) -> ProjectPageMarkReadResult:
    """Mark a page read (its bytes now) or, with ``read=False``, unread."""
    project_id = _validate_project_id(project_id)
    resolved = str(Path(str(path or "")).expanduser().resolve(strict=False))
    if not read:
        with _connect() as conn:
            conn.execute(
                "DELETE FROM project_page_reads WHERE project_id = ? AND path = ? AND reader = ?",
                (project_id, resolved, LOCAL_READER),
            )
        return ProjectPageMarkReadResult(project_id=project_id, path=resolved, read=None)
    if resolved not in _page_paths(project_id):
        raise ProjectPageRefused("not_a_page", "That is not one of this project's pages.")
    sha = _file_sha256(Path(resolved))
    if sha is None:
        raise ProjectPageRefused("page_missing", "This page was moved or deleted.")
    read_at = int((now if now is not None else time.time()) * 1000)
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO project_page_reads (project_id, path, reader, read_at, read_sha256)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (project_id, path, reader)
            DO UPDATE SET read_at = excluded.read_at, read_sha256 = excluded.read_sha256
            """,
            (project_id, resolved, LOCAL_READER, read_at, sha),
        )
    return ProjectPageMarkReadResult(
        project_id=project_id,
        path=resolved,
        read=ProjectPageRead(path=resolved, read_at=read_at, read_sha256=sha, changed_since_read=False),
    )


async def project_page_reads_impl(body: ProjectPageReadsArgs, app_handle: "AppHandle") -> ProjectPageReadsResult:
    return list_page_reads(body.project_id)


async def project_page_mark_read_impl(
    body: ProjectPageMarkReadArgs,
    app_handle: "AppHandle",
) -> ProjectPageMarkReadResult:
    result = mark_page_read(body.project_id, body.path, body.read)
    emit_change(app_handle, "projects_changed", {"id": result.project_id, "page_read": result.path})
    return result
