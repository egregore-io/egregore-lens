"""Validation shared by Lens, post-write feedback and a repository pre-commit check.

This file can be run directly with Python, even where Lens isn't installed.
It reads data, never imports or executes instructions found in a document.
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import unicodedata

# Required headings and suggested headings. A title is required on every
# managed page. Existing Markdown without a template remains editable.
HEADINGS = {
    "plan": (("Goals", "Tasks"), ("Non-goals", "Design notes")),
    "design": (("The design",), ("Versions", "Verdicts")),
    "brief": (("What changed", "What you need to do"), ()),
    "report": (("Summary", "Findings", "Fix order", "Evidence"), ()),
    "report-24h": (("Completed", "Ongoing", "Decisions", "Actions"), ("Reviews", "Holds", "Contributions", "Usage")),
    "decision": (("Question", "Options"), ("Recommendation", "Ruling")),
    "rca": (("Impact", "Cause", "Fix"), ("Timeline", "Verification")),
    "contract": (("What it promises", "Rules"), ("Records", "Tests")),
    "design-review": (("Design", "Findings"), ("Verdict",)),
    "install-steps": (("Install", "Verify", "Rollback"), ("Prerequisites",)),
    "runbook": (("Run", "Undo", "Verify"), ()),
    "note": ((), ()),
}
# Each identifier names a reviewed renderer. The unversioned form means v1.
PROPS = {
    "BottomLine": {"text"}, "StageTrack": {"stages", "current"}, "WhatChanged": {"title"},
    "Flowchart": set(), "Timeline": set(), "Diff": set(),
    "CodeTrace": {"source", "path", "start", "end"},
    "Ticket": {"id"}, "Decision": {"id"},
}
_DOCUMENT_COMPONENTS = {
    "NerveCenter.Steps": {"items"},
    "NerveCenter.Reference": {"title", "section"},
    "Nexus.IdentityMap": {"example", "sessions"},
}
_DOCUMENT_START = re.compile(r"^[ \t]*<(" + "|".join(map(re.escape, _DOCUMENT_COMPONENTS)) + r")(?=\s|/?>|$)")
_JSON_ATTRIBUTE = re.compile(r"\s+([A-Za-z]+)[ \t]*=[ \t]*\{")
_JSON_END = re.compile(r"[ \t\r\n]*\}")
_DOCUMENT_END = re.compile(r"\s*/>[ \t]*(?:\n|$)")
_PLUGIN_START = re.compile(r"^ {0,3}:::lens\.plugins\b", re.ASCII)
_PLUGIN_END = re.compile(r"^ {0,3}:::[ \t]*$")
_PLUGIN_TAG = re.compile(r"lens\.plugins\.([a-z][a-z0-9-]{0,63})\.([a-z][a-z0-9-]{0,63})")
_PLUGIN_FIELDS = {
    "version": r"1",
    "limit": r"[1-9]|1[0-9]|20",
    "state": r"all|online|working|idle|waiting",
    "period": r"now",
}
_LOCAL_START = re.compile(r"^[ \t]*<(PageComponent|Local)(?=[ \t/>]|$)")
_LOCAL_ATTR = re.compile(r'[ \t]+([a-z][a-z0-9_]{0,31})[ \t]*=[ \t]*"([^"]*)"')
_LOCAL_PLACEHOLDER = re.compile(r"\{\{([a-z][a-z0-9_]{0,31})\}\}")
_LOCAL_RESERVED = {"name", "version", "source", "inputs"}
_MESSAGE_STARTERS = {
    "ticket": "Describe the change in a short title\n\nOutcome\n\nAcceptance checks\n",
    "update": "What changed, evidence, next action. Mention @recipient and link longer notes.\n",
}
_LIMIT = 2 * 1024 * 1024
TEMPLATE_MAX_BYTES = 256 * 1024
MAX_TITLE_CHARS = 60
MAX_SLUG_CHARS = 60
TEMPLATE_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}\Z")
_ATTR = re.compile(r"""\s+([a-zA-Z][\w-]*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')""")
_TAG = re.compile(r"</?([A-Z][a-zA-Z0-9_]*)")
_LIST_ITEM_RE = re.compile(r"^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+")
_THEMATIC_BREAK_OR_HEADING_RE = re.compile(
    r"^(?:#{1,6}\s+|(?:-(?:[ \t]*-){2,}|\*(?:[ \t]*\*){2,}|_(?:[ \t]*_){2,})\s*$)"
)
_DECISION_IN_LIST_MESSAGE = (
    "Decision tags inside list items render as chips instead of live cards; "
    "put the Decision on its own line outside lists."
)
_PATH = re.compile(r"(?:^|\s)(?:[a-zA-Z]:[\\/]|[~.]?/|\w+/(?:\w+/)*[^\s]+\.[a-z]{1,10}\b|https?://)")
_LINK = re.compile(r"\[[^\]\n]+\]\([^)]+\)|https?://\S+|\S+\.mdx?\b")
_COMMIT_URI_CANDIDATE = re.compile(r"lens://project/[^\s`<>\")'\]]+/commit/[^\s`<>\")'\]]*", re.I)
_COMMIT_SHORTHAND = re.compile(
    r"(?<![A-Za-z0-9_./:-])commit:(?:([A-Za-z0-9][A-Za-z0-9._-]{0,127})@)?([a-fA-F0-9]{7,40})(?![A-Za-z0-9_/-])"
)
_COMMIT_PROJECT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
_COMMIT_REPO_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_COMMIT_SHA = re.compile(r"^[a-fA-F0-9]{7,40}$")


def parse_commit_uri(raw: str) -> tuple[str, str | None, str] | None:
    """Parse ``lens://project/<id>/commit/[<repo>/]<sha>`` -> ``(project_id, repo, sha)``."""
    trimmed = str(raw or "").strip().rstrip(".,;:!?")
    if not trimmed.lower().startswith("lens://project/") or "?" in trimmed or "#" in trimmed:
        return None
    parts = trimmed[len("lens://project/"):].split("/")
    if len(parts) not in (3, 4):
        return None
    if parts[1].lower() != "commit":
        return None
    project_id = parts[0]
    if not _COMMIT_PROJECT_ID.fullmatch(project_id) or project_id in (".", ".."):
        return None
    if len(parts) == 3:
        repo = None
        sha = parts[2]
    else:
        repo = parts[2]
        sha = parts[3]
        if not _COMMIT_REPO_NAME.fullmatch(repo) or repo in (".", ".."):
            return None
    if not _COMMIT_SHA.fullmatch(sha):
        return None
    return project_id, repo, sha.lower()


def check_commit_references(
    raw_line: str,
    number: int,
    resolve_commit: Callable[[str | None, str, str | None], bool] | None = None,
) -> list[Issue]:
    """Validate explicit commit URIs and ``commit:[<repo>@]<sha>`` references on one line."""
    found: list[Issue] = []
    if "lens://project/" in raw_line.lower() and "/commit/" in raw_line.lower():
        for match in _COMMIT_URI_CANDIDATE.finditer(raw_line):
            token = match.group(0).rstrip(".,;:!?")
            if "<" in token or ">" in token:
                continue
            parsed = parse_commit_uri(token)
            if parsed is None:
                found.append(Issue(
                    "commit",
                    number,
                    f'Invalid commit link "{token}". Use lens://project/<project_id>/commit/<sha> '
                    "or lens://project/<project_id>/commit/<repo>/<sha> with a 7-40 character hex SHA.",
                ))
                continue
            pid, repo, sha = parsed
            if resolve_commit is not None and not resolve_commit(pid, sha, repo):
                where = f' in repository "{repo}"' if repo else ""
                found.append(Issue(
                    "commit",
                    number,
                    f'Commit "{sha}"{where} could not be resolved in project "{pid}".',
                ))
    if "commit:" in raw_line:
        for match in _COMMIT_SHORTHAND.finditer(raw_line):
            repo = match.group(1)
            sha = match.group(2).lower()
            if resolve_commit is not None and not resolve_commit(None, sha, repo):
                where = f' in repository "{repo}"' if repo else ""
                found.append(Issue(
                    "commit",
                    number,
                    f'Commit "{sha}"{where} could not be resolved in this project\'s linked repositories.',
                ))
    return found

_TICKET_ID_RE = re.compile(r"\b(?:T|D|TH)-[1-9][0-9]*\b", re.I)
_LEADING_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?:\s*[:—–-]\s*|\s+)")
_LEADING_TYPE_RE = re.compile(r"^(?:RCA|Report|Plan|Doc|Document)\s*[:—–-]\s*", re.I)
_BARE_LOCAL_PATH_RE = re.compile(
    r"(?:file://\S+|(?<![A-Za-z0-9_/-])(?:/(?:home|Users|tmp|var|etc|opt)/[^\s)\]`\"'<>]+|~/(?:\.local|\.nexus|\.agents|\.config|Projects|Builds)/[^\s)\]`\"'<>]+|[A-Za-z]:\\[^\s)\]`\"'<>]+))"
)
_DECISION_BARE_DOC_PATH_RE = re.compile(
    r"(?:file://\S+|(?:/(?:home|Users)/[^\s)\]`\"'<>]+|~/(?:\.local|\.nexus|Projects|Builds)/[^\s)\]`\"'<>]+)\.(?:md|mdx)\b|"
    r"(?:^|[\s(`\"'])(?:plans|docs|reports)/[a-z0-9][a-z0-9_-]*\.mdx?\b)",
    re.I,
)
_LENS_PAGE_URI_RE = re.compile(r"lens://project/([a-zA-Z0-9_-]+)/(plans|docs|reports)/([a-z0-9][a-z0-9-]*)(?:#[^\s)\]]*)?")
_SYMBOL_URI_CANDIDATE = re.compile(r"lens://project/[^\s`<>\")'\]]+/symbol/[^\s`<>\")'\]]*", re.I)
_SYMBOL_SHORTHAND = re.compile(
    r"(?<![A-Za-z0-9_./:-])symbol:(?:([A-Za-z0-9._/-]+)#([A-Za-z_][A-Za-z0-9_$.:-]{0,127})|(?:([A-Za-z0-9][A-Za-z0-9._-]{0,127})@)?([A-Za-z_][A-Za-z0-9_$.:-]{0,127}))(?![A-Za-z0-9_/-])"
)
_SYMBOL_PROJECT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
_SYMBOL_REPO_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SYMBOL_REL_PATH = re.compile(r"^[A-Za-z0-9._/-]{1,260}$")
_SYMBOL_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_$.:-]{0,127}$")
_MD_LINK_RE = re.compile(r"(?<!!)\[[^\]\n]+\]\(([^)\s]+)\)")
_INLINE_CODE_RE = re.compile(r"(`+)([^`]+?)\1")
_RAW_ANGLE_TAG_RE = re.compile(r"</?[A-Za-z][A-Za-z0-9_.-]*(?:\s[^>\n]*)?/?>")
_INLINE_REF_RE = re.compile(r"(?<![A-Za-z0-9_-])([TD]-[1-9][0-9]{0,15})(?![A-Za-z0-9_])")
_TECHNICAL_SECTIONS = frozenset({"technical details", "technical reference", "copy the source", "evidence"})
_REPORT_LEAD_HEADINGS = frozenset({"summary", "impact", "findings"})
_REPORT_EVIDENCE_HEADINGS = frozenset({
    "evidence",
    "technical details",
    "technical reference",
    "appendix",
    "raw data",
    "measurements",
    "logs",
})
_DECISION_SECTIONS = frozenset({"open questions", "decisions"})

# Proper nouns, product names, protocols and acronyms kept capitalized in sentence case.
_PRESERVED_WORDS = frozenset({
    "Lens", "Nexus", "Egregore", "PACT", "Gateway", "HTML", "CSS", "SVG", "PNG", "PDF",
    "API", "CLI", "UI", "TUI", "UX", "HTTP", "HTTPS", "JSON", "JSONL", "SQLite", "SQL",
    "MCP", "ACP", "PTY", "SSH", "URL", "URI", "ID", "IDs", "SHA", "Git", "GitHub",
    "macOS", "iOS", "Android", "Linux", "Windows", "Python", "TypeScript", "JavaScript",
    "React", "Electron", "Tauri", "Vitest", "Playwright", "Rust", "Node", "Markdown",
    "Claude", "Codex", "Whisper", "Kokoro", "WebSocket", "WebSockets", "TTS", "BGM",
    "PR", "PRs", "DB", "CPU", "IPC", "CDP", "E2E", "UUID", "TTL", "TOFU", "Ed25519",
    "OAuth", "WebAuthn", "OOM", "ACL", "SDK", "PM", "RCA", "RCAs", "RC", "YAML", "TOML",
    "Earl", "Bob", "Theo", "Trisha", "Rudy", "Vega", "Rook", "Kalman", "Milan", "Vox",
    "PA", "BEA", "Pliny", "Iris", "Orin", "Directory", "Overview",
})
_PRESERVED_LOWER = {w.lower(): w for w in _PRESERVED_WORDS}
_PRESERVED_PHRASES = (
    ("nerve center", "Nerve Center"),
    ("action board", "Action Board"),
    ("control center", "Control Center"),
    ("egregore lens", "Egregore Lens"),
    ("egregore nexus", "Egregore Nexus"),
    ("claude code", "Claude Code"),
    ("agent box", "Agent Box"),
)


def _strip_markdown_inline(text: str) -> str:
    cleaned = _INLINE_CODE_RE.sub(r"\2", str(text or ""))
    cleaned = _RAW_ANGLE_TAG_RE.sub("", cleaned)
    return " ".join(cleaned.split()).strip()


def slug_from_title(title: str) -> str:
    """Generate a canonical lowercase ASCII kebab-case slug from a page title (max 60 chars)."""
    cleaned = _strip_markdown_inline(title)
    cleaned = _LEADING_DATE_RE.sub("", cleaned)
    cleaned = _LEADING_TYPE_RE.sub("", cleaned)
    cleaned = _TICKET_ID_RE.sub("", cleaned)
    cleaned = cleaned.replace("&", " and ")
    cleaned = cleaned.replace("'", "").replace("\u2019", "")
    ascii_text = unicodedata.normalize("NFKD", cleaned).encode("ascii", "ignore").decode("ascii")
    parts = [p for p in re.split(r"[^a-z0-9]+", ascii_text.lower()) if p]
    if not parts:
        return ""
    slug = "-".join(parts)
    if len(slug) > MAX_SLUG_CHARS:
        cut = slug[:MAX_SLUG_CHARS]
        if "-" in cut and slug[MAX_SLUG_CHARS:MAX_SLUG_CHARS + 1] not in ("", "-"):
            cut = cut.rsplit("-", 1)[0]
        slug = cut.rstrip("-")
    return slug


def _to_sentence_case(text: str) -> str:
    words = text.split()
    if not words:
        return ""
    out: list[str] = []
    for idx, token in enumerate(words):
        m = re.match(r"^([^A-Za-z0-9]*)([A-Za-z0-9][A-Za-z0-9'’.-]*)([^A-Za-z0-9]*)$", token)
        if not m:
            out.append(token)
            continue
        lead, core, trail = m.groups()
        low = core.lower()
        # Preserve acronyms (2+ uppercase letters like CPU, HTTP, PACT) and known proper nouns.
        if core in _PRESERVED_WORDS or low in _PRESERVED_LOWER:
            fixed = _PRESERVED_LOWER.get(low, core)
        elif len(core) >= 2 and core.isupper():
            fixed = core
        elif any(ch.isupper() for ch in core[1:]):
            # CamelCase / mixed-case identifier such as macOS, iOS, SQLite.
            fixed = core
        elif idx == 0:
            fixed = core[0].upper() + core[1:].lower()
        else:
            fixed = core.lower()
        out.append(f"{lead}{fixed}{trail}")
    result = " ".join(out)
    for needle, replacement in _PRESERVED_PHRASES:
        result = re.sub(rf"\b{re.escape(needle)}\b", replacement, result, flags=re.I)
    if result and result[0].islower():
        result = result[0].upper() + result[1:]
    return result


def suggest_fixed_title(raw_title: str) -> str:
    """Return a clean sentence-case title (<= 60 chars, no IDs, em-dashes, or ampersands)."""
    text = _strip_markdown_inline(raw_title)
    text = _LEADING_DATE_RE.sub("", text)
    text = _LEADING_TYPE_RE.sub("", text)
    text = _TICKET_ID_RE.sub("", text)
    # Clean orphaned separators after removing ticket IDs or dates.
    text = re.sub(r"^[\s:;—–|·/-]+", "", text)
    text = re.sub(r"[\s:;—–|·/-]+$", "", text)
    text = re.sub(r"\s*&\s*", " and ", text)
    if "—" in text or "–" in text:
        sep = ", " if ":" in text else ": "
        text = re.sub(r"\s*[—–]\s*", sep, text)
    text = " ".join(text.split()).strip()
    if not text:
        return "Untitled page"
    text = _to_sentence_case(text)
    if len(text) > MAX_TITLE_CHARS:
        cut = text[:MAX_TITLE_CHARS]
        if " " in cut and text[MAX_TITLE_CHARS:MAX_TITLE_CHARS + 1] not in ("", " "):
            cut = cut.rsplit(" ", 1)[0]
        text = cut.rstrip(" :;,-")
    return text


def _looks_title_case(text: str) -> bool:
    """True when >= 2 ordinary non-first words are capitalized (e.g. 'Complete Screen Inventory')."""
    masked = text
    for needle, _ in _PRESERVED_PHRASES:
        masked = re.sub(rf"\b{re.escape(needle)}\b", "", masked, flags=re.I)
    tokens = masked.split()
    if len(tokens) < 3:
        return False
    caps = 0
    for idx, token in enumerate(tokens):
        if idx == 0:
            continue
        m = re.match(r"^[^A-Za-z0-9]*([A-Za-z][A-Za-z0-9'’-]*)", token)
        if not m:
            continue
        core = m.group(1)
        if not core[0].isupper():
            continue
        # Ignore all-caps acronyms (CPU, API, PACT), single-letter words (I, A), and known proper nouns.
        if len(core) == 1 or core.isupper() or core in _PRESERVED_WORDS or core.lower() in _PRESERVED_LOWER:
            continue
        # Ignore words that start a new sentence after `.` / `?` / `!`.
        if tokens[idx - 1].endswith((".", "?", "!")):
            continue
        caps += 1
    return caps >= 2


def check_title(title: str, line: int) -> list[Issue]:
    """Enforce Nerve Center page title naming rules and suggest a fixed title on any violation."""
    clean = title.strip()
    if not clean:
        return []
    reasons: list[str] = []
    if "`" in clean or _RAW_ANGLE_TAG_RE.search(clean):
        reasons.append("keep code spans and raw tags out of the title")
    if _TICKET_ID_RE.search(clean):
        reasons.append("remove ticket or decision IDs (the ticket chip shows them)")
    if "—" in clean or "–" in clean or "&" in clean:
        reasons.append("avoid em-dashes and ampersands")
    if _LEADING_DATE_RE.match(clean) or _LEADING_TYPE_RE.match(clean):
        reasons.append("put dates and page types in front matter, not the title")
    if len(clean) > MAX_TITLE_CHARS:
        reasons.append(f"keep titles to {MAX_TITLE_CHARS} characters or fewer (currently {len(clean)})")
    if _looks_title_case(clean):
        reasons.append("use sentence case")
    if not reasons:
        return []
    suggested = suggest_fixed_title(clean)
    detail = "; ".join(reasons)
    return [Issue("title", line, f'{detail[0].upper() + detail[1:]}. Try: "{suggested}".')]


def check_heading(raw_line: str, line: int) -> list[Issue]:
    """Enforce clean sentence-case section headings with no inline code or raw tags."""
    match = re.match(r"^(#{2,6})\s+(.+?)\s*#*\s*$", raw_line)
    if not match:
        return []
    heading = match.group(2).strip()
    if not heading:
        return []
    out: list[Issue] = []
    if "`" in heading or _RAW_ANGLE_TAG_RE.search(heading):
        out.append(Issue("heading", line, "Keep code spans and raw tags out of headings. Use plain words instead."))
    elif _looks_title_case(heading):
        suggested = _to_sentence_case(heading)
        out.append(Issue("heading", line, f'Use sentence case for headings. Try: "{suggested}".'))
    return out


def check_slug(slug: str, title: str) -> list[Issue]:
    """Verify a page's file slug matches its title-generated slug (or collision suffix -2, -3...)."""
    expected = slug_from_title(title)
    if not expected:
        return []
    clean = str(slug or "").strip().removesuffix(".md").lower()
    if clean == expected:
        return []
    # Allow collision-disambiguated slugs like `<expected>-2` generated by Lens on duplicate titles.
    suffix_match = re.fullmatch(r"(.+)-([2-9][0-9]*)", clean)
    if suffix_match:
        base_part, num = suffix_match.groups()
        trimmed = expected[: MAX_SLUG_CHARS - len(num) - 1].rstrip("-")
        if base_part == trimmed:
            return []
    return [Issue(
        "slug",
        1,
        f'File name "{clean}" does not match the title. Omit the slug or use "{expected}" (generated from the title).',
    )]


def check_decision_links(text: str) -> str | None:
    """Return a refusal message if a Decision references a plan/doc via a bare path instead of lens://."""
    value = str(text or "")
    if _DECISION_BARE_DOC_PATH_RE.search(value):
        return (
            "Link plans and documents with lens://project/<project_id>/<kind>/<slug> "
            "instead of a bare file path."
        )
    return None


@dataclass(frozen=True)
class Issue:
    rule: str
    line: int
    message: str
    level: str = "error"

    def __str__(self):
        return f"{self.rule}, line {self.line} — {self.message}"


def check_message(kind: str, text: str) -> list[Issue]:
    issues = []
    if not text.strip():
        return [Issue("required", 1, "Give the ticket a title." if kind == "ticket" else "Write the update.")]
    if kind == "ticket":
        if re.search(r"\b(?:T|TH|D)-\d+\b", text, re.I) or _PATH.search(text):
            issues.append(Issue("title", 1, "Put references and file paths in the description and use a plain title."))
    elif kind == "update":
        if (len(text.splitlines()) > 8 or len(text.split()) > 120) and not _LINK.search(text):
            issues.append(Issue("length", 1, "Keep the update to eight lines and 120 words, or link the longer document."))
        if re.search(r"\burgent\b", text, re.I) and not re.search(r"\b(because|blocks?|risk|deadline|by|before|due)\b", text, re.I):
            issues.append(Issue("urgency", 1, "Explain what is blocked or when the deadline falls."))
        if re.search(r"\b(?:ask|cc|ping)\s+[a-z]", text, re.I):
            issues.append(Issue("mentions", 1, "Use @name to notify the person.", "warning"))
        if re.search(r"\b(?:ticket|issue)\s+#?\d+\b", text, re.I):
            issues.append(Issue("prefix", 1, "Use T-123 for a ticket reference.", "warning"))
        if _PATH.search(text):
            issues.append(Issue("link", 1, "Use [description](path) to make this a readable link.", "warning"))
    if re.search(r"\b(?:WIP|AFAIK|LGTM|RCA|YMMV)\b", text):
        issues.append(Issue("language", 1, "Write out the abbreviation for readers who may be unfamiliar.", "warning"))
    return issues


def require_message(kind: str, text: str) -> None:
    errors = [str(i) for i in check_message(kind, text) if i.level == "error"]
    if errors:
        raise ValueError("\n".join(errors))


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


def _valid_range(props: dict[str, str], sources: Mapping[str, Path]) -> bool:
    raw = props.get("path", "")
    source = props.get("source")
    if not source and len(sources) == 1:
        source = next(iter(sources))
    start, end = props.get("start", ""), props.get("end", "")
    if (source not in sources or not re.fullmatch(r"[1-9][0-9]{0,6}", start)
            or not re.fullmatch(r"[1-9][0-9]{0,6}", end) or int(start) > int(end)):
        return False
    relative = PurePosixPath(raw)
    if not raw or relative.is_absolute() or "\\" in raw or any(part.startswith(".") for part in relative.parts):
        return False
    try:
        root = Path(sources[source]).resolve(strict=True)
        path = root.joinpath(*relative.parts)
        if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > _LIMIT:
            return False
        with path.open("r", encoding="utf-8") as stream:
            return any(n == int(end) for n, _ in enumerate(stream, 1))
    except (OSError, ValueError, RuntimeError):
        return False


def _props(name, raw, line, plugins, sources, resolver):
    if name not in PROPS:
        return Issue("component", line, f"{name} has no reviewed renderer. Request review or use Markdown.")
    attrs = {}
    cursor = 0
    while cursor < len(raw.rstrip()):
        found = _ATTR.match(raw, cursor)
        if not found:
            return Issue("props", line, f'Use quoted properties on {name}, for example id="T-1".')
        prop, first, second = found.groups()
        if prop in attrs or prop not in PROPS[name] | {"version"}:
            return Issue("props", line, f"Remove the duplicate or unsupported property {prop} on {name}.")
        attrs[prop] = first if first is not None else second
        cursor = found.end()
    if attrs.get("version", "1") != "1":
        return Issue("version", line, f"Use the reviewed version 1 of {name}.")
    if name in {"Decision", "Ticket"}:
        if "action-board" not in plugins:
            return Issue("plugins", line, "Declare action-board in the plugins header.")
        ref = attrs.get("id", "")
        prefix = "D" if name == "Decision" else "T"
        if not re.fullmatch(prefix + r"-[1-9][0-9]{0,15}", ref) or (resolver and not resolver(ref)):
            return Issue("reference", line, f"Use an existing {name.lower()} from this project, such as {prefix}-1.")
    if name == "CodeTrace" and not _valid_range(attrs, sources):
        return Issue("range", line, 'Select a linked source and real path with lines start="1" end="2".')
    return None


def _label(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip())
            and not re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", value))


def _document_shape(tag, props):
    if tag == "NerveCenter.Steps":
        rows = props["items"]
        return (isinstance(rows, list) and 1 <= len(rows) <= 32
                and all(isinstance(row, list) and len(row) == 2
                        and _label(row[0], 120) and _label(row[1], 1024) for row in rows))
    if tag == "NerveCenter.Reference":
        return _label(props["title"], 240) and _label(props["section"], 80)
    labels = props["sessions"]
    return (_label(props["example"], 80) and isinstance(labels, list)
            and len(labels) == 2 and all(_label(item, 80) for item in labels))


def _document_component(source, offset, number, tag, header, plugins, allowed):
    """Consume one complete stand-alone tag. Only JSON strings and label arrays are data."""
    invalid = Issue("props", number, f"Check the JSON values and use a self-closing {tag} on its own line.")
    start_of_tag = offset
    names = _DOCUMENT_COMPONENTS[tag]
    props = {}
    decoder = json.JSONDecoder()
    for _ in names:
        attr = _JSON_ATTRIBUTE.match(source, offset)
        if not attr or attr[1] not in names or attr[1] in props:
            return number, invalid
        start = attr.end()
        raw = source[start:start + 16385]
        try:
            value, end = decoder.raw_decode(raw, len(raw) - len(raw.lstrip(" \t\r\n")))
        except (ValueError, RecursionError):
            return number, invalid
        close = _JSON_END.match(raw, end)
        if not close or len(raw[:close.end()-1].encode("utf-8")) > 16384:
            return number, invalid
        props[attr[1]] = value
        offset = start + close.end()
    finish = _DOCUMENT_END.match(source, offset)
    if not finish:
        return number, invalid
    last = number + source.count("\n", start_of_tag, finish.end() - 1)
    provider = tag.partition(".")[0]
    if tag not in allowed:
        return last, Issue("component", number, f"{tag} is not approved for this template.")
    if provider not in plugins:
        return last, Issue("plugins", number, f"Declare {provider} in the plugins header.")
    if tag == "Nexus.IdentityMap" and header.get("example") != "true":
        return last, Issue("component", number, "Use the identity illustration only on pages marked example: true.")
    return last, None if _document_shape(tag, props) else invalid


def _plugin_handle(tag: str):
    match = _PLUGIN_TAG.fullmatch(tag)
    if match and "--" not in tag and not any(part.endswith("-") for part in match.groups()):
        return "lens." + match[1]
    return None


def _plugin_block(lines, number, plugins, allowed, nested):
    """Check inert v1 scalars only. The installed manifest and grants belong to the host."""
    tag = lines[number - 1].strip()[3:]
    provider = _plugin_handle(tag)
    problem = None
    if nested or not provider:
        problem = Issue("component", number, "Use a standalone :::lens.plugins.<plugin>.<component> block.")
    elif provider not in plugins:
        problem = Issue("plugins", number, f"Declare {provider} in the plugins header.")
    elif allowed is not None and tag not in allowed:
        problem = Issue("component", number, f"{tag} is not approved for this template.")
    seen = set()
    depth = 0
    for index in range(number, len(lines)):
        raw = lines[index]
        if _PLUGIN_END.fullmatch(raw):
            if depth == 0:
                if "version" not in seen and problem is None:
                    problem = Issue("version", number, "Pin the component with version: 1.")
                return index + 1, problem
            depth -= 1
        elif _PLUGIN_START.match(raw):
            depth += 1
        if not raw.strip() or problem:
            continue
        pair = re.fullmatch(r"([a-z]+):[ \t]*([a-z0-9]+)[ \t]*", raw)
        if (not pair or pair[1] in seen or pair[1] not in _PLUGIN_FIELDS
                or not re.fullmatch(_PLUGIN_FIELDS[pair[1]], pair[2])):
            problem = Issue("props", index + 1,
                            "Use each v1 field once. Check version, limit (1–20), state and period (now).")
        else:
            seen.add(pair[1])
    return len(lines), Issue("component", number, "Close the plugin block with :::.")


def _local_attrs(raw: str, tag: str) -> dict[str, str] | None:
    """One complete tag with unique double-quoted attributes. No JSX grammar."""
    line = raw.strip(" \t")
    opening = "<" + tag
    closing = ">" if tag == "PageComponent" else "/>"
    if not line.startswith(opening) or not line.endswith(closing):
        return None
    end = len(line) - len(closing)
    cursor = len(opening)
    attrs = {}
    while match := _LOCAL_ATTR.match(line, cursor, end):
        if len(attrs) >= 10 or match[1] in attrs:
            return None
        attrs[match[1]] = match[2]
        cursor = match.end()
    return attrs if not line[cursor:end].strip(" \t") else None


def _local_text(value: str) -> bool:
    return _label(value, 256) and not re.search(r"[<>{}\x60]", value)


def _local_component(lines, number, tag, definitions, allowed, nested):
    """Validate a local v1 composition without evaluating or expanding it."""
    end = number
    if tag == "PageComponent":
        # Skip the entire definition, including any invalid nested action.
        end = next((n + 1 for n in range(number, len(lines))
                    if lines[n].strip(" \t") == "</PageComponent>"), len(lines) + 1)
    if nested or tag not in allowed:
        return end, Issue("component", number, f"{tag} must be an allowed top-level component.")
    attrs = _local_attrs(lines[number - 1], tag)
    if not attrs or not re.fullmatch(r"[A-Z][A-Za-z0-9]{0,47}", attrs.get("name", "")):
        return end, Issue("props", number, f'Use one {tag} tag with double-quoted fields and a name such as "Handoff".')
    name = attrs["name"]
    if attrs.get("version") != "1":
        return end, Issue("version", number, f'Pin {name} with version="1".')
    if tag == "Local":
        if name not in definitions:
            return end, Issue("component", number, f"Define {name} on this page before using it.")
        inputs = definitions[name]
        if set(attrs) - {"name", "version"} != inputs or not all(_local_text(attrs[key]) for key in inputs):
            return end, Issue("props", number, f"Supply exactly the declared inputs for {name} as plain text.")
        return end, None

    if end > len(lines):
        return end, Issue("component", number, "Close the definition with </PageComponent>.")
    if name in definitions:
        return end, Issue("component", number, f"Define {name} only once per page.")
    if set(attrs) != _LOCAL_RESERVED or attrs["source"] != "page":
        return end, Issue("props", number, 'Declare only name, version, source="page" and inputs.')
    keys = [key.strip(" \t") for key in attrs["inputs"].split(",", 8)]
    inputs = set(keys)
    if (not 1 <= len(keys) <= 8 or len(inputs) != len(keys) or inputs & _LOCAL_RESERVED
            or not all(re.fullmatch(r"[a-z][a-z0-9_]{0,31}", key) for key in inputs)):
        return end, Issue("props", number, "Declare 1–8 distinct lowercase input names.")
    if not 1 <= end - number - 1 <= 8:
        return end, Issue("component", number, "Use 1–8 child lines in a page component.")
    used = set()
    for index in range(number, end - 1):
        line = lines[index]
        if "StageTrack" in allowed and _local_attrs(line, "StageTrack") == {}:
            continue
        props = _local_attrs(line, "BottomLine")
        if "BottomLine" not in allowed or not props or set(props) != {"text"}:
            return end, Issue("component", index + 1, "Use only BottomLine with text or an empty StageTrack.")
        value = props["text"]
        if (not _label(value, 256) or "${" in value
                or not _local_text(_LOCAL_PLACEHOLDER.sub("x", value))):
            return end, Issue("props", index + 1, "Use plain text and only declared {{input}} placeholders.")
        used.update(_LOCAL_PLACEHOLDER.findall(value))
        if not used <= inputs:
            return end, Issue("props", index + 1, "Declare every {{input}} in the definition.")
    if used != inputs:
        return end, Issue("props", number, "Use each declared input in a BottomLine.")
    definitions[name] = inputs
    return end, None


def _column_width(text: str) -> int:
    col = 0
    for ch in text:
        col += (4 - (col % 4)) if ch == "\t" else 1
    return col


def _leading_indent(text: str) -> int:
    col = 0
    for ch in text:
        if ch == " ":
            col += 1
        elif ch == "\t":
            col += 4 - (col % 4)
        else:
            break
    return col


def _strip_blockquote_prefix(raw_line: str) -> tuple[int, str]:
    depth = 0
    rest = raw_line
    while True:
        match = re.match(r"^[ \t]*>[ \t]?", rest)
        if not match:
            break
        depth += 1
        rest = rest[match.end():]
    return depth, rest


class _ListContext:
    """Tracks whether the current Markdown line is inside a list item."""

    def __init__(self) -> None:
        # Each entry is (blockquote_depth, marker_indent, content_indent).
        self._stack: list[tuple[int, int, int]] = []
        self._after_blank = False

    def reset(self) -> None:
        self._stack.clear()
        self._after_blank = False

    def note_skipped_lines(self, skipped: list[str]) -> None:
        """Account for skipped lines such as fenced code or plugin blocks."""
        fence = ""
        plugin_depth = 0
        for raw in skipped:
            stripped = raw.lstrip()
            if fence:
                if re.fullmatch(re.escape(fence[0]) + "{" + str(len(fence)) + r",}\s*", stripped):
                    fence = ""
                continue
            if plugin_depth:
                if _PLUGIN_END.fullmatch(raw):
                    plugin_depth -= 1
                continue
            if not raw.strip():
                self._after_blank = True
                continue
            q_depth, rest = _strip_blockquote_prefix(raw)
            indent = _leading_indent(rest)
            while self._stack and (
                q_depth < self._stack[-1][0] or indent < self._stack[-1][2]
            ):
                self._stack.pop()
            self._after_blank = False
            if _PLUGIN_START.match(raw):
                plugin_depth += 1
            elif start := re.match(r"([~]{3,}|[\x60]{3,})", rest.lstrip()):
                fence = start.group(1)

    def advance(self, raw_line: str) -> bool:
        q_depth, rest = _strip_blockquote_prefix(raw_line)
        stripped = rest.strip()
        if not stripped:
            self._after_blank = True
            return False
        while self._stack and q_depth < self._stack[-1][0]:
            self._stack.pop()
        if _THEMATIC_BREAK_OR_HEADING_RE.match(stripped):
            self.reset()
            return False
        if match := _LIST_ITEM_RE.match(rest):
            marker_indent = _column_width(match.group(1))
            content_indent = _column_width(match.group(0))
            while (
                self._stack
                and self._stack[-1][0] == q_depth
                and self._stack[-1][1] >= marker_indent
            ):
                self._stack.pop()
            self._stack.append((q_depth, marker_indent, content_indent))
            self._after_blank = False
            return True
        indent = _leading_indent(rest)
        if self._after_blank:
            while self._stack and (
                self._stack[-1][0] != q_depth or indent < self._stack[-1][2]
            ):
                self._stack.pop()
            self._after_blank = False
            return bool(self._stack)
        while self._stack and (
            self._stack[-1][0] != q_depth or indent <= self._stack[-1][1]
        ):
            self._stack.pop()
        return bool(self._stack)


def _rows(lines, first):
    """Omit code examples from the tag and heading grammar while keeping locations."""
    fence = ""
    plugin_depth = 0
    for number, line in enumerate(lines[first:], first + 1):
        stripped = line.lstrip()
        if fence:
            if re.fullmatch(re.escape(fence[0]) + "{" + str(len(fence)) + r",}\s*", stripped):
                fence = ""
            continue
        if _PLUGIN_START.match(line):
            if not plugin_depth:
                yield number, line
            plugin_depth += 1
            continue
        if plugin_depth:
            if _PLUGIN_END.fullmatch(line):
                plugin_depth -= 1
            continue
        start = re.match(r"([~]{3,}|[\x60]{3,})", stripped)
        if start:
            fence = start.group(1)
            continue
        yield number, re.sub(r"(\x60+)[^\x60]*\1", "", line)


def local_template_lines(lines: list[str]) -> set[int]:
    """Zero-based lines where {{name}} belongs to a local declaration."""
    protected = set()
    inside = False
    for number, line in _rows(lines, 0):
        if re.match(r"^[ \t]*<PageComponent[ \t]", line):
            inside = True
        if inside:
            protected.add(number - 1)
            if line.strip() == "</PageComponent>":
                inside = False
    return protected


def _file_exists_in_sources(raw_target: str, sources: Mapping[str, Path]) -> bool:
    cleaned = raw_target.split("#", 1)[0]
    cleaned = re.sub(r":\d+(?::\d+)?$", "", cleaned).strip()
    if not cleaned:
        return True
    rel = PurePosixPath(cleaned)
    if rel.is_absolute() or "\\" in cleaned or any(part == ".." for part in rel.parts):
        return False
    for root in sources.values():
        try:
            resolved_root = Path(root).resolve(strict=True)
            candidate = resolved_root.joinpath(*rel.parts)
            if candidate.resolve(strict=True) == candidate and candidate.exists():
                return True
        except (OSError, ValueError, RuntimeError):
            continue
    return False


def parse_symbol_uri(raw: str) -> tuple[str, str | None, str | None, str] | None:
    """Parse ``lens://project/<id>/symbol/<name>``, ``.../symbol/<repo>/<name>``, or
    ``.../symbol/<path>#<name>`` -> ``(project_id, repo, path, name)``."""
    trimmed = str(raw or "").strip().rstrip(".,;:!?")
    if not trimmed.lower().startswith("lens://project/") or "?" in trimmed:
        return None
    rest = trimmed[len("lens://project/"):]
    hash_idx = rest.find("#")
    base = rest[:hash_idx] if hash_idx >= 0 else rest
    frag = rest[hash_idx + 1:] if hash_idx >= 0 else None
    parts = base.split("/")
    if len(parts) < 3 or parts[1].lower() != "symbol":
        return None
    project_id = parts[0]
    if not _SYMBOL_PROJECT_ID.fullmatch(project_id) or project_id in (".", ".."):
        return None
    tail = parts[2:]
    if frag is not None:
        rel_path = "/".join(tail)
        if not rel_path or ".." in tail or any(seg in ("", ".") for seg in tail):
            return None
        if not _SYMBOL_REL_PATH.fullmatch(rel_path) or not _SYMBOL_NAME.fullmatch(frag):
            return None
        return project_id, None, rel_path, frag
    if len(tail) == 1:
        name = tail[0]
        if not _SYMBOL_NAME.fullmatch(name):
            return None
        return project_id, None, None, name
    if len(tail) == 2:
        repo, name = tail
        if not _SYMBOL_REPO_NAME.fullmatch(repo) or repo in (".", "..") or not _SYMBOL_NAME.fullmatch(name):
            return None
        return project_id, repo, None, name
    return None


def check_symbol_references(
    raw_line: str,
    number: int,
    resolve_symbol: Callable[[str | None, str, str | None, str | None], bool] | None = None,
) -> list[Issue]:
    """Validate explicit symbol URIs and ``symbol:...`` references on one line."""
    found: list[Issue] = []
    lower = raw_line.lower()
    if "lens://project/" in lower and "/symbol/" in lower:
        for match in _SYMBOL_URI_CANDIDATE.finditer(raw_line):
            token = match.group(0).rstrip(".,;:!?")
            if "<" in token or ">" in token:
                continue
            parsed = parse_symbol_uri(token)
            if parsed is None:
                found.append(Issue(
                    "symbol",
                    number,
                    f'Invalid symbol link "{token}". Use lens://project/<project_id>/symbol/<name>, '
                    "lens://project/<project_id>/symbol/<repo>/<name>, or lens://project/<project_id>/symbol/<path>#<name>.",
                ))
                continue
            pid, repo, rel_path, name = parsed
            if resolve_symbol is not None and not resolve_symbol(pid, name, repo, rel_path):
                where = f' in "{rel_path}"' if rel_path else (f' in repository "{repo}"' if repo else "")
                found.append(Issue(
                    "symbol",
                    number,
                    f'Symbol "{name}"{where} could not be resolved in project "{pid}".',
                ))
    if "symbol:" in raw_line:
        for match in _SYMBOL_SHORTHAND.finditer(raw_line):
            rel_path = match.group(1)
            name = (match.group(2) or match.group(4) or "").strip().rstrip(".,;:!?")
            repo = match.group(3)
            if rel_path and (".." in rel_path.split("/") or rel_path.startswith("/")):
                found.append(Issue("symbol", number, f'Invalid symbol path "{rel_path}".'))
                continue
            if not name:
                continue
            if resolve_symbol is not None and not resolve_symbol(None, name, repo, rel_path):
                where = f' in "{rel_path}"' if rel_path else (f' in repository "{repo}"' if repo else "")
                found.append(Issue(
                    "symbol",
                    number,
                    f'Symbol "{name}"{where} could not be resolved in this project\'s linked repositories.',
                ))
    return found


def check_page(content: str, *, sources: Mapping[str, Path] | None = None,
               resolve_ref: Callable[[str], bool] | None = None,
               resolve_inline_ref: Callable[[str], bool] | None = None,
               resolve_page: Callable[[str, str, str], bool] | None = None,
               resolve_commit: Callable[[str | None, str, str | None], bool] | None = None,
               resolve_symbol: Callable[[str | None, str, str | None, str | None], bool] | None = None,
               strict: bool = False,
               starter_id: str | None = None,
               slug: str | None = None,
               page_kind: str | None = None,
               advisory: bool = False) -> list[Issue]:
    if starter_id is not None:
        if not TEMPLATE_ID.fullmatch(starter_id):
            return [Issue("name", 1, "Use a template name with 1–64 lowercase letters, digits and hyphens.")]
        if len(content.encode("utf-8")) > TEMPLATE_MAX_BYTES:
            return [Issue("size", 1, "Reduce the template to at most 256 KiB.")]
        source_lines = content.splitlines(keepends=True)
        protected = local_template_lines(source_lines)
        content = "".join(line if i in protected else _LOCAL_PLACEHOLDER.sub("Example", line)
                          for i, line in enumerate(source_lines))
        strict = True
    if len(content.encode("utf-8")) > _LIMIT:
        return [Issue("size", 1, "Split this document into pages of at most 2 MiB.")]
    header = _document_header(content)
    raw = header.get("plugins", [])
    plugins = raw if isinstance(raw, list) else [p.strip() for p in raw.split(",")]
    template = header.get("template")
    if template is not None and not isinstance(template, str):
        return [Issue("template", 2, "Name one template in the header.")]
    required = header.get("required_sections", [])
    if not isinstance(required, list):
        return [Issue("sections", 1, "Declare required_sections as a list of section names.")]
    supported = PROPS.keys() | _DOCUMENT_COMPONENTS.keys() | {"PageComponent", "Local"}
    allowed = header.get("allowed_components", list(supported))
    if not isinstance(allowed, list) or any(tag not in supported and not _plugin_handle(tag) for tag in allowed):
        return [Issue("component", 1, "Declare allowed_components as a list of reviewed component names.")]
    strict = strict or bool(template)
    lines = content.splitlines()
    problems: list[Issue] = []
    warnings: list[Issue] = []
    headings: set[str] = set()
    h2_order: list[tuple[str, int]] = []
    raw_fm_title = header.get("title")
    fm_title = raw_fm_title.strip() if isinstance(raw_fm_title, str) else ""
    fm_title_line = 2
    h1_title: str | None = None
    h1_line: int | None = None
    start = 0
    if lines and lines[0].strip() == "---":
        start = next((n for n, s in enumerate(lines[1:], 2) if s.strip() == "---"), 0)
        if not start and (strict or any(s.startswith("template:") for s in lines)):
            problems.append(Issue("header", 1, "Close the header with ---."))
        elif start:
            for idx in range(1, start - 1):
                if re.match(r"^\s*title\s*:", lines[idx], re.I):
                    fm_title_line = idx + 1
                    break
    stack = []
    definitions: dict[str, set[str]] = {}
    columns = None
    # Keep exact line coordinates for multiline JSON. Legacy one-line tags retain
    # their existing parser and permissions.
    skip_to = 0
    offsets = []
    if "<NerveCenter." in content or "<Nexus." in content:
        normalized = "\n".join(lines)
        pos = 0
        for text in lines:
            offsets.append(pos)
            pos += len(text) + 1

    current_h2 = ""
    has_opening_prose = False
    is_plan_page = page_kind == "plans" or str(header.get("section") or "").strip().lower() == "plans"
    decision_section_has_card = False
    decision_section_has_table = False
    decision_section_has_a = 0
    decision_section_has_b = 0
    para_lines: list[str] = []
    para_start = 0
    para_in_tech = False

    def flush_paragraph() -> None:
        nonlocal para_lines, para_start, para_in_tech, has_opening_prose
        if not para_lines:
            return
        joined = " ".join(part.strip() for part in para_lines if part.strip())
        if not current_h2 and joined:
            has_opening_prose = True
        if starter_id is None and joined and not para_in_tech:
            code_spans = _INLINE_CODE_RE.findall(joined)
            if len(code_spans) > 3:
                problems.append(Issue(
                    "references",
                    para_start,
                    f"Too many inline code spans in one paragraph ({len(code_spans)}). "
                    "Write plain words and move technical identifiers to a closing Technical details section.",
                ))
            if _BARE_LOCAL_PATH_RE.search(joined):
                problems.append(Issue(
                    "references",
                    para_start,
                    "Use a lens://project/<id>/<kind>/<slug> link or a workspace-relative file reference "
                    "instead of a raw local path.",
                ))
            if (advisory or page_kind in ("plans", "reports", "docs")) and len(joined.split()) > 120:
                warnings.append(Issue(
                    "style",
                    para_start,
                    "This paragraph is over 120 words. Split it into shorter plain paragraphs with the conclusion first.",
                    "warning",
                ))
        para_lines = []
        para_start = 0

    def flush_decision_section() -> None:
        nonlocal decision_section_has_card, decision_section_has_table, decision_section_has_a, decision_section_has_b
        if (
            starter_id is None
            and is_plan_page
            and current_h2 in _DECISION_SECTIONS
            and decision_section_has_a
            and decision_section_has_b
            and not decision_section_has_card
            and not decision_section_has_table
        ):
            problems.append(Issue(
                "decision",
                min(decision_section_has_a, decision_section_has_b),
                'Use a live <Decision id="D-nnn" /> card (with plugins: [action-board]) '
                "instead of a plain Markdown A/B question.",
            ))
        decision_section_has_card = False
        decision_section_has_table = False
        decision_section_has_a = 0
        decision_section_has_b = 0

    list_ctx = _ListContext()
    prev_number = start
    for number, line in _rows(lines, start):
        if number > prev_number + 1:
            list_ctx.note_skipped_lines(lines[prev_number:number - 1])
        prev_number = number
        if number <= skip_to:
            list_ctx.note_skipped_lines([lines[number - 1]])
            continue
        if len(problems) >= 20:
            break
        raw_line = lines[number - 1]
        in_list_item = list_ctx.advance(raw_line)
        if local := _LOCAL_START.match(raw_line):
            flush_paragraph()
            skip_to, issue = _local_component(lines, number, local[1], definitions, allowed, bool(stack))
            if issue:
                problems.append(issue)
            columns = None
            continue
        if _PLUGIN_START.match(raw_line):
            flush_paragraph()
            skip_to, issue = _plugin_block(lines, number, plugins, header.get("allowed_components"), bool(stack))
            if issue:
                problems.append(issue)
            columns = None
            continue
        if offsets and not stack and (tag := _DOCUMENT_START.match(raw_line)):
            flush_paragraph()
            skip_to, issue = _document_component(
                normalized, offsets[number - 1] + tag.end(), number, tag[1], header, plugins, allowed,
            )
            if issue:
                problems.append(issue)
            columns = None
            continue
        if m_h1 := re.match(r"^#\s+(.+?)\s*#*\s*$", raw_line):
            flush_paragraph()
            if h1_title is None:
                h1_title = m_h1.group(1).strip()
                h1_line = number
            continue
        if re.match(r"^#{2,6}\s+", raw_line):
            flush_paragraph()
            if raw_line.startswith("## "):
                flush_decision_section()
                current_h2 = raw_line[3:].strip().lower()
                headings.add(current_h2)
                h2_order.append((current_h2, number))
            if starter_id is None:
                problems.extend(check_heading(raw_line, number))
            continue
        if strict and (re.match(r"\s*(?:import|export)\s+", line)
                       or re.search(r"</?[a-z][\w-]*(?:\s|/?>)|\{[^{}]*\}", line)):
            problems.append(Issue("markup", number, "Use Markdown or a reviewed component. Put code in a fenced block."))
        stripped = line.strip()
        raw_stripped = raw_line.strip()
        if stripped.startswith("|") and stripped.endswith("|") and len(stripped) > 1:
            flush_paragraph()
            if current_h2 in _DECISION_SECTIONS:
                decision_section_has_table = True
            cells = len(re.split(r"(?<!\\)\|", stripped[1:-1]))
            if columns is not None and columns != cells:
                problems.append(Issue("table", number, f"Use {columns} cells to match the table header."))
            columns = columns or cells
        else:
            columns = None
            if not raw_stripped or raw_stripped.startswith(("<!--", ">", "---", "***")) or _TAG.match(raw_stripped):
                flush_paragraph()
            elif re.match(r"^(?:[-*+]|\d+[.)])\s+", raw_stripped):
                flush_paragraph()
                para_start = number
                para_in_tech = current_h2 in _TECHNICAL_SECTIONS
                para_lines = [raw_stripped]
            else:
                if not para_lines:
                    para_start = number
                    para_in_tech = current_h2 in _TECHNICAL_SECTIONS
                para_lines.append(raw_stripped)

        if current_h2 in _DECISION_SECTIONS and is_plan_page:
            if "<Decision" in line and not in_list_item:
                decision_section_has_card = True
            if re.search(r"(?:^|\s)(?:\(a\)|option\s+a\b)", line, re.I):
                decision_section_has_a = decision_section_has_a or number
            if re.search(r"(?:^|\s)(?:\(b\)|option\s+b\b)", line, re.I):
                decision_section_has_b = decision_section_has_b or number

        # Resolvable references (lens:// pages, commit/symbol links, inline T-/D- refs, workspace-relative file links).
        if starter_id is None:
            problems.extend(check_commit_references(lines[number - 1], number, resolve_commit))
            problems.extend(check_symbol_references(raw_line, number, resolve_symbol))
            if resolve_page is not None:
                for uri_match in _LENS_PAGE_URI_RE.finditer(raw_line):
                    pid, target_kind, target_slug = uri_match.groups()
                    if not resolve_page(pid, target_kind, target_slug):
                        problems.append(Issue(
                            "reference",
                            number,
                            f"Linked page lens://project/{pid}/{target_kind}/{target_slug} does not exist.",
                        ))
            if resolve_inline_ref is not None:
                # Skip IDs already inside <Ticket ...> / <Decision ...> tags checked below.
                plain_for_refs = _TAG.sub("", line)
                for ref_match in _INLINE_REF_RE.finditer(plain_for_refs):
                    ref_token = ref_match.group(1)
                    if not resolve_inline_ref(ref_token):
                        problems.append(Issue(
                            "reference",
                            number,
                            f"Reference {ref_token} could not be found in Lens.",
                        ))
            if sources:
                for link_match in _MD_LINK_RE.finditer(raw_line):
                    target = link_match.group(1).strip()
                    if (
                        not target
                        or target.startswith(("#", "http://", "https://", "lens://", "mailto:", "file://", "assets/", "./assets/", "../"))
                        or "://" in target
                    ):
                        continue
                    if not _file_exists_in_sources(target, sources):
                        problems.append(Issue(
                            "reference",
                            number,
                            f'Linked file "{target}" could not be found in the project repositories.',
                        ))
        cursor = 0
        while match := _TAG.search(line, cursor):
            name = match.group(1)
            is_closing = line[match.start() + 1] == "/"
            if not is_closing and name == "Decision" and in_list_item:
                problems.append(Issue("decision", number, _DECISION_IN_LIST_MESSAGE))
            end = line.find(">", match.end())
            if end == -1:
                problems.append(Issue("component", number, f"Finish the {name} tag on this line."))
                break
            cursor = end + 1
            raw = line[match.end():end].rstrip()
            if is_closing:
                if raw or not stack or stack[-1][0] != name:
                    problems.append(Issue("component", number, f"Match the {name} closing tag to its opening tag."))
                else:
                    stack.pop()
                continue
            if name not in allowed:
                problem = Issue("component", number, f"{name} is not approved for this template. Use Markdown instead.")
            else:
                problem = _props(name, raw.removesuffix("/"), number, plugins, sources or {}, resolve_ref)
            if problem:
                problems.append(problem)
            if not raw.endswith("/"):
                stack.append((name, number))
    flush_paragraph()
    flush_decision_section()
    if stack:
        problems.append(Issue("component", stack[-1][1], f"Close <{stack[-1][0]}>."))
    if strict and not (fm_title or h1_title):
        problems.append(Issue("title", start + 1, "Start the page with # Title or set title: in front matter."))
    if fm_title and h1_title and fm_title != h1_title:
        problems.append(Issue(
            "title",
            h1_line or (start + 1),
            "Front matter title and # heading do not match. Match them or omit the duplicate # heading.",
        ))
    effective_title = fm_title or (h1_title or "")
    effective_title_line = fm_title_line if fm_title else (h1_line or (start + 1))
    if starter_id is None and effective_title:
        problems.extend(check_title(effective_title, effective_title_line))
        if slug:
            problems.extend(check_slug(slug, effective_title))
    for heading in dict.fromkeys([*HEADINGS.get(template, ((), ()))[0], *required]):
        if heading.lower() not in headings:
            problems.append(Issue("sections", start + 1, f"Add the section ## {heading}."))

    # Advisory hints (warnings only, never block save).
    if starter_id is None and (advisory or page_kind in ("plans", "reports", "docs")):
        effective_kind = page_kind
        if not effective_kind:
            sec = str(header.get("section") or "").strip().lower()
            effective_kind = "plans" if sec == "plans" else ("reports" if sec in ("reports", "rcas") else "docs")
        if effective_kind == "reports" and template != "report-24h":
            first_evidence = next(((name, ln) for name, ln in h2_order if name in _REPORT_EVIDENCE_HEADINGS), None)
            first_summary = next(((name, ln) for name, ln in h2_order if name == "summary"), None)
            first_lead = next(((name, ln) for name, ln in h2_order if name in _REPORT_LEAD_HEADINGS), None)
            if not (headings & _REPORT_LEAD_HEADINGS):
                warnings.append(Issue(
                    "structure",
                    start + 1,
                    "Consider starting a report with ## Summary, ## Findings, ## Fix order, and ## Evidence.",
                    "warning",
                ))
            elif first_evidence is not None and (
                (first_summary is not None and first_evidence[1] < first_summary[1])
                or (first_lead is not None and first_evidence[1] < first_lead[1])
            ):
                warnings.append(Issue(
                    "structure",
                    first_evidence[1],
                    "Start reports with ## Summary, then ## Findings and ## Fix order, and place ## Evidence at the bottom.",
                    "warning",
                ))
        elif effective_kind == "plans" and not (headings & {"goal", "goals", "approach", "summary"}):
            warnings.append(Issue(
                "structure",
                start + 1,
                "Consider structuring a plan with ## Goal, ## Approach, ## Steps, and ## Open questions.",
                "warning",
            ))
        elif effective_kind == "docs" and not has_opening_prose and not (headings & {"what it is", "overview", "summary", "how to use it"}):
            warnings.append(Issue(
                "structure",
                start + 1,
                "Consider structuring a document with ## What it is, ## How to use it, and ## Details.",
                "warning",
            ))
    return [*problems[:20], *warnings[:10]]


def check_rename(
    content: str,
    *,
    starter_id: str | None = None,
    slug: str | None = None,
) -> list[Issue]:
    """Validate only title, title-mismatch, and slug rules during a page rename.

    Legacy body lines (old headings, inline code spans, raw paths, etc.) are
    intentionally skipped so pre-standard pages can be renamed cleanly without
    rewriting their body.
    """
    if starter_id is not None:
        if not TEMPLATE_ID.fullmatch(starter_id):
            return [Issue("name", 1, "Use a template name with 1–64 lowercase letters, digits and hyphens.")]
        if len(content.encode("utf-8")) > TEMPLATE_MAX_BYTES:
            return [Issue("size", 1, "Reduce the template to at most 256 KiB.")]
    if len(content.encode("utf-8")) > _LIMIT:
        return [Issue("size", 1, "Split this document into pages of at most 2 MiB.")]
    header = _document_header(content)
    lines = content.splitlines()
    raw_fm_title = header.get("title")
    fm_title = raw_fm_title.strip() if isinstance(raw_fm_title, str) else ""
    fm_title_line = 2
    start = 0
    if lines and lines[0].strip() == "---":
        start = next((n for n, s in enumerate(lines[1:], 2) if s.strip() == "---"), 0)
        if start:
            for idx in range(1, start - 1):
                if re.match(r"^\s*title\s*:", lines[idx], re.I):
                    fm_title_line = idx + 1
                    break
    h1_title: str | None = None
    h1_line: int | None = None
    for number, _line in _rows(lines, start):
        raw_line = lines[number - 1]
        if m_h1 := re.match(r"^#\s+(.+?)\s*#*\s*$", raw_line):
            h1_title = m_h1.group(1).strip()
            h1_line = number
            break
    problems: list[Issue] = []
    if fm_title and h1_title and fm_title != h1_title:
        problems.append(Issue(
            "title",
            h1_line or (start + 1),
            "Front matter title and # heading do not match. Match them or omit the duplicate # heading.",
        ))
    effective_title = fm_title or (h1_title or "")
    effective_title_line = fm_title_line if fm_title else (h1_line or (start + 1))
    if starter_id is None and effective_title:
        problems.extend(check_title(effective_title, effective_title_line))
        if slug:
            problems.extend(check_slug(slug, effective_title))
    return problems[:20]


def check_turnover(link_kinds: set[str]) -> list[dict[str, str]]:
    """Report missing Board evidence to the caller, without changing review authority."""
    kinds = [
        ("work", "implemented_in", "Link the branch, worktree or commit."),
        ("tests", "evidenced_by", "Link the test result or explain why tests do not apply."),
        ("docs", "documented_by", "Link the updated documentation or explain why none is needed."),
    ]
    return [{"rule": key, "message": hint} for key, kind, hint in kinds if kind not in link_kinds]


def source_roots(roots: list[Path]) -> dict[str, Path]:
    """A short name only works if it identifies one repository."""
    roots = list(dict.fromkeys(path.resolve() for path in roots))
    return {
        root.name if sum(p.name == root.name for p in roots) == 1 else str(root): root
        for root in roots
    }


def _written_files(paths: list[Path]):
    """Accept a harness event or explicit paths. A post-write check is advisory."""
    if not paths:
        try:
            event = json.loads(sys.stdin.read(1024 * 1024))
        except ValueError:
            print("Expected a post-write event or a Markdown path.", file=sys.stderr)
            return
        inputs = event.get("tool_input") if isinstance(event, dict) else None
        path = (inputs.get("file_path") or inputs.get("path")) if isinstance(inputs, dict) else None
        if not isinstance(path, str) or not path.endswith((".md", ".mdx")):
            return
        paths = [Path(path)]
    for path in paths:
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size > _LIMIT:
                print(f"{path}:1: skipped, select a regular Markdown file up to 2 MiB", file=sys.stderr)
                continue
            yield str(path), path.read_text(encoding="utf-8")
        except (OSError, ValueError):
            print(f"{path}:1: skipped, cannot read this Markdown file", file=sys.stderr)


def _staged():
    """Use staged blobs, even when the working tree has since been fixed."""
    files = subprocess.check_output(["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z", "--"])
    for item in files.split(b"\x00"):
        path = item.decode("utf-8")
        if path.lower().endswith((".md", ".mdx")):
            yield path, subprocess.check_output(["git", "show", "--no-textconv", ":" + path]).decode("utf-8")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--staged", action="store_true", help="pre-commit check of Markdown in the Git index")
    mode.add_argument("--feedback-home", type=Path, help="return guidance to the calling PostToolUse hook")
    mode.add_argument("--watch-home", type=Path, help="continuously check settled Markdown in a selected Lens project home")
    mode.add_argument("--post-write", action="store_true", help="warn the harness after a write")
    mode.add_argument("--starter", choices=[*HEADINGS, *_MESSAGE_STARTERS])
    mode.add_argument("--message", choices=list(_MESSAGE_STARTERS))
    p.add_argument("--json-lines", action="store_true", help="emit a path, hash and bounded diagnostics for each watched revision")
    p.add_argument("--source", action="append", type=Path, help="linked source root, repeatable")
    p.add_argument("--kind", choices=("plans", "docs", "reports"), help="page folder kind for advisory section hints")
    p.add_argument("--slug", help="verify a target slug matches the title-generated slug")
    p.add_argument("paths", nargs="*", type=Path)
    args = p.parse_args(argv)
    if args.json_lines and not args.watch_home:
        p.error("--json-lines requires --watch-home")
    if args.starter:
        name = args.starter
        print(_MESSAGE_STARTERS[name] if name in _MESSAGE_STARTERS else
              (Path(__file__).parent / "domains" / "projects" / "templates" / (name + ".md")).read_text(encoding="utf-8"), end="")
        return 0
    if args.feedback_home:
        if args.paths or args.source:
            p.error("--feedback-home reads a tool result from stdin")
        if not __package__:
            sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from lens.project_document_feedback import feedback

        limit = 3 * 1024 * 1024
        payload = sys.stdin.buffer.read(limit + 1)
        if len(payload) <= limit:
            try:
                reply = feedback(args.feedback_home, json.loads(payload.decode("utf-8")))
            except (ValueError, RecursionError):
                return 0
            if reply:
                print(json.dumps(reply))
        return 0
    if args.watch_home:
        if args.paths:
            p.error("--watch-home accepts a single project home, without file arguments")
        if not __package__:
            sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        import time
        from lens.project_document_watch import PageChecks

        checks = PageChecks(args.watch_home, sources=source_roots(args.source or []))
        try:
            while True:
                for result in checks.poll():
                    if args.json_lines:
                        print(json.dumps(result.diagnostic(), ensure_ascii=False), flush=True)
                        continue
                    for issue in result.issues:
                        print(f"{result.path}:{issue.line}: {issue.level} {issue}", file=sys.stderr, flush=True)
                    if not result.issues:
                        print(f"{result.path}: OK", flush=True)
                time.sleep(1)
        except KeyboardInterrupt:
            return 0
        except OSError as exc:
            p.error(f"Cannot watch this project home: {exc}")
    sources = source_roots(args.source or [Path.cwd()])
    failed = False
    if args.message:
        inputs = [(args.message, sys.stdin.read())]
    elif args.post_write:
        inputs = _written_files(args.paths)
    else:
        inputs = _staged() if args.staged else ((str(path), path.read_text(encoding="utf-8")) for path in args.paths)
    for name, content in inputs:
        path_obj = Path(name)
        parent_name = path_obj.parent.name
        starter_id = path_obj.stem if parent_name == "templates" else None
        detected_kind = args.kind or (parent_name if parent_name in ("plans", "docs", "reports") else None)
        check_slug_arg = args.slug or (path_obj.stem if parent_name in ("plans", "docs", "reports") and path_obj.stem != "index" else None)
        issues = (check_message(args.message, content) if args.message
                  else check_page(content, sources=sources, starter_id=starter_id,
                                  slug=check_slug_arg, page_kind=detected_kind))
        for issue in issues:
            label = "hint" if issue.level == "warning" else issue.level
            print(f"{name}:{issue.line}: {label} {issue}", file=sys.stderr)
            failed |= issue.level == "error"
    return int(failed and not args.post_write)


if __name__ == "__main__":
    raise SystemExit(main())
