"""A plain mock-up folder read as a design run (T-1743).

Mock-up folders hold HTML pages and their ``-vN`` siblings, never a ``design-run.json``. So that
every folder opens in the same Mock-ups design, the read model the pane draws is derived here at
read time. Nothing is written: no manifest, no ``.design-run`` state, no approval scope.

Rules (filenames only; nothing else is inferred)::

    page.html, page-v2.html, page-v3.html   one direction (a page), versions in that order
    page-v2-edit-1.html, page-edit-1.html   an edit, ordered after the version it came from
    index.html, menu.html                   not boards (they may name a page that has no <title>)

A version's parent is the version before it in its page; an edit's parent is the version its
name comes from. An edit is labelled after that version (``A2e1``), titled "edit N", and carries
``edit: {of, number, changes, by}`` (T-1773: Lens's own "Save as new version" writes it, with a
``<file>.edits.json`` change set beside it); the versions after it keep their numbers. Labels come from each page's ``<title>``, else the index's link text, else the
filename. Board entries are the folder's own files, so review notes, text edits, review versions
and approvals stay bound to each file exactly as the single-page viewer binds them.
"""

from __future__ import annotations

import hashlib
import html
import json
import re
from pathlib import Path, PurePosixPath

from lens.domains.design_runs import manifest as runs

SKIP_PAGES = frozenset({"index.html", "index.htm", "menu.html", "menu.htm"})
SCREEN = {"id": "page", "label": "Page", "icon": "LayoutTemplate", "states": [{"id": "default", "label": "Default"}]}
VIEWPORTS = [
    {"id": "desktop", "kind": "desktop", "width": 1360, "height": 850},
    {"id": "phone", "kind": "phone", "width": 390, "height": 844},
]
# stem, then an optional -vN (or _vN, with a letter: v2b), then an optional -edit-N.
NAME_RE = re.compile(
    r"^(?P<stem>.+?)(?:[-_]v(?P<num>\d+)(?P<suffix>[a-z]?))?(?:[-_]edit[-_]?(?P<edit>\d+))?\.html?$",
    re.IGNORECASE,
)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
LINK_RE = re.compile(r"<a\b[^>]*?\bhref\s*=\s*([\"'])(?P<href>[^\"'#?]+)\1[^>]*>(?P<text>.*?)</a>", re.IGNORECASE | re.DOTALL)
TAG_RE = re.compile(r"<[^>]+>")
TRAILING_VERSION_RE = re.compile(r"[\s·•|:—–-]*\bv\d+[a-z]?\s*$", re.IGNORECASE)
MAX_PAGES = 512


def _edit_summary(page: Path) -> dict:
    """The change count and author of an edit's ``<file>.edits.json``, when Lens wrote one."""
    sidecar = page.with_name(page.name + ".edits.json")
    try:
        if not sidecar.is_file() or sidecar.stat().st_size > 512 * 1024:
            return {}
        data = json.loads(sidecar.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict = {}
    operations = data.get("operations")
    if isinstance(operations, list):
        out["changes"] = len(operations)
    by = data.get("saved_by")
    if isinstance(by, str) and by.strip():
        out["by"] = _one_line(by, 40)
    return out


def _natural(name: str) -> list:
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", name.lower())]


def _one_line(text: str, limit: int = runs.MAX_TEXT) -> str:
    text = re.sub(r"\s+", " ", html.unescape(TAG_RE.sub(" ", text))).strip()
    return text[:limit].rstrip()


def _title(path: Path) -> str:
    try:
        with path.open("rb") as handle:
            head = handle.read(65536).decode("utf-8", "replace")
    except OSError:
        return ""
    match = TITLE_RE.search(head)
    return _one_line(match.group(1)) if match else ""


def _index_labels(root: Path) -> dict[str, str]:
    """Link text an index or menu page gives each page it links to (its first link wins)."""
    labels: dict[str, str] = {}
    for name in ("index.html", "menu.html"):
        page = root / name
        if not page.is_file():
            continue
        try:
            text = page.read_text("utf-8", "replace")
        except OSError:
            continue
        for match in LINK_RE.finditer(text):
            target = PurePosixPath(match.group("href").strip())
            label = _one_line(match.group("text"))
            if len(target.parts) == 1 and label and label.lower() != target.name.lower():
                labels.setdefault(target.name, label)
    return labels


def _id(value: str, taken: set[str]) -> str:
    base = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-._")[:56] or "page"
    if not runs.ID_RE.match(base):
        base = "p-" + base
    candidate, n = base, 2
    while candidate in taken:
        candidate, n = f"{base}-{n}", n + 1
    taken.add(candidate)
    return candidate


def _letter(index: int) -> str:
    if index < 26:
        return chr(65 + index)
    return chr(64 + index // 26) + chr(65 + index % 26)


def folder_of(path: str | Path) -> tuple[Path, str | None] | None:
    """The folder a link names and the page it opened: a page, the folder, or its (absent) manifest."""
    target = Path(path).expanduser()
    if target.name == runs.MANIFEST and not target.exists():
        return (target.parent, None) if target.parent.is_dir() else None
    if target.is_dir():
        return target, None
    if target.is_file() and target.suffix.lower() in runs.ENTRY_SUFFIXES:
        return target.parent, target.name
    return None


def _pages(root: Path) -> list[Path]:
    real_root = root.resolve()
    found = []
    for child in root.iterdir():
        if child.name.startswith(".") or child.suffix.lower() not in runs.ENTRY_SUFFIXES:
            continue
        try:
            if not child.is_file() or real_root not in child.resolve().parents:
                continue
        except OSError:
            continue
        found.append(child)
    return sorted(found, key=lambda p: _natural(p.name))


def derive(path: str | Path) -> dict | None:
    """The read model ``open_run`` returns, derived from a plain folder; None when it is not one."""
    located = folder_of(path)
    if located is None:
        return None
    root, opened = located
    pages = _pages(root)
    boards = [p for p in pages if p.name.lower() not in SKIP_PAGES] or pages
    if not boards or len(boards) > MAX_PAGES:
        return None
    labels = _index_labels(root)

    # Group pages by stem; order versions by number, then plain before -vN, letter, edit number.
    families: dict[str, list[tuple[tuple, Path, re.Match]]] = {}
    for page in boards:
        match = NAME_RE.match(page.name)
        assert match is not None  # every .html/.htm name matches (the stem is the whole name at worst)
        num = int(match.group("num")) if match.group("num") else 1
        key = (num, 1 if match.group("num") else 0, (match.group("suffix") or "").lower(),
               int(match.group("edit") or 0), _natural(page.name))
        families.setdefault(match.group("stem").lower(), []).append((key, page, match))
    ordered = sorted(families.items(), key=lambda item: _natural(min(p.name for _, p, _ in item[1])))

    taken = {SCREEN["id"]}
    directions: list[dict] = []
    revisions: list[dict] = []
    order: list[str] = []
    hashes: list[str] = []
    for index, (stem, members) in enumerate(ordered):
        members.sort(key=lambda m: m[0])
        letter = _letter(index)
        first = members[0][1]
        name = (TRAILING_VERSION_RE.sub("", _title(first)).strip() or labels.get(first.name)
                or TRAILING_VERSION_RE.sub("", stem).strip() or first.stem)
        direction = {"id": _id(f"dir-{stem}", taken), "letter": letter, "name": _one_line(name) or first.stem}
        directions.append(direction)
        by_source: dict[tuple, tuple[str, str]] = {}
        previous: str | None = None
        number = 0
        used_labels: set[str] = set()
        for key, page, match in members:
            rid = _id(page.name.rsplit(".", 1)[0], taken)
            digest = runs.sha256_file(page)
            hashes.append(f"{page.name}:{digest}")
            source = key[:3]
            edit = key[3]
            extra: dict = {}
            if edit:
                # T-1773: an edit sits under the version it came from ("edit N"); versions keep their numbers.
                parent, source_label = by_source.get(source, (None, f"{letter}{source[0]}"))
                label = f"{source_label}e{edit}"
                while label in used_labels:
                    label += "'"
                title = f"edit {edit}"
                extra = {"edit": {"of": parent, "number": edit, **_edit_summary(page)}}
            else:
                number += 1
                parent = previous
                label = f"{letter}{number}"
                by_source[source] = (rid, label)
                previous = rid
                own = _title(page) or labels.get(page.name) or ""
                title = own if own and TRAILING_VERSION_RE.sub("", own).strip() != direction["name"] else page.stem
            used_labels.add(label)
            revisions.append({
                "id": rid, "label": label, "direction": direction["id"], "title": _one_line(title) or page.stem,
                "parent": parent, "references": [], "files": {page.name: digest},
                "boards": [{"screen": SCREEN["id"], "state": "default", "viewport": vp["id"], "entry": page.name}
                           for vp in VIEWPORTS],
                **extra,
            })
            order.append(rid)

    board = None
    if opened is not None:
        rev = next((r for r in revisions if r["boards"][0]["entry"] == opened), None)
        if rev:
            board = {"revision": rev["id"], "screen": SCREEN["id"], "state": "default", "viewport": "desktop"}
    # Default: the opened page, else the newest version of the first page.
    first_dir = directions[0]["id"]
    default_rev = board["revision"] if board else [r for r in revisions if r["direction"] == first_dir][-1]["id"]
    index_page = next((root / n for n in ("index.html", "index.htm") if (root / n).is_file()), None)
    title = (_title(index_page) if index_page else "") or root.name or "Mock-ups"
    listing = hashlib.sha256("\n".join(hashes).encode()).hexdigest()
    manifest = {
        "schema": runs.SCHEMA, "version": runs.VERSION,
        # The generation changes when a page is added, removed or rewritten, so the pane offers it.
        "generation": int(listing[:12], 16) or 1,
        "id": "folder-" + hashlib.sha256(str(root).encode()).hexdigest()[:16],
        "title": _one_line(title), "ticket": None,
        "screens": [dict(SCREEN)], "viewports": [dict(v) for v in VIEWPORTS],
        "directions": directions, "revisions": revisions, "order": order,
        "default": {"revision": default_rev, "screen": SCREEN["id"], "state": "default", "viewport": "desktop"},
    }
    try:
        runs.validate(manifest, root, check_files=False, folder=True)
    except runs.RunError:
        return None  # a folder these rules cannot read keeps the single-page viewer
    return {"root": str(root), "manifest": manifest, "warning": None, "board": board, "missing": None,
            "broken": runs._broken_boards(root, manifest), "derived": True}
