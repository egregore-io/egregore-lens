"""The C45 page history bridge. Every path belongs to one Lens project home.

Only confirmed receipts identify Lens writes. Git metadata is an attribution
claim. Reads pin the registered repository and never touch the working tree.
"""
from __future__ import annotations

from contextlib import contextmanager
from functools import lru_cache
import hashlib
import logging
import os
from pathlib import Path
import re
import time
import uuid

from lens.domains.projects import nerve_history as nh
from lens.domains.projects._helpers import _project_internal_workspace_dir, _read_project, _validate_project_id
from lens.schemas.projects import (
    ProjectDocSummary, ProjectPageCaptureOutcome, ProjectPageCapturePendingResult, ProjectPageDiffArgs,
    ProjectPageDiffResult, ProjectPageEnrollArgs, ProjectPageEnrollResult, ProjectPageFinishPartialArgs,
    ProjectPageHistoryArgs, ProjectPageHistoryResult, ProjectPageInventoryArgs,
    ProjectPageInventoryResult, ProjectPageStateResult, ProjectGitStatusResult,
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


def project_page_state(body: ProjectPageInventoryArgs) -> ProjectPageStateResult:
    home = _home(body.project_id)
    state = nh.repository_state(home, runner=nh.GitRunner(home))
    return ProjectPageStateResult.model_validate(state, from_attributes=True)


def project_git_status(body: ProjectPageInventoryArgs) -> ProjectGitStatusResult:
    home = _home(body.project_id)
    from lens.domains.projects import project_git

    status = project_git.get_project_git_status(home)
    return ProjectGitStatusResult.model_validate(status, from_attributes=True)


def project_page_capture_pending(body: ProjectPageInventoryArgs) -> ProjectPageCapturePendingResult:
    home = _home(body.project_id)
    outcomes = nh.capture_pending(home, runner=nh.GitRunner(home))
    return ProjectPageCapturePendingResult(
        outcomes=[ProjectPageCaptureOutcome.model_validate(o, from_attributes=True) for o in outcomes],
    )


def project_page_finish_partial(body: ProjectPageFinishPartialArgs) -> ProjectPageCaptureOutcome:
    home = _home(body.project_id)
    outcome = nh.finish_partial(home, body.action_id, confirmed=body.confirmed, runner=nh.GitRunner(home))
    return ProjectPageCaptureOutcome.model_validate(outcome, from_attributes=True)


def project_page_observe(body: ProjectPageInventoryArgs) -> ProjectPageCapturePendingResult:
    home = _home(body.project_id)
    outcomes = nh.observe(home, runner=nh.GitRunner(home))
    return ProjectPageCapturePendingResult(
        outcomes=[ProjectPageCaptureOutcome.model_validate(o, from_attributes=True) for o in outcomes],
    )


def _files_action_id(action_id: str | None) -> str:
    if isinstance(action_id, str) and nh._ACTION_ID.match(action_id):
        return action_id
    if isinstance(action_id, str) and action_id.strip():
        return "files-" + hashlib.sha256(action_id.encode("utf-8")).hexdigest()[:24]
    return uuid.uuid4().hex


def begin_files_save(raw_path: str) -> tuple[Path, str, nh.SaveBase] | None:
    """Take a read-only C45 SaveBase before Files publishes a project document (section 5.6)."""
    try:
        if not isinstance(raw_path, str) or not raw_path.strip():
            return None
        from lens.domains.workspace.project_documents import project_document_target

        canonical = os.path.realpath(raw_path)
        target = project_document_target(canonical)
        if target is None:
            return None
        project_id, kind, slug = target
        rel = f"{kind}/{slug}.md"
        if nh._string_reason(rel):
            return None
        home = _project_internal_workspace_dir(project_id)
        base = nh.save_base(home, rel, runner=nh.GitRunner(home))
        return home, rel, base
    except Exception:
        return None


def finish_files_save(
    pending: tuple[Path, str, nh.SaveBase] | None,
    saved_path: str,
    data: bytes,
    action_id: str | None,
    *,
    replayed: bool = False,
) -> str | None:
    """Capture a confirmed Files save as a local_user commit; never fails or undoes the save."""
    if pending is None:
        return None
    home, rel, base = pending
    try:
        from lens.domains.workspace.project_documents import project_document_target

        target = project_document_target(saved_path)
        if target is None:
            return None
        project_id, kind, slug = target
        expected_home = _project_internal_workspace_dir(project_id)
        if os.path.abspath(expected_home) != os.path.abspath(home) or f"{kind}/{slug}.md" != rel:
            return None
        if base.repository is None:
            if replayed:
                return None
            from lens.domains.projects.project_git import schedule_project_git_commit

            schedule_project_git_commit(
                home,
                {rel: data},
                author="Local user",
                summary=f"Save {rel}",
            )
            return None
        result = nh.capture_save(
            home, rel, data,
            writer=nh.Writer("local_user"),
            action_id=_files_action_id(action_id),
            saved_at_ms=time.time_ns() // 1_000_000,
            base=base,
            runner=nh.GitRunner(home),
        )
        if result.state != "recorded":
            _log.warning("Files page saved, history %s for %s: %s", result.state, rel, result.reason or "")
            return None
        return result.commit
    except Exception as exc:
        _log.warning("Files page saved, history capture failed for %s: %s", rel, exc)
        return None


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
    rel = _rel(body.kind, body.slug)
    repo = nh._open_repo(home)
    if repo is not None:
        repo.close()
        result = nh.history(home, rel, runner=nh.GitRunner(home),
                            before=body.before, limit=body.limit)
        return ProjectPageHistoryResult.model_validate(result, from_attributes=True)
    if os.path.lexists(home / ".git"):
        from lens.domains.projects import project_git

        try:
            plain = project_git.read_page_history(home, rel, limit=body.limit, before=body.before)
        except ValueError as exc:
            raise nh.HistoryRefused(str(exc)) from exc
        return ProjectPageHistoryResult.model_validate(plain, from_attributes=True)
    result = nh.history(home, rel, runner=nh.GitRunner(home),
                        before=body.before, limit=body.limit)
    return ProjectPageHistoryResult.model_validate(result, from_attributes=True)


def project_page_diff(body: ProjectPageDiffArgs) -> ProjectPageDiffResult:
    home = _home(body.project_id)
    rel = _rel(body.kind, body.slug)
    repo = nh._open_repo(home)
    if repo is not None:
        repo.close()
        result = nh.diff(home, rel, body.commit, runner=nh.GitRunner(home))
        return ProjectPageDiffResult.model_validate(result, from_attributes=True)
    if os.path.lexists(home / ".git"):
        from lens.domains.projects import project_git

        try:
            plain = project_git.read_page_diff(home, rel, body.commit)
        except (ValueError, RuntimeError) as exc:
            raise nh.HistoryRefused(str(exc)) from exc
        return ProjectPageDiffResult.model_validate(plain, from_attributes=True)
    result = nh.diff(home, rel, body.commit, runner=nh.GitRunner(home))
    return ProjectPageDiffResult.model_validate(result, from_attributes=True)


@lru_cache(maxsize=256)
def _recent_counts(repository: str, project_id: str, kind: str, slug: str, commit: str) -> tuple[int | None, int | None]:
    # A Git commit is immutable. Cache only two numbers, never a page body.
    home = _home(project_id)
    delta = nh.diff(home, _rel(kind, slug), commit, runner=nh.GitRunner(home), with_content=False)
    return (None, None) if delta.truncated else (delta.added, delta.removed)


_BYLINE = re.compile(
    r"^(?:authors?|byline|written by|prepared by|authored by|by)(?:\s*:\s*|\s+)(.+)$", re.I,
)


def _name(value: object, excluded: set[str]) -> str | None:
    if not isinstance(value, str):
        return None
    name = value.strip(" \t*_\"'`").removeprefix("@").strip()
    if not name or name.casefold() in excluded or len(name) > 64:
        return None
    if not re.fullmatch(r"[^\W\d_][\w.'’-]*(?: [^\W\d_][\w.'’-]*){0,3}", name):
        return None
    return name


def _excluded(header: dict) -> set[str]:
    # The report producer (including a named skill) is not a page author.
    return {"impeccable", "unknown", "unassigned", "local user", "none", "null", "system", "n/a", *(
        value.strip().casefold().removeprefix("@") for key in ("skill", "generator", "generated_by", "tool")
        if isinstance(value := header.get(key), str)
    )}


def page_authors(header: dict, body: str) -> list[str]:
    """Only explicit credits in the already-read front matter and leading byline area."""
    credits = []
    for key in ("author", "authors", "byline", "written_by", "contributors"):
        value = header.get(key)
        credits.extend(value if isinstance(value, list) else [value])
    for line in body[:2048].splitlines()[:10]:
        line = line.strip()
        if not line or line.startswith("# "):
            continue
        match = _BYLINE.fullmatch(line.strip("*_").replace("**", ""))
        if not match:
            break
        credits.append(re.split(r"\s+(?:[·|—–]|-)\s+", match[1], maxsplit=1)[0])
    excluded = _excluded(header)
    names = {}
    for credit in credits:
        if isinstance(credit, str):
            for part in re.split(r"[,;&]|\s+and\s+", credit, flags=re.I):
                if name := _name(part, excluded):
                    names.setdefault(name.casefold(), name)
    return list(names.values())


def add_page_credit(page: ProjectDocSummary, raw: object, *, latest: bool = False) -> None:
    name = _name(raw, _excluded(page.header))
    if name is None:
        return
    existing = next((c for c in page.contributors if c.casefold() == name.casefold()), None)
    if not existing:
        page.contributors.append(name)
    if latest:
        page.last_author = existing or name


def add_contributors(project_id: str, pages: list[ProjectDocSummary]) -> None:
    """One event window and one receipt ledger per listing. No Git author inference."""
    from lens.domains.comments.file_ownership import page_last_writers

    pages = [p for p in pages if p.project_id == project_id]
    if not pages:
        return
    writers = page_last_writers(project_id, [p.path for p in pages])
    for page in pages:
        if not page.contributors:
            page.contributors = page_authors(page.header, "")
        page.last_author = next(iter(page.contributors), None)
        add_page_credit(page, writers.get(page.path), latest=True)
    repo = None
    try:
        repo = nh._open_repo(_project_internal_workspace_dir(project_id))
        if not repo:
            return
        by_path = {f"{p.kind}/{p.slug}.md": p for p in pages if p.category != "impeccable"}
        latest = {}
        for receipt in nh._receipts(repo):
            page = by_path.get(receipt.get("path"))
            if not page or receipt.get("kind") != "save":
                continue
            if receipt.get("writer") == "claimed":
                add_page_credit(page, receipt.get("claim"))
            latest[page.path] = receipt
        for index, page in enumerate(pages):
            receipt = latest.get(page.path)
            if receipt and receipt.get("sha256") == page.sha256:
                if receipt.get("writer") == "claimed":
                    add_page_credit(page, receipt.get("claim"), latest=True)
                if index >= 10:
                    continue
                try:
                    page.added, page.removed = _recent_counts(repo.identity, project_id, page.kind, page.slug, receipt["commit"])
                except (*_GIT_ERRORS, RuntimeError, ValueError):
                    pass  # The page remains available even when its history is unavailable.
    except _GIT_ERRORS:
        _log.info("History unavailable for project %s", project_id)
    finally:
        if repo:
            repo.close()
