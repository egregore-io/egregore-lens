"""Project document helpers and command implementations."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.json_safety import count_transport_truncation_markers
from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import emit_change
from lens.project_document_rules import (
    _document_header,
    check_page,
    check_rename,
    slug_from_title,
    source_roots,
)
from lens.domains.projects.page_history import page_authors, add_page_credit
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _json_object,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.schemas import (
    Project,
    ProjectDecisionBacklink,
    ProjectDecisionBacklinksArgs,
    ProjectDecisionBacklinksResult,
    ProjectDoc,
    ProjectDocIndexResult,
    ProjectDocsSearchArgs,
    ProjectDocsSearchHit,
    ProjectDocsSearchResult,
    ProjectDocPromoteArgs,
    ProjectDocReadArgs,
    ProjectDocRenameArgs,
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
    # Iteration 6: a project's own page templates (C45 already tracks the folder).
    "templates",
}

_PROJECT_DOC_INDEX_KINDS = {"plans", "docs", "reports"}
_PROJECT_COMMENT_KINDS = {"plans", "code"}
_IMPECCABLE_CRITIQUE_SLUG_PREFIX = "impeccable-critique-"

# The section a page without a ``section:`` header belongs to, by folder.
_KIND_DEFAULT_SECTION = {"plans": "plans", "reports": "reports", "docs": "documents"}
_SECTION_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


class ProjectPageRefused(RuntimeError):
    """A typed refusal of a Nerve Center page operation.

    It crosses the bridge as ``[lens:<code>] <message>`` (the bridge prefixes the
    wire name); the TS runtime reads the code back into ``ProjectPageRefusedError``.
    ``detail`` is carried as ``key=value`` pairs inside the bracket.
    """

    def __init__(self, code: str, message: str, **detail: str) -> None:
        self.code = code
        self.detail = {key: str(value) for key, value in detail.items()}
        self.human_message = message
        extra = "".join(f" {key}={value}" for key, value in self.detail.items())
        super().__init__(f"[lens:{code}{extra}] {message}")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_sha256(path: Path) -> str | None:
    try:
        return _sha256_bytes(path.read_bytes())
    except FileNotFoundError:
        return None


# ``D-<n>`` as a whole token: not inside another word or alias (``TD-1``, ``D-1a``).
_DECISION_REF_RE = re.compile(r"(?<![A-Za-z0-9_-])D-([1-9][0-9]{0,15})(?![A-Za-z0-9_])")


def _decision_refs(body: str) -> list[str]:
    """Decision aliases a page cites, in first-seen order, outside fenced code."""
    refs: list[str] = []
    seen: set[str] = set()
    in_fence = False
    for line in str(body or "").splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for match in _DECISION_REF_RE.finditer(line):
            ref = f"D-{match.group(1)}"
            if ref not in seen:
                seen.add(ref)
                refs.append(ref)
    return refs


def _page_section(kind: str, header: dict[str, Any], slug: str = "") -> str | None:
    value = header.get("section")
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if _SECTION_ID_RE.match(cleaned):
            return cleaned
    if re.search(r"(?:^|-)(?:rca|root-cause|incident|postmortem)(?:-|$)", slug, re.I):
        return "rcas"
    return _KIND_DEFAULT_SECTION.get(kind)


def _normalize_existing_project_doc_slug(value: str) -> str:
    """Normalize an existing on-disk or redirect slug without truncating legacy long names."""
    raw = str(value or "").strip()
    if raw.endswith(".md"):
        raw = raw[:-3]
    slug = "".join(ch.lower() if ch.isalnum() else "-" for ch in raw)
    slug = "-".join(part for part in slug.split("-") if part)
    if not slug:
        raise RuntimeError("project document slug cannot be empty")
    if len(slug) > _PROJECT_DOC_LEGACY_SLUG_MAX:
        slug = slug[:_PROJECT_DOC_LEGACY_SLUG_MAX].rstrip("-")
    return slug


def _slugify_project_doc_slug(value: str) -> str:
    slug = _normalize_existing_project_doc_slug(value)
    if len(slug) > _PROJECT_DOC_SLUG_MAX:
        slug = slug[:_PROJECT_DOC_SLUG_MAX].rstrip("-")
    return slug


_PROJECT_DOC_SLUG_MAX = 60
_PROJECT_DOC_LEGACY_SLUG_MAX = 240


def _suffixed_project_doc_slug(base_slug: str, index: int) -> str:
    """``base_slug`` with ``-<index>`` (index 1 is the bare slug), trimmed so the
    whole slug fits the cap: a capped title plus a suffix must not normalize
    back onto the first page's slug and open its file."""
    if index <= 1:
        return base_slug
    suffix = f"-{index}"
    return f"{base_slug[: _PROJECT_DOC_SLUG_MAX - len(suffix)].rstrip('-')}{suffix}"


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
    home = _project_internal_workspace_dir(project.id)
    target = home / kind
    if home.is_symlink() or target.is_symlink():
        raise ProjectPageRefused("destination_refused", "Select a folder inside this project.")
    _ensure_project_internal_workspace(project.id, project.name)
    target.mkdir(parents=True, exist_ok=True)
    return target


def _project_doc_path(
    project_id: str,
    kind: str,
    slug: str,
    *,
    allow_legacy_slug: bool = False,
) -> Path:
    normalizer = _normalize_existing_project_doc_slug if allow_legacy_slug else _slugify_project_doc_slug
    page = _project_doc_dir(project_id, kind) / f"{normalizer(slug)}.md"
    if page.is_symlink() or (page.exists() and not page.is_file()):
        raise ProjectPageRefused("destination_refused", "Select a regular file inside this project.")
    return page


def _available_project_doc_path(project_id: str, kind: str, slug: str) -> tuple[str, Path]:
    base_slug = _slugify_project_doc_slug(slug)
    index = 1
    while True:
        candidate_slug = _suffixed_project_doc_slug(base_slug, index)
        path = _project_doc_path(project_id, kind, candidate_slug)
        if not path.exists():
            return candidate_slug, path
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


def _extract_page_title(content: str) -> str:
    """Return front matter title or first `# ` heading, or empty string if absent."""
    header = _document_header(content)
    raw_title = header.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        return raw_title.strip()
    _, body = _split_frontmatter(content)
    in_fence = False
    for line in str(body or "").splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        stripped = line.strip()
        if stripped.startswith("# "):
            title = stripped[2:].strip()
            if title:
                return title
    return ""


def _project_doc_title(body: str, slug: str, header: dict[str, Any] | None = None) -> str:
    """Parse displayed title from front matter (or leading `# ` heading), never from the file name."""
    if isinstance(header, dict):
        raw_title = header.get("title")
        if isinstance(raw_title, str) and raw_title.strip():
            return raw_title.strip()
    in_fence = False
    for line in str(body or "").splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        stripped = line.strip()
        if stripped.startswith("# "):
            title = stripped[2:].strip()
            if title:
                return title
    return "Untitled page"


def _allocate_unique_slug(project_id: str, kind: str, base_slug: str, *, allow_existing: str | None = None) -> str:
    """Pick ``base_slug`` or ``base_slug-2``, ``base_slug-3``, ... avoiding collisions and ``index.md``."""
    clean_base = _slugify_project_doc_slug(base_slug)
    for index in range(1, 1000):
        candidate = _suffixed_project_doc_slug(clean_base, index)
        if candidate == "index":
            continue
        if allow_existing is not None and candidate == allow_existing:
            return candidate
        if not _project_doc_path(project_id, kind, candidate).exists():
            return candidate
    raise ProjectPageRefused("destination_refused", "There is no free file name for this title; choose another title.")


_REDIRECTS_FILENAME = ".redirects.json"
_REDIRECTS_SCHEMA = "lens.project_doc_redirects.v1"
_MAX_REDIRECT_HOPS = 8


def _redirects_file(project_id: str) -> Path:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    home = _project_internal_workspace_dir(project.id)
    if home.is_symlink():
        raise ProjectPageRefused("destination_refused", "Select a folder inside this project.")
    path = home / _REDIRECTS_FILENAME
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ProjectPageRefused("destination_refused", "Keep redirect metadata within this project.")
    return path


def _load_project_doc_redirects(project_id: str) -> dict[str, dict[str, Any]]:
    path = _redirects_file(project_id)
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    entries = raw.get("redirects") if isinstance(raw, dict) else None
    if not isinstance(entries, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for key, value in entries.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            continue
        target_kind = value.get("kind")
        target_slug = value.get("slug")
        if isinstance(target_kind, str) and isinstance(target_slug, str) and target_kind in _PROJECT_DOC_KINDS:
            try:
                clean_slug = _normalize_existing_project_doc_slug(target_slug)
            except RuntimeError:
                continue
            out[key] = {"kind": target_kind, "slug": clean_slug, "updated_at": int(value.get("updated_at") or 0)}
    return out


def _save_project_doc_redirects(project_id: str, redirects: dict[str, dict[str, Any]]) -> None:
    path = _redirects_file(project_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema": _REDIRECTS_SCHEMA,
        "project_id": _validate_project_id(project_id),
        "redirects": redirects,
    }
    data = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    with tempfile.NamedTemporaryFile(mode="wb", dir=path.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            tmp.close()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def _record_project_doc_redirect(
    project_id: str,
    old_kind: str,
    old_slug: str,
    new_kind: str,
    new_slug: str,
) -> None:
    old_key = f"{old_kind}/{old_slug}"
    new_key = f"{new_kind}/{new_slug}"
    if old_key == new_key:
        return
    redirects = _load_project_doc_redirects(project_id)
    now_ms = int(time.time() * 1000)
    # Collapse chains so any prior redirect pointing at old_key now points straight to new_key.
    for src, target in list(redirects.items()):
        if f"{target['kind']}/{target['slug']}" == old_key:
            if src == new_key:
                redirects.pop(src, None)
            else:
                redirects[src] = {"kind": new_kind, "slug": new_slug, "updated_at": now_ms}
    redirects.pop(new_key, None)
    redirects[old_key] = {"kind": new_kind, "slug": new_slug, "updated_at": now_ms}
    _save_project_doc_redirects(project_id, redirects)


def _sync_frontmatter_redirects(
    project_id: str,
    kind: str,
    slug: str,
    header: dict[str, Any],
) -> None:
    redirects = _load_project_doc_redirects(project_id)
    current_key = f"{kind}/{slug}"
    dirty = False
    if current_key in redirects:
        redirects.pop(current_key, None)
        dirty = True
    declared = _header_list(header, "redirects")
    if declared:
        now_ms = int(time.time() * 1000)
        for item in declared:
            raw = str(item or "").strip()
            if not raw:
                continue
            if "/" in raw:
                src_kind, src_raw_slug = raw.split("/", 1)
                if src_kind not in _PROJECT_DOC_KINDS:
                    continue
            else:
                src_kind, src_raw_slug = kind, raw
            try:
                src_slug = _normalize_existing_project_doc_slug(src_raw_slug)
            except RuntimeError:
                continue
            src_key = f"{src_kind}/{src_slug}"
            if src_key == current_key:
                continue
            # Never shadow an active file on disk.
            if _project_doc_path(project_id, src_kind, src_slug, allow_legacy_slug=True).exists():
                continue
            existing = redirects.get(src_key)
            if not existing or existing.get("kind") != kind or existing.get("slug") != slug:
                redirects[src_key] = {"kind": kind, "slug": slug, "updated_at": now_ms}
                dirty = True
    if dirty:
        _save_project_doc_redirects(project_id, redirects)


def _resolve_project_doc_redirect(
    project_id: str,
    kind: str,
    slug: str,
) -> tuple[str, str] | None:
    redirects = _load_project_doc_redirects(project_id)
    if not redirects:
        return None
    cur_kind, cur_slug = kind, slug
    visited = {f"{cur_kind}/{cur_slug}"}
    for _ in range(_MAX_REDIRECT_HOPS):
        entry = redirects.get(f"{cur_kind}/{cur_slug}")
        if not entry:
            break
        next_kind = str(entry.get("kind") or "")
        next_slug = str(entry.get("slug") or "")
        key = f"{next_kind}/{next_slug}"
        if not next_kind or not next_slug or key in visited:
            return None
        visited.add(key)
        cur_kind, cur_slug = next_kind, next_slug
        if _project_doc_path(project_id, cur_kind, cur_slug, allow_legacy_slug=True).exists():
            return cur_kind, cur_slug
    return None


def _update_title_in_source(content: str, new_title: str) -> str:
    """Update front matter ``title:`` (adding front matter if needed) and keep any
    leading ``# `` heading in sync so one source of truth holds."""
    clean = " ".join(str(new_title or "").split()).strip()
    if not clean:
        raise ProjectPageRefused("bad_field", "Give the page a non-empty title.")
    escaped = clean.replace("\\", "\\\\").replace('"', '\\"')
    title_line = f'title: "{escaped}"'
    line_break = "\r\n" if "\r\n" in content else "\n"
    lines = content.splitlines()
    if lines and lines[0].strip() == "---":
        close = next((idx for idx in range(1, len(lines)) if lines[idx].strip() == "---"), -1)
    else:
        close = -1
    if close > 0:
        title_idx = next(
            (idx for idx in range(1, close) if re.match(r"^\s*title\s*:", lines[idx], re.I)),
            -1,
        )
        if title_idx >= 0:
            lines[title_idx] = title_line
        else:
            lines.insert(1, title_line)
            close += 1
        body_start = close + 1
    else:
        lines = ["---", title_line, "---", "", *lines]
        body_start = 4
    # Sync the leading `# ` heading if present so title: and `# ` never disagree.
    for idx in range(body_start, len(lines)):
        stripped = lines[idx].strip()
        if not stripped:
            continue
        if stripped.startswith("# "):
            lines[idx] = f"# {clean}"
        break
    return line_break.join(lines) + (line_break if content.endswith(("\n", "\r")) else "")


def _project_doc_wikilinks(content: str) -> list[str]:
    links: list[str] = []
    seen: set[str] = set()
    for match in re.finditer(r"\[\[([^\]\|#]+)(?:[|#][^\]]*)?\]\]", str(content or "")):
        slug = _slugify_project_doc_slug(match.group(1))
        if slug not in seen:
            seen.add(slug)
            links.append(slug)
    return links


_DOC_SUMMARY_CACHE_LOCK = threading.Lock()
_DOC_SUMMARY_CACHE: OrderedDict[tuple[Any, ...], ProjectDocSummary] = OrderedDict()
_DOC_SUMMARY_CACHE_MAX = 512


def _read_plan_open_comment_count_fast(comments_dir: Path, slug: str) -> tuple[int, int, int]:
    """Read open plan comment count directly from ``<plans>/.comments/<slug>.json``
    without reopening SQLite or running 11 ``mkdir`` calls per plan."""
    cpath = comments_dir / f"{_slugify_project_doc_slug(slug)}.json"
    try:
        st = cpath.stat()
    except OSError:
        return 0, 0, 0
    try:
        raw = json.loads(cpath.read_text(encoding="utf-8"))
    except Exception:
        return 0, int(st.st_mtime_ns), int(st.st_size)
    comments = raw.get("comments") if isinstance(raw, dict) else None
    if not isinstance(comments, list):
        return 0, int(st.st_mtime_ns), int(st.st_size)
    from lens.schemas import ProjectPlanComment

    open_count = 0
    for entry in comments:
        if not isinstance(entry, dict):
            continue
        try:
            validated = ProjectPlanComment.model_validate(entry)
        except Exception:
            continue
        if not validated.resolved:
            open_count += 1
    return open_count, int(st.st_mtime_ns), int(st.st_size)


_BOTTOM_LINE_RE = re.compile(r"<BottomLine\b[^>]*>([\s\S]*?)</BottomLine>", re.IGNORECASE)
_CODE_FENCE_RE = re.compile(r"```[\s\S]*?```", re.MULTILINE)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_TAG_RE = re.compile(r"<[^>]+>")


def _plain_snippet(text: str, limit: int = 240) -> str | None:
    cleaned = _MD_LINK_RE.sub(r"\1", text)
    cleaned = _TAG_RE.sub(" ", cleaned)
    cleaned = re.sub(r"[`*_~]+", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return None
    if len(cleaned) <= limit:
        return cleaned
    cut = cleaned[:limit].rsplit(" ", 1)[0].rstrip(" ,;:")
    return (cut or cleaned[:limit]) + "…"


def _doc_lead(body: str) -> str | None:
    match = _BOTTOM_LINE_RE.search(body)
    if match:
        snippet = _plain_snippet(match.group(1))
        if snippet:
            return snippet
    stripped = _CODE_FENCE_RE.sub("", body)
    paragraph: list[str] = []
    for raw_line in stripped.splitlines():
        line = raw_line.strip()
        if not line:
            if paragraph:
                break
            continue
        if line.startswith(("#", "---", "```", "|", ">", "-", "*", "<")) and not paragraph:
            continue
        if re.match(r"^\d+\.\s", line) and not paragraph:
            continue
        paragraph.append(line)
    return _plain_snippet(" ".join(paragraph)) if paragraph else None


def _doc_word_count(body: str) -> int:
    cleaned = _TAG_RE.sub(" ", _MD_LINK_RE.sub(r"\1", body))
    return len(re.findall(r"\S+", cleaned))


def _project_doc_summary(
    project_id: str,
    kind: str,
    path: Path,
    raw: bytes | None = None,
    *,
    comments_dir: Path | None = None,
) -> ProjectDocSummary:
    abs_path = str(path.resolve(strict=False))
    stat = path.stat()
    can_cache = raw is None
    comment_mtime_ns = 0
    comment_size = 0
    cdir = (comments_dir if comments_dir is not None else (path.parent / ".comments")) if kind == "plans" else None
    cpath = (cdir / f"{_slugify_project_doc_slug(path.stem)}.json") if cdir is not None else None
    if can_cache and cpath is not None:
        try:
            cst = cpath.stat()
            comment_mtime_ns = int(cst.st_mtime_ns)
            comment_size = int(cst.st_size)
        except OSError:
            comment_mtime_ns = 0
            comment_size = 0
    if can_cache:
        lookup_key = (
            abs_path,
            project_id,
            kind,
            int(stat.st_mtime_ns),
            int(stat.st_size),
            comment_mtime_ns,
            comment_size,
        )
        with _DOC_SUMMARY_CACHE_LOCK:
            cached = _DOC_SUMMARY_CACHE.get(lookup_key)
            if cached is not None:
                _DOC_SUMMARY_CACHE.move_to_end(lookup_key)
                return cached.model_copy(deep=True)
    if raw is None:
        raw = path.read_bytes()
    content = raw.decode("utf-8")
    metadata, body = _split_frontmatter(content)
    slug = path.stem
    if kind == "plans":
        metadata = dict(metadata)
        if comments_dir is not None:
            open_comments, comment_mtime_ns, comment_size = _read_plan_open_comment_count_fast(comments_dir, slug)
            metadata["open_comments"] = open_comments
        else:
            from lens.domains.projects.plan_comments import _project_plan_open_comment_count
            metadata["open_comments"] = _project_plan_open_comment_count(project_id, slug)
            if can_cache and cpath is not None:
                try:
                    cst = cpath.stat()
                    comment_mtime_ns = int(cst.st_mtime_ns)
                    comment_size = int(cst.st_size)
                except OSError:
                    comment_mtime_ns = 0
                    comment_size = 0
    header = _document_header(content)
    date = header.get("date")
    done, total = _checklist_counts(body)
    summary = ProjectDocSummary(
        project_id=project_id,
        kind=kind,
        slug=slug,
        title=_project_doc_title(body, slug, header),
        status=metadata.get("status") or "active",
        importance=metadata.get("importance") or "normal",
        category=metadata.get("category") or None,
        repo=metadata.get("repo") or None,
        owner=metadata.get("owner") or None,
        updated_at=int(stat.st_mtime * 1000),
        path=abs_path,
        wikilinks=_project_doc_wikilinks(content),
        metadata=metadata,
        date=date if isinstance(date, str) and date else None,
        depends_on=_header_list(header, "depends_on"),
        related=_header_list(header, "related"),
        header=header,
        contributors=page_authors(header, body),
        checklist_done=done,
        checklist_total=total,
        lead=_doc_lead(body),
        word_count=_doc_word_count(body),
        section=_page_section(kind, header, slug),
        sha256=_sha256_bytes(raw),
        decision_refs=_decision_refs(body),
    )
    if can_cache:
        store_key = (
            abs_path,
            project_id,
            kind,
            int(stat.st_mtime_ns),
            int(stat.st_size),
            comment_mtime_ns,
            comment_size,
        )
        with _DOC_SUMMARY_CACHE_LOCK:
            _DOC_SUMMARY_CACHE[store_key] = summary
            _DOC_SUMMARY_CACHE.move_to_end(store_key)
            while len(_DOC_SUMMARY_CACHE) > _DOC_SUMMARY_CACHE_MAX:
                _DOC_SUMMARY_CACHE.popitem(last=False)
    return summary.model_copy(deep=True)


def _with_page_owners(docs: list[ProjectDocSummary]) -> list[ProjectDocSummary]:
    """Each page with its owner: the file owner when one is set, else its
    header author (Visitor, iteration 6). One store read for the whole list."""
    from lens.domains.comments.file_ownership import page_owners

    def author_of(doc: ProjectDocSummary) -> str | None:
        value = doc.header.get("author")
        return value if isinstance(value, str) and value else None

    cleared: set[str] = set()
    owners = page_owners([(doc.path, author_of(doc)) for doc in docs], cleared=cleared)
    out: list[ProjectDocSummary] = []
    for doc in docs:
        owner, source = owners.get(doc.path, (None, "none"))
        page = doc.model_copy(update={"page_owner": owner, "page_owner_source": source,
                                      "contributors": list(doc.contributors)})
        # Legacy plan ownership is display evidence only. Never resurrect an
        # owner after a clear or replace the file's actual comment recipient.
        if source == "record":
            add_page_credit(page, owner)
        elif doc.kind == "plans" and doc.path not in cleared:
            add_page_credit(page, doc.owner)
        out.append(page)
    return out


def _project_doc_from_path(project_id: str, kind: str, path: Path) -> ProjectDoc:
    # One raw snapshot: the summary's sha256 hashes these exact bytes, which is
    # what a guarded write compares against (C-048), so an unchanged CRLF page
    # saves. The text handed to the editor has universal newlines, as before.
    raw = path.read_bytes()
    summary = _with_page_owners([_project_doc_summary(project_id, kind, path, raw)])[0]
    content = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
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
    # Equal names in linked repositories must never resolve to the first
    # linked folder. Keep the identity stable across reordering and unlink.
    locator = hashlib.sha256(os.fsencode(path)).hexdigest()[:20]
    prefix = f"{_IMPECCABLE_CRITIQUE_SLUG_PREFIX}{locator}-"
    return (prefix + base)[:_PROJECT_DOC_SLUG_MAX].rstrip("-")


def _impeccable_critique_paths(project_id: str) -> list[Path]:
    paths: list[Path] = []
    seen: set[str] = set()
    for repo_path in _project_attached_repo_paths(project_id):
        critique_dir = repo_path / ".impeccable" / "critique"
        if not critique_dir.is_dir() or critique_dir.resolve() != critique_dir:
            continue
        for path in sorted(critique_dir.glob("*.md")):
            if path.is_symlink() or not path.is_file() or not is_project_doc_page(path):
                continue
            marker = str(path)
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


def _impeccable_critique_summary(project_id: str, path: Path, raw: bytes | None = None) -> ProjectDocSummary:
    if raw is None:
        raw = path.read_bytes()
    content = raw.decode("utf-8")
    metadata = _frontmatter_values(content)
    _allowed_metadata, body = _split_frontmatter(content)
    stat = path.stat()
    header = _document_header(content)
    p1_count = _metadata_int(metadata, "p1_count")
    return ProjectDocSummary(
        project_id=project_id,
        kind="reports",
        slug=_impeccable_critique_slug(path),
        title=_project_doc_title(body, path.stem, header),
        status="critique",
        importance="high" if p1_count > 0 else "normal",
        category="impeccable",
        repo=metadata.get("target") or None,
        header=header,
        contributors=page_authors(header, body),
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
        section="reports",
        sha256=_sha256_bytes(raw),
        decision_refs=_decision_refs(body),
    )


def _impeccable_critique_doc(project_id: str, path: Path) -> ProjectDoc:
    raw = path.read_bytes()
    summary = _impeccable_critique_summary(project_id, path, raw)
    content = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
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
    comments_dir = (folder / ".comments") if kind == "plans" else None
    docs: list[ProjectDocSummary] = []
    for path in sorted(folder.glob("*.md")):
        if not is_project_doc_page(path) or path.is_symlink() or not path.is_file():
            continue
        try:
            docs.append(_project_doc_summary(project_id, kind, path, comments_dir=comments_dir))
        except Exception:
            logger.exception("[projects] failed to read project doc %s", path)
    if kind == "reports":
        for path in _impeccable_critique_paths(project_id):
            try:
                docs.append(_impeccable_critique_summary(project_id, path))
            except Exception:
                logger.exception("[projects] failed to read impeccable critique %s", path)
    docs.sort(key=lambda item: item.updated_at, reverse=True)
    return _with_page_owners(docs)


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
    pages: list[ProjectDocSummary] = []
    for kind in sorted(_PROJECT_DOC_INDEX_KINDS):
        documents = plans if kind == "plans" else _project_doc_summaries(project_id, kind)
        for doc in documents:
            pages.append(doc)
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
        decision_backlinks=_decision_backlinks(pages),
    )


def _decision_backlinks(pages: list[ProjectDocSummary]) -> dict[str, list[ProjectDecisionBacklink]]:
    """C-075: each cited decision alias -> the pages citing it, newest page first."""
    backlinks: dict[str, list[ProjectDecisionBacklink]] = {}
    for page in sorted(pages, key=lambda item: item.updated_at, reverse=True):
        for ref in page.decision_refs:
            backlinks.setdefault(ref, []).append(ProjectDecisionBacklink(
                kind=page.kind,
                slug=page.slug,
                title=page.title,
                path=page.path,
                section=page.section,
            ))
    return backlinks


def _project_pages(project_id: str) -> list[ProjectDocSummary]:
    """Every indexed page of the project: its home's plans, docs and reports,
    and the attached repos' critique reports."""
    pages: list[ProjectDocSummary] = []
    for kind in sorted(_PROJECT_DOC_INDEX_KINDS):
        pages.extend(_project_doc_summaries(project_id, kind))
    return pages


def _write_project_doc_indexes(project_id: str) -> ProjectDocIndexResult:
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    plans_dir = _project_doc_dir(project.id, "plans")
    project_dir = plans_dir.parent
    payload = _project_doc_index_payload(project.id)
    for output in (plans_dir / "index.md", plans_dir / ".index.json", project_dir / ".links.json"):
        if output.is_symlink() or (output.exists() and not output.is_file()):
            raise ProjectPageRefused("destination_refused", "Keep generated indexes within this project.")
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
    project_id = _validate_project_id(body.project_id)
    # Index publication belongs to save, promotion and explicit reindex. A rail
    # count must neither rewrite generated files nor rescan the other folders.
    from lens.domains.projects.page_history import add_contributors

    def read_kind() -> list[ProjectDocSummary]:
        pages = _project_doc_summaries(project_id, kind)
        add_contributors(project_id, pages)
        return pages

    return ProjectDocsListResult(
        project_id=project_id,
        kind=kind,
        docs=await asyncio.to_thread(read_kind),
    )


async def project_doc_read_impl(
    body: ProjectDocReadArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    kind = _validate_project_doc_kind(body.kind)
    project_id = _validate_project_id(body.project_id)
    if kind == "reports":
        critique_path = _impeccable_critique_path_for_slug(project_id, body.slug)
        if critique_path is not None:
            return _impeccable_critique_doc(project_id, critique_path)
    requested_slug = _normalize_existing_project_doc_slug(body.slug)
    candidates = [requested_slug]
    if len(requested_slug) > _PROJECT_DOC_SLUG_MAX:
        short_slug = _slugify_project_doc_slug(requested_slug)
        if short_slug != requested_slug:
            candidates.append(short_slug)
    for candidate in candidates:
        path = _project_doc_path(project_id, kind, candidate, allow_legacy_slug=True)
        if path.exists():
            return _project_doc_from_path(project_id, kind, path)
        redirected = _resolve_project_doc_redirect(project_id, kind, candidate)
        if redirected is not None:
            target_kind, target_slug = redirected
            target_path = _project_doc_path(project_id, target_kind, target_slug, allow_legacy_slug=True)
            if target_path.exists():
                doc = _project_doc_from_path(project_id, target_kind, target_path)
                return doc.model_copy(update={"redirected_from": candidate})
    raise RuntimeError(f"project document not found: {kind}/{requested_slug}")


def _page_or_redirect_exists(project_id: str, kind: str, slug: str) -> bool:
    try:
        clean_pid = _validate_project_id(project_id)
        clean_kind = _validate_project_doc_kind(kind)
        clean_slug = _normalize_existing_project_doc_slug(slug)
    except (RuntimeError, ValueError):
        return False
    if _read_project(clean_pid) is None:
        return False
    candidates = [clean_slug]
    if len(clean_slug) > _PROJECT_DOC_SLUG_MAX:
        short_slug = _slugify_project_doc_slug(clean_slug)
        if short_slug != clean_slug:
            candidates.append(short_slug)
    for candidate in candidates:
        if _project_doc_path(clean_pid, clean_kind, candidate, allow_legacy_slug=True).exists():
            return True
        if _resolve_project_doc_redirect(clean_pid, clean_kind, candidate) is not None:
            return True
    return False


def _validate_page_text(
    project_id: str,
    content: str,
    *,
    starter_id: str | None = None,
    kind: str | None = None,
    slug: str | None = None,
    enforce_slug: bool = False,
) -> None:
    # Load project context only for documents that cite real resources.
    from lens.domains.projects.action_items import _read_connection

    needs_sources = "<CodeTrace" in content or "](" in content
    sources = source_roots(_project_attached_repo_paths(project_id)) if needs_sources else {}
    refs = set(re.findall(r"\b[DT]-[1-9][0-9]{0,15}\b", content))
    found = set()
    if refs and ("<Ticket" in content or "<Decision" in content):
        with _read_connection() as conn:
            for prefix, table in (("T", "action_items"), ("D", "action_decisions")):
                numbers = [int(ref[2:]) for ref in refs if ref.startswith(prefix)]
                for i in range(0, len(numbers), 500):
                    part = numbers[i:i + 500]
                    placeholders = ",".join("?" for _ in part)
                    found.update(f"{prefix}-{row[0]}" for row in conn.execute(
                        f"SELECT ref_number FROM {table} WHERE project_id = ? AND ref_number IN ({placeholders})",
                        (project_id, *part),
                    ))
    resolve_page = _page_or_redirect_exists if "lens://project/" in content else None
    commit_cache: dict[tuple[str, str, str | None], bool] = {}

    def _resolve_commit(target_project_id: str | None, sha: str, repo: str | None) -> bool:
        pid = target_project_id or project_id
        key = (pid, sha.lower(), repo.lower() if repo else None)
        if key not in commit_cache:
            from lens.domains.projects.repo_commits import resolve_commit_exists

            commit_cache[key] = resolve_commit_exists(pid, sha, repo)
        return commit_cache[key]

    symbol_cache: dict[tuple[str, str, str | None, str | None], bool] = {}

    def _resolve_symbol(
        target_project_id: str | None,
        name: str,
        repo: str | None,
        rel_path: str | None,
    ) -> bool:
        pid = target_project_id or project_id
        key = (pid, name, repo.lower() if repo else None, rel_path.lower() if rel_path else None)
        if key not in symbol_cache:
            from lens.domains.projects.repo_symbols import resolve_symbol_exists

            symbol_cache[key] = resolve_symbol_exists(pid, name, repo=repo, path=rel_path)
        return symbol_cache[key]
    problems = check_page(
        content,
        sources=sources,
        resolve_ref=found.__contains__,
        resolve_page=resolve_page,
        resolve_commit=_resolve_commit,
        resolve_symbol=_resolve_symbol,
        starter_id=starter_id,
        slug=slug if (enforce_slug and starter_id is None and kind in _PROJECT_DOC_INDEX_KINDS) else None,
        page_kind=kind if kind in _PROJECT_DOC_INDEX_KINDS else None,
    )
    errors = [issue for issue in problems if issue.level == "error"]
    if errors:
        raise ProjectPageRefused("bad_field", "\n".join(str(issue) for issue in errors[:10]))


def _validate_rename_text(
    content: str,
    *,
    starter_id: str | None = None,
    kind: str | None = None,
    slug: str | None = None,
    enforce_slug: bool = False,
) -> None:
    problems = check_rename(
        content,
        starter_id=starter_id,
        slug=slug if (enforce_slug and starter_id is None and kind in _PROJECT_DOC_INDEX_KINDS) else None,
    )
    errors = [issue for issue in problems if issue.level == "error"]
    if errors:
        raise ProjectPageRefused("bad_field", "\n".join(str(issue) for issue in errors[:10]))


async def _notify_agent_auto_rename(
    app_handle: "AppHandle",
    *,
    project_id: str,
    author: str,
    kind: str,
    old_slug: str,
    new_slug: str,
    title: str,
    sha256: str,
) -> None:
    """D-92: notify the agent via Nexus when Lens had to auto-rename a mismatched slug on save."""
    recipient = str(author or "").strip()
    if not recipient or recipient.lower() in {"user", "local", "human", "you"}:
        return
    try:
        from lens.domains.board import delivery as board_delivery

        key = hashlib.sha256(
            f"t1419-autorename|{project_id}|{kind}|{old_slug}|{new_slug}|{sha256}".encode("utf-8")
        ).hexdigest()[:32]
        message = (
            f'Nerve Center auto-renamed "{kind}/{old_slug}" to "{kind}/{new_slug}" to match title "{title}" '
            f"(redirect kept from {kind}/{old_slug}). Stop drifting page file names: use projects page rename "
            f"or let Lens generate the file name from the title."
        )
        await board_delivery.deliver_via_lens_nexus_async(
            app_handle,
            recipient,
            message,
            priority="normal",
            idempotency_key=key,
        )
    except Exception as exc:  # noqa: BLE001 - best-effort notice, never fails the saved page
        logger.debug("auto-rename Nexus notice skipped for %s: %s", recipient, exc)


async def _resolve_doc_author(
    author: str | None,
    project_id: str,
    app_handle: "AppHandle",
) -> str | None:
    if not author:
        return author
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
        resolve_agent_display_name,
    )

    if not is_durable_agent_id(author):
        return author
    live_snapshot = await fetch_live_nexus_agents(app_handle)
    conn = None
    try:
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        conn = _connect_ui_cache_db()
    except Exception:  # noqa: BLE001
        conn = None
    try:
        return resolve_agent_display_name(
            conn,
            author,
            project_id=project_id or None,
            snapshot=live_snapshot,
        )
    finally:
        if conn is not None:
            conn.close()


async def project_doc_write_impl(
    body: ProjectDocWriteArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    resolved_author = await _resolve_doc_author(body.author, body.project_id, app_handle)
    if resolved_author != body.author:
        body = body.model_copy(update={"author": resolved_author})
    saved = await asyncio.to_thread(_write_document, body, app_handle)
    if saved.redirected_from and body.author:
        await _notify_agent_auto_rename(
            app_handle,
            project_id=saved.project_id,
            author=body.author,
            kind=saved.kind,
            old_slug=saved.redirected_from,
            new_slug=saved.slug,
            title=saved.title,
            sha256=saved.sha256,
        )
    return saved


def _write_document(body: ProjectDocWriteArgs, app_handle: "AppHandle") -> ProjectDoc:
    project_id = _validate_project_id(body.project_id)
    kind = _validate_project_doc_kind(body.kind)
    next_content = str(body.content or "")
    raw_slug = str(body.slug or "").strip()
    with _PAGE_WRITE_LOCK:
        if not raw_slug:
            if kind not in _PROJECT_DOC_INDEX_KINDS:
                raise RuntimeError("project document slug cannot be empty")
            title = _extract_page_title(next_content)
            generated = slug_from_title(title)
            if not generated:
                raise ProjectPageRefused("bad_field", "Give the page a title so Lens can generate its file name.")
            slug = _allocate_unique_slug(project_id, kind, generated)
        else:
            if kind == "templates" and len(raw_slug) > 64:
                raise ProjectPageRefused("bad_field", "Template identifier must be 64 characters or fewer.")
            slug = _slugify_project_doc_slug(raw_slug)
        if kind == "reports" and slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX):
            raise ProjectPageRefused("destination_refused", "Linked reports are read-only. Open their source to edit.")
        path = _project_doc_path(project_id, kind, slug)
        _check_expected_sha256(path, body.expected_sha256)
        return _project_doc_write_locked(body, app_handle, project_id, kind, slug, path, next_content)


# One writer at a time, so a guarded write's check and its write see the same file.
_PAGE_WRITE_LOCK = threading.RLock()


def _check_expected_sha256(path: Path, expected: str | None) -> None:
    """C-048: refuse a write whose base is not the file on disk now."""
    if expected is None:
        return
    wanted = str(expected).strip().lower()
    current = _file_sha256(path)
    if current is None:
        raise ProjectPageRefused(
            "page_missing",
            "This page was moved or deleted since you opened it, so your changes were not saved.",
        )
    if current != wanted:
        raise ProjectPageRefused(
            "page_changed",
            "This page changed since you opened it, so your changes were not saved. "
            "Reload it to see the new version, then make your change again.",
            current=current,
        )


def _project_doc_write_locked(
    body: ProjectDocWriteArgs,
    app_handle: "AppHandle",
    project_id: str,
    kind: str,
    slug: str,
    path: Path,
    next_content: str,
) -> ProjectDoc:
    previous_content = path.read_text(encoding="utf-8") if path.exists() else None
    if count_transport_truncation_markers(next_content) > count_transport_truncation_markers(previous_content or ""):
        # A text carrying the Electron bridge's truncation note is a shortened
        # copy coming back; writing it would cut the document's tail.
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
    next_header = _document_header(next_content)
    is_managed_guide = (
        kind == "docs"
        and isinstance(next_header.get("guide"), str)
        and next_header.get("guide") == slug
        and next_header.get("ownership") in ("generated", "collaborative")
    )
    # D-92: when an existing managed page's title changes on save and its file slug
    # no longer matches the new title, auto-rename the slug and keep a redirect.
    auto_rename_from: str | None = None
    target_slug = slug
    target_path = path
    if (
        previous_content is not None
        and not body.create_only
        and not is_managed_guide
        and kind in _PROJECT_DOC_INDEX_KINDS
    ):
        prev_title = _extract_page_title(previous_content)
        next_title = _extract_page_title(next_content)
        if next_title and next_title != prev_title:
            expected_slug = slug_from_title(next_title)
            if expected_slug and expected_slug != slug:
                from lens.project_document_rules import check_slug

                if check_slug(slug, next_title):
                    target_slug = _allocate_unique_slug(project_id, kind, expected_slug, allow_existing=slug)
                    if target_slug != slug:
                        auto_rename_from = slug
                        target_path = _project_doc_path(project_id, kind, target_slug)
    if kind in PROJECT_PAGE_KINDS or kind == "templates":
        _validate_page_text(
            project_id,
            next_content,
            starter_id=target_slug if kind == "templates" else None,
            kind=kind,
            slug=target_slug,
            enforce_slug=bool(
                (body.create_only or auto_rename_from is not None)
                and not is_managed_guide
                and kind in _PROJECT_DOC_INDEX_KINDS
            ),
        )
    from lens.domains.projects.page_history import saving
    from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

    home_dir = _project_internal_workspace_dir(project_id)
    data = next_content.encode("utf-8")
    git_changes: dict[str, bytes | None] = {f"{kind}/{target_slug}.md": data}
    if auto_rename_from is not None:
        git_changes[f"{kind}/{auto_rename_from}.md"] = None
        git_summary = f"Rename {kind}/{auto_rename_from}.md to {kind}/{target_slug}.md"
    else:
        git_summary = f"Save {kind}/{target_slug}.md"
    with reserve_project_git_paths(home_dir, git_changes.keys()):
        with saving(target_path, data, body.author):
            with tempfile.NamedTemporaryFile(mode="wb", dir=target_path.parent, delete=False) as tmp:
                temporary = Path(tmp.name)
                try:
                    tmp.write(data)
                    tmp.flush()
                    if path.exists():
                        temporary.chmod(path.stat().st_mode & 0o777)
                    _check_expected_sha256(path, body.expected_sha256)
                    tmp.close()
                    if auto_rename_from is not None:
                        try:
                            os.link(temporary, target_path)
                        except FileExistsError:
                            raise ProjectPageRefused("page_changed", "A file with this name already exists.") from None
                        path.unlink()
                    elif body.create_only:
                        try:
                            os.link(temporary, target_path)
                        except FileExistsError:
                            raise ProjectPageRefused("page_changed", "A file with this name already exists.") from None
                    else:
                        os.replace(temporary, target_path)
                finally:
                    temporary.unlink(missing_ok=True)
        try:
            schedule_project_git_commit(
                home_dir,
                git_changes,
                author=body.author,
                summary=git_summary,
            )
        except Exception:  # noqa: BLE001 - git commit failure must never block saving
            pass
    if auto_rename_from is not None:
        _record_project_doc_redirect(project_id, kind, auto_rename_from, kind, target_slug)
        _move_project_plan_comments_file(project_id, kind, auto_rename_from, target_slug)
    if kind in _PROJECT_COMMENT_KINDS:
        # Quote comments exist only on plans; for any other kind the comment
        # store refuses the kind, which used to fail a write already on disk.
        _stamp_project_plan_comment_round(
            project_id=project_id,
            kind=kind,
            slug=target_slug,
            content=next_content,
            author=body.author,
            profile_id=body.profile_id,
        )
        _reanchor_project_plan_comments(project_id, kind, target_slug, next_content)
    if kind in _PROJECT_DOC_INDEX_KINDS:
        _write_project_doc_indexes(project_id)
    event_kind = "doc.renamed" if auto_rename_from is not None else (
        "artifact.created" if kind in {"inbox", "artifacts"} else (
            "plan.updated" if kind == "plans" else "doc.updated"
        )
    )
    _emit_project_doc_bus_fact(
        kind=event_kind,
        project_id=project_id,
        doc_kind=kind,
        slug=target_slug,
        author=body.author,
        session_id=body.session_id,
        profile_id=body.profile_id,
        **({"renamed_from": auto_rename_from} if auto_rename_from is not None else {}),
    )
    saved = _project_doc_from_path(project_id, kind, target_path)
    _sync_frontmatter_redirects(project_id, kind, target_slug, saved.header)
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "doc_kind": kind,
        "slug": target_slug,
        **({"renamed_from": auto_rename_from} if auto_rename_from is not None else {}),
        "sha256": saved.sha256,
        "section": saved.section,
        "page_saved": True,
        **({"author": body.author} if body.author else {}),
    })
    return (
        saved.model_copy(
            update={
                "redirected_from": auto_rename_from,
                "renamed_from_path": str(path),
            }
        )
        if auto_rename_from is not None
        else saved
    )


def _move_project_plan_comments_file(
    project_id: str,
    kind: str,
    old_slug: str,
    new_slug: str,
) -> None:
    """Move legacy plan comments JSON alongside a renamed plan file."""
    if kind != "plans" or not old_slug or not new_slug or old_slug == new_slug:
        return
    from lens.domains.projects.plan_comments import _project_plan_comments_path

    old_comments = _project_plan_comments_path(project_id, kind, old_slug)
    if not old_comments.exists():
        return
    new_comments = _project_plan_comments_path(project_id, kind, new_slug)
    if new_comments.exists():
        return
    os.replace(old_comments, new_comments)


async def project_doc_rename_impl(
    body: ProjectDocRenameArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    resolved_author = await _resolve_doc_author(body.author, body.project_id, app_handle)
    if resolved_author != body.author:
        body = body.model_copy(update={"author": resolved_author})
    return await asyncio.to_thread(_rename_document, body, app_handle)


def _rename_document(body: ProjectDocRenameArgs, app_handle: "AppHandle") -> ProjectDoc:
    project_id = _validate_project_id(body.project_id)
    kind = _validate_project_doc_kind(body.kind)
    old_slug = _normalize_existing_project_doc_slug(body.slug)
    raw_new_slug = str(body.new_slug or "").strip()
    if kind == "reports" and (
        old_slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX)
        or raw_new_slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX)
    ):
        raise ProjectPageRefused("destination_refused", "Linked reports are read-only and cannot be renamed.")
    with _PAGE_WRITE_LOCK:
        old_path = _project_doc_path(project_id, kind, old_slug, allow_legacy_slug=True)
        if not old_path.exists() and len(old_slug) > _PROJECT_DOC_SLUG_MAX:
            short_old = _slugify_project_doc_slug(old_slug)
            short_path = _project_doc_path(project_id, kind, short_old)
            if short_path.exists():
                old_slug = short_old
                old_path = short_path
        if not old_path.exists():
            raise ProjectPageRefused(
                "page_missing",
                "This page was moved or deleted since you opened it, so it could not be renamed.",
            )
        _check_expected_sha256(old_path, body.expected_sha256)
        content = old_path.read_text(encoding="utf-8")
        next_content = _update_title_in_source(content, body.new_title) if body.new_title is not None else content
        if not raw_new_slug:
            target_title = body.new_title or _extract_page_title(next_content)
            generated = slug_from_title(target_title)
            if not generated:
                raise ProjectPageRefused("bad_field", "Provide a new title so Lens can generate the new file name.")
            new_slug = _allocate_unique_slug(project_id, kind, generated, allow_existing=old_slug)
        else:
            if kind == "templates" and len(raw_new_slug) > 64:
                raise ProjectPageRefused("bad_field", "Template identifier must be 64 characters or fewer.")
            new_slug = _slugify_project_doc_slug(raw_new_slug)
        if kind == "reports" and new_slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX):
            raise ProjectPageRefused("destination_refused", "Linked reports are read-only and cannot be renamed.")
        new_path = _project_doc_path(project_id, kind, new_slug)
        if new_slug != old_slug and new_path.exists():
            raise ProjectPageRefused("page_changed", "A page with this name already exists.")
        if kind in PROJECT_PAGE_KINDS or kind == "templates":
            _validate_rename_text(
                next_content,
                starter_id=new_slug if kind == "templates" else None,
                kind=kind,
                slug=new_slug,
                enforce_slug=bool(body.new_title is not None and kind in _PROJECT_DOC_INDEX_KINDS),
            )
        from lens.domains.projects.page_history import saving
        from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

        home_dir = _project_internal_workspace_dir(project_id)
        data = next_content.encode("utf-8")
        git_changes: dict[str, bytes | None] = {f"{kind}/{new_slug}.md": data}
        if new_slug != old_slug:
            git_changes[f"{kind}/{old_slug}.md"] = None
            git_summary = f"Rename {kind}/{old_slug}.md to {kind}/{new_slug}.md"
        else:
            git_summary = f"Save {kind}/{new_slug}.md"
        with reserve_project_git_paths(home_dir, git_changes.keys()):
            with saving(new_path, data, body.author):
                with tempfile.NamedTemporaryFile(mode="wb", dir=new_path.parent, delete=False) as tmp:
                    temporary = Path(tmp.name)
                    try:
                        tmp.write(data)
                        tmp.flush()
                        temporary.chmod(old_path.stat().st_mode & 0o777)
                        _check_expected_sha256(old_path, body.expected_sha256)
                        tmp.close()
                        if new_slug != old_slug:
                            try:
                                os.link(temporary, new_path)
                            except FileExistsError:
                                raise ProjectPageRefused("page_changed", "A page with this name already exists.") from None
                            old_path.unlink()
                        else:
                            os.replace(temporary, new_path)
                    finally:
                        temporary.unlink(missing_ok=True)
            try:
                schedule_project_git_commit(
                    home_dir,
                    git_changes,
                    author=body.author,
                    summary=git_summary,
                )
            except Exception:  # noqa: BLE001 - git commit failure must never block renaming
                pass
        if new_slug != old_slug:
            _record_project_doc_redirect(project_id, kind, old_slug, kind, new_slug)
            _move_project_plan_comments_file(project_id, kind, old_slug, new_slug)
        if kind in _PROJECT_DOC_INDEX_KINDS:
            _write_project_doc_indexes(project_id)
        saved = _project_doc_from_path(project_id, kind, new_path)
        _sync_frontmatter_redirects(project_id, kind, new_slug, saved.header)
        _emit_project_doc_bus_fact(
            kind="doc.renamed",
            project_id=project_id,
            doc_kind=kind,
            slug=new_slug,
            author=body.author,
            renamed_from=old_slug,
        )
        emit_change(app_handle, "projects_changed", {
            "id": project_id,
            "doc_kind": kind,
            "slug": new_slug,
            "renamed_from": old_slug,
            "sha256": saved.sha256,
            "section": saved.section,
            "page_saved": True,
            **({"author": body.author} if body.author else {}),
        })
        return (
            saved.model_copy(
                update={
                    "redirected_from": old_slug,
                    "renamed_from_path": str(old_path),
                }
            )
            if new_slug != old_slug
            else saved
        )


def search_project_docs(
    project_id: str,
    query: str,
    limit: int = 20,
) -> ProjectDocsSearchResult:
    """C-029: a bounded, case-insensitive substring search over one project's
    indexed pages (title and body; the header is not searched).

    Title matches rank first, then body matches; newest first within each.
    Caps: ``_SEARCH_MAX_RESULTS`` results, ``_SEARCH_MAX_FILES`` files,
    ``_SEARCH_FILE_BYTES`` per file and ``_SEARCH_TOTAL_BYTES`` in all;
    ``truncated`` says a cap stopped the scan.
    """
    project_id = _validate_project_id(project_id)
    needle = " ".join(str(query or "").split()).lower()[:_SEARCH_QUERY_MAX]
    if not needle:
        raise ProjectPageRefused("empty_query", "Type something to search for.")
    limit = max(1, min(int(limit or 20), _SEARCH_MAX_RESULTS))
    candidates: list[tuple[str, Path]] = []
    for kind in sorted(_PROJECT_DOC_INDEX_KINDS):
        for path in sorted(_project_doc_dir(project_id, kind).glob("*.md")):
            if is_project_doc_page(path) and path.is_file() and not path.is_symlink():
                candidates.append((kind, path))
    for path in _impeccable_critique_paths(project_id):
        candidates.append(("critique", path))

    truncated = False
    scanned_bytes = 0
    title_hits: list[ProjectDocsSearchHit] = []
    body_hits: list[ProjectDocsSearchHit] = []
    for index, (kind, path) in enumerate(candidates):
        if index >= _SEARCH_MAX_FILES or scanned_bytes >= _SEARCH_TOTAL_BYTES:
            truncated = True
            break
        try:
            with path.open("rb") as handle:
                raw = handle.read(_SEARCH_FILE_BYTES + 1)
            stat = path.stat()
        except OSError:
            continue
        if len(raw) > _SEARCH_FILE_BYTES:
            raw = raw[:_SEARCH_FILE_BYTES]
            truncated = True
        scanned_bytes += len(raw)
        content = raw.decode("utf-8", errors="replace")
        header = _document_header(content)
        _metadata, body = _split_frontmatter(content)
        if kind == "critique":
            doc_kind, slug = "reports", _impeccable_critique_slug(path)
            title = _project_doc_title(body, path.stem, header)
            section: str | None = "reports"
        else:
            doc_kind, slug = kind, path.stem
            title = _project_doc_title(body, slug, header)
            section = _page_section(kind, header, slug)
        common = dict(
            project_id=project_id,
            kind=doc_kind,
            slug=slug,
            sha256=_sha256_bytes(raw) if len(raw) == stat.st_size else None,
            title=title,
            path=str(path.resolve(strict=False)),
            section=section,
            updated_at=int(stat.st_mtime * 1000),
        )
        if needle in title.lower():
            title_hits.append(ProjectDocsSearchHit(
                **common, match="title", snippet=_search_first_body_line(body), line=None,
            ))
            continue
        found = _search_body(body, needle)
        if found is not None:
            line_number, snippet = found
            body_hits.append(ProjectDocsSearchHit(**common, match="body", snippet=snippet, line=line_number))

    title_hits.sort(key=lambda hit: hit.updated_at, reverse=True)
    body_hits.sort(key=lambda hit: hit.updated_at, reverse=True)
    hits = title_hits + body_hits
    if len(hits) > limit:
        truncated = True
    return ProjectDocsSearchResult(
        project_id=project_id,
        query=needle,
        results=hits[:limit],
        truncated=truncated,
    )


_SEARCH_QUERY_MAX = 200
_SEARCH_MAX_RESULTS = 50
_SEARCH_MAX_FILES = 2000
_SEARCH_FILE_BYTES = 512 * 1024
_SEARCH_TOTAL_BYTES = 16 * 1024 * 1024
_SNIPPET_MAX = 160


def _clip_snippet(line: str, start: int, length: int) -> str:
    text = line.strip()
    offset = len(line) - len(line.lstrip())
    start = max(0, start - offset)
    if len(text) <= _SNIPPET_MAX:
        return text
    half = (_SNIPPET_MAX - length) // 2
    left = max(0, min(start - half, len(text) - _SNIPPET_MAX))
    right = left + _SNIPPET_MAX
    clipped = text[left:right].strip()
    return ("…" if left > 0 else "") + clipped + ("…" if right < len(text) else "")


def _search_body(body: str, needle: str) -> tuple[int, str] | None:
    """The 1-based line (in the body) and snippet of the first match, if any."""
    for number, line in enumerate(str(body or "").splitlines(), start=1):
        position = line.lower().find(needle)
        if position >= 0:
            return number, _clip_snippet(line, position, len(needle))
    return None


def _search_first_body_line(body: str) -> str:
    """The first line of prose under the title: the snippet of a title match."""
    for line in str(body or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("<"):
            continue
        return _clip_snippet(stripped, 0, 0)
    return ""


async def project_docs_search_impl(
    body: ProjectDocsSearchArgs,
    app_handle: "AppHandle",
) -> ProjectDocsSearchResult:
    if body.mode == "passages":
        from lens.domains.projects.passage_search import search_passages
        return await asyncio.to_thread(search_passages, body, app_handle)
    return search_project_docs(body.project_id, body.query, body.limit)


async def project_decision_backlinks_impl(
    body: ProjectDecisionBacklinksArgs,
    app_handle: "AppHandle",
) -> ProjectDecisionBacklinksResult:
    project_id = _validate_project_id(body.project_id)
    return ProjectDecisionBacklinksResult(
        project_id=project_id,
        backlinks=_decision_backlinks(_project_pages(project_id)),
    )


async def project_doc_promote_impl(
    body: ProjectDocPromoteArgs,
    app_handle: "AppHandle",
) -> ProjectDoc:
    return await asyncio.to_thread(_promote_document, body, app_handle)


def _promote_document(body: ProjectDocPromoteArgs, app_handle: "AppHandle") -> ProjectDoc:
    with _PAGE_WRITE_LOCK:
        return _promote_document_locked(body, app_handle)


def _promote_document_locked(body: ProjectDocPromoteArgs, app_handle: "AppHandle") -> ProjectDoc:
    project_id = _validate_project_id(body.project_id)
    target_kind = _validate_project_doc_kind(body.target_kind)
    if target_kind not in {"reports", "artifacts"}:
        raise RuntimeError(f"unsupported promotion target: {body.target_kind}")
    source_slug = _slugify_project_doc_slug(body.slug)
    source_path = _project_doc_path(project_id, "inbox", source_slug)
    if not source_path.exists():
        raise RuntimeError(f"project inbox document not found: {source_slug}")
    target_slug, target_path = _available_project_doc_path(project_id, target_kind, source_slug)
    from lens.domains.projects.page_history import saving
    from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

    home_dir = _project_internal_workspace_dir(project_id)
    data = source_path.read_bytes()
    if target_kind == "reports":
        _validate_page_text(project_id, data.decode("utf-8"))
    rel_target = f"reports/{target_slug}.md"
    reserved = (rel_target,) if target_kind == "reports" else ()
    with reserve_project_git_paths(home_dir, reserved):
        with saving(target_path, data, None):
            os.link(source_path, target_path)
            source_path.unlink()
        if target_kind == "reports":
            try:
                schedule_project_git_commit(
                    home_dir,
                    {rel_target: data},
                    author=None,
                    summary=f"Promote inbox/{source_slug}.md to {rel_target}",
                )
            except Exception:  # noqa: BLE001 - git commit failure must never block promotion
                pass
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
