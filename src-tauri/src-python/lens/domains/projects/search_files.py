"""Bounded literal search of workspace files linked to readable projects."""
from __future__ import annotations

from contextlib import ExitStack
from itertools import islice
import os
from pathlib import Path
import stat
from urllib.parse import quote

from lens.project_document_watch import _directory, _sample

from . import docs
from .action_items import _read_connection, _snapshot
from .folders import _is_workspace_row
from .repo_symbols import _CODE_EXTENSIONS, _SKIP_DIRS

_DOCUMENTS = {".md", ".mdx", ".rst", ".txt", ".adoc", ".markdown"}
_CODE = _CODE_EXTENSIONS | {".sql", ".css", ".scss", ".html", ".vue", ".svelte", ".lua", ".ps1"}


def _roots(project: str) -> tuple[set[Path], set[Path]]:
    # A linked folder may itself contain another project's workspace. Stop at
    # every resource boundary and enter only explicitly linked workspaces.
    roots, boundaries = set(), set()
    with _read_connection() as conn, _snapshot(conn):
        for owner, kind, role, raw, metadata in conn.execute(
            """SELECT project_id, kind, role, path, metadata_json FROM project_resources
               WHERE kind IN ('folder', 'repo') AND path IS NOT NULL"""
        ):
            path = Path(raw)
            if not path.is_absolute() or ".." in path.parts:
                continue
            boundaries.add(path)
            if (owner == project and path != path.parent and str(path).isprintable()
                    and _is_workspace_row(kind, role, metadata)):
                roots.add(path)
    return roots, boundaries


def search_files(project: str, query: str, limit: int) -> list[dict]:
    roots, boundaries = _roots(project)
    remaining = 128 * 1024 * 1024
    entries_left = 20000
    hits = []

    def scan(folder: int, path: Path, depth: int):
        nonlocal remaining, entries_left
        with os.scandir(folder) as entries:
            for entry in sorted(islice(entries, entries_left), key=lambda e: e.name):
                if len(hits) >= limit or entries_left <= 0 or remaining <= 0:
                    return
                entries_left -= 1
                name = entry.name
                if name.startswith(".") or name in _SKIP_DIRS or not name.isprintable():
                    continue
                child = path / name
                if child in boundaries:
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode) and depth:
                        with _directory(name, folder) as sub:
                            scan(sub, child, depth - 1)
                        continue
                    suffix = child.suffix.lower()
                    if suffix not in _DOCUMENTS and suffix not in _CODE:
                        continue
                    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                            or info.st_size > min(remaining, docs._SEARCH_FILE_BYTES)):
                        continue
                    remaining -= info.st_size
                    raw = _sample(folder, name, info)
                    if not raw or b"\0" in raw:
                        continue
                    text = raw.decode("utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                if query not in text.lower():
                    continue
                found = docs._search_body(text, query)
                if found:
                    line, snippet = found
                    hits.append({
                        "kind": "document" if suffix in _DOCUMENTS else "code",
                        "title": name, "file": str(child), "line": line, "snippet": snippet,
                        "link": "#lens-ref:path:" + quote(str(child), safe=""),
                    })

    for root in sorted(roots):
        if len(hits) >= limit or entries_left <= 0 or remaining <= 0:
            break
        try:
            # Open every component relative to the pinned parent. Checking
            # only the final directory would still follow a replaced ancestor.
            with ExitStack() as stack:
                folder = None
                for part in root.parts:
                    folder = stack.enter_context(_directory(part, folder))
                scan(folder, root, 32)
        except OSError:
            continue
    return hits
