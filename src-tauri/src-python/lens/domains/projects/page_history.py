"""The C45 page history bridge. Every path belongs to one Lens project home.

Only confirmed receipts identify Lens writes. Git metadata is an attribution
claim. Reads pin the registered repository and never touch the working tree.
"""
from __future__ import annotations

from contextlib import contextmanager
from functools import lru_cache
import logging
from pathlib import Path
import re
import time
import uuid

from lens.domains.projects import nerve_history as nh
from lens.domains.projects._helpers import _project_internal_workspace_dir, _read_project, _validate_project_id
from lens.schemas.projects import (
    ProjectDocSummary, ProjectPageDiffArgs, ProjectPageDiffResult, ProjectPageEnrollArgs, ProjectPageEnrollResult,
    ProjectPageHistoryArgs, ProjectPageHistoryResult, ProjectPageInventoryArgs,
    ProjectPageInventoryResult,
)

_log = logging.getLogger(__name__)
_GIT_ERRORS = (nh.InspectionFailed, nh.GitFailed, OSError)


def _home(project_id: str) -> Path:
    if _read_project(_validate_project_id(project_id)) is None:
        raise RuntimeError("Project not found")
    return _project_internal_workspace_dir(project_id)


def project_page_inventory(body: ProjectPageInventoryArgs) -> ProjectPageInventoryResult:
    home = _home(body.project_id)
    inventory = nh.inventory(home, runner=nh.GitRunner(home))
    return ProjectPageInventoryResult(
        state=inventory.state, reason=inventory.reason, digest=inventory.digest,
        tracked_count=len(inventory.tracked), excluded_count=len(inventory.excluded),
    )


def project_page_enroll(body: ProjectPageEnrollArgs) -> ProjectPageEnrollResult:
    home = _home(body.project_id)
    result = nh.enroll(home, digest=body.digest, confirmed=body.confirmed, runner=nh.GitRunner(home))
    return ProjectPageEnrollResult(
        status=result.status, reason=result.reason, baseline_commit=result.baseline_commit, deferred=result.deferred,
    )


@contextmanager
def saving(path: Path, data: bytes, author: str | None):
    """A failed publication never gets a receipt. A failed capture never undoes a save."""
    home = path.parent.parent
    rel = path.relative_to(home).as_posix()
    if nh._string_reason(rel):
        yield
        return
    runner = nh.GitRunner(home)
    base = nh.save_base(home, rel, runner=runner)
    yield
    if base.repository is None:
        return
    writer = nh.Writer("claimed", author) if author and re.fullmatch(r"[^<>\n\r\x00]{1,64}", author) else nh.Writer("unknown")
    result = nh.capture_save(
        home, rel, data, writer=writer, action_id=uuid.uuid4().hex, saved_at_ms=time.time_ns() // 1_000_000,
        base=base, runner=runner,
    )
    if result.state != "recorded":
        _log.warning("Page saved, history %s for %s", result.state, rel)


def _rel(kind: str, slug: str) -> str:
    path = f"{kind}/{slug}.md"
    if nh._string_reason(path):
        raise RuntimeError("That name is outside the page history set.")
    return path


def project_page_history(body: ProjectPageHistoryArgs) -> ProjectPageHistoryResult:
    home = _home(body.project_id)
    result = nh.history(home, _rel(body.kind, body.slug), runner=nh.GitRunner(home),
                        before=body.before, limit=body.limit)
    return ProjectPageHistoryResult.model_validate(result, from_attributes=True)


def project_page_diff(body: ProjectPageDiffArgs) -> ProjectPageDiffResult:
    home = _home(body.project_id)
    result = nh.diff(home, _rel(body.kind, body.slug), body.commit, runner=nh.GitRunner(home))
    return ProjectPageDiffResult.model_validate(result, from_attributes=True)


@lru_cache(maxsize=256)
def _recent_counts(repository: str, project_id: str, kind: str, slug: str, commit: str) -> tuple[int | None, int | None]:
    # A Git commit is immutable. Cache only two numbers, never a page body.
    home = _home(project_id)
    delta = nh.diff(home, _rel(kind, slug), commit, runner=nh.GitRunner(home), with_content=False)
    return (None, None) if delta.truncated else (delta.added, delta.removed)


def add_contributors(project_id: str, pages: list[ProjectDocSummary]) -> None:
    """One ledger read per listing. Never label an earlier save as the file currently on disk."""
    if not pages:
        return
    for page in pages:
        name = page.header.get("author")
        if isinstance(name, str) and name:
            page.last_author = name
            page.contributors = [name]
    repo = None
    try:
        repo = nh._open_repo(_project_internal_workspace_dir(project_id))
        if not repo:
            return
        by_path = {f"{p.kind}/{p.slug}.md": p for p in pages}
        latest = {}
        for receipt in nh._receipts(repo):
            page = by_path.get(receipt.get("path"))
            if not page or receipt.get("kind") != "save":
                continue
            author = nh._claimed_writer(receipt)
            if author != "Unknown" and author not in page.contributors:
                page.contributors.append(author)
            latest[page.path] = receipt
        for page in pages[:10]:
            receipt = latest.get(page.path)
            if receipt and receipt.get("sha256") == page.sha256:
                page.last_author = nh._claimed_writer(receipt)
                try:
                    page.added, page.removed = _recent_counts(repo.identity, project_id, page.kind, page.slug, receipt["commit"])
                except (*_GIT_ERRORS, RuntimeError, ValueError):
                    pass  # The page remains available even when its history is unavailable.
    except _GIT_ERRORS:
        _log.info("History unavailable for project %s", project_id)
    finally:
        if repo:
            repo.close()
