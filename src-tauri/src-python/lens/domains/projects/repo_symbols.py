"""Read-only function and symbol definition lookup across a project's linked repositories (T-1480)."""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import time
from collections import OrderedDict
from pathlib import Path
from threading import Lock

from lens.schemas.projects import (
    ProjectResolveSymbolsArgs,
    ProjectSymbolMatch,
    ProjectSymbolQuery,
    ProjectSymbolsResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

from ._helpers import _read_project, _validate_project_id
from .repo_branches import LinkedWorkspace, linked_workspaces

logger = logging.getLogger(__name__)

_SYMBOL_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_$.:-]{0,127}$")
_SAFE_REL_PATH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,260}$")
_SKIP_DIRS = frozenset({
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    ".next",
    ".cache",
    "coverage",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
})
_CODE_EXTENSIONS = frozenset({
    ".py", ".pyi",
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".rs",
    ".go",
    ".java", ".kt", ".kts",
    ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
    ".rb", ".php", ".swift", ".cs", ".sh", ".bash", ".zsh",
})
_TEST_FILE_RE = re.compile(r"(?:^|/)(?:tests?|__tests__|spec)/|\.(?:test|spec)\.[^.]+$|(?:^|/)test_[^/]+\.py$", re.I)
_MAX_FILE_BYTES = 512 * 1024
_MAX_FILES_PER_REPO = 4000
_SEARCH_TIMEOUT_S = 2.5
_CACHE_TTL_S = 10.0
_CACHE_MAX = 512

_CACHE: OrderedDict[tuple[str, str, str, str], tuple[float, ProjectSymbolMatch | None]] = OrderedDict()
_CACHE_LOCK = Lock()


def _workspaces(project_id: str, repo_filter: str | None = None) -> list[LinkedWorkspace]:
    if _read_project(_validate_project_id(project_id)) is None:
        raise ValueError("Project unavailable")
    with _connect_ui_cache_db() as conn:
        items = [
            ws for ws in linked_workspaces(conn, project_id)
            if os.path.isabs(ws.path) and os.path.isdir(ws.real)
        ]
    if not repo_filter:
        return items
    needle = repo_filter.strip().lower()
    return [
        ws for ws in items
        if ws.id == repo_filter
        or (ws.label or "").strip().lower() == needle
        or os.path.basename(ws.real).lower() == needle
    ]


def _split_symbol(raw_name: str) -> tuple[str | None, str]:
    """Split a qualified symbol like `Class.method` or `Mod::func` into `(container, member)`."""
    if "::" in raw_name:
        head, _, tail = raw_name.rpartition("::")
        return (head.rsplit("::", 1)[-1] or None), tail
    if "." in raw_name:
        head, _, tail = raw_name.rpartition(".")
        return (head.rsplit(".", 1)[-1] or None), tail
    return None, raw_name


def _normalize_rel_path(raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    cleaned = raw_path.strip().replace("\\", "/").lstrip("./")
    if not cleaned or cleaned.startswith("/") or ".." in cleaned.split("/"):
        return None
    if not _SAFE_REL_PATH_RE.fullmatch(cleaned):
        return None
    return cleaned


def _definition_patterns(member: str, *, allow_method: bool) -> list[tuple[str, re.Pattern[str]]]:
    escaped = re.escape(member)
    patterns: list[tuple[str, re.Pattern[str]]] = [
        # Python / Ruby
        ("function", re.compile(rf"^\s*(?:async\s+)?def\s+{escaped}\s*(?:\(|$)")),
        ("class", re.compile(rf"^\s*class\s+{escaped}\b")),
        # TypeScript / JavaScript
        ("function", re.compile(rf"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+{escaped}\s*[\(<]")),
        ("class", re.compile(rf"^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+{escaped}\b")),
        ("interface", re.compile(rf"^\s*(?:export\s+)?interface\s+{escaped}\b")),
        ("type", re.compile(rf"^\s*(?:export\s+)?type\s+{escaped}\s*(?:<[^>]*>)?\s*=")),
        ("enum", re.compile(rf"^\s*(?:export\s+)?(?:const\s+)?enum\s+{escaped}\b")),
        (
            "function",
            re.compile(
                rf"^\s*(?:export\s+)?(?:const|let|var)\s+{escaped}\s*(?::[^=]+)?=\s*"
                r"(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b|(?:React\.)?(?:memo|forwardRef)\b)"
            ),
        ),
        # Rust
        ("function", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+\"[^\"]+\")?)\s+)*fn\s+{escaped}\s*[\(<]")),
        ("struct", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+{escaped}\b")),
        ("enum", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+{escaped}\b")),
        ("trait", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+{escaped}\b")),
        ("type", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+{escaped}\b")),
        ("module", re.compile(rf"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+{escaped}\b")),
        # Go
        ("function", re.compile(rf"^\s*func\s+(?:\([^)]*\)\s+)?{escaped}\s*[\[(]")),
        ("type", re.compile(rf"^\s*type\s+{escaped}\s+")),
        # Shell
        ("function", re.compile(rf"^\s*(?:function\s+{escaped}\b|{escaped}\s*\(\s*\)\s*\{{)")),
    ]
    if allow_method:
        patterns.append(
            (
                "method",
                re.compile(
                    rf"^\s+(?:(?:public|private|protected|static|readonly|override|abstract|async)\s+)*{escaped}\s*[\(<]"
                ),
            )
        )
    return patterns


def _classify_line(line: str, patterns: list[tuple[str, re.Pattern[str]]]) -> str | None:
    for kind, pattern in patterns:
        if pattern.search(line):
            return kind
    return None


def _container_present(text: str, container: str) -> bool:
    escaped = re.escape(container)
    return bool(
        re.search(
            rf"(?:^|\n)\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+|pub(?:\([^)]*\))?\s+)?"
            rf"(?:class|struct|trait|enum|interface|mod|impl(?:<[^>]*>)?(?:\s+[A-Za-z0-9_:<>]+\s+for)?)\s+{escaped}\b",
            text,
        )
    )


def _match_in_file(
    ws: LinkedWorkspace,
    file_path: Path,
    rel_path: str,
    query_str: str,
    name: str,
    container: str | None,
    patterns: list[tuple[str, re.Pattern[str]]],
) -> ProjectSymbolMatch | None:
    try:
        real_file = file_path.resolve(strict=True)
        real_root = Path(ws.real).resolve(strict=True)
        if not real_file.is_relative_to(real_root):
            return None
        if not real_file.is_file() or real_file.stat().st_size > _MAX_FILE_BYTES:
            return None
        text = real_file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    if container and not _container_present(text, container):
        return None
    for idx, raw_line in enumerate(text.splitlines(), 1):
        kind = _classify_line(raw_line, patterns)
        if kind:
            signature = " ".join(raw_line.strip().split())[:200]
            repo_label = (ws.label or os.path.basename(ws.real))[:160]
            return ProjectSymbolMatch(
                query=query_str,
                name=name,
                kind=kind,
                repo=repo_label,
                resource_id=ws.id,
                path=str(real_file),
                relative_path=rel_path,
                line=idx,
                signature=signature,
            )
    return None


def _candidate_files_rg(ws: LinkedWorkspace, member: str, deadline: float) -> list[Path] | None:
    rg = shutil.which("rg")
    if not rg:
        return None
    timeout = max(0.2, deadline - time.monotonic())
    cmd = [
        rg,
        "--no-config",
        "--files-with-matches",
        "--fixed-strings",
        "--word-regexp",
        "--max-filesize",
        "512K",
        "--glob", "!.git/**",
        "--glob", "!node_modules/**",
        "--glob", "!.venv/**",
        "--glob", "!dist/**",
        "--glob", "!build/**",
        "--glob", "!target/**",
        "--",
        member,
        ws.real,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        logger.warning(
            "[projects.repo_symbols.search_timeout] ripgrep timed out for symbol=%s repo=%s after %.2fs",
            member,
            ws.real,
            timeout,
        )
        return None
    except OSError as exc:
        logger.warning(
            "[projects.repo_symbols.search_timeout] ripgrep invocation failed for symbol=%s repo=%s: %s",
            member,
            ws.real,
            exc,
        )
        return None
    if proc.returncode not in (0, 1):
        return None
    found: list[Path] = []
    for raw in proc.stdout.splitlines():
        p = Path(raw)
        if p.suffix.lower() in _CODE_EXTENSIONS:
            found.append(p)
            if len(found) >= 200:
                break
    return found


def _walk_code_files(ws: LinkedWorkspace, deadline: float) -> list[Path]:
    found: list[Path] = []
    for root, dirs, files in os.walk(ws.real, followlinks=False):
        if time.monotonic() > deadline:
            break
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS and not d.startswith("."))
        for fname in sorted(files):
            p = Path(root) / fname
            if p.suffix.lower() in _CODE_EXTENSIONS:
                found.append(p)
                if len(found) >= _MAX_FILES_PER_REPO:
                    return found
    return found


def _score_hit(hit: ProjectSymbolMatch, path_filter: str | None) -> tuple[int, int, str, int]:
    exact_path = 0 if (path_filter and hit.relative_path.lower() == path_filter.lower()) else 1
    is_test = 1 if _TEST_FILE_RE.search(hit.relative_path) else 0
    return (exact_path, is_test, hit.relative_path.lower(), hit.line)


def _format_query_key(q: ProjectSymbolQuery) -> str:
    if q.path:
        return f"{q.path}#{q.name}"
    if q.repo:
        return f"{q.repo}@{q.name}"
    return q.name


def _resolve_one(
    project_id: str,
    workspaces: list[LinkedWorkspace],
    query: ProjectSymbolQuery,
    deadline: float,
) -> ProjectSymbolMatch | None:
    name = query.name.strip()
    if not _SYMBOL_NAME_RE.fullmatch(name):
        return None
    path_filter = _normalize_rel_path(query.path)
    if query.path and path_filter is None:
        return None
    repo_filter = query.repo.strip() if query.repo else None
    cache_key = (project_id, name, (repo_filter or "").lower(), (path_filter or "").lower())
    now = time.monotonic()
    with _CACHE_LOCK:
        cached = _CACHE.get(cache_key)
        if cached and now - cached[0] <= _CACHE_TTL_S:
            _CACHE.move_to_end(cache_key)
            return cached[1]

    container, member = _split_symbol(name)
    patterns = _definition_patterns(member, allow_method=container is not None)
    query_str = _format_query_key(query)
    hits: list[ProjectSymbolMatch] = []

    scoped_workspaces = workspaces
    if repo_filter:
        needle = repo_filter.lower()
        scoped_workspaces = [
            ws for ws in workspaces
            if ws.id == repo_filter
            or (ws.label or "").strip().lower() == needle
            or os.path.basename(ws.real).lower() == needle
        ]

    timed_out = False
    for ws in scoped_workspaces:
        if time.monotonic() > deadline:
            timed_out = True
            logger.warning(
                "[projects.repo_symbols.search_timeout] deadline exceeded while resolving symbol=%s project=%s",
                name,
                project_id,
            )
            break
        root = Path(ws.real).resolve(strict=False)
        if path_filter:
            direct = root / path_filter
            if direct.is_file():
                hit = _match_in_file(ws, direct, path_filter, query_str, name, container, patterns)
                if hit:
                    hits.append(hit)
                    continue
        candidates = _candidate_files_rg(ws, member, deadline)
        if candidates is None:
            candidates = _walk_code_files(ws, deadline)
        for cand in candidates:
            if time.monotonic() > deadline:
                timed_out = True
                logger.warning(
                    "[projects.repo_symbols.search_timeout] deadline exceeded scanning files for symbol=%s repo=%s",
                    name,
                    ws.real,
                )
                break
            try:
                rel = cand.resolve(strict=False).relative_to(root).as_posix()
            except ValueError:
                continue
            if path_filter and not (
                rel.lower() == path_filter.lower() or rel.lower().endswith("/" + path_filter.lower())
            ):
                continue
            hit = _match_in_file(ws, cand, rel, query_str, name, container, patterns)
            if hit:
                hits.append(hit)

    if not timed_out and time.monotonic() > deadline:
        timed_out = True
        logger.warning(
            "[projects.repo_symbols.search_timeout] deadline exceeded resolving symbol=%s project=%s",
            name,
            project_id,
        )
    best = min(hits, key=lambda h: _score_hit(h, path_filter)) if hits else None
    if best is not None or not timed_out:
        with _CACHE_LOCK:
            _CACHE[cache_key] = (time.monotonic(), best)
            _CACHE.move_to_end(cache_key)
            while len(_CACHE) > _CACHE_MAX:
                _CACHE.popitem(last=False)
    return best


def resolve_symbols(body: ProjectResolveSymbolsArgs) -> ProjectSymbolsResult:
    empty = ProjectSymbolsResult(project_id=body.project_id, symbols=[])
    if not body.queries:
        return empty
    try:
        workspaces = _workspaces(body.project_id)
    except ValueError:
        return empty
    if not workspaces:
        return empty
    deadline = time.monotonic() + _SEARCH_TIMEOUT_S
    results: list[ProjectSymbolMatch] = []
    seen_keys: set[str] = set()
    for query in body.queries:
        qkey = _format_query_key(query)
        if qkey in seen_keys:
            continue
        seen_keys.add(qkey)
        found = _resolve_one(body.project_id, workspaces, query, deadline)
        if found is not None:
            results.append(found)
    return ProjectSymbolsResult(project_id=body.project_id, symbols=results)


def resolve_symbol_exists(
    project_id: str,
    name: str,
    *,
    repo: str | None = None,
    path: str | None = None,
) -> bool:
    """Return True iff `name` resolves to a definition in `project_id`'s linked repositories."""
    clean_name = str(name or "").strip()
    if not _SYMBOL_NAME_RE.fullmatch(clean_name):
        return False
    try:
        res = resolve_symbols(
            ProjectResolveSymbolsArgs(
                project_id=project_id,
                queries=[ProjectSymbolQuery(name=clean_name, repo=repo or None, path=path or None)],
            )
        )
    except ValueError:
        return False
    return len(res.symbols) > 0
