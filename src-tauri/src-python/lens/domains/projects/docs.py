"""Project document helpers and command implementations."""
from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.json_safety import count_transport_truncation_markers
from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _json_object,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.schemas import (
    Project,
    ProjectDoc,
    ProjectDocIndexResult,
    ProjectDocPromoteArgs,
    ProjectDocReadArgs,
    ProjectDocSummary,
    ProjectDocWriteArgs,
    ProjectDocsListArgs,
    ProjectDocsListResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_PROJECT_DOC_KINDS = {
    "plans",
    "docs",
    "reports",
    "inbox",
    "artifacts",
}

_PROJECT_DOC_INDEX_KINDS = {"plans", "docs", "reports"}
_PROJECT_COMMENT_KINDS = {"plans", "code"}
_IMPECCABLE_CRITIQUE_SLUG_PREFIX = "impeccable-critique-"


def _slugify_project_doc_slug(value: str) -> str:
    raw = str(value or "").strip()
    if raw.endswith(".md"):
        raw = raw[:-3]
    slug = "".join(ch.lower() if ch.isalnum() else "-" for ch in raw)
    slug = "-".join(part for part in slug.split("-") if part)
    if not slug:
        raise RuntimeError("project document slug cannot be empty")
    if len(slug) > 120:
        slug = slug[:120].rstrip("-")
    return slug


def _validate_project_doc_kind(kind: str) -> str:
    cleaned = str(kind or "").strip().lower()
    if cleaned not in _PROJECT_DOC_KINDS:
        raise RuntimeError(f"unsupported project document kind: {kind}")
    return cleaned


def _validate_project_comment_kind(kind: str) -> str:
    cleaned = str(kind or "").strip().lower()
    if cleaned not in _PROJECT_COMMENT_KINDS:
        raise RuntimeError(f"unsupported project comment kind: {kind}")
    return cleaned


def _project_doc_dir(project_id: str, kind: str) -> Path:
    project_id = _validate_project_id(project_id)
    kind = _validate_project_doc_kind(kind)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    target = _project_internal_workspace_dir(project.id) / kind
    target.mkdir(parents=True, exist_ok=True)
    return target


def _project_doc_path(project_id: str, kind: str, slug: str) -> Path:
    return _project_doc_dir(project_id, kind) / f"{_slugify_project_doc_slug(slug)}.md"


def _available_project_doc_path(project_id: str, kind: str, slug: str) -> tuple[str, Path]:
    base_slug = _slugify_project_doc_slug(slug)
    candidate_slug = base_slug
    index = 2
    while True:
        path = _project_doc_path(project_id, kind, candidate_slug)
        if not path.exists():
            return candidate_slug, path
        candidate_slug = f"{base_slug}-{index}"
        index += 1


def _split_frontmatter(content: str) -> tuple[dict[str, str], str]:
    text = str(content or "")
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return {}, text
    end_index: int | None = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            end_index = index
            break
    if end_index is None:
        return {}, text
    metadata: dict[str, str] = {}
    for line in lines[1:end_index]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        key = key.strip().lower().replace("-", "_")
        if key not in {"status", "importance", "category", "repo", "owner"}:
            continue
        value = value.strip().strip("\"'")
        metadata[key] = value
    return metadata, "".join(lines[end_index + 1:])


def _frontmatter_values(content: str) -> dict[str, str]:
    text = str(content or "")
    if not text.startswith("---"):
        return {}
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    metadata: dict[str, str] = {}
    for line in lines[1:]:
        if line.strip() == "---":
            break
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        metadata[key.strip().lower().replace("-", "_")] = value.strip().strip("\"'")
    return metadata


def _header_scalar(value: str) -> str:
    return value.strip().strip("\"'")


def _header_value(raw: str) -> str | list[str]:
    """One header value as written: an inline ``[a, b]`` list or a plain string."""
    value = raw.strip()
    if value.startswith("[") and value.endswith("]"):
        return [item for item in (_header_scalar(part) for part in value[1:-1].split(",")) if item]
    return _header_scalar(value)


def _document_header(content: str) -> dict[str, str | list[str]]:
    """Every key of a document's header block, in order, as written.

    The header is the leading ``---`` block. A value is a string, or a list
    when written ``[a, b]`` or as ``- item`` lines under an empty key. Keys
    are lower-cased with ``-`` read as ``_``. Unknown keys are kept, never
    rejected; a missing or unterminated block is an empty header.
    """
    text = str(content or "")
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    header: dict[str, str | list[str]] = {}
    current: str | None = None
    for line in lines[1:]:
        stripped = line.strip()
        if stripped == "---":
            return header
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- ") and current is not None and line[:1] in (" ", "\t", "-"):
            existing = header.get(current)
            items = existing if isinstance(existing, list) else []
            items.append(_header_scalar(stripped[2:]))
            header[current] = items
            continue
        if ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        current = key.strip().lower().replace("-", "_")
        header[current] = _header_value(value) if value.strip() else ""
    return {}


_CHECKBOX_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s")
_FENCE_RE = re.compile(r"^\s*(```|~~~)")


def _checklist_counts(content: str) -> tuple[int, int]:
    """Ticked and total Markdown task boxes, outside fenced code blocks."""
    done = total = 0
    in_fence = False
    for line in str(content or "").splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = _CHECKBOX_RE.match(line)
        if match:
            total += 1
            if match.group(1) in "xX":
                done += 1
    return done, total


def _header_list(header: dict[str, str | list[str]], key: str) -> list[str]:
    value = header.get(key)
    if isinstance(value, list):
        return value
    return [value] if value else []


def _project_doc_title(body: str, slug: str) -> str:
    for line in str(body or "").splitlines():
        stripped = line.strip()
        if stripped.startswith("# "):
            title = stripped[2:].strip()
            if title:
                return title
    return " ".join(part.capitalize() for part in slug.split("-")) or slug


def _project_doc_wikilinks(content: str) -> list[str]:
    links: list[str] = []
    seen: set[str] = set()
    for match in re.finditer(r"\[\[([^\]\|#]+)(?:[|#][^\]]*)?\]\]", str(content or "")):
        slug = _slugify_project_doc_slug(match.group(1))
        if slug not in seen:
            seen.add(slug)
            links.append(slug)
    return links


def _project_doc_summary(project_id: str, kind: str, path: Path) -> ProjectDocSummary:
    content = path.read_text(encoding="utf-8")
    metadata, body = _split_frontmatter(content)
    slug = path.stem
    if kind == "plans":
        metadata = dict(metadata)
        from lens.domains.projects.plan_comments import _project_plan_open_comment_count
        metadata["open_comments"] = _project_plan_open_comment_count(project_id, slug)
    stat = path.stat()
    header = _document_header(content)
    date = header.get("date")
    done, total = _checklist_counts(body)
    return ProjectDocSummary(
        project_id=project_id,
        kind=kind,
        slug=slug,
        title=_project_doc_title(body, slug),
        status=metadata.get("status") or "active",
        importance=metadata.get("importance") or "normal",
        category=metadata.get("category") or None,
        repo=metadata.get("repo") or None,
        owner=metadata.get("owner") or None,
        updated_at=int(stat.st_mtime * 1000),
        path=str(path.resolve(strict=False)),
        wikilinks=_project_doc_wikilinks(content),
        metadata=metadata,
        date=date if isinstance(date, str) and date else None,
        depends_on=_header_list(header, "depends_on"),
        related=_header_list(header, "related"),
        header=header,
        checklist_done=done,
        checklist_total=total,
    )


def _project_doc_from_path(project_id: str, kind: str, path: Path) -> ProjectDoc:
    summary = _project_doc_summary(project_id, kind, path)
    content = path.read_text(encoding="utf-8")
    _metadata, body = _split_frontmatter(content)
    return ProjectDoc(
        **summary.model_dump(),
        content=content,
        body=body,
    )


def _project_attached_repo_paths(project_id: str) -> list[Path]:
    project_id = _validate_project_id(project_id)
    paths: list[Path] = []
    seen: set[str] = set()
    with _connect_ui_cache_db() as conn:
        rows = conn.execute(
            """
            SELECT kind, path, role, metadata_json
            FROM project_resources
            WHERE project_id = ?
              AND path IS NOT NULL
            ORDER BY created_at ASC
            """,
            (project_id,),
        ).fetchall()
    for kind, raw_path, role, metadata_json in rows:
        if str(role or "") in {"internal", "session_internal"}:
            continue
        metadata = _json_object(metadata_json)
        if metadata.get("lens_internal") is True:
            continue
        if str(kind or "") not in {"repo", "folder"}:
            continue
        path = Path(str(raw_path or "")).expanduser().resolve(strict=False)
        marker = str(path)
        if marker in seen:
            continue
        seen.add(marker)
        paths.append(path)
    return paths


def _impeccable_critique_slug(path: Path) -> str:
    base = _slugify_project_doc_slug(path.stem)
    max_base = 120 - len(_IMPECCABLE_CRITIQUE_SLUG_PREFIX)
    return f"{_IMPECCABLE_CRITIQUE_SLUG_PREFIX}{base[:max_base]}".rstrip("-")


def _impeccable_critique_paths(project_id: str) -> list[Path]:
    paths: list[Path] = []
    seen: set[str] = set()
    for repo_path in _project_attached_repo_paths(project_id):
        critique_dir = repo_path / ".impeccable" / "critique"
        if not critique_dir.is_dir():
            continue
        for path in sorted(critique_dir.glob("*.md")):
            marker = str(path.resolve(strict=False))
            if marker in seen:
                continue
            seen.add(marker)
            paths.append(path)
    return paths


def _metadata_int(metadata: dict[str, str], key: str) -> int:
    try:
        return int(str(metadata.get(key) or "0") or "0")
    except ValueError:
        return 0


def _impeccable_critique_summary(project_id: str, path: Path) -> ProjectDocSummary:
    content = path.read_text(encoding="utf-8")
    metadata = _frontmatter_values(content)
    _allowed_metadata, body = _split_frontmatter(content)
    stat = path.stat()
    p1_count = _metadata_int(metadata, "p1_count")
    return ProjectDocSummary(
        project_id=project_id,
        kind="reports",
        slug=_impeccable_critique_slug(path),
        title=_project_doc_title(body, path.stem),
        status="critique",
        importance="high" if p1_count > 0 else "normal",
        category="impeccable",
        repo=metadata.get("target") or None,
        owner="impeccable",
        updated_at=int(stat.st_mtime * 1000),
        path=str(path.resolve(strict=False)),
        wikilinks=_project_doc_wikilinks(content),
        metadata={
            "source": "impeccable",
            "target": metadata.get("target") or "",
            "timestamp": metadata.get("timestamp") or "",
            "total_score": metadata.get("total_score") or "",
            "p0_count": metadata.get("p0_count") or "",
            "p1_count": metadata.get("p1_count") or "",
            "original_slug": metadata.get("slug") or path.stem,
        },
    )


def _impeccable_critique_doc(project_id: str, path: Path) -> ProjectDoc:
    summary = _impeccable_critique_summary(project_id, path)
    content = path.read_text(encoding="utf-8")
    _metadata, body = _split_frontmatter(content)
    return ProjectDoc(
        **summary.model_dump(),
        content=content,
        body=body,
    )


def _impeccable_critique_path_for_slug(project_id: str, slug: str) -> Path | None:
    requested = _slugify_project_doc_slug(slug)
    if not requested.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX):
        return None
    for path in _impeccable_critique_paths(project_id):
        if _impeccable_critique_slug(path) == requested:
            return path
    return None


def is_project_doc_page(path: Path) -> bool:
    """The document view's own rule for what is a page in a kind folder: a
    Markdown file that is neither hidden nor the generated ``index.md``.
    (Shared with the workspace door's project-document admission.)"""
    return path.suffix == ".md" and not path.name.startswith(".") and path.name != "index.md"


# The kinds the document view lists and indexes as pages.
PROJECT_PAGE_KINDS = frozenset(_PROJECT_DOC_INDEX_KINDS)


def _project_doc_summaries(project_id: str, kind: str) -> list[ProjectDocSummary]:
    folder = _project_doc_dir(project_id, kind)
    docs: list[ProjectDocSummary] = []
    for path in sorted(folder.glob("*.md")):
        if not is_project_doc_page(path):
            continue
        try:
            docs.append(_project_doc_summary(project_id, kind, path))
        except Exception:
            logger.exception("[projects] failed to read project doc %s", path)
    if kind == "reports":
        for path in _impeccable_critique_paths(project_id):
            try:
                docs.append(_impeccable_critique_summary(project_id, path))
            except Exception:
                logger.exception("[projects] failed to read impeccable critique %s", path)
    docs.sort(key=lambda item: item.updated_at, reverse=True)
    return docs


def _importance_rank(value: str) -> int:
    order = {"critical": 0, "high": 1, "normal": 2, "low": 3}
    return order.get(str(value or "normal").lower(), 2)


def _render_plans_index_markdown(project_id: str, plans: list[ProjectDocSummary]) -> str:
    generated = datetime.now(timezone.utc).isoformat()
    lines = [
        "# Plans Index",
        "",
        f"Generated: {generated}",
        "",
        "## Recent",
        "",
    ]
    if not plans:
        lines.append("- No plans yet.")
    for plan in plans:
        lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title} ({plan.updated_at})")

    by_category: dict[str, list[ProjectDocSummary]] = {}
    by_repo: dict[str, list[ProjectDocSummary]] = {}
    for plan in plans:
        by_category.setdefault(plan.category or "uncategorized", []).append(plan)
        by_repo.setdefault(plan.repo or "unassigned", []).append(plan)

    lines.extend(["", "## By Category", ""])
    for category in sorted(by_category):
        lines.extend([f"### {category}", ""])
        for plan in by_category[category]:
            lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title}")
        lines.append("")

    lines.extend(["## By Repo", ""])
    for repo in sorted(by_repo):
        lines.extend([f"### {repo}", ""])
        for plan in by_repo[repo]:
            lines.append(f"- [{plan.status}] [[{plan.slug}]] {plan.title}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def _project_doc_index_payload(project_id: str) -> ProjectDocIndexResult:
    plans = _project_doc_summaries(project_id, "plans")
    plans.sort(key=lambda item: item.updated_at, reverse=True)
    by_category: dict[str, list[ProjectDocSummary]] = {}
    by_repo: dict[str, list[ProjectDocSummary]] = {}
    for plan in plans:
        by_category.setdefault(plan.category or "uncategorized", []).append(plan)
        by_repo.setdefault(plan.repo or "unassigned", []).append(plan)

    links: list[dict[str, str]] = []
    for kind in sorted(_PROJECT_DOC_INDEX_KINDS):
        for doc in _project_doc_summaries(project_id, kind):
            for target in doc.wikilinks:
                links.append({
                    "from_kind": kind,
                    "from_slug": doc.slug,
                    "to_slug": target,
                })

    return ProjectDocIndexResult(
        project_id=project_id,
        generated_at=int(time.time() * 1000),
        plans=plans,
        by_category=by_category,
        by_repo=by_repo,
        links=links,
    )


def _write_project_doc_indexes(project_id: str) -> ProjectDocIndexResult:
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    payload = _project_doc_index_payload(project.id)
    project_dir = _project_internal_workspace_dir(project.id)
    plans_dir = project_dir / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    plans_dir.joinpath("index.md").write_text(
        _render_plans_index_markdown(project.id, payload.plans),
        encoding="utf-8",
    )
    plans_dir.joinpath(".index.json").write_text(
        json.dumps(payload.model_dump(), indent=2, sort_keys=True),
        encoding="utf-8",
    )
    project_dir.joinpath(".links.json").write_text(
        json.dumps({
            "schema": "lens.project_doc_links.v1",
            "project_id": project.id,
            "generated_at": payload.generated_at,
            "links": payload.links,
        }, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    return payload


def _path_is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _resolve_project_doc_write_path(raw_path: str, cwd: str | None = None) -> Path:
    path = Path(str(raw_path or "")).expanduser()
    if not path.is_absolute():
        base = Path(str(cwd or os.getcwd())).expanduser()
        path = base / path
    return path.resolve(strict=False)


def _project_doc_write_kind_for_path(project_id: str, path: Path) -> tuple[str, str] | None:
    project_home = _project_internal_workspace_dir(project_id).resolve(strict=False)
    if not _path_is_relative_to(path, project_home):
        return None
    rel = path.relative_to(project_home)
    if len(rel.parts) < 2:
        return None
    kind = rel.parts[0]
    if kind not in _PROJECT_DOC_KINDS:
        return None
    if path.suffix.lower() != ".md":
        return None
    if kind == "plans" and path.name == "index.md":
        return None
    return kind, path.stem


def _emit_project_doc_bus_fact(
    *,
    kind: str,
    project_id: str,
    doc_kind: str,
    slug: str,
    author: str | None = None,
    session_id: str | None = None,
    profile_id: str | None = None,
    **metadata: Any,
) -> None:
    payload = {
        "project_id": project_id,
        "kind": doc_kind,
        "slug": slug,
        "author": author,
        "session_id": session_id,
        "profile_id": profile_id,
        "updated_at": int(time.time() * 1000),
    }
    payload.update(metadata)
    try:
        from egregore.core.bus import emit

        emit(
            "recorded",
            payload,
            kind=kind,
            source="lens.projects",
            session_id=session_id,
            meta={"project_id": project_id, "doc_kind": doc_kind, "slug": slug},
        )
    except Exception:
        logger.debug("[projects] project doc bus fact dropped: %s", kind, exc_info=True)


def _stamp_project_plan_comment_round(
    *,
    project_id: str,
    kind: str,
    slug: str,
    content: str,
    author: str | None = None,
    profile_id: str | None = None,
) -> Any:
    from lens.domains.projects.plan_comments import _stamp_project_plan_comment_round as _impl
    return _impl(
        project_id=project_id,
        kind=kind,
        slug=slug,
        content=content,
        author=author,
        profile_id=profile_id,
    )


def _reanchor_project_plan_comments(
    project_id: str,
    kind: str,
    slug: str,
    content: str,
) -> Any:
    from lens.domains.projects.plan_comments import _reanchor_project_plan_comments as _impl
    return _impl(project_id, kind, slug, content)


def _project_plan_draft_gate_reason(
    *,
    project_id: str,
    slug: str,
    next_content: str,
    previous_content: str | None = None,
    block_without_previous: bool = False,
) -> str | None:
    from lens.domains.projects.plan_comments import _project_plan_draft_gate_reason as _impl
    return _impl(
        project_id=project_id,
        slug=slug,
        next_content=next_content,
        previous_content=previous_content,
        block_without_previous=block_without_previous,
    )


def _project_plan_open_comment_count(project_id: str, slug: str) -> int:
    from lens.domains.projects.plan_comments import _project_plan_open_comment_count as _impl
    return _impl(project_id, slug)


# --- command implementations ---

async def project_docs_list_impl(
    body: ProjectDocsListArgs,
    app_handle: "AppHandle",
) -> ProjectDocsListResult:
    kind = _validate_project_doc_kind(body.kind)
    if kind == "plans":
        _write_project_doc_indexes(body.project_id)
    return ProjectDocsListResult(
        project_id=_validate_project_id(body.project_id),
        kind=kind,
        docs=_project_doc_summaries(body.project_id, kind),
    )


async def project_doc_read_impl(
    body: ProjectDocReadArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    kind = _validate_project_doc_kind(body.kind)
    if kind == "reports":
        critique_path = _impeccable_critique_path_for_slug(body.project_id, body.slug)
        if critique_path is not None:
            return _impeccable_critique_doc(_validate_project_id(body.project_id), critique_path)
    path = _project_doc_path(body.project_id, kind, body.slug)
    if not path.exists():
        raise RuntimeError(f"project document not found: {kind}/{_slugify_project_doc_slug(body.slug)}")
    return _project_doc_from_path(_validate_project_id(body.project_id), kind, path)


async def project_doc_write_impl(
    body: ProjectDocWriteArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    project_id = _validate_project_id(body.project_id)
    kind = _validate_project_doc_kind(body.kind)
    slug = _slugify_project_doc_slug(body.slug)
    path = _project_doc_path(project_id, kind, slug)
    next_content = str(body.content or "")
    previous_content = path.read_text(encoding="utf-8") if path.exists() else None
    if count_transport_truncation_markers(next_content) > count_transport_truncation_markers(previous_content or ""):
        # A text carrying the Electron bridge's truncation note is a shortened
        # copy coming back; writing it would cut the document's tail (T-517).
        raise RuntimeError(
            "This text is a shortened preview of the document, not the whole of it, so it was not saved."
        )
    if kind == "plans":
        block_reason = _project_plan_draft_gate_reason(
            project_id=project_id,
            slug=slug,
            next_content=next_content,
            previous_content=previous_content,
        )
        if block_reason:
            _emit_project_doc_bus_fact(
                kind="plan.promote_blocked",
                project_id=project_id,
                doc_kind=kind,
                slug=slug,
                author=body.author,
                session_id=body.session_id,
                profile_id=body.profile_id,
                reason=block_reason,
                open_count=_project_plan_open_comment_count(project_id, slug),
            )
            raise RuntimeError(block_reason)
    path.write_text(next_content, encoding="utf-8")
    _stamp_project_plan_comment_round(
        project_id=project_id,
        kind=kind,
        slug=slug,
        content=next_content,
        author=body.author,
        profile_id=body.profile_id,
    )
    _reanchor_project_plan_comments(project_id, kind, slug, next_content)
    if kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    event_kind = "artifact.created" if kind in {"inbox", "artifacts"} else (
        "plan.updated" if kind == "plans" else "doc.updated"
    )
    _emit_project_doc_bus_fact(
        kind=event_kind,
        project_id=project_id,
        doc_kind=kind,
        slug=slug,
        author=body.author,
        session_id=body.session_id,
        profile_id=body.profile_id,
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "doc_kind": kind,
        "slug": slug,
    })
    return _project_doc_from_path(project_id, kind, path)


async def project_doc_promote_impl(
    body: ProjectDocPromoteArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    project_id = _validate_project_id(body.project_id)
    target_kind = _validate_project_doc_kind(body.target_kind)
    if target_kind not in {"reports", "artifacts"}:
        raise RuntimeError(f"unsupported promotion target: {body.target_kind}")
    source_slug = _slugify_project_doc_slug(body.slug)
    source_path = _project_doc_path(project_id, "inbox", source_slug)
    if not source_path.exists():
        raise RuntimeError(f"project inbox document not found: {source_slug}")
    target_slug, target_path = _available_project_doc_path(project_id, target_kind, source_slug)
    source_path.replace(target_path)
    if target_kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    _emit_project_doc_bus_fact(
        kind="report.promoted" if target_kind == "reports" else "artifact.promoted",
        project_id=project_id,
        doc_kind=target_kind,
        slug=target_slug,
        source_kind="inbox",
        source_slug=source_slug,
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "doc_kind": target_kind,
        "slug": target_slug,
        "source_kind": "inbox",
        "source_slug": source_slug,
        "promoted": True,
    })
    return _project_doc_from_path(project_id, target_kind, target_path)


async def project_doc_index_impl(
    body: Any,
    app_handle: "AppHandle",
) -> ProjectDocIndexResult:
    return _write_project_doc_indexes(body.project_id)
