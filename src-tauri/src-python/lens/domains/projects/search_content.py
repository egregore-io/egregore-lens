"""Search one project after the caller has established access to it."""
from __future__ import annotations

from html.parser import HTMLParser
from itertools import islice, zip_longest
import os
from pathlib import Path
import re
import stat
from urllib.parse import quote

from lens.domains.comments.availability import CommentStoreUnavailable
from lens.domains.comments.threads import _comment_read, thread_ref
from lens.plugin.tools import default_tool_registry
from lens.project_document_watch import _directory, _sample
from lens.schemas import ActionDecisionsListArgs
from lens.stores.blocking import run_blocking
from lens.stores.comments_moved import discussions_moved

from . import docs
from ._helpers import _project_internal_workspace_dir, _project_mockups_dir, _validate_project_id
from .action_decisions import action_decisions_list_impl
from .action_items import _snapshot
from .search_files import search_files


def _hit(kind: str, title: str, snippet: str, link: str) -> dict:
    return {"kind": kind, "title": " ".join(title.split())[:200],
            "snippet": " ".join(snippet.split())[:162], "link": link}


def _match(needle: str, *fields: str | None) -> str | None:
    for value in fields:
        text = " ".join((value or "").split())
        offset = text.lower().find(needle)
        if offset >= 0:
            return docs._clip_snippet(text, offset, len(needle))
    return None


async def _decisions(project_id: str, query: str, limit: int, app_handle) -> list[dict]:
    hits = []
    cursor = None
    while True:
        page = await action_decisions_list_impl(
            ActionDecisionsListArgs(project_id=project_id, cursor=cursor, limit=100), app_handle,
        )
        for row in page.decisions:
            answer = row.answer
            snippet = _match(
                query, row.ref, row.title, row.context, row.area, row.recommendation,
                *(text for option in row.options for text in (option.label, option.description)),
                answer and answer.option_label, answer and answer.text, answer and answer.note,
            )
            if snippet:
                hits.append(_hit("decision", f"{row.ref} · {row.title}", snippet,
                                 f"#lens-ref:decision:{row.ref}"))
                if len(hits) == limit:
                    return hits
        cursor = page.next_cursor
        if not cursor:
            return hits


def _comments(project_id: str, query: str, limit: int) -> list[dict]:
    # Keep the cutover check and entries on one snapshot. The general threads
    # listing also reads global last-sent details and resolves file anchors.
    hits = []
    try:
        with _comment_read() as conn, _snapshot(conn):
            if discussions_moved(conn):
                return []
            rows = conn.execute(
                """SELECT t.ref_number, t.title, e.body
                   FROM comment_threads t JOIN comment_entries e ON e.thread_id=t.id
                   WHERE t.project_id=? ORDER BY t.ref_number DESC, e.number DESC""",
                (project_id,),
            )
            for number, title, body in rows:
                snippet = _match(query, body)
                if snippet:
                    ref = thread_ref(number)
                    hits.append(_hit("comment", f"{ref} · {title}" if title else ref,
                                     snippet, f"#lens-ref:discussion:{ref}"))
                    if len(hits) == limit:
                        break
    except CommentStoreUnavailable:
        return []
    return hits


class _MockupText(HTMLParser):
    """Only text nodes, never HTML attributes, scripts or styles."""

    def __init__(self):
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        if not self.cdata_elem:
            self.parts.append(data)


def _project_files(project_id: str, *, mockups: bool):
    # The normal page listing also provisions the workspace and reads attached
    # repositories. Stay inside this project home using the passage reader's
    # descriptor-relative checks and byte limits instead.
    root = _project_internal_workspace_dir(project_id)
    remaining = docs._SEARCH_TOTAL_BYTES
    files = docs._SEARCH_MAX_FILES

    def scan(folder: int, path: Path, depth: int):
        nonlocal remaining, files
        with os.scandir(folder) as entries:
            for entry in sorted(islice(entries, files), key=lambda e: e.name):
                if files <= 0:
                    break
                files -= 1
                if entry.name.startswith(".") or not entry.name.isprintable():
                    continue
                child = path / entry.name
                try:
                    info = entry.stat(follow_symlinks=False)
                    if depth and stat.S_ISDIR(info.st_mode):
                        with _directory(entry.name, folder) as sub:
                            yield from scan(sub, child, depth - 1)
                        continue
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        continue
                    if mockups:
                        if child.suffix.lower() not in {".html", ".htm"}:
                            continue
                    elif (not docs.is_project_doc_page(child)
                          or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", child.stem)):
                        continue
                    if info.st_size > min(remaining, docs._SEARCH_FILE_BYTES):
                        if mockups:
                            yield child, ""
                        continue
                    remaining -= info.st_size
                    raw = _sample(folder, entry.name, info)
                    if raw is not None:
                        yield child, raw.decode("utf-8", errors="replace")
                except OSError:
                    continue

    kinds = ("mockups",) if mockups else sorted(docs.PROJECT_PAGE_KINDS)
    try:
        with _directory(root.parent) as projects, _directory(project_id, projects) as home:
            for kind in kinds:
                try:
                    with _directory(kind, home) as folder:
                        yield from scan(folder, root / kind, 1 if mockups else 0)
                except OSError:
                    continue
    except OSError:
        return


def _pages(project_id: str, query: str, limit: int) -> list[dict]:
    hits = []
    for path, text in _project_files(project_id, mockups=False):
        _, body = docs._split_frontmatter(text)
        title = docs._project_doc_title(body, path.stem, docs._document_header(text))
        snippet = _match(query, body, title)
        if snippet:
            hit = _hit("page", title, snippet,
                       f"lens://project/{project_id}/{path.parent.name}/{path.stem}")
            found = docs._search_body(body, query)
            if found:
                header = text[:len(text) - len(body)]
                hit.update(file=str(path), line=len(header.splitlines()) + found[0])
            hits.append(hit)
            if len(hits) == limit:
                break
    return hits


def _mockups(project_id: str, query: str, limit: int) -> list[dict]:
    root = _project_mockups_dir(project_id)
    hits = []
    for path, text in _project_files(project_id, mockups=True):
        name = path.relative_to(root).as_posix()
        snippet = _match(query, name)
        if not snippet and text:
            parser = _MockupText()
            try:
                parser.feed(text)
                parser.close()
            except (ValueError, AssertionError):
                continue
            snippet = _match(query, " ".join(parser.parts))
        if snippet:
            hits.append(_hit("mockup", name, snippet, "#lens-ref:path:" + quote(str(path), safe="")))
            if len(hits) == limit:
                break
    return hits


async def search_content(project_id: str, query: str, limit: int, app_handle) -> list[dict]:
    project_id = _validate_project_id(project_id)
    query = " ".join(query.split()).lower()[:docs._SEARCH_QUERY_MAX]
    if limit <= 0 or not query:
        return []
    enabled = default_tool_registry().is_plugin_enabled
    groups = []
    if enabled("lens.project"):
        groups.append(await run_blocking(_pages, project_id, query, limit))
        groups.append(await run_blocking(search_files, project_id, query, limit))
    if enabled("lens.action-board"):
        groups.append(await _decisions(project_id, query, limit, app_handle))
    if enabled("lens.project") and enabled("lens.mockups"):
        groups.append(await run_blocking(_mockups, project_id, query, limit))
    if enabled("lens.comments"):
        groups.append(await run_blocking(_comments, project_id, query, limit))
    # Interleave sources so a page-heavy query can still surface a discussion.
    rows = (row for group in zip_longest(*groups) for row in group if row)
    return [dict(row, projectId=project_id) for row in islice(rows, limit)]
