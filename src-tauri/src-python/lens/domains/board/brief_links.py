"""T-1685: Zero-config ticket brief parser -> Design mock-ups and board links.

Parses ticket briefs/stories deterministically on save into typed ``board_links``:
- Mock-up files (``.html``/``.htm`` under mock-up folders or folders with a
  ``.mockup-owner`` marker, including sibling mock-ups in brief order) ->
  Design field (``kind='approved_mockup'``, ``to_type='mockup'``).
- Nerve Center reports/plans (``lens://...``) -> ``kind='documented_by'``, ``to_type='url'``.
- Ticket refs (``T-<n>``) -> ``kind='relates_to'``, ``to_type='item'`` (resolved to item id).
- Decision refs (``D-<n>``) -> ``kind='decides'``, ``to_type='decision'``.
- Files & folders -> ``kind='documented_by'``, ``to_type='file'``.
- Commits & branches -> ``kind='implemented_in'``, ``to_type='commit'|'branch'``.

Idempotent, preserves manual and other-rule links, honors ``board_link_tombstones``,
and prunes stale ``brief_parse`` auto-links when removed from the brief.
"""
from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

BRIEF_PARSE_RULE = "brief_parse"
MAX_BRIEF_LINKS = 64
MAX_REF_LEN = 2048
MAX_LABEL_LEN = 120

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_FENCED_CODE_RE = re.compile(r"(?ms)^[ \t]*```[^\n]*\n.*?^[ \t]*```[ \t]*$")

# Markdown links: [label](target)
_MD_LINK_RE = re.compile(r"\[([^\]\n]{1,200})\]\(([^)\s]+)\)")
# Bare lens:// URIs
_LENS_URI_RE = re.compile(r"(?<![A-Za-z0-9+.-])(lens://[^\s)\]}>\"'`,;]+)", re.IGNORECASE)
# Bare http(s):// URLs (tracked only to avoid mis-parsing URL path segments as local files/commits)
_HTTP_URL_RE = re.compile(r"https?://[^\s)\]}>\"'`,;]+", re.IGNORECASE)

# Ticket & Decision refs
_TICKET_REF_RE = re.compile(r"(?<![A-Za-z0-9_/-])T-(\d{1,7})\b", re.IGNORECASE)
_DECISION_REF_RE = re.compile(r"(?<![A-Za-z0-9_/-])D-(\d{1,7})\b", re.IGNORECASE)

# Branches (conventional slash-prefixed branch names)
_BRANCH_RE = re.compile(
    r"(?<![A-Za-z0-9._/@-])"
    r"((?:feat|fix|chore|refactor|release|docs|perf|bugfix|hotfix|test)/[A-Za-z0-9][A-Za-z0-9._/-]{1,120})"
    r"(?![A-Za-z0-9._/-])"
)

# Explicit-context commits (`@ 40aee9a2f`, `commit 7b015eb`, `base fe50476`, `at 4872b1821`)
_COMMIT_CONTEXT_RE = re.compile(
    r"(?:@\s*|\b(?:commit|sha|base|head|merged|landed|rev|revision)\s*[:=]?\s*|\bat\s+)"
    r"`?([0-9a-f]{7,40})`?(?![0-9a-fA-F-])",
    re.IGNORECASE,
)
# Parenthetical short SHAs like `(40aee9a2f)` or `(fe504767)`
_COMMIT_PAREN_RE = re.compile(r"\(\s*`?([0-9a-f]{7,12})`?\s*\)")

# Absolute paths (e.g. /home/.../design-run-v2.html or /home/.../INDEX.md:10-20)
_ABS_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9._:/-])"
    r"(/(?:[A-Za-z0-9._~@+-]+/)+[A-Za-z0-9._~@+-]+/?(?::\d+(?:-\d+)?)?)"
)

# Relative paths with at least one slash (e.g. analytics-mockups/checker-v1.html, src/ui/TitleBar.tsx:173-249)
_REL_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9._:/@-])"
    r"([A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)+/?(?::\d+(?:-\d+)?)?)"
)

# Bare .html/.htm filename for sibling mock-up continuation (e.g. "checker-v1.html + usage-blocks-v1.html")
_SIBLING_HTML_RE = re.compile(
    r"^(?:\s*(?:,|\+|&|\band\b|\bor\b|/)\s*)+`?([A-Za-z0-9][A-Za-z0-9._-]*\.html?)`?",
    re.IGNORECASE,
)

# Bare .html/.htm filename before "in <mockup-dir>" (e.g. "design-run-v2.html in /abs/t1558-design-run-mockups")
_HTML_IN_DIR_RE = re.compile(
    r"(?<![A-Za-z0-9._/-])`?([A-Za-z0-9][A-Za-z0-9._-]*\.html?)`?"
    r"\s+(?:in|under|from)\s+`?(/?[A-Za-z0-9._~@+-]+(?:/[A-Za-z0-9._~@+-]+)*/?)`?",
    re.IGNORECASE,
)
_FOLLOWED_BY_DIR_PREP_RE = re.compile(r"^\s+(?:in|under|from)\s+", re.IGNORECASE)

_LINE_SUFFIX_RE = re.compile(r":\d+(?:-\d+)?$")

_TRAILING_PUNCT = ".,;:!?)]}'\"`"

_KNOWN_FILE_EXTS = frozenset({
    ".md", ".mdx", ".txt", ".rst",
    ".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".rs", ".go", ".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".kt", ".swift",
    ".json", ".jsonl", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".conf", ".env",
    ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg",
    ".sql", ".sh", ".bash", ".zsh", ".fish", ".ps1",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".pdf",
    ".log", ".service", ".socket", ".timer", ".lock", ".pact",
})

_REPO_ROOT_PREFIXES = frozenset({
    "src", "src-tauri", "plugins", "core", "gateway", "scripts",
    "docs", "tests", "deploy", "packages", "apps", "crates", "bin",
})

_ABS_ROOT_PREFIXES = (
    "/home/", "/Users/", "/tmp/", "/var/", "/etc/", "/opt/", "/usr/", "/srv/", "/work/",
)

_API_PATH_PREFIXES = (
    "/api/", "/v1/", "/v2/", "/ws/", "/rpc/", "/health", "/status", "/metrics", "/oauth/",
)

_BRANCH_PREFIXES = frozenset({
    "feat", "fix", "chore", "refactor", "release", "docs", "perf", "bugfix", "hotfix", "test",
})

_LENS_DOC_SECTION_KINDS: dict[str, str] = {
    "plans": "plan",
    "plan": "plan",
    "reports": "report",
    "report": "report",
    "nerve": "report",
    "nerve-center": "report",
    "specs": "spec",
    "spec": "spec",
    "research": "research",
    "rca": "rca",
    "briefs": "brief",
    "brief": "brief",
    "receipts": "receipt",
    "receipt": "receipt",
}

_TERMINAL_OPEN_EXCLUDED_STATUSES = frozenset({"done", "dropped", "cancelled", "archived"})

_TICKET_LINK_KINDS = frozenset({
    "relates_to", "blocks", "blocked_by", "parent_of", "sub_task_of",
    "duplicates", "duplicated_by", "causes", "caused_by",
    "follow_up_of", "has_follow_up", "supersedes", "superseded_by",
    "regression_of", "regressed_by", "promoted_from", "promoted_to",
})


@dataclass(frozen=True)
class ParsedBriefLink:
    kind: str
    to_type: str
    to_ref: str
    metadata: dict[str, Any]
    order_pos: int


def _clean_text(value: str, *, max_len: int = MAX_REF_LEN) -> str:
    clean = (value or "").strip()
    if not clean or len(clean) > max_len or _CONTROL_CHAR_RE.search(clean):
        return ""
    return clean


def _strip_trailing_punct(token: str) -> str:
    out = token.strip()
    while out and out[-1] in _TRAILING_PUNCT:
        if out[-1] == ")" and out.count("(") >= out.count(")"):
            break
        out = out[:-1]
    return out


def _has_traversal(path_str: str) -> bool:
    parts = [p for p in path_str.replace("\\", "/").split("/") if p]
    return ".." in parts


def _project_mockups_root(project_id: str | None) -> Path | None:
    """T-1747: the ticket's project mock-ups folder (``<project home>/mockups``), when it exists."""
    if not project_id or not str(project_id).strip():
        return None
    try:
        from lens.domains.projects._helpers import _project_mockups_dir

        root = _project_mockups_dir(str(project_id).strip())
    except Exception:
        return None
    return root if root.is_dir() else None


def _legacy_mockup_search_roots() -> tuple[Path, ...]:
    """Read-only legacy roots (T-1747): old links keep resolving; nothing is moved or written."""
    home = Path.home()
    workspace = Path(
        os.environ.get("EGREGORE_WORKSPACE_ROOT", "").strip() or (home / "Projects" / "egregore-project")
    ).expanduser()
    candidates = (
        home / "Downloads" / "temp",
        workspace / "egregore-nexus" / ".git" / "internal-docs" / "mockups",
    )
    return tuple(root for root in candidates if root.is_dir())


def _default_mockup_search_roots(project_id: str | None = None) -> tuple[Path, ...]:
    """The ticket's project mock-ups folder first, then the read-only legacy roots."""
    roots: list[Path] = []
    project_root = _project_mockups_root(project_id)
    if project_root is not None:
        roots.append(project_root)
    for root in _legacy_mockup_search_roots():
        if root not in roots:
            roots.append(root)
    return tuple(roots)


def _segment_is_mockup_dir(segment: str) -> bool:
    low = segment.lower()
    return "mockup" in low or "mock-up" in low or "mock_up" in low


def _path_in_mockup_folder(path_str: str) -> bool:
    parts = [p for p in path_str.replace("\\", "/").split("/") if p]
    if len(parts) < 2:
        return False
    return any(_segment_is_mockup_dir(seg) for seg in parts[:-1])


def _has_mockup_owner_marker(path: Path) -> bool:
    """Return True if ``path``'s parent or up to 2 ancestor directories hold a ``.mockup-owner`` file."""
    try:
        cur = path.parent
        home = Path.home()
        for _ in range(3):
            if not cur or cur == cur.parent or cur == home:
                break
            marker = cur / ".mockup-owner"
            if marker.is_file():
                return True
            cur = cur.parent
    except OSError:
        return False
    return False


def _resolve_relative_mockup(rel_path: str, search_roots: Iterable[Path]) -> str:
    clean = rel_path.lstrip("./")
    for root in search_roots:
        try:
            candidate = (root / clean).resolve(strict=False)
            root_resolved = root.resolve(strict=False)
            if not str(candidate).startswith(str(root_resolved) + os.sep):
                continue
            if candidate.is_file():
                return str(candidate)
        except OSError:
            continue
    return clean


def _is_mockup_html(path_str: str, search_roots: Iterable[Path]) -> tuple[bool, str]:
    """Check if ``path_str`` is a mock-up HTML file; returns ``(is_mockup, resolved_path)``."""
    low = path_str.lower()
    if not (low.endswith(".html") or low.endswith(".htm")):
        return False, path_str
    if _has_traversal(path_str):
        return False, path_str

    if path_str.startswith("/"):
        p = Path(path_str)
        if _path_in_mockup_folder(path_str) or _has_mockup_owner_marker(p):
            return True, path_str
        return False, path_str

    # Relative path: check mock-up folder heuristic or .mockup-owner under search roots
    resolved = _resolve_relative_mockup(path_str, search_roots)
    if _path_in_mockup_folder(path_str):
        return True, resolved
    if resolved.startswith("/") and _has_mockup_owner_marker(Path(resolved)):
        return True, resolved
    return False, path_str


def _lens_uri_doc_kind_and_label(uri: str, md_label: str | None = None) -> tuple[str, str]:
    rest = uri[len("lens://"):].strip("/")
    parts = [p for p in rest.split("/") if p]
    doc_kind = "report"
    for seg in parts:
        mapped = _LENS_DOC_SECTION_KINDS.get(seg.lower())
        if mapped:
            doc_kind = mapped
            break
    if md_label:
        label = _clean_text(md_label, max_len=MAX_LABEL_LEN)
        if label:
            return doc_kind, label
    slug = parts[-1] if parts else uri
    return doc_kind, _clean_text(slug, max_len=MAX_LABEL_LEN) or "Report"


def _normalize_file_path(raw: str) -> tuple[str, bool]:
    """Strip `:line[-end]` suffix and trailing slash; return ``(clean_path, had_trailing_slash)``."""
    stripped = _strip_trailing_punct(raw)
    stripped = _LINE_SUFFIX_RE.sub("", stripped)
    had_slash = stripped.endswith("/")
    if had_slash and len(stripped) > 1:
        stripped = stripped.rstrip("/")
    return stripped, had_slash


def _looks_like_real_commit_sha(token: str) -> bool:
    low = token.lower()
    n = len(low)
    # 7..12 short SHA or 40-char full SHA; exclude 32-char UUID/MD5/project hex IDs
    if not ((7 <= n <= 12) or n == 40):
        return False
    has_digit = any(ch.isdigit() for ch in low)
    has_alpha = any("a" <= ch <= "f" for ch in low)
    return has_digit and has_alpha


def _overlaps_any(start: int, end: int, spans: list[tuple[int, int]]) -> bool:
    for s, e in spans:
        if start < e and end > s:
            return True
    return False


def _find_mockup_dir_in_text(dir_token: str, search_roots: Iterable[Path]) -> str | None:
    clean = _strip_trailing_punct(dir_token).rstrip("/")
    if not clean or _has_traversal(clean):
        return None
    if clean.startswith("/"):
        p = Path(clean)
        if _segment_is_mockup_dir(p.name) or (p.is_dir() and (p / ".mockup-owner").is_file()):
            return clean
        return None
    parts = [seg for seg in clean.split("/") if seg]
    if not parts:
        return None
    if any(_segment_is_mockup_dir(seg) for seg in parts):
        for root in search_roots:
            try:
                cand = (root / clean).resolve(strict=False)
                if cand.is_dir() and str(cand).startswith(str(root.resolve(strict=False)) + os.sep):
                    return str(cand)
            except OSError:
                continue
        return clean
    for root in search_roots:
        try:
            cand = (root / clean).resolve(strict=False)
            if cand.is_dir() and (cand / ".mockup-owner").is_file():
                return str(cand)
        except OSError:
            continue
    return None


def extract_brief_links(
    text: str,
    *,
    self_ref: str | None = None,
    mockup_search_roots: Iterable[Path | str] | None = None,
    project_id: str | None = None,
) -> list[ParsedBriefLink]:
    """Deterministically parse a ticket brief into typed link candidates in order of appearance."""
    raw_text = text or ""
    if not raw_text.strip():
        return []

    # Strip fenced code blocks (keep same length via spaces so offsets remain monotonic)
    scan_text = _FENCED_CODE_RE.sub(lambda m: " " * (m.end() - m.start()), raw_text)

    if mockup_search_roots is not None:
        search_roots = tuple(Path(r) for r in mockup_search_roots)
    else:
        search_roots = _default_mockup_search_roots(project_id)

    norm_self = (self_ref or "").strip().upper()
    candidates: list[ParsedBriefLink] = []
    consumed_spans: list[tuple[int, int]] = []
    captured_urls: set[str] = set()
    captured_mockups: set[str] = set()
    captured_files: set[str] = set()

    def _add_mockup(path_str: str, pos: int, label_override: str | None = None) -> None:
        clean_path = _clean_text(path_str)
        if not clean_path or clean_path in captured_mockups:
            return
        captured_mockups.add(clean_path)
        basename = clean_path.rsplit("/", 1)[-1]
        label = _clean_text(label_override or basename, max_len=MAX_LABEL_LEN) or basename
        candidates.append(
            ParsedBriefLink(
                kind="approved_mockup",
                to_type="mockup",
                to_ref=clean_path,
                metadata={
                    "origin": "auto",
                    "rule": BRIEF_PARSE_RULE,
                    "docType": "mockup",
                    "docKind": "mockup",
                    "label": label,
                    "removable": True,
                },
                order_pos=pos,
            )
        )

    def _collect_sibling_mockups(base_path: str, after_pos: int) -> None:
        """Capture chained sibling `.html` names right after a mock-up path (e.g. `a.html + b.html`)."""
        if "/" not in base_path:
            return
        parent_dir = base_path.rsplit("/", 1)[0]
        cursor = after_pos
        # Stop at newline so we only chain siblings in the same phrase/list item
        line_end = scan_text.find("\n", cursor)
        if line_end == -1:
            line_end = len(scan_text)
        # Advance past a closing inline-code backtick on the first mock-up path
        if cursor < line_end and scan_text[cursor] == "`":
            cursor += 1
        while cursor < line_end:
            tail = scan_text[cursor:line_end]
            m = _SIBLING_HTML_RE.match(tail)
            if not m:
                break
            sib_start = cursor + m.start(1)
            sib_end = cursor + m.end(1)
            next_pos = cursor + m.end()
            if _overlaps_any(sib_start, sib_end, consumed_spans):
                break
            if _FOLLOWED_BY_DIR_PREP_RE.match(scan_text[next_pos:line_end]):
                break
            sib_name = m.group(1)
            sib_path = f"{parent_dir}/{sib_name}"
            if not sib_path.startswith("/"):
                sib_path = _resolve_relative_mockup(sib_path, search_roots)
            _add_mockup(sib_path, sib_start)
            consumed_spans.append((sib_start, sib_end))
            cursor = next_pos

    # 1. Markdown links: [label](target) — handle lens://, mock-up .html, and local files first
    for m in _MD_LINK_RE.finditer(scan_text):
        md_label = m.group(1).strip()
        target = _strip_trailing_punct(m.group(2))
        if not target or _CONTROL_CHAR_RE.search(target):
            continue
        if target.lower().startswith("lens://"):
            clean_uri = _clean_text(target)
            if clean_uri and clean_uri not in captured_urls:
                captured_urls.add(clean_uri)
                doc_kind, label = _lens_uri_doc_kind_and_label(clean_uri, md_label)
                candidates.append(
                    ParsedBriefLink(
                        kind="documented_by",
                        to_type="url",
                        to_ref=clean_uri,
                        metadata={
                            "origin": "auto",
                            "rule": BRIEF_PARSE_RULE,
                            "docType": doc_kind,
                            "docKind": doc_kind,
                            "label": label,
                            "removable": True,
                        },
                        order_pos=m.start(),
                    )
                )
            consumed_spans.append((m.start(2), m.end(2)))
        elif re.match(r"^https?://", target, re.IGNORECASE):
            consumed_spans.append((m.start(2), m.end(2)))
        else:
            norm_path, had_slash = _normalize_file_path(target)
            if norm_path and not _has_traversal(norm_path):
                is_mock, resolved = _is_mockup_html(norm_path, search_roots)
                if is_mock:
                    _add_mockup(resolved, m.start(), label_override=md_label or None)
                    consumed_spans.append((m.start(2), m.end(2)))
                    _collect_sibling_mockups(resolved, m.end())
                elif norm_path.startswith("/") or (
                    "/" in norm_path and norm_path.split("/", 1)[0] in _REPO_ROOT_PREFIXES
                ):
                    clean_p = _clean_text(norm_path)
                    if clean_p and clean_p not in captured_files and clean_p not in captured_mockups:
                        captured_files.add(clean_p)
                        ext = os.path.splitext(clean_p)[1].lower()
                        is_dir = had_slash or (clean_p.startswith("/") and Path(clean_p).is_dir()) or not ext
                        base = clean_p.rsplit("/", 1)[-1]
                        candidates.append(
                            ParsedBriefLink(
                                kind="documented_by",
                                to_type="file",
                                to_ref=clean_p,
                                metadata={
                                    "origin": "auto",
                                    "rule": BRIEF_PARSE_RULE,
                                    "docKind": "folder" if is_dir else "file",
                                    "label": _clean_text(md_label or base, max_len=MAX_LABEL_LEN) or base,
                                    "removable": True,
                                },
                                order_pos=m.start(),
                            )
                        )
                    consumed_spans.append((m.start(2), m.end(2)))

    # 2. Bare lens:// URIs & mark http(s):// URLs as consumed so we never parse URL paths as local files
    for m in _LENS_URI_RE.finditer(scan_text):
        if _overlaps_any(m.start(1), m.end(1), consumed_spans):
            continue
        clean_uri = _clean_text(_strip_trailing_punct(m.group(1)))
        consumed_spans.append((m.start(1), m.end(1)))
        if clean_uri and clean_uri not in captured_urls:
            captured_urls.add(clean_uri)
            doc_kind, label = _lens_uri_doc_kind_and_label(clean_uri)
            candidates.append(
                ParsedBriefLink(
                    kind="documented_by",
                    to_type="url",
                    to_ref=clean_uri,
                    metadata={
                        "origin": "auto",
                        "rule": BRIEF_PARSE_RULE,
                        "docType": doc_kind,
                        "docKind": doc_kind,
                        "label": label,
                        "removable": True,
                    },
                    order_pos=m.start(1),
                )
            )

    for m in _HTTP_URL_RE.finditer(scan_text):
        consumed_spans.append((m.start(), m.end()))

    # 3. "<file>.html in <mockup-dir>" prose form (e.g. "design-run-v2.html in t1558-design-run-mockups")
    for m in _HTML_IN_DIR_RE.finditer(scan_text):
        if _overlaps_any(m.start(), m.end(), consumed_spans):
            continue
        fname = m.group(1)
        resolved_dir = _find_mockup_dir_in_text(m.group(2), search_roots)
        if resolved_dir:
            joined = f"{resolved_dir}/{fname}"
            if not joined.startswith("/"):
                joined = _resolve_relative_mockup(joined, search_roots)
            _add_mockup(joined, m.start(1))
            consumed_spans.append((m.start(1), m.end(1)))
            consumed_spans.append((m.start(2), m.end(2)))
            _collect_sibling_mockups(joined, m.end())

    # 4. Absolute paths -> mock-ups OR files/folders
    for m in _ABS_PATH_RE.finditer(scan_text):
        if _overlaps_any(m.start(1), m.end(1), consumed_spans):
            continue
        norm_path, had_slash = _normalize_file_path(m.group(1))
        if not norm_path or _has_traversal(norm_path):
            continue
        if any(norm_path.startswith(pfx) for pfx in _API_PATH_PREFIXES):
            continue
        is_mock, resolved = _is_mockup_html(norm_path, search_roots)
        if is_mock:
            _add_mockup(resolved, m.start(1))
            consumed_spans.append((m.start(1), m.end(1)))
            _collect_sibling_mockups(resolved, m.end(1))
            continue
        p = Path(norm_path)
        exists_on_disk = False
        is_dir_on_disk = False
        try:
            exists_on_disk = p.exists()
            is_dir_on_disk = p.is_dir() if exists_on_disk else False
        except OSError:
            exists_on_disk = False
        ext = os.path.splitext(norm_path)[1].lower()
        trusted_root = norm_path.startswith(_ABS_ROOT_PREFIXES)
        if not exists_on_disk and not (trusted_root and (ext in _KNOWN_FILE_EXTS or had_slash)):
            continue
        clean_p = _clean_text(norm_path)
        if clean_p and clean_p not in captured_files and clean_p not in captured_mockups:
            captured_files.add(clean_p)
            is_dir = had_slash or is_dir_on_disk or not ext
            base = clean_p.rsplit("/", 1)[-1]
            candidates.append(
                ParsedBriefLink(
                    kind="documented_by",
                    to_type="file",
                    to_ref=clean_p,
                    metadata={
                        "origin": "auto",
                        "rule": BRIEF_PARSE_RULE,
                        "docKind": "folder" if is_dir else "file",
                        "label": _clean_text(base, max_len=MAX_LABEL_LEN) or base,
                        "removable": True,
                    },
                    order_pos=m.start(1),
                )
            )
            consumed_spans.append((m.start(1), m.end(1)))

    # 5. Relative paths -> mock-ups OR repo-relative files/folders
    for m in _REL_PATH_RE.finditer(scan_text):
        if _overlaps_any(m.start(1), m.end(1), consumed_spans):
            continue
        norm_path, had_slash = _normalize_file_path(m.group(1))
        if not norm_path or _has_traversal(norm_path):
            continue
        first_seg = norm_path.split("/", 1)[0]
        is_mock, resolved = _is_mockup_html(norm_path, search_roots)
        if is_mock:
            _add_mockup(resolved, m.start(1))
            consumed_spans.append((m.start(1), m.end(1)))
            _collect_sibling_mockups(resolved, m.end(1))
            continue
        # Skip branch-prefixed tokens here; they belong to the branch rule below.
        if first_seg.lower() in _BRANCH_PREFIXES and os.path.splitext(norm_path)[1].lower() not in _KNOWN_FILE_EXTS:
            continue
        if first_seg not in _REPO_ROOT_PREFIXES:
            continue
        ext = os.path.splitext(norm_path)[1].lower()
        parts = [seg for seg in norm_path.split("/") if seg]
        if ext and ext not in _KNOWN_FILE_EXTS:
            continue
        if not ext and not had_slash and len(parts) < 2:
            continue
        clean_p = _clean_text(norm_path)
        if clean_p and clean_p not in captured_files and clean_p not in captured_mockups:
            captured_files.add(clean_p)
            is_dir = had_slash or not ext
            base = clean_p.rsplit("/", 1)[-1]
            candidates.append(
                ParsedBriefLink(
                    kind="documented_by",
                    to_type="file",
                    to_ref=clean_p,
                    metadata={
                        "origin": "auto",
                        "rule": BRIEF_PARSE_RULE,
                        "docKind": "folder" if is_dir else "file",
                        "label": _clean_text(base, max_len=MAX_LABEL_LEN) or base,
                        "removable": True,
                    },
                    order_pos=m.start(1),
                )
            )
            consumed_spans.append((m.start(1), m.end(1)))

    # 6. Ticket refs (T-N)
    for m in _TICKET_REF_RE.finditer(scan_text):
        if _overlaps_any(m.start(), m.end(), consumed_spans):
            continue
        tref = f"T-{int(m.group(1))}"
        if norm_self and tref == norm_self:
            continue
        candidates.append(
            ParsedBriefLink(
                kind="relates_to",
                to_type="item",
                to_ref=tref,
                metadata={
                    "origin": "auto",
                    "rule": BRIEF_PARSE_RULE,
                    "label": tref,
                    "removable": True,
                },
                order_pos=m.start(),
            )
        )

    # 7. Decision refs (D-N)
    for m in _DECISION_REF_RE.finditer(scan_text):
        if _overlaps_any(m.start(), m.end(), consumed_spans):
            continue
        dref = f"D-{int(m.group(1))}"
        if norm_self and dref == norm_self:
            continue
        candidates.append(
            ParsedBriefLink(
                kind="decides",
                to_type="decision",
                to_ref=dref,
                metadata={
                    "origin": "auto",
                    "rule": BRIEF_PARSE_RULE,
                    "label": dref,
                    "removable": True,
                },
                order_pos=m.start(),
            )
        )

    # 8. Branches
    for m in _BRANCH_RE.finditer(scan_text):
        if _overlaps_any(m.start(1), m.end(1), consumed_spans):
            continue
        branch = _strip_trailing_punct(m.group(1)).rstrip("/")
        if not branch or _has_traversal(branch):
            continue
        if os.path.splitext(branch)[1].lower() in _KNOWN_FILE_EXTS:
            continue
        clean_b = _clean_text(branch, max_len=200)
        if clean_b:
            candidates.append(
                ParsedBriefLink(
                    kind="implemented_in",
                    to_type="branch",
                    to_ref=clean_b,
                    metadata={
                        "origin": "auto",
                        "rule": BRIEF_PARSE_RULE,
                        "removable": True,
                    },
                    order_pos=m.start(1),
                )
            )
            consumed_spans.append((m.start(1), m.end(1)))

    # 9. Commits (explicit context + parenthetical short SHAs)
    for regex in (_COMMIT_CONTEXT_RE, _COMMIT_PAREN_RE):
        for m in regex.finditer(scan_text):
            if _overlaps_any(m.start(1), m.end(1), consumed_spans):
                continue
            # Reject if directly adjacent to '-' or '/' (UUIDs or paths)
            s_idx, e_idx = m.start(1), m.end(1)
            if s_idx > 0 and scan_text[s_idx - 1] in ("-", "/"):
                continue
            if e_idx < len(scan_text) and scan_text[e_idx] in ("-", "/"):
                continue
            sha = m.group(1).lower()
            if not _looks_like_real_commit_sha(sha):
                continue
            candidates.append(
                ParsedBriefLink(
                    kind="implemented_in",
                    to_type="commit",
                    to_ref=sha,
                    metadata={
                        "origin": "auto",
                        "rule": BRIEF_PARSE_RULE,
                        "removable": True,
                    },
                    order_pos=s_idx,
                )
            )
            consumed_spans.append((s_idx, e_idx))

    # Sort strictly by appearance order, deduplicate by (kind, to_type, to_ref), and stamp briefOrder on mock-ups.
    candidates.sort(key=lambda c: c.order_pos)
    deduped: list[ParsedBriefLink] = []
    seen_keys: set[tuple[str, str, str]] = set()
    mockup_order = 0
    for cand in candidates:
        key = (cand.kind, cand.to_type, cand.to_ref)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        meta = dict(cand.metadata)
        if cand.to_type == "mockup":
            meta["briefOrder"] = mockup_order
            mockup_order += 1
        deduped.append(
            ParsedBriefLink(
                kind=cand.kind,
                to_type=cand.to_type,
                to_ref=cand.to_ref,
                metadata=meta,
                order_pos=cand.order_pos,
            )
        )
        if len(deduped) >= MAX_BRIEF_LINKS:
            break
    return deduped


def _semantic_group(kind: str, to_type: str) -> str:
    k = kind.strip().lower()
    t = to_type.strip().lower()
    if k in ("approved_mockup", "documented_by", "documents") or t in ("mockup", "document", "file", "doc", "url"):
        return "doc"
    if t == "item" and k in _TICKET_LINK_KINDS:
        return "item"
    if t == "decision" or k == "decides":
        return "decision"
    if k == "implemented_in":
        return f"impl:{t}"
    return f"{k}:{t}"


def _table_exists(conn: Any, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone()
    return row is not None


def sync_brief_links_conn(
    conn: Any,
    *,
    item_id: str,
    description: str,
    ref: str | None = None,
    actor: str = "system",
    now: float | None = None,
    mockup_search_roots: Iterable[Path | str] | None = None,
) -> dict[str, int]:
    """Idempotently sync auto-parsed brief links for ``item_id`` inside the caller's transaction.

    Preserves manual and non-``brief_parse`` links, respects ``board_link_tombstones``,
    and prunes stale ``brief_parse`` links that are no longer referenced in ``description``.
    """
    if not item_id or not _table_exists(conn, "board_links"):
        return {"added": 0, "updated": 0, "pruned": 0, "skipped": 0}

    from lens.domains.board import store as board_store

    ts = now if now is not None else time.time()
    self_ref = (ref or "").strip() or (board_store._primary_alias(conn, item_id) or "")
    project_id: str | None = None
    if mockup_search_roots is None:
        try:
            project_row = conn.execute("SELECT project_id FROM board_items WHERE id = ?", (item_id,)).fetchone()
            project_id = str(project_row[0] or "") if project_row else None
        except Exception:
            project_id = None
    parsed = extract_brief_links(
        description or "",
        self_ref=self_ref,
        mockup_search_roots=mockup_search_roots,
        project_id=project_id,
    )

    # Resolve ticket aliases to board_items IDs and deduplicate after resolution.
    desired: list[tuple[str, str, str, dict[str, Any]]] = []
    desired_keys: set[tuple[str, str, str]] = set()
    for cand in parsed:
        target_ref = cand.to_ref
        if cand.to_type == "item":
            resolved_id = board_store.resolve_item_id_by_ref_conn(conn, cand.to_ref)
            if not resolved_id or resolved_id == item_id:
                continue
            target_ref = resolved_id
        key = (cand.kind, cand.to_type, target_ref)
        if key in desired_keys:
            continue
        desired_keys.add(key)
        desired.append((cand.kind, cand.to_type, target_ref, dict(cand.metadata)))

    # Inspect current active outgoing links on this item.
    rows = conn.execute(
        """
        SELECT id, kind, to_type, to_ref, metadata_json
        FROM board_links
        WHERE from_id = ? AND state = 'active'
        """,
        (item_id,),
    ).fetchall()

    brief_auto_by_key: dict[tuple[str, str, str], tuple[str, dict[str, Any]]] = {}
    other_active_keys: set[tuple[str, str, str]] = set()
    other_semantic_refs: set[tuple[str, str]] = set()

    for lid, kind, to_type, to_ref, meta_raw in rows:
        try:
            meta = json.loads(meta_raw) if meta_raw else {}
            if not isinstance(meta, dict):
                meta = {}
        except ValueError:
            meta = {}
        k_norm = str(kind).strip().lower()
        t_norm = str(to_type).strip()
        r_norm = str(to_ref).strip()
        row_key = (k_norm, t_norm, r_norm)
        if str(meta.get("origin") or "") == "auto" and str(meta.get("rule") or "") == BRIEF_PARSE_RULE:
            brief_auto_by_key[row_key] = (str(lid), meta)
        else:
            other_active_keys.add(row_key)
            other_semantic_refs.add((_semantic_group(k_norm, t_norm), r_norm))

    added = 0
    updated = 0
    skipped = 0

    for idx, (kind, to_type, to_ref, meta) in enumerate(desired):
        key = (kind, to_type, to_ref)
        if board_store._is_link_tombstoned_conn(conn, item_id, kind, to_type, to_ref):
            skipped += 1
            continue
        if key in brief_auto_by_key:
            ex_id, ex_meta = brief_auto_by_key[key]
            if ex_meta != meta:
                conn.execute(
                    """
                    UPDATE board_links
                    SET metadata_json = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (json.dumps(meta, ensure_ascii=False), ts + idx * 1e-6, ex_id),
                )
                updated += 1
            continue
        if key in other_active_keys or (_semantic_group(kind, to_type), to_ref) in other_semantic_refs:
            skipped += 1
            continue
        board_store._insert_link_conn(
            conn,
            from_id=item_id,
            kind=kind,
            to_type=to_type,
            to_ref=to_ref,
            metadata=meta,
            now=ts + idx * 1e-6,
        )
        added += 1

    pruned = 0
    for old_key, (old_id, _old_meta) in brief_auto_by_key.items():
        if old_key not in desired_keys:
            conn.execute(
                """
                UPDATE board_links
                SET state = 'pruned', revision = revision + 1, updated_at = ?
                WHERE id = ?
                """,
                (ts, old_id),
            )
            pruned += 1

    return {"added": added, "updated": updated, "pruned": pruned, "skipped": skipped}


def backfill_open_ticket_brief_links(
    conn: Any,
    *,
    mockup_search_roots: Iterable[Path | str] | None = None,
) -> dict[str, int]:
    """One-time idempotent backfill of open tickets' briefs into ``board_links``."""
    if not (_table_exists(conn, "board_items") and _table_exists(conn, "board_links")):
        return {"scanned": 0, "added": 0, "updated": 0, "pruned": 0}
    now = time.time()

    archived_ids: set[str] = set()
    if _table_exists(conn, "action_items"):
        acols = {row[1] for row in conn.execute("PRAGMA table_info(action_items)").fetchall()}
        if "archived_at" in acols:
            archived_ids = {
                str(r[0])
                for r in conn.execute(
                    "SELECT id FROM action_items WHERE archived_at IS NOT NULL"
                ).fetchall()
            }

    rows = conn.execute(
        """
        SELECT id, status, description
        FROM board_items
        WHERE type = 'ticket' AND TRIM(COALESCE(description, '')) <> ''
        ORDER BY created_at ASC, id ASC
        """
    ).fetchall()

    scanned = 0
    total_added = 0
    total_updated = 0
    total_pruned = 0

    for item_id, status, description in rows:
        iid = str(item_id)
        if iid in archived_ids:
            continue
        if str(status or "").strip().lower() in _TERMINAL_OPEN_EXCLUDED_STATUSES:
            continue
        scanned += 1
        res = sync_brief_links_conn(
            conn,
            item_id=iid,
            description=str(description or ""),
            actor="system",
            now=now,
            mockup_search_roots=mockup_search_roots,
        )
        total_added += res["added"]
        total_updated += res["updated"]
        total_pruned += res["pruned"]

    if _table_exists(conn, "board_meta"):
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('board_v2_brief_links_backfilled', '1', ?)",
            (now,),
        )
    return {
        "scanned": scanned,
        "added": total_added,
        "updated": total_updated,
        "pruned": total_pruned,
    }
