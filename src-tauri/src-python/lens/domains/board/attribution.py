"""§10 Deterministic automatic work attribution, Nerve Center watcher, reminders, Activity, and audit.

Minimum path of intelligence:
- Zero LLM calls anywhere in capture, parsing, attribution, reminders, condensation, or audit.
- Rules, regexes, YAML front matter, folder paths, and structured events only.
- All persistence goes through Lens's ``ui-cache.sqlite3`` Action Board tables.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shlex
import stat
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from lens.domains.board import store as board_store
from lens.domains.projects import board_lane
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────────────

MAX_COMMAND_CHARS = 240
MAX_STRUCTURED_TICKETS = 4
EDIT_COLLAPSE_WINDOW_MS = 30_000
REMINDER_RATE_LIMIT_MS = 15 * 60 * 1000
UNATTRIBUTED_GRACE_MS = 30 * 60 * 1000
AUDIT_INTERVAL_MS = 15 * 60 * 1000
NERVE_CENTER_DEBOUNCE_SEC = 1.5

VALID_BRANCH_RE = re.compile(
    r"^(feat|fix|refactor|test|docs|chore|perf|rc)/t\d+-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$"
)
_INVALID_BRANCH_CHARS_RE = re.compile(r"[\s<>\{\}\~\^\:\?\*\[\\]|(?:\.\.)")
TICKET_REF_RE = re.compile(r"(?<![A-Za-z0-9_])[Tt]-?(\d{1,6})(?![A-Za-z0-9_])")
IGNORED_REF_PREFIX_RE = re.compile(
    r"(?:regression\s+of|supersedes|follow-up\s+to|replaces)\s*[:#]?\s*$",
    re.IGNORECASE,
)
SHA_RE = re.compile(r"\b[0-9a-f]{7,40}\b")
VERDICT_RE = re.compile(r"\b(PASS|HOLD)\b")

# ── Secret redaction (§10.8) ─────────────────────────────────────────────────

_PEM_BLOCK_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.IGNORECASE,
)
_HEADER_SECRET_RE = re.compile(
    r"(?i)\b(Authorization|Cookie|Set-Cookie)\s*:\s*([^\r\n\"']+)"
)
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{6,}")
_TOKEN_PREFIX_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{8,}|nx_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|"
    r"gho_[A-Za-z0-9]{12,}|xoxb-[A-Za-z0-9-]{8,}|xoxp-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{16,})"
)
_CLI_SECRET_FLAG_RE = re.compile(
    r"(?i)(--(?:token|password|passwd|secret|api[-_]?key|auth[-_]?token))(\s*=\s*|\s+)(\S+)"
)
_ENV_SECRET_RE = re.compile(
    r"(?i)\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|AUTH_KEY|COOKIE)[A-Z0-9_]*)=([^\s\"']+|\"[^\"]*\"|'[^']*')"
)
_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:token|key|sig|signature|secret|apikey|api_key|access_token)=)([^&\s\"']+)"
)


def redact_secrets(text: str, *, max_len: int | None = None) -> str:
    """Deterministically strip tokens, headers, CLI secret flags, query secrets, and PEM blocks."""
    if not text:
        return ""
    out = _PEM_BLOCK_RE.sub("[REDACTED_PEM]", text)
    out = _HEADER_SECRET_RE.sub(lambda m: f"{m.group(1)}: [REDACTED]", out)
    out = _BEARER_RE.sub("Bearer [REDACTED]", out)
    out = _TOKEN_PREFIX_RE.sub("[REDACTED_TOKEN]", out)
    out = _CLI_SECRET_FLAG_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]", out)
    out = _ENV_SECRET_RE.sub(lambda m: f"{m.group(1)}=[REDACTED]", out)
    out = _QUERY_SECRET_RE.sub(lambda m: f"{m.group(1)}[REDACTED]", out)
    out = " ".join(out.split())
    if max_len is not None and len(out) > max_len:
        return out[: max(1, max_len - 1)].rstrip() + "…"
    return out


_STRIPPED_PAYLOAD_KEYS = frozenset({"env", "stdout", "stderr", "content"})
_SENSITIVE_KEY_RE = re.compile(
    r"(?i)(?:^|[_-])(authorization|cookie|set-cookie|token|secret|password|passwd|api[-_]?key|private[-_]?key|auth[-_]?token)$"
)


def sanitize_payload_recursive(value: Any, *, max_len: int = MAX_COMMAND_CHARS, _depth: int = 0) -> Any:
    """Recursively redact every string across nested dicts/lists and strip raw env/stdout/stderr/content."""
    if _depth > 8:
        return "[TRUNCATED]"
    if isinstance(value, str):
        return redact_secrets(value, max_len=max_len)
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            key_str = str(k)
            if key_str.lower() in _STRIPPED_PAYLOAD_KEYS:
                continue
            if _SENSITIVE_KEY_RE.search(key_str):
                out[key_str] = "[REDACTED]"
                continue
            out[key_str] = sanitize_payload_recursive(v, max_len=max_len, _depth=_depth + 1)
        return out
    if isinstance(value, list):
        out_list: list[Any] = []
        redact_next = False
        for item in value:
            if redact_next:
                out_list.append("[REDACTED]")
                redact_next = False
                continue
            if isinstance(item, str) and re.fullmatch(
                r"(?i)--(?:token|password|passwd|secret|api[-_]?key|auth[-_]?token)", item.strip()
            ):
                out_list.append(item.strip())
                redact_next = True
                continue
            out_list.append(sanitize_payload_recursive(item, max_len=max_len, _depth=_depth + 1))
        return out_list
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    return redact_secrets(str(value), max_len=max_len)


# ── Ticket ID extraction & tie-breaks (§10.3) ────────────────────────────────


def normalize_ticket_ref(digits: str) -> str:
    return f"T-{int(digits)}"


def extract_ticket_refs(text: str, *, ignore_secondary_clauses: bool = False) -> list[str]:
    """Extract canonical ``T-<digits>`` refs in appearance order."""
    if not text:
        return []
    found: list[str] = []
    for match in TICKET_REF_RE.finditer(text):
        if ignore_secondary_clauses:
            prefix = text[max(0, match.start() - 32) : match.start()]
            if IGNORED_REF_PREFIX_RE.search(prefix):
                continue
        ref = normalize_ticket_ref(match.group(1))
        if ref not in found:
            found.append(ref)
    return found


def _validate_refs_conn(conn: Any, refs: list[str]) -> tuple[list[tuple[str, str]], list[str]]:
    """Return ``([(item_id, canonical_ref), ...], skipped_refs)`` validated against board_items."""
    valid: list[tuple[str, str]] = []
    skipped: list[str] = []
    seen_ids: set[str] = set()
    for ref in refs:
        item_id = board_store.resolve_item_id_by_ref_conn(conn, ref)
        if item_id is None:
            if ref not in skipped:
                skipped.append(ref)
            continue
        if item_id not in seen_ids:
            seen_ids.add(item_id)
            valid.append((item_id, ref))
    return valid, skipped


def _resolve_branch_continuity_conn(
    conn: Any,
    *,
    branch: str = "",
    worktree: str = "",
) -> tuple[str, str] | None:
    """Match an existing active ``implemented_in`` branch or worktree link when unambiguous."""
    clean_branch = branch.strip()
    clean_wt = worktree.strip()
    if not clean_branch and not clean_wt:
        return None
    clauses: list[str] = []
    params: list[Any] = []
    if clean_branch:
        clauses.append("(to_type = 'branch' AND to_ref = ?)")
        params.append(clean_branch)
    if clean_wt:
        clauses.append("(to_type = 'worktree' AND to_ref = ?)")
        params.append(clean_wt)
    rows = conn.execute(
        f"""
        SELECT DISTINCT from_id FROM board_links
        WHERE kind = 'implemented_in' AND state = 'active'
          AND ({' OR '.join(clauses)})
        LIMIT 2
        """,
        tuple(params),
    ).fetchall()
    if len(rows) != 1:
        return None
    item_id = str(rows[0][0])
    alias = board_store._primary_alias(conn, item_id) or item_id
    return (item_id, alias)


def resolve_attribution_conn(
    conn: Any,
    envelope: dict[str, Any],
) -> dict[str, Any]:
    """Resolve Priority 1–6 attribution strictly deterministically (§10.3, D-88).

    Worktree/branch name is the catch-all default for git work; explicit ``--ticket``
    and front matter take top priority, followed by worktree/branch ref, existing
    active branch/worktree continuity, file path/cwd, commit subject, single active
    ``in_progress`` ticket, and unattributed queue.
    """
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    doc_meta = payload.get("docMeta") if isinstance(payload.get("docMeta"), dict) else {}
    agent_id = str(envelope.get("agentId") or "").strip()
    agent_name = str(envelope.get("agentName") or payload.get("agentName") or "").strip() or None
    ts_ms = int(envelope.get("timestampMs") or int(time.time() * 1000))
    skipped_refs: list[str] = []

    # Priority 1: Explicit ticket ID in file front matter (ticket: / tickets:)
    fm_raw = doc_meta.get("frontMatterTickets")
    fm_refs: list[str] = []
    if isinstance(fm_raw, list):
        for entry in fm_raw:
            fm_refs.extend(extract_ticket_refs(str(entry)))
    elif isinstance(fm_raw, str):
        fm_refs.extend(extract_ticket_refs(fm_raw))
    if fm_refs:
        valid, skipped = _validate_refs_conn(conn, fm_refs[:MAX_STRUCTURED_TICKETS])
        skipped_refs.extend(skipped)
        if valid:
            return {
                "targets": valid,
                "rule": "front_matter",
                "confidence": "explicit",
                "skippedRefs": skipped_refs,
            }

    # Explicit structured tickets list or --ticket flag (for build runs or explicitly tagged commands)
    explicit_list = payload.get("tickets")
    if isinstance(explicit_list, list) and explicit_list:
        list_refs: list[str] = []
        for entry in explicit_list:
            list_refs.extend(extract_ticket_refs(str(entry)))
        if list_refs:
            valid, skipped = _validate_refs_conn(conn, list_refs[:MAX_STRUCTURED_TICKETS])
            skipped_refs.extend(skipped)
            if valid:
                return {
                    "targets": valid,
                    "rule": "commit_or_cli",
                    "confidence": "explicit",
                    "skippedRefs": skipped_refs,
                }

    cmd_text = str(payload.get("command") or "")
    if cmd_text:
        ticket_flag = re.search(r"--tickets?(?:\s+|=)([A-Za-z0-9_,-]+)", cmd_text)
        if ticket_flag:
            flag_refs = extract_ticket_refs(ticket_flag.group(1))
            if flag_refs:
                valid, skipped = _validate_refs_conn(conn, flag_refs[:MAX_STRUCTURED_TICKETS])
                skipped_refs.extend(skipped)
                if valid:
                    return {
                        "targets": valid,
                        "rule": "commit_or_cli",
                        "confidence": "explicit",
                        "skippedRefs": skipped_refs,
                    }

    # Priority 2: Explicit ticket ID in branch or worktree name (catch-all default per D-88)
    branch_val = str(payload.get("branch") or "").strip()
    worktree_val = str(payload.get("worktree") or "").strip()
    branch_text = " ".join(x for x in (branch_val, worktree_val) if x).strip()
    if branch_text:
        refs = extract_ticket_refs(branch_text)
        valid, skipped = _validate_refs_conn(conn, refs[:1])
        skipped_refs.extend(skipped)
        if valid:
            return {
                "targets": valid,
                "rule": "branch_name",
                "confidence": "explicit",
                "skippedRefs": skipped_refs,
            }

    # Priority 2.5: Existing active implemented_in link for the same branch or worktree
    continuity_wt = worktree_val or str(envelope.get("cwd") or "").strip()
    cont = _resolve_branch_continuity_conn(conn, branch=branch_val, worktree=continuity_wt)
    if cont is not None:
        return {
            "targets": [cont],
            "rule": "branch_continuity",
            "confidence": "branch_continuity",
            "skippedRefs": skipped_refs,
        }

    # Priority 3: Explicit ticket ID in file path or filename (or cwd)
    path_text = str(payload.get("path") or "").strip()
    if not path_text:
        path_text = str(envelope.get("cwd") or "").strip()
    if path_text:
        refs = extract_ticket_refs(path_text)
        valid, skipped = _validate_refs_conn(conn, refs[:1])
        skipped_refs.extend(skipped)
        if valid:
            return {
                "targets": valid,
                "rule": "file_path",
                "confidence": "explicit",
                "skippedRefs": skipped_refs,
            }

    # Priority 4: Explicit ticket ID in commit subject or CLI args
    # Commit subject / first line (ignoring regression of / supersedes / follow-up to / replaces)
    subject = str(payload.get("commitSubject") or "").splitlines()[0] if payload.get("commitSubject") else ""
    if subject:
        subj_refs = extract_ticket_refs(subject, ignore_secondary_clauses=True)
        if subj_refs:
            valid, skipped = _validate_refs_conn(conn, subj_refs[:1])
            skipped_refs.extend(skipped)
            if valid:
                return {
                    "targets": valid,
                    "rule": "commit_or_cli",
                    "confidence": "explicit",
                    "skippedRefs": skipped_refs,
                }

    if cmd_text:
        cmd_refs = extract_ticket_refs(cmd_text, ignore_secondary_clauses=True)
        if cmd_refs:
            valid, skipped = _validate_refs_conn(conn, cmd_refs[:1])
            skipped_refs.extend(skipped)
            if valid:
                return {
                    "targets": valid,
                    "rule": "commit_or_cli",
                    "confidence": "explicit",
                    "skippedRefs": skipped_refs,
                }

    # Priority 5: Agent's ONE active (in_progress) ticket at event.timestampMs
    if agent_id or agent_name:
        active_item_id = board_store.resolve_active_ticket_at_conn(
            conn, agent_id, ts_ms, agent_name=agent_name
        )
        if active_item_id is not None:
            alias = board_store._primary_alias(conn, active_item_id) or active_item_id
            return {
                "targets": [(active_item_id, alias)],
                "rule": "active_ticket",
                "confidence": "active_fallback",
                "skippedRefs": skipped_refs,
            }

    # Priority 6: Unattributed pile (zero guesswork)
    reason = "unknown_ref" if skipped_refs else "no_active_ticket"
    return {
        "targets": [],
        "rule": "unattributed",
        "confidence": "unattributed",
        "reason": reason,
        "skippedRefs": skipped_refs,
    }


# ── Nerve Center doc-kind recognition (§10.4, O13) ───────────────────────────

DOC_KINDS = ("rca", "spec", "plan", "brief", "report", "decision", "mockup", "receipt", "research")

_DOC_FOLDER_MAP: dict[str, tuple[str, ...]] = {
    "rca": ("records/", "audits/", "handoffs/"),
    "spec": ("specs/",),
    "plan": ("plans/",),
    "brief": ("records/", "plans/", "handoffs/"),
    "report": ("reports/", "records/"),
    "decision": ("decisions/", "specs/"),
    "mockup": ("mockups/",),
    "receipt": ("reviews/", ".pm-handoff/", "records/"),
    "research": ("research/",),
}

_DOC_TOKEN_MAP: dict[str, tuple[str, ...]] = {
    "rca": ("-rca-",),
    "spec": ("-spec-",),
    "plan": ("-plan-",),
    "brief": ("-brief-",),
    "report": ("-report-",),
    "decision": ("-decision-",),
    "mockup": ("-mockup-",),
    "receipt": ("-review-", "-receipt-"),
    "research": ("-research-",),
}


def parse_front_matter(content: str) -> tuple[dict[str, Any], str]:
    """Parse minimal YAML front matter (key: value and key: [a, b]) without PyYAML dependency."""
    if not content.startswith("---"):
        return {}, content
    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, content
    end_idx = None
    for idx in range(1, min(len(lines), 80)):
        if lines[idx].strip() in ("---", "..."):
            end_idx = idx
            break
    if end_idx is None:
        return {}, content
    meta: dict[str, Any] = {}
    current_list_key: str | None = None
    for raw_line in lines[1:end_idx]:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- ") and current_list_key:
            meta.setdefault(current_list_key, []).append(stripped[2:].strip().strip("\"'"))
            continue
        current_list_key = None
        if ":" not in raw_line:
            continue
        k, v = raw_line.split(":", 1)
        key = k.strip().lower()
        val = v.strip()
        if not val:
            meta[key] = []
            current_list_key = key
        elif val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            meta[key] = [p.strip().strip("\"'") for p in inner.split(",") if p.strip()]
        else:
            meta[key] = val.strip("\"'")
    body = "\n".join(lines[end_idx + 1 :])
    return meta, body


def _parse_markdown_sections(body: str) -> tuple[str, list[tuple[str, str]]]:
    """Return ``(h1_title, [(heading_text, section_body), ...])``."""
    title = ""
    sections: list[tuple[str, str]] = []
    cur_heading: str | None = None
    cur_lines: list[str] = []
    for line in body.splitlines():
        m = re.match(r"^(#{1,6})\s+(.+?)\s*$", line)
        if m:
            level = len(m.group(1))
            text = m.group(2).strip()
            if level == 1 and not title:
                title = text
            if cur_heading is not None:
                sections.append((cur_heading, "\n".join(cur_lines).strip()))
            cur_heading = text
            cur_lines = []
        else:
            if cur_heading is not None:
                cur_lines.append(line)
    if cur_heading is not None:
        sections.append((cur_heading, "\n".join(cur_lines).strip()))
    return title, sections


def _section_matches(sections: list[tuple[str, str]], pattern: str) -> tuple[bool, bool]:
    """Return ``(present, non_empty)`` for headings matching ``pattern``."""
    rx = re.compile(pattern, re.IGNORECASE)
    for heading, sec_body in sections:
        if rx.search(heading):
            return True, bool(sec_body.strip())
    return False, False


def recognize_document(rel_path: str, content: str) -> dict[str, Any]:
    """Deterministically recognize Nerve Center doc kind, front matter tickets, and draft/complete state."""
    norm_path = rel_path.replace("\\", "/").lstrip("/")
    lower_path = norm_path.lower()
    filename = lower_path.rsplit("/", 1)[-1]
    fm, body = parse_front_matter(content)

    # Extract front matter tickets
    fm_tickets: list[str] = []
    for k in ("ticket", "tickets"):
        val = fm.get(k)
        if isinstance(val, list):
            for entry in val:
                fm_tickets.extend(extract_ticket_refs(str(entry)))
        elif isinstance(val, str):
            fm_tickets.extend(extract_ticket_refs(val))
    fm_tickets = list(dict.fromkeys(fm_tickets))

    title, sections = _parse_markdown_sections(body)
    headings = [h for h, _ in sections]

    # 1. Explicit front matter kind
    kind: str | None = None
    fm_kind = str(fm.get("kind") or "").strip().lower()
    if fm_kind in DOC_KINDS:
        kind = fm_kind

    # 2. Filename token -<kind>- or .html mockup
    if kind is None:
        for candidate, tokens in _DOC_TOKEN_MAP.items():
            if any(tok in filename for tok in tokens):
                kind = candidate
                break
        if kind is None and lower_path.endswith(".html"):
            kind = "mockup"

    # 3. Folder + structural markers
    if kind is None:
        # Check structural markers first for ambiguous folders (records/ holds rca, brief, report, receipt)
        rca_hits = sum(
            1
            for pat in (r"\bsymptom\b", r"\broot\s+cause\b", r"\bfix\b", r"\bevidence\b")
            if _section_matches(sections, pat)[0]
        )
        brief_hits = sum(
            1
            for pat in (r"\bwhat\s+changed\b", r"\bhow\s+to\s+check\b", r"\bwhat'?s\s+next\b")
            if _section_matches(sections, pat)[0]
        )
        if rca_hits >= 3:
            kind = "rca"
        elif brief_hits >= 2 or _section_matches(sections, r"^brief$")[0]:
            kind = "brief"
        elif (
            any(lower_path.startswith(f) or f"/{f}" in lower_path for f in _DOC_FOLDER_MAP["receipt"])
            and VERDICT_RE.search(content)
            and SHA_RE.search(content)
        ):
            kind = "receipt"
        elif (
            _section_matches(sections, r"\bquestion\b")[0]
            and _section_matches(sections, r"\boptions?\b")[0]
        ):
            kind = "decision"
        else:
            for candidate in ("spec", "plan", "report", "decision", "mockup", "research", "receipt"):
                if any(
                    lower_path.startswith(f) or f"/{f}" in lower_path
                    for f in _DOC_FOLDER_MAP[candidate]
                ):
                    kind = candidate
                    break

    # Determine draft vs complete per §10.4 "Complete when" column (O13)
    doc_state = "draft"
    if kind == "rca":
        all_four = all(
            _section_matches(sections, pat)[1]
            for pat in (r"\bsymptom\b", r"\broot\s+cause\b", r"\bfix\b", r"\bevidence\b")
        )
        if all_four:
            doc_state = "complete"
    elif kind == "spec":
        non_empty_secs = [s for h, s in sections if h != title and s.strip()]
        if title and len(non_empty_secs) >= 2:
            doc_state = "complete"
    elif kind == "plan":
        step_secs = [
            s
            for h, s in sections
            if re.search(r"\b(phase|steps?)\b", h, re.IGNORECASE) and s.strip()
        ]
        numbered_items = re.findall(r"^\s*\d+\.\s+\S+", body, re.MULTILINE)
        if title and (len(step_secs) >= 2 or len(numbered_items) >= 2):
            doc_state = "complete"
    elif kind == "brief":
        all_three = all(
            _section_matches(sections, pat)[1]
            for pat in (r"\bwhat\s+changed\b", r"\bhow\s+to\s+check\b", r"\bwhat'?s\s+next\b")
        )
        if all_three or _section_matches(sections, r"\bbrief\b")[1]:
            doc_state = "complete"
    elif kind == "report":
        has_summary = _section_matches(sections, r"\b(summary|report|24-hour)\b")[1] or bool(title)
        has_section = any(
            _section_matches(sections, pat)[1]
            for pat in (r"\bdone\b", r"\bin\s+progress\b", r"\bheld\b", r"\bwaiting\b")
        ) or len([s for h, s in sections if h != title and s.strip()]) >= 1
        if has_summary and has_section:
            doc_state = "complete"
    elif kind == "decision":
        has_q = _section_matches(sections, r"\bquestion\b")[1]
        opt_bullets = re.findall(r"^\s*(?:[-*]|\d+\.)\s+\S+", body, re.MULTILINE)
        if has_q and len(opt_bullets) >= 2:
            doc_state = "complete"
    elif kind == "mockup":
        if lower_path.endswith(".html") and bool(content.strip()):
            doc_state = "complete"
    elif kind == "receipt":
        if VERDICT_RE.search(content) and SHA_RE.search(content):
            doc_state = "complete"
    elif kind == "research":
        non_empty_body = bool(body.strip()) and any(s.strip() for _, s in sections)
        if title and non_empty_body:
            doc_state = "complete"

    return {
        "kind": kind or "document",
        "docState": doc_state,
        "title": title or filename,
        "frontMatterTickets": fm_tickets,
        "headings": headings,
    }


# ── Git command parser (§10.5) ───────────────────────────────────────

_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
_PUSH_RANGE_RE = re.compile(
    r"^\s*(?:\+\s*)?([0-9a-f]{7,40})\.{2,3}([0-9a-f]{7,40})\s+(\S+)\s*->\s*(\S+)",
    re.MULTILINE,
)
_PUSH_NEW_BRANCH_RE = re.compile(
    r"^\s*\*\s+\[new\s+(?:branch|tag)\]\s+(\S+)\s*->\s*(\S+)",
    re.MULTILINE,
)
_COMMIT_STDOUT_RE = re.compile(
    r"\[([^\s\]]+)(?:\s+\(root-commit\))?\s+([0-9a-f]{7,40})\]\s*(.*)"
)
_HEREDOC_MSG_RE = re.compile(
    r"<<-?\s*['\"]?([A-Za-z0-9_]+)['\"]?\s*\n(.*?)\n\s*\1(?:\s|$)",
    re.DOTALL,
)


def _split_shell_segments(command: str) -> list[str]:
    """Split a shell command line into top-level command segments on &&, ||, ;, and newlines.

    Respects single quotes, double quotes, backslash escapes, and ``$(...)`` nesting so
    quoted commit messages containing ``;`` or newlines stay intact.
    """
    if not command:
        return []
    segments: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    paren_depth = 0
    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if escaped:
            buf.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            buf.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue
        if not in_single:
            if ch == "$" and i + 1 < n and command[i + 1] == "(":
                paren_depth += 1
                buf.append("$(")
                i += 2
                continue
            if ch == ")" and paren_depth > 0:
                paren_depth -= 1
                buf.append(ch)
                i += 1
                continue
        if not in_single and not in_double and paren_depth == 0:
            if ch in (";", "\n"):
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 1
                continue
            if i + 1 < n and command[i : i + 2] in ("&&", "||"):
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 2
                continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        segments.append(tail)
    return segments


def _has_unexpanded_shell_var(token: str) -> bool:
    """True when a CLI path token contains an unexpanded shell variable or command substitution."""
    return "$" in token or "`" in token


def _is_placeholder_branch(token: str) -> bool:
    """True when a branch token is empty, a shell variable, or a documentation placeholder like '<type>/t<number>-<slug>'."""
    clean = (token or "").strip()
    if not clean:
        return True
    if _has_unexpanded_shell_var(clean):
        return True
    if _INVALID_BRANCH_CHARS_RE.search(clean):
        return True
    if clean.startswith("/") or clean.endswith("/") or "//" in clean:
        return True
    return False


def _resolve_dir(base_cwd: str, target: str) -> str:
    clean_target = (target or "").strip()
    if not clean_target or clean_target == "-":
        return base_cwd
    expanded = os.path.expanduser(clean_target)
    if os.path.isabs(expanded):
        return os.path.normpath(expanded)
    if base_cwd:
        return os.path.normpath(os.path.join(base_cwd, expanded))
    return os.path.normpath(expanded)


_BRANCH_CREATE_FLAGS = frozenset(
    {"-f", "--force", "-t", "--track", "--no-track", "-q", "--quiet", "--create-reflog", "--recurse-submodules"}
)


def _parse_single_git_segment(
    segment: str,
    *,
    stdout: str = "",
    cwd: str = "",
) -> dict[str, Any] | None:
    """Parse one shell segment if it invokes a tracked git work subcommand."""
    if not segment or "git" not in segment:
        return None
    heredoc_subject = ""
    hd_match = _HEREDOC_MSG_RE.search(segment)
    if hd_match:
        for line in hd_match.group(2).splitlines():
            if line.strip():
                heredoc_subject = line.strip()
                break
    try:
        tokens = shlex.split(segment)
    except ValueError:
        tokens = segment.split()
    if not tokens:
        return None

    # Strip leading env var assignments (e.g. GIT_AUTHOR_NAME=x git commit ...)
    start = 0
    while start < len(tokens) and _ENV_ASSIGN_RE.match(tokens[start]):
        start += 1
    if start >= len(tokens):
        return None
    if tokens[start] == "env":
        start += 1
        while start < len(tokens) and (tokens[start].startswith("-") or _ENV_ASSIGN_RE.match(tokens[start])):
            start += 1
    if start >= len(tokens):
        return None
    cmd_bin = tokens[start]
    if cmd_bin != "git" and not cmd_bin.endswith("/git"):
        return None

    # Parse global git flags (-C <dir>, --git-dir, --work-tree, -c)
    eff_cwd = cwd
    i = start + 1
    while i < len(tokens):
        tok = tokens[i]
        if tok == "-C" and i + 1 < len(tokens):
            eff_cwd = _resolve_dir(eff_cwd, tokens[i + 1])
            i += 2
            continue
        if tok.startswith("-C") and len(tok) > 2:
            eff_cwd = _resolve_dir(eff_cwd, tok[2:])
            i += 1
            continue
        if tok in ("--git-dir", "--work-tree", "-c") and i + 1 < len(tokens):
            if tok == "--work-tree":
                eff_cwd = _resolve_dir(eff_cwd, tokens[i + 1])
            i += 2
            continue
        if tok.startswith("--work-tree="):
            eff_cwd = _resolve_dir(eff_cwd, tok.split("=", 1)[1])
            i += 1
            continue
        if tok.startswith("-"):
            i += 1
            continue
        break
    if i >= len(tokens):
        return None

    sub = tokens[i]
    rest = tokens[i + 1 :]

    if sub == "worktree" and rest:
        wt_verb = rest[0]
        args = rest[1:]
        if wt_verb == "add":
            branch = ""
            worktree = ""
            saw_path = False
            j = 0
            while j < len(args):
                if args[j] in ("-b", "-B") and j + 1 < len(args):
                    branch = args[j + 1]
                    j += 2
                    continue
                if args[j] in ("--orphan",) and j + 1 < len(args):
                    branch = args[j + 1]
                    j += 2
                    continue
                if args[j].startswith("-"):
                    j += 1
                    continue
                if not saw_path:
                    saw_path = True
                    tok = args[j]
                    if not _has_unexpanded_shell_var(tok) and (
                        os.path.isabs(tok) or not _has_unexpanded_shell_var(eff_cwd)
                    ):
                        worktree = _resolve_dir(eff_cwd, tok)
                j += 1
            clean_branch = branch if not _is_placeholder_branch(branch) else ""
            if not worktree and not clean_branch:
                return None
            return {
                "kind": "git.worktree",
                "branch": clean_branch,
                "worktree": worktree,
            }
        if wt_verb == "remove":
            worktree = ""
            for tok in args:
                if tok.startswith("-"):
                    continue
                if not _has_unexpanded_shell_var(tok) and (
                    os.path.isabs(tok) or not _has_unexpanded_shell_var(eff_cwd)
                ):
                    worktree = _resolve_dir(eff_cwd, tok)
                break
            if worktree:
                return {
                    "kind": "git.worktree_remove",
                    "worktree": worktree,
                }
        return None

    if sub in ("checkout", "switch"):
        flag = "-b" if sub == "checkout" else "-c"
        branch = ""
        for j, tok in enumerate(rest):
            if tok in (flag, flag.upper()) and j + 1 < len(rest):
                branch = rest[j + 1]
                break
        if branch and not _is_placeholder_branch(branch):
            return {"kind": "git.branch", "branch": branch, "worktree": eff_cwd}
        return None

    if sub == "branch":
        # Most options of `git branch` ask, delete or configure (--contains, --merged, -d, -u ...).
        # Only a plain name, a rename or a copy makes a branch.
        flags = {t.split("=", 1)[0] for t in rest if t.startswith("-")}
        positional = [t for t in rest if not t.startswith("-")]
        moves = flags & {"-m", "-M", "--move", "-c", "-C", "--copy"}
        if not positional or flags - moves - _BRANCH_CREATE_FLAGS:
            return None
        name = positional[-1] if moves else positional[0]
        if _is_placeholder_branch(name):
            return None
        return {"kind": "git.branch", "branch": name, "worktree": eff_cwd}

    if sub == "commit":
        subject = ""
        for j, tok in enumerate(rest):
            if tok in ("-m", "--message") and j + 1 < len(rest):
                candidate = rest[j + 1].splitlines()[0].strip() if rest[j + 1] else ""
                if candidate and not candidate.startswith("$(cat"):
                    subject = candidate
                    break
            if tok.startswith("--message="):
                candidate = tok.split("=", 1)[1].splitlines()[0].strip()
                if candidate:
                    subject = candidate
                    break
        if not subject and heredoc_subject:
            subject = heredoc_subject
        sha = ""
        branch = ""
        m = _COMMIT_STDOUT_RE.search(stdout or "")
        if m:
            branch = m.group(1)
            sha = m.group(2)
            if not subject and m.group(3):
                subject = m.group(3).strip()
        return {
            "kind": "git.commit",
            "branch": branch,
            "worktree": eff_cwd,
            "commitSha": sha,
            "commitSubject": subject,
        }

    if sub in ("merge", "cherry-pick"):
        positional = [t for t in rest if not t.startswith("-")]
        sha_m = SHA_RE.search(stdout or "")
        return {
            "kind": "git.merge",
            "mergedRef": positional[0] if positional else "",
            "commitSha": sha_m.group(0) if sha_m else "",
            "worktree": eff_cwd,
        }

    if sub == "push":
        if any(t in ("-n", "--dry-run", "--delete", "-d") for t in rest):
            return None
        positional: list[str] = []
        j = 0
        while j < len(rest):
            tok = rest[j]
            if tok in ("-o", "--push-option", "--repo", "--receive-pack", "--exec") and j + 1 < len(rest):
                j += 2
                continue
            if tok.startswith("-"):
                j += 1
                continue
            positional.append(tok)
            j += 1
        remote = positional[0] if positional else "origin"
        refspec = positional[1] if len(positional) > 1 else ""
        branch = refspec.split(":", 1)[-1] if refspec else ""
        if branch.startswith("refs/heads/"):
            branch = branch[len("refs/heads/") :]
        sha = ""
        range_m = _PUSH_RANGE_RE.search(stdout or "")
        if range_m:
            sha = range_m.group(2)
            if not branch:
                branch = range_m.group(4)
        else:
            new_m = _PUSH_NEW_BRANCH_RE.search(stdout or "")
            if new_m and not branch:
                branch = new_m.group(2)
        return {
            "kind": "git.push",
            "remote": remote,
            "branch": branch,
            "commitSha": sha,
            "worktree": eff_cwd,
        }

    return None


def parse_git_commands(command: str, *, stdout: str = "", cwd: str = "") -> list[dict[str, Any]]:
    """Deterministically parse one or more chained git worktree/branch/commit/merge/push invocations.

    Tracks effective working directory across ``cd <dir>`` and ``git -C <dir>`` segments.
    """
    if not command or "git" not in command:
        return []
    eff_cwd = cwd or ""
    results: list[dict[str, Any]] = []
    for seg in _split_shell_segments(command):
        try:
            toks = shlex.split(seg)
        except ValueError:
            toks = seg.split()
        if not toks:
            continue
        if toks[0] == "cd":
            if len(toks) >= 2:
                target = next((t for t in toks[1:] if not t.startswith("-")), "")
                if target:
                    eff_cwd = _resolve_dir(eff_cwd, target)
            continue
        parsed = _parse_single_git_segment(seg, stdout=stdout, cwd=eff_cwd)
        if parsed is not None:
            results.append(parsed)
    return results


def parse_git_command(command: str, *, stdout: str = "", cwd: str = "") -> dict[str, Any] | None:
    """Deterministically parse the first git worktree/branch/commit/merge/push invocation."""
    parsed = parse_git_commands(command, stdout=stdout, cwd=cwd)
    return parsed[0] if parsed else None


def is_valid_branch_name(branch: str) -> bool:
    return bool(branch and VALID_BRANCH_RE.fullmatch(branch.strip()))


def suggest_conforming_branch_name(
    *,
    ticket_ref: str = "",
    branch: str = "",
    agent_name: str = "",
    kind: str = "feat",
) -> str:
    """Build a concrete conforming ``<kind>/t<number>-<short-slug>`` suggestion."""
    _ = agent_name
    clean_kind = kind.strip().lower() if kind else "feat"
    if clean_kind not in ("feat", "fix", "refactor", "test", "docs", "chore", "perf", "rc"):
        clean_kind = "feat"
    num = "1234"
    if ticket_ref and ticket_ref.upper().startswith("T-"):
        tail = ticket_ref[2:].strip()
        if tail.isdigit():
            num = tail
    raw_slug = branch.rsplit("/", 1)[-1] if branch else "short-slug"
    raw_slug = re.sub(r"[^a-z0-9._-]+", "-", raw_slug.lower()).strip("-._")
    if not raw_slug or re.fullmatch(r"t\d+", raw_slug):
        raw_slug = "short-slug"
    slug = raw_slug[:32].rstrip("-._") or "short-slug"
    return f"{clean_kind}/t{num}-{slug}"


# ── Deterministic reminder hooks R1–R3 (§10.6, D-88) ─────────────────────────


def _check_and_mark_reminder_rate_limit_conn(
    conn: Any,
    *,
    session_id: str,
    ticket_id: str,
    trigger_id: str,
    now_ms: int,
) -> bool:
    """Return True if reminder may fire (and record timestamp), False if rate-limited."""
    row = conn.execute(
        """
        SELECT last_sent_at_ms FROM board_reminder_rate_limit
        WHERE session_id = ? AND ticket_id = ? AND trigger_id = ?
        """,
        (session_id or "_", ticket_id or "_", trigger_id),
    ).fetchone()
    if row is not None and (int(now_ms) - int(row[0])) < REMINDER_RATE_LIMIT_MS:
        return False
    conn.execute(
        """
        INSERT INTO board_reminder_rate_limit (session_id, ticket_id, trigger_id, last_sent_at_ms)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id, ticket_id, trigger_id) DO UPDATE SET
            last_sent_at_ms = excluded.last_sent_at_ms
        """,
        (session_id or "_", ticket_id or "_", trigger_id, int(now_ms)),
    )
    return True


def evaluate_branch_naming_conn(
    conn: Any,
    *,
    branch: str,
    session_id: str,
    ticket_id: str = "_",
    ticket_ref: str = "",
    agent_id: str = "",
    agent_name: str = "",
    now_ms: int | None = None,
) -> dict[str, Any] | None:
    """R1 (D-88): non-blocking naming notice when a created branch/worktree does not match the scheme."""
    if not branch or _is_placeholder_branch(branch) or is_valid_branch_name(branch):
        return None
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    if not _check_and_mark_reminder_rate_limit_conn(
        conn, session_id=session_id, ticket_id=ticket_id, trigger_id="R1", now_ms=ts_ms
    ):
        return None
    suggested = suggest_conforming_branch_name(
        ticket_ref=ticket_ref,
        branch=branch,
        agent_name=agent_name or agent_id,
    )
    text = (
        f"Naming tip: branch '{branch}' does not match <type>/t<id>-<slug> "
        f"(suggested: {suggested}) so Action Board auto-links your worktree, branch, and commits."
    )
    # Route branch_naming telemetry as a structured, correlated Lens log bridge event into logs.db.
    clean_recipient = (agent_id or agent_name or "").strip()
    try:
        from lens.trace_context import emit_lens_nexus_event

        emit_lens_nexus_event(
            event="lens.board.branch_naming",
            summary=text,
            level="info",
            component="lens.board",
            outcome="ok",
            agent=clean_recipient or None,
            session_id=session_id or None,
            data={
                "trigger": "R1",
                "branch": branch,
                "suggested": suggested,
                "ticket_id": None if ticket_id in ("", "_") else ticket_id,
                "ticket_ref": ticket_ref or None,
            },
        )
    except Exception:
        pass
    # Record at most one non-blocking inbox notice per (recipient, branch) so identical DMs do not repeat hourly.
    if clean_recipient:
        delivery_key = f"r1:{clean_recipient}:{branch}"
        conn.execute(
            """
            INSERT OR IGNORE INTO board_inbox_messages
            (id, recipient_id, sender_id, priority, topic, body, item_id, rule, delivery_key, created_at_ms)
            VALUES (?, ?, 'lens.action-board', 'normal', 'branch_naming', ?, ?, 'R1', ?, ?)
            """,
            (
                f"inb_{uuid.uuid4().hex[:16]}",
                clean_recipient,
                text,
                None if ticket_id in ("", "_") else ticket_id,
                delivery_key,
                ts_ms,
            ),
        )
    return {
        "trigger": "R1",
        "tier": "annotate",
        "suggested": suggested,
        "text": text,
    }


def evaluate_missing_link_at_handoff(
    *,
    item_id: str,
    session_id: str = "_",
    now_ms: int | None = None,
) -> dict[str, Any] | None:
    """R2: remind at handoff (in_review/done) if ticket has zero branch/worktree AND zero doc links."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_row = board_store._select_item_row(conn, item_id)
        if item_row is None:
            conn.rollback()
            return None
        item = board_store._row_to_item(conn, item_row)
        ref = item["ref"] or item_id
        has_link = conn.execute(
            """
            SELECT 1 FROM board_links
            WHERE from_id = ? AND state = 'active'
              AND (
                  (kind = 'implemented_in' AND to_type IN ('branch', 'worktree'))
                  OR kind = 'documented_by'
              )
            LIMIT 1
            """,
            (item_id,),
        ).fetchone()
        if has_link is not None:
            conn.rollback()
            return None
        ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
        if not _check_and_mark_reminder_rate_limit_conn(
            conn, session_id=session_id, ticket_id=item_id, trigger_id="R2", now_ms=ts_ms
        ):
            conn.rollback()
            return None
        conn.commit()
        num = ref.split("-", 1)[1] if ref.startswith("T-") else "1234"
        return {
            "trigger": "R2",
            "tier": "annotate",
            "itemId": item_id,
            "ref": ref,
            "text": f"Reminder ({ref}): no branch, worktree, or doc is linked yet. Name your branch <type>/t{num}-<slug> or run 'lens-cmd projects ticket link-work {ref} branch <branch-name> --who <agent>' so reviewers can find your work.",
        }
    except Exception:
        conn.rollback()
        return None
    finally:
        conn.close()


def evaluate_unlinked_work_on_idle(
    *,
    agent_id: str,
    session_id: str,
    had_edits_or_commits: bool,
    now_ms: int | None = None,
) -> dict[str, Any] | None:
    """R3: remind at agent turn-end if active ticket had edits/commits yet no linked branch/worktree."""
    if not had_edits_or_commits or not agent_id:
        return None
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_id = board_store.resolve_active_ticket_at_conn(conn, agent_id, ts_ms)
        if item_id is None:
            conn.rollback()
            return None
        item_row = board_store._select_item_row(conn, item_id)
        if item_row is None:
            conn.rollback()
            return None
        item = board_store._row_to_item(conn, item_row)
        ref = item["ref"] or item_id
        has_git_link = conn.execute(
            """
            SELECT 1 FROM board_links
            WHERE from_id = ? AND state = 'active'
              AND kind = 'implemented_in' AND to_type IN ('branch', 'worktree')
            LIMIT 1
            """,
            (item_id,),
        ).fetchone()
        if has_git_link is not None:
            conn.rollback()
            return None
        if not _check_and_mark_reminder_rate_limit_conn(
            conn, session_id=session_id, ticket_id=item_id, trigger_id="R3", now_ms=ts_ms
        ):
            conn.rollback()
            return None
        conn.commit()
        num = ref.split("-", 1)[1] if ref.startswith("T-") else "1234"
        return {
            "trigger": "R3",
            "tier": "annotate",
            "itemId": item_id,
            "ref": ref,
            "text": f"Reminder ({ref}): recent edits/commits were not auto-linked to a branch or doc. Use <type>/t{num}-<slug> or link manually with 'lens-cmd projects ticket link-work {ref} branch <branch-name> --who <agent>'.",
        }
    except Exception:
        conn.rollback()
        return None
    finally:
        conn.close()


# ── Activity condensation & cursor pagination (§10.8, §10.11) ────────────────


def _format_duration_short(duration_ms: int | None) -> str:
    if duration_ms is None or duration_ms < 0:
        return ""
    secs = duration_ms / 1000.0
    if secs < 60:
        return f"{secs:.1f}s"
    mins = int(secs // 60)
    rem = int(round(secs % 60))
    return f"{mins}m {rem}s"


def _summarize_envelope(envelope: dict[str, Any]) -> tuple[str, list[str]]:
    kind = str(envelope.get("kind") or "")
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    exit_code = envelope.get("exitCode")
    duration_ms = envelope.get("durationMs")
    test_totals = payload.get("testTotals") if isinstance(payload.get("testTotals"), dict) else None

    if kind in ("file.edit", "file.write"):
        path = redact_secrets(str(payload.get("path") or "file"), max_len=MAX_COMMAND_CHARS)
        basename = path.rsplit("/", 1)[-1]
        return f"Edited 1 file: {basename}", [path]

    if kind == "doc.upsert":
        path = redact_secrets(str(payload.get("path") or "document"), max_len=MAX_COMMAND_CHARS)
        doc_kind = str(payload.get("docKind") or "document")
        doc_state = str(payload.get("docState") or "draft")
        basename = path.rsplit("/", 1)[-1]
        return f"Updated {doc_kind} ({doc_state}): {basename}", [path]

    if kind == "git.worktree":
        branch = redact_secrets(str(payload.get("branch") or ""), max_len=120)
        wt = redact_secrets(str(payload.get("worktree") or ""), max_len=160)
        return f"Created worktree {branch or wt}", [x for x in (branch, wt) if x]

    if kind == "git.worktree_remove":
        wt = redact_secrets(str(payload.get("worktree") or ""), max_len=160)
        return f"Removed worktree {wt}".strip(), [wt] if wt else []

    if kind == "git.branch":
        branch = redact_secrets(str(payload.get("branch") or ""), max_len=120)
        return f"Created branch {branch}", [branch] if branch else []

    if kind == "git.commit":
        sha = str(payload.get("commitSha") or "")[:9]
        subj = redact_secrets(str(payload.get("commitSubject") or ""), max_len=180)
        return f"Commit {sha} · {subj}".strip(" ·"), [subj] if subj else []

    if kind == "git.merge":
        ref = redact_secrets(str(payload.get("mergedRef") or payload.get("branch") or ""), max_len=120)
        sha = str(payload.get("commitSha") or "")[:9]
        return f"Merged {ref} {sha}".strip(), []

    if kind == "git.push":
        remote = redact_secrets(str(payload.get("remote") or "origin"), max_len=64)
        branch = redact_secrets(str(payload.get("branch") or ""), max_len=120)
        sha = str(payload.get("commitSha") or "")[:9]
        target = f"{remote}/{branch}" if branch else remote
        return f"Pushed {target} {sha}".strip(), [x for x in (target, sha) if x]

    if kind == "build.run":
        backend = str(payload.get("backend") or "bq")
        status = str(payload.get("status") or ("passed" if exit_code == 0 else "failed"))
        sha = str(payload.get("commitSha") or "")[:8]
        parts = [f"Build ({backend}) {status.upper()}"]
        if test_totals and "passed" in test_totals:
            total = int(test_totals.get("passed", 0)) + int(test_totals.get("failed", 0))
            parts.append(f"({test_totals.get('passed', 0)}/{total})")
        if sha:
            parts.append(f"@ {sha}")
        return " · ".join(parts), []

    # cmd.exec / test.run
    cmd = redact_secrets(str(payload.get("command") or kind), max_len=MAX_COMMAND_CHARS)
    parts = [cmd]
    if test_totals and "passed" in test_totals:
        passed = int(test_totals.get("passed", 0))
        failed = int(test_totals.get("failed", 0))
        verdict = "PASS" if failed == 0 and (exit_code in (None, 0)) else "FAIL"
        parts.append(f"{verdict} ({passed}/{passed + failed})")
    elif exit_code is not None:
        parts.append("PASS" if int(exit_code) == 0 else f"EXIT {int(exit_code)}")
    dur = _format_duration_short(duration_ms if isinstance(duration_ms, int) else None)
    if dur:
        parts.append(dur)
    return " · ".join(parts), []


def _extract_provenance(envelope: dict[str, Any]) -> dict[str, Any]:
    """Extract normalized non-secret provenance metadata from an event envelope."""
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    prov: dict[str, Any] = {}
    for key, raw in (
        ("agentId", envelope.get("agentId")),
        ("agentName", envelope.get("agentName") or payload.get("agentName")),
        ("harness", envelope.get("harness") or payload.get("harness")),
        ("model", envelope.get("model") or payload.get("model")),
        ("sessionId", envelope.get("sessionId")),
        ("source", envelope.get("source")),
    ):
        clean = str(raw or "").strip()
        if clean:
            prov[key] = redact_secrets(clean, max_len=160)
    return prov


def _record_activity_conn(
    conn: Any,
    *,
    item_id: str,
    envelope: dict[str, Any],
    rule: str,
) -> dict[str, Any]:
    """Append or collapse one pre-redacted Activity row idempotently."""
    idem_key = str(envelope.get("idempotencyKey") or "")
    if not idem_key:
        idem_key = "sha256:" + hashlib.sha256(
            json.dumps(envelope, sort_keys=True, default=str).encode("utf-8")
        ).hexdigest()
    existing = conn.execute(
        """
        SELECT event_id, timestamp_ms, agent_id, kind, summary, detail_lines_json,
               exit_code, duration_ms, test_totals_json, metadata_json
        FROM board_activity_events
        WHERE idempotency_key = ?
        """,
        (idem_key,),
    ).fetchone()
    if existing is not None:
        existing_meta = json.loads(existing[9]) if existing[9] else {}
        out_existing: dict[str, Any] = {
            "eventId": str(existing[0]),
            "timestampMs": int(existing[1]),
            "agentId": str(existing[2]),
            "kind": str(existing[3]),
            "summary": str(existing[4]),
            "detailLines": json.loads(existing[5]) if existing[5] else [],
            "exitCode": existing[6],
            "durationMs": existing[7],
            "testTotals": json.loads(existing[8]) if existing[8] else None,
            "deduped": True,
        }
        if existing_meta:
            out_existing["metadata"] = existing_meta
        return out_existing

    kind = str(envelope.get("kind") or "cmd.exec")
    agent_id = str(envelope.get("agentId") or "")
    ts_ms = int(envelope.get("timestampMs") or int(time.time() * 1000))
    source = str(envelope.get("source") or "")
    exit_code = envelope.get("exitCode")
    duration_ms = envelope.get("durationMs")
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    test_totals = payload.get("testTotals") if isinstance(payload.get("testTotals"), dict) else None
    provenance = _extract_provenance(envelope)

    summary, detail_lines = _summarize_envelope(envelope)

    # Collapse consecutive file.edit/file.write by same agent within 30 seconds (§10.8)
    if kind in ("file.edit", "file.write") and detail_lines:
        prev = conn.execute(
            """
            SELECT event_id, timestamp_ms, detail_lines_json
            FROM board_activity_events
            WHERE item_id = ? AND agent_id = ? AND kind IN ('file.edit', 'file.write')
              AND timestamp_ms <= ? AND (? - timestamp_ms) <= ?
            ORDER BY timestamp_ms DESC LIMIT 1
            """,
            (item_id, agent_id, ts_ms, ts_ms, EDIT_COLLAPSE_WINDOW_MS),
        ).fetchone()
        if prev is not None:
            prev_id, _prev_ts, prev_lines_raw = prev
            prev_lines = json.loads(prev_lines_raw) if prev_lines_raw else []
            merged = list(dict.fromkeys([*prev_lines, *detail_lines]))
            basenames = [p.rsplit("/", 1)[-1] for p in merged]
            shown = ", ".join(basenames[:5])
            if len(basenames) > 5:
                shown += f" (+{len(basenames) - 5} more)"
            new_summary = f"Edited {len(merged)} {'file' if len(merged) == 1 else 'files'}: {shown}"
            conn.execute(
                """
                UPDATE board_activity_events
                SET timestamp_ms = ?, summary = ?, detail_lines_json = ?
                WHERE event_id = ?
                """,
                (ts_ms, new_summary, json.dumps(merged, ensure_ascii=False), prev_id),
            )
            return {
                "eventId": str(prev_id),
                "timestampMs": ts_ms,
                "agentId": agent_id,
                "kind": kind,
                "summary": new_summary,
                "detailLines": merged,
                "collapsed": True,
            }

    event_id = str(envelope.get("eventId") or f"evt_{uuid.uuid4().hex}")
    now_ms = int(time.time() * 1000)
    conn.execute(
        """
        INSERT INTO board_activity_events
        (event_id, idempotency_key, item_id, timestamp_ms, agent_id, kind, summary,
         detail_lines_json, exit_code, duration_ms, test_totals_json, source, rule, metadata_json, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            event_id,
            idem_key,
            item_id,
            ts_ms,
            agent_id,
            kind,
            summary,
            json.dumps(detail_lines, ensure_ascii=False),
            int(exit_code) if isinstance(exit_code, int) and not isinstance(exit_code, bool) else None,
            int(duration_ms) if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) else None,
            json.dumps(test_totals, ensure_ascii=False) if test_totals is not None else None,
            source,
            rule,
            json.dumps(provenance, ensure_ascii=False),
            now_ms,
        ),
    )
    row: dict[str, Any] = {
        "eventId": event_id,
        "timestampMs": ts_ms,
        "agentId": agent_id,
        "kind": kind,
        "summary": summary,
    }
    if detail_lines:
        row["detailLines"] = detail_lines
    if isinstance(exit_code, int) and not isinstance(exit_code, bool):
        row["exitCode"] = exit_code
    if isinstance(duration_ms, int) and not isinstance(duration_ms, bool):
        row["durationMs"] = duration_ms
    if test_totals is not None:
        row["testTotals"] = test_totals
    if provenance:
        row["metadata"] = provenance
    return row


def list_activity(
    item_id: str,
    *,
    cursor: str | None = None,
    limit: int = 50,
    kinds: list[str] | None = None,
) -> dict[str, Any]:
    """Cursor-paginated Activity stream for ``board.activity_list`` (§10.11)."""
    eff_limit = max(1, min(int(limit), 200))
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        params: list[Any] = [item_id]
        clauses = ["item_id = ?"]
        if cursor and ":" in cursor:
            ts_str, ev_id = cursor.split(":", 1)
            try:
                c_ts = int(ts_str)
                clauses.append("(timestamp_ms < ? OR (timestamp_ms = ? AND event_id < ?))")
                params.extend([c_ts, c_ts, ev_id])
            except ValueError:
                pass
        if kinds:
            clean_kinds = [str(k).strip() for k in kinds if str(k).strip()]
            if clean_kinds:
                placeholders = ",".join("?" for _ in clean_kinds)
                clauses.append(f"kind IN ({placeholders})")
                params.extend(clean_kinds)
        params.append(eff_limit + 1)
        rows = conn.execute(
            f"""
            SELECT event_id, timestamp_ms, agent_id, kind, summary, detail_lines_json,
                   exit_code, duration_ms, test_totals_json, metadata_json
            FROM board_activity_events
            WHERE {' AND '.join(clauses)}
            ORDER BY timestamp_ms DESC, event_id DESC
            LIMIT ?
            """,
            tuple(params),
        ).fetchall()
        has_more = len(rows) > eff_limit
        page = rows[:eff_limit]
        events: list[dict[str, Any]] = []
        for r in page:
            item: dict[str, Any] = {
                "eventId": str(r[0]),
                "timestampMs": int(r[1]),
                "agentId": str(r[2]),
                "kind": str(r[3]),
                "summary": str(r[4]),
            }
            lines = json.loads(r[5]) if r[5] else []
            if lines:
                item["detailLines"] = lines
            if r[6] is not None:
                item["exitCode"] = int(r[6])
            if r[7] is not None:
                item["durationMs"] = int(r[7])
            if r[8]:
                item["testTotals"] = json.loads(r[8])
            if r[9]:
                meta = json.loads(r[9])
                if meta:
                    item["metadata"] = meta
            events.append(item)
        next_cursor = (
            f"{events[-1]['timestampMs']}:{events[-1]['eventId']}"
            if has_more and events
            else None
        )
        return {"events": events, "nextCursor": next_cursor}
    finally:
        conn.close()


# ── Envelope ingestion (§10.2–10.5, §10.7) ──────────────────────────


def _auto_link_specs_for_envelope(envelope: dict[str, Any]) -> list[dict[str, Any]]:
    """Derive typed auto-links to create/update from an attributed envelope."""
    kind = str(envelope.get("kind") or "")
    exit_code = envelope.get("exitCode")
    payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}

    # Failed commands (exitCode != 0) NEVER create or mutate git links (§10.5)
    if kind.startswith("git.") and exit_code is not None and int(exit_code) != 0:
        return []

    provenance = _extract_provenance(envelope)
    links: list[dict[str, Any]] = []
    if kind == "git.worktree":
        wt = str(payload.get("worktree") or "").strip()
        br = str(payload.get("branch") or "").strip()
        if wt:
            links.append({"kind": "implemented_in", "toType": "worktree", "toRef": wt, "metadata": dict(provenance)})
        if br:
            links.append({"kind": "implemented_in", "toType": "branch", "toRef": br, "metadata": dict(provenance)})
    elif kind == "git.branch":
        br = str(payload.get("branch") or "").strip()
        if br:
            links.append({"kind": "implemented_in", "toType": "branch", "toRef": br, "metadata": dict(provenance)})
    elif kind == "git.commit":
        sha = str(payload.get("commitSha") or "").strip()
        br = str(payload.get("branch") or "").strip()
        subj = str(payload.get("commitSubject") or "").strip()
        if sha:
            meta = dict(provenance)
            if br:
                meta["branch"] = br
            if subj:
                meta["commitSubject"] = subj
            links.append({"kind": "implemented_in", "toType": "pin", "toRef": sha, "toVersion": br or None, "metadata": meta})
    elif kind == "git.merge":
        sha = str(payload.get("commitSha") or "").strip()
        merged_ref = str(payload.get("mergedRef") or "").strip()
        if sha:
            meta = dict(provenance)
            if merged_ref:
                meta["mergedRef"] = merged_ref
            links.append({"kind": "implemented_in", "toType": "merge_commit", "toRef": sha, "metadata": meta})
    elif kind == "git.push":
        remote = str(payload.get("remote") or "origin").strip() or "origin"
        br = str(payload.get("branch") or "").strip()
        sha = str(payload.get("commitSha") or "").strip()
        push_ref = f"{remote}/{br}" if br else remote
        meta = dict(provenance)
        meta["remote"] = remote
        if br:
            meta["branch"] = br
        if sha:
            meta["commitSha"] = sha
        links.append(
            {
                "kind": "implemented_in",
                "toType": "push",
                "toRef": push_ref,
                "toVersion": sha or None,
                "metadata": meta,
            }
        )
    elif kind == "doc.upsert":
        path = str(payload.get("path") or "").strip()
        if path:
            links.append(
                {
                    "kind": "documented_by",
                    "toType": "document",
                    "toRef": path,
                    "docState": str(payload.get("docState") or "draft"),
                    "metadata": {
                        **provenance,
                        "docKind": str(payload.get("docKind") or "document"),
                        "title": str(payload.get("title") or path.rsplit("/", 1)[-1]),
                    },
                }
            )
    elif kind == "build.run":
        run_id = str(payload.get("runId") or "").strip()
        sha = str(payload.get("commitSha") or "").strip()
        if run_id:
            links.append(
                {
                    "kind": "built_by",
                    "toType": "build_run",
                    "toRef": run_id,
                    "toVersion": sha or None,
                    "metadata": {
                        **provenance,
                        "backend": str(payload.get("backend") or "bq"),
                        "status": str(payload.get("status") or "unknown"),
                        "testTotals": payload.get("testTotals"),
                    },
                }
            )
    return links


def _prune_removed_worktree_links(
    item_id: str,
    worktree: str,
    *,
    actor: str,
    removed_at_ms: int | None = None,
) -> int:
    """Prune active ``implemented_in`` ``worktree`` folder links when ``git worktree remove`` succeeds.

    Atomically serializes with ``board_store.add_link`` via ``board_worktree_lifecycle`` inside
    ``BEGIN IMMEDIATE``:
    - Records ``MAX(removed_at_ms)`` so an older retried ``git.worktree`` add cannot resurrect a
      removed worktree.
    - Guards against pruning when a strictly newer ``add`` (``added_at_ms > removed_at_ms``) has
      already been recorded (including unchanged-link adds).
    Leaves ``branch``, ``pin``, ``merge_commit``, and ``push`` links intact.
    """
    clean_wt = worktree.strip()
    if not clean_wt:
        return 0
    ts_ms = int(removed_at_ms) if removed_at_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        now = time.time()
        lc_row = conn.execute(
            """
            SELECT added_at_ms, removed_at_ms
            FROM board_worktree_lifecycle
            WHERE item_id = ? AND worktree = ?
            LIMIT 1
            """,
            (item_id, clean_wt),
        ).fetchone()
        latest_added_ms = int(lc_row[0]) if lc_row is not None else 0
        conn.execute(
            """
            INSERT INTO board_worktree_lifecycle (item_id, worktree, added_at_ms, removed_at_ms)
            VALUES (?, ?, 0, ?)
            ON CONFLICT(item_id, worktree) DO UPDATE SET
                removed_at_ms = CASE
                    WHEN excluded.removed_at_ms > board_worktree_lifecycle.removed_at_ms
                    THEN excluded.removed_at_ms
                    ELSE board_worktree_lifecycle.removed_at_ms
                END
            """,
            (item_id, clean_wt, ts_ms),
        )
        # Stale remove superseded by a strictly newer add: preserve the newer active worktree link.
        if latest_added_ms > ts_ms:
            conn.commit()
            return 0
        cur = conn.execute(
            """
            UPDATE board_links
            SET state = 'pruned', revision = revision + 1, updated_at = ?
            WHERE from_id = ? AND kind = 'implemented_in' AND to_type = 'worktree'
              AND to_ref = ? AND state = 'active'
            """,
            (now, item_id, clean_wt),
        )
        pruned = int(cur.rowcount or 0)
        if pruned > 0:
            board_store._stage_board_event(
                conn,
                event_type="link.pruned",
                item_id=item_id,
                actor=actor or "attribution",
                payload={"kind": "implemented_in", "toType": "worktree", "toRef": clean_wt, "reason": "worktree_removed"},
            )
            conn.commit()
            board_lane.committed()
        else:
            conn.commit()
        return pruned
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()


def _promote_unattributed_for_branch(
    *,
    item_id: str,
    branch: str = "",
    worktree: str = "",
    actor: str = "attribution",
    now_ms: int | None = None,
) -> int:
    """Promote earlier open unattributed entries on the same branch/worktree to ``item_id``."""
    clean_branch = branch.strip()
    clean_wt = worktree.strip()
    if not clean_branch and not clean_wt:
        return 0
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    matched_rows: list[tuple[str, dict[str, Any]]] = []
    try:
        ensure_board_schema(conn)
        open_rows = conn.execute(
            "SELECT id, envelope_json FROM board_unattributed_queue WHERE state = 'open'"
        ).fetchall()
        for uid, env_raw in open_rows:
            try:
                env = json.loads(env_raw) if env_raw else {}
            except ValueError:
                continue
            p = env.get("payload") if isinstance(env.get("payload"), dict) else {}
            eb = str(p.get("branch") or "").strip()
            ew = str(p.get("worktree") or env.get("cwd") or "").strip()
            if (clean_branch and eb and eb == clean_branch) or (clean_wt and ew and ew == clean_wt):
                matched_rows.append((str(uid), env))
    finally:
        conn.close()

    promoted = 0
    for uid, env in matched_rows:
        for spec in _auto_link_specs_for_envelope(env):
            board_store.add_link(
                from_id=item_id,
                kind=spec["kind"],
                to_type=spec["toType"],
                to_ref=spec["toRef"],
                to_version=spec.get("toVersion"),
                metadata=spec.get("metadata"),
                actor=actor or "attribution",
                origin="auto",
                rule="branch_continuity",
                doc_state=spec.get("docState"),
            )
        conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(conn)
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                UPDATE board_unattributed_queue
                SET state = 'linked', resolved_item_id = ?, resolved_by = ?, resolved_at_ms = ?
                WHERE id = ? AND state = 'open'
                """,
                (item_id, actor or "attribution", ts_ms, uid),
            )
            _record_activity_conn(conn, item_id=item_id, envelope=env, rule="branch_continuity")
            conn.commit()
            promoted += 1
        except Exception:
            conn.rollback()
        finally:
            conn.close()
    return promoted


def _ingest_single_envelope(
    env: dict[str, Any],
    *,
    skip_unattributed: bool = False,
    skip_reminders: bool = False,
) -> dict[str, Any]:
    payload = dict(env.get("payload") or {}) if isinstance(env.get("payload"), dict) else {}

    # Mandatory pre-storage recursive secret redaction across entire payload (§10.8, HOLD #1)
    payload = sanitize_payload_recursive(payload, max_len=MAX_COMMAND_CHARS)
    if isinstance(env.get("cwd"), str):
        env["cwd"] = redact_secrets(env["cwd"], max_len=MAX_COMMAND_CHARS)
    env["payload"] = payload

    ts_ms = int(env.get("timestampMs") or int(time.time() * 1000))
    env["timestampMs"] = ts_ms
    idem_key = str(env.get("idempotencyKey") or "")
    if not idem_key:
        idem_key = "sha256:" + hashlib.sha256(
            json.dumps(env, sort_keys=True, default=str).encode("utf-8")
        ).hexdigest()
        env["idempotencyKey"] = idem_key

    conn = _connect_ui_cache_db()
    reminders: list[dict[str, Any]] = []
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        resolution = resolve_attribution_conn(conn, env)

        # R1 (D-88): non-blocking branch/worktree naming notice on exit 0
        if (
            not skip_reminders
            and env.get("kind") in ("git.worktree", "git.branch")
            and (env.get("exitCode") is None or int(env["exitCode"]) == 0)
            and payload.get("branch")
        ):
            target_tid = resolution["targets"][0][0] if resolution["targets"] else "_"
            target_ref = resolution["targets"][0][1] if resolution["targets"] else ""
            branch_agent_id = str(env.get("agentId") or "").strip()
            branch_agent_name = str(env.get("agentName") or payload.get("agentName") or "").strip()
            if not branch_agent_id and not branch_agent_name:
                wt_path = str(payload.get("worktree") or env.get("cwd") or "").strip()
                if wt_path:
                    wt_row = conn.execute(
                        """
                        SELECT metadata_json FROM board_links
                        WHERE state = 'active' AND kind = 'implemented_in' AND to_type = 'worktree'
                          AND to_ref = ?
                        ORDER BY updated_at DESC LIMIT 1
                        """,
                        (wt_path,),
                    ).fetchone()
                    if wt_row and wt_row[0]:
                        try:
                            wt_meta = json.loads(wt_row[0])
                        except ValueError:
                            wt_meta = {}
                        if isinstance(wt_meta, dict):
                            branch_agent_id = str(wt_meta.get("agentId") or "").strip()
                            branch_agent_name = str(wt_meta.get("agentName") or "").strip()
                if not branch_agent_id and not branch_agent_name and target_tid not in ("", "_"):
                    owner_row = conn.execute(
                        "SELECT assignee_json FROM action_items WHERE id = ? LIMIT 1",
                        (target_tid,),
                    ).fetchone()
                    if owner_row and owner_row[0]:
                        try:
                            assignee = json.loads(owner_row[0])
                        except ValueError:
                            assignee = {}
                        if isinstance(assignee, dict):
                            owner_id = str(assignee.get("id") or "").strip()
                            if owner_id and not board_store.is_person(owner_id):
                                branch_agent_id = owner_id
            branch_reminder = evaluate_branch_naming_conn(
                conn,
                branch=str(payload["branch"]),
                session_id=str(env.get("sessionId") or "_"),
                ticket_id=target_tid,
                ticket_ref=target_ref,
                agent_id=branch_agent_id,
                agent_name=branch_agent_name,
                now_ms=ts_ms,
            )
            if branch_reminder is not None:
                reminders.append(branch_reminder)

        if not resolution["targets"]:
            if not skip_unattributed:
                kind = str(env.get("kind") or "event")
                path_or_ref = str(
                    payload.get("path")
                    or payload.get("branch")
                    or payload.get("worktree")
                    or payload.get("runId")
                    or payload.get("command")
                    or ""
                )
                label = redact_secrets(
                    str(payload.get("title") or path_or_ref.rsplit("/", 1)[-1] or kind),
                    max_len=140,
                )
                uid = f"unattr_{uuid.uuid4().hex[:16]}"
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_unattributed_queue
                    (id, idempotency_key, kind, label, path_or_ref, agent_id, seen_at_ms, reason, envelope_json, state)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
                    """,
                    (
                        uid,
                        idem_key,
                        kind,
                        label,
                        redact_secrets(path_or_ref, max_len=240),
                        str(env.get("agentId") or ""),
                        ts_ms,
                        str(resolution.get("reason") or "no_active_ticket"),
                        json.dumps(env, ensure_ascii=False),
                    ),
                )
            conn.commit()
            return {
                "attributed": False,
                "rule": "unattributed",
                "reason": resolution.get("reason") or "no_active_ticket",
                "skippedRefs": resolution.get("skippedRefs") or [],
                "reminders": reminders,
            }

        activity_rows: list[dict[str, Any]] = []
        pending_effect_targets: list[tuple[str, str]] = []
        for idx, (item_id, _ref) in enumerate(resolution["targets"]):
            per_target_key = f"{idem_key}#{idx}:{item_id}" if len(resolution["targets"]) > 1 else idem_key
            per_target_env = dict(env)
            if len(resolution["targets"]) > 1:
                per_target_env["idempotencyKey"] = per_target_key
            act = _record_activity_conn(
                conn,
                item_id=item_id,
                envelope=per_target_env,
                rule=str(resolution["rule"]),
            )
            activity_rows.append(act)
            if not act.get("deduped"):
                # Durably record pending side effects in the SAME transaction as the fresh activity insert.
                # Pre-existing historical board_activity_events rows (from before upgrade) are NOT added
                # here, so they never replay as pending.
                conn.execute(
                    """
                    INSERT OR IGNORE INTO board_activity_effects_pending
                    (idempotency_key, item_id, created_at_ms)
                    VALUES (?, ?, ?)
                    """,
                    (per_target_key, item_id, ts_ms),
                )
                pending_effect_targets.append((item_id, per_target_key))
            else:
                still_pending = conn.execute(
                    "SELECT 1 FROM board_activity_effects_pending WHERE idempotency_key = ? LIMIT 1",
                    (per_target_key,),
                ).fetchone()
                if still_pending is not None:
                    pending_effect_targets.append((item_id, per_target_key))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    # Apply side effects (prune, add_link, promote) ONLY for targets with a pending marker in
    # board_activity_effects_pending. If a crash or error occurs after activity commit and before
    # side effects finish, replay recovers cleanly; once all side effects succeed, we delete the
    # pending marker so future replays are strict no-ops.
    pruned_worktrees = 0
    link_specs = _auto_link_specs_for_envelope(env)
    created_links: list[dict[str, Any]] = []
    is_worktree_remove = env.get("kind") == "git.worktree_remove" and (
        env.get("exitCode") is None or int(env["exitCode"]) == 0
    )
    remove_wt = str(payload.get("worktree") or "").strip() if is_worktree_remove else ""

    for item_id, per_target_key in pending_effect_targets:
        if is_worktree_remove and remove_wt:
            pruned_worktrees += _prune_removed_worktree_links(
                item_id,
                remove_wt,
                actor=str(env.get("agentId") or "attribution"),
                removed_at_ms=ts_ms,
            )
        for spec in link_specs:
            res = board_store.add_link(
                from_id=item_id,
                kind=spec["kind"],
                to_type=spec["toType"],
                to_ref=spec["toRef"],
                to_version=spec.get("toVersion"),
                metadata=spec.get("metadata"),
                actor=str(env.get("agentId") or "attribution"),
                origin="auto",
                rule=str(resolution["rule"]),
                doc_state=spec.get("docState"),
                event_ts_ms=ts_ms,
            )
            if not res.get("superseded"):
                created_links.append(res)
        if len(resolution["targets"]) == 1 and str(env.get("kind") or "").startswith("git."):
            _promote_unattributed_for_branch(
                item_id=item_id,
                branch=str(payload.get("branch") or ""),
                worktree=str(payload.get("worktree") or ""),
                actor=str(env.get("agentId") or "attribution"),
                now_ms=ts_ms,
            )
        # Clear pending marker ONLY after prune/add_link/promote succeeded for this target.
        mark_conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(mark_conn)
            mark_conn.execute("BEGIN IMMEDIATE")
            mark_conn.execute(
                "DELETE FROM board_activity_effects_pending WHERE idempotency_key = ?",
                (per_target_key,),
            )
            mark_conn.commit()
        except Exception:
            mark_conn.rollback()
            raise
        finally:
            mark_conn.close()

    out: dict[str, Any] = {
        "attributed": True,
        "deduped": not pending_effect_targets,
        "targets": [{"itemId": tid, "ref": ref} for tid, ref in resolution["targets"]],
        "rule": resolution["rule"],
        "confidence": resolution["confidence"],
        "skippedRefs": resolution.get("skippedRefs") or [],
        "links": created_links,
        "activity": activity_rows,
        "reminders": reminders,
    }
    if pruned_worktrees:
        out["prunedWorktrees"] = pruned_worktrees
    return out


def ingest_event(
    envelope: dict[str, Any],
    *,
    skip_unattributed: bool = False,
    skip_reminders: bool = False,
) -> dict[str, Any]:
    """Ingest one §10.2 event envelope deterministically (zero LLM, idempotent).

    When ``cmd.exec`` carries chained git commands (e.g. ``cd wt && git commit ... && git push``),
    every git segment is ingested deterministically with sub-keys while preserving single-segment
    return shape.
    """
    env = dict(envelope)
    payload = dict(env.get("payload") or {}) if isinstance(env.get("payload"), dict) else {}

    if env.get("kind") in ("cmd.exec", "command.exec", "") and payload.get("command"):
        parsed_list = parse_git_commands(
            str(payload.get("command") or ""),
            stdout=str(payload.get("stdout") or ""),
            cwd=str(env.get("cwd") or ""),
        )
        if len(parsed_list) == 1:
            parsed_git = parsed_list[0]
            env["kind"] = parsed_git["kind"]
            for k, v in parsed_git.items():
                if k != "kind" and v and not payload.get(k):
                    payload[k] = v
            env["payload"] = payload
        elif len(parsed_list) > 1:
            base_idem = str(env.get("idempotencyKey") or "")
            seg_results: list[dict[str, Any]] = []
            for seg_idx, parsed_git in enumerate(parsed_list):
                seg_env = dict(env)
                seg_payload = dict(payload)
                seg_env["kind"] = parsed_git["kind"]
                for k, v in parsed_git.items():
                    if k != "kind" and v:
                        seg_payload[k] = v
                if parsed_git.get("worktree"):
                    seg_env["cwd"] = parsed_git["worktree"]
                seg_env["payload"] = seg_payload
                if base_idem:
                    seg_env["idempotencyKey"] = base_idem if seg_idx == 0 else f"{base_idem}#seg{seg_idx}"
                seg_results.append(
                    _ingest_single_envelope(
                        seg_env,
                        skip_unattributed=skip_unattributed,
                        skip_reminders=skip_reminders,
                    )
                )
            first = seg_results[0]
            all_links: list[dict[str, Any]] = []
            all_activity: list[dict[str, Any]] = []
            all_reminders: list[dict[str, Any]] = []
            all_targets: list[dict[str, Any]] = []
            seen_target_ids: set[str] = set()
            for r in seg_results:
                all_links.extend(r.get("links") or [])
                all_activity.extend(r.get("activity") or [])
                all_reminders.extend(r.get("reminders") or [])
                for t in r.get("targets") or []:
                    if t["itemId"] not in seen_target_ids:
                        seen_target_ids.add(t["itemId"])
                        all_targets.append(t)
            return {
                "attributed": any(r.get("attributed") for r in seg_results),
                "deduped": bool(seg_results) and all(r.get("deduped") for r in seg_results),
                "targets": all_targets,
                "rule": next((r["rule"] for r in seg_results if r.get("attributed")), first["rule"]),
                "confidence": next(
                    (r.get("confidence", "unattributed") for r in seg_results if r.get("attributed")),
                    first.get("confidence", "unattributed"),
                ),
                "skippedRefs": first.get("skippedRefs") or [],
                "links": all_links,
                "activity": all_activity,
                "reminders": all_reminders,
                "segments": seg_results,
            }

    env["payload"] = payload
    return _ingest_single_envelope(
        env,
        skip_unattributed=skip_unattributed,
        skip_reminders=skip_reminders,
    )


# ── One-step commit/link re-attribution (D-88 edge case) ─────────────────────


def reattribute_link(
    *,
    target_item_ref: str,
    link_id: str | None = None,
    commit_sha: str | None = None,
    to_ref: str | None = None,
    from_item_ref: str | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    """Move an active ``implemented_in`` link (e.g. a commit made inside another ticket's worktree)
    atomically to ``target_item_ref``, tombstoning the old ticket so re-reads never revert it."""
    from lens.domains.projects.ticket_rules import require_shape

    def require_ticket(item_id: str) -> None:
        row = conn.execute(
            "SELECT type, metadata_json FROM board_items WHERE id=?", (item_id,)
        ).fetchone()
        if not row or row[0] != "ticket":
            raise ValueError("Only ticket work can be reattributed")
        require_shape({"metadata": json.loads(row[1] or "{}")}, ticket=True)

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        target_item_id = board_store.resolve_item_id_by_ref_conn(conn, str(target_item_ref or "").strip())
        if target_item_id is None:
            conn.rollback()
            raise ValueError(f"Unknown target ticket: {target_item_ref}")

        require_ticket(target_item_id)
        from_item_id: str | None = None
        if from_item_ref is not None:
            from_item_id = board_store.resolve_item_id_by_ref_conn(conn, str(from_item_ref).strip())
            if from_item_id is None:
                conn.rollback()
                raise ValueError(f"Unknown source ticket: {from_item_ref}")
            require_ticket(from_item_id)

        rows: list[Any] = []
        clean_link_id = str(link_id or "").strip()
        clean_sha = str(commit_sha or "").strip()
        clean_ref = str(to_ref or "").strip()

        if clean_link_id:
            rows = conn.execute(
                """
                SELECT id, from_id, kind, to_type, to_ref, to_version, metadata_json
                FROM board_links
                WHERE id = ? AND state = 'active'
                """,
                (clean_link_id,),
            ).fetchall()
        elif clean_sha:
            if len(clean_sha) < 7 or not re.fullmatch(r"[0-9a-fA-F]{7,40}", clean_sha):
                conn.rollback()
                raise ValueError("commit_sha must be 7-40 hex characters")
            params: list[Any] = [clean_sha.lower() + "%"]
            sql = """
                SELECT id, from_id, kind, to_type, to_ref, to_version, metadata_json
                FROM board_links
                WHERE kind = 'implemented_in' AND state = 'active'
                  AND to_type IN ('pin', 'merge_commit', 'push')
                  AND (LOWER(to_ref) LIKE ? OR LOWER(COALESCE(to_version, '')) LIKE ?)
            """
            params.append(clean_sha.lower() + "%")
            if from_item_id is not None:
                sql += " AND from_id = ?"
                params.append(from_item_id)
            rows = conn.execute(sql, tuple(params)).fetchall()
        elif clean_ref:
            params = [clean_ref]
            sql = """
                SELECT id, from_id, kind, to_type, to_ref, to_version, metadata_json
                FROM board_links
                WHERE kind = 'implemented_in' AND state = 'active' AND to_ref = ?
            """
            if from_item_id is not None:
                sql += " AND from_id = ?"
                params.append(from_item_id)
            rows = conn.execute(sql, tuple(params)).fetchall()
        else:
            conn.rollback()
            raise ValueError("provide link_id, commit_sha, or to_ref to re-attribute")

        if not rows:
            conn.rollback()
            raise ValueError("No matching active implemented_in link found")
        distinct_sources = {str(r[1]) for r in rows}
        if len(rows) > 1 and len(distinct_sources) > 1:
            conn.rollback()
            raise ValueError("Ambiguous link matches multiple tickets; pass from_item_ref or link_id")
        if len(rows) > 1:
            # Prefer pin/merge_commit over push if both match a SHA on the same ticket
            rows.sort(key=lambda r: 0 if r[3] == "pin" else (1 if r[3] == "merge_commit" else 2))

        lid, old_item_id, lkind, to_type, ref_val, to_ver, meta_raw = rows[0]
        old_item_id = str(old_item_id)
        require_ticket(old_item_id)
        if from_item_id is not None and from_item_id != old_item_id:
            raise ValueError("Link does not belong to the specified source ticket")
        if lkind != "implemented_in":
            raise ValueError("Only implemented_in links can be reattributed")
        if old_item_id == target_item_id:
            conn.rollback()
            return {
                "moved": False,
                "linkId": str(lid),
                "fromItemId": old_item_id,
                "toItemId": target_item_id,
                "toType": str(to_type),
                "toRef": str(ref_val),
            }

        now = time.time()
        now_ms = int(now * 1000)
        old_meta = json.loads(meta_raw) if meta_raw else {}
        new_meta = dict(old_meta)
        new_meta["origin"] = "manual"
        new_meta["rule"] = "manual_reattribute"
        new_meta["reattributedFrom"] = old_item_id

        # 1. Prune link on old ticket
        conn.execute(
            "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
            (now, lid),
        )
        # 2. Tombstone on old ticket so PACT re-reads / backfill / audit never move it back
        target_key = f"{to_type}:{ref_val}"
        conn.execute(
            """
            INSERT OR REPLACE INTO board_link_tombstones
            (item_id, link_kind, target_key, removed_by, removed_at_ms)
            VALUES (?, ?, ?, ?, ?)
            """,
            (old_item_id, str(lkind), target_key, actor or "user", now_ms),
        )
        # 3. Clear any conflicting tombstone on the target ticket and upsert active manual link
        conn.execute(
            "DELETE FROM board_link_tombstones WHERE item_id = ? AND link_kind = ? AND target_key = ?",
            (target_item_id, str(lkind), target_key),
        )
        existing_target = conn.execute(
            """
            SELECT id FROM board_links
            WHERE from_id = ? AND kind = ? AND to_type = ? AND to_ref = ?
              AND COALESCE(to_version, '') = COALESCE(?, '') AND state = 'active'
            LIMIT 1
            """,
            (target_item_id, str(lkind), str(to_type), str(ref_val), to_ver),
        ).fetchone()
        if existing_target is not None:
            new_link_id = str(existing_target[0])
            conn.execute(
                "UPDATE board_links SET metadata_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
                (json.dumps(new_meta, ensure_ascii=False), now, new_link_id),
            )
        else:
            inserted = board_store._insert_link_conn(
                conn,
                from_id=target_item_id,
                kind=str(lkind),
                to_type=str(to_type),
                to_ref=str(ref_val),
                to_version=to_ver,
                metadata=new_meta,
                now=now,
            )
            new_link_id = inserted["id"]

        ev_payload = {
            "fromItemId": old_item_id,
            "toItemId": target_item_id,
            "linkKind": str(lkind),
            "toType": str(to_type),
            "toRef": str(ref_val),
            "actor": actor or "user",
        }
        board_store._stage_board_event(
            conn,
            event_type="link.reattributed",
            item_id=old_item_id,
            actor=actor or "user",
            payload=ev_payload,
        )
        board_store._stage_board_event(
            conn,
            event_type="link.reattributed",
            item_id=target_item_id,
            actor=actor or "user",
            payload=ev_payload,
        )
        conn.commit()
        board_lane.committed()
        return {
            "moved": True,
            "oldLinkId": str(lid),
            "linkId": new_link_id,
            "fromItemId": old_item_id,
            "toItemId": target_item_id,
            "toType": str(to_type),
            "toRef": str(ref_val),
            "metadata": new_meta,
        }
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()


# ── Unattributed pile APIs (§10.11) ──────────────────────────────────────────


def list_unattributed(
    *,
    include_within_grace: bool = False,
    limit: int = 100,
    now_ms: int | None = None,
) -> list[dict[str, Any]]:
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    cutoff_ms = ts_ms - UNATTRIBUTED_GRACE_MS
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        if include_within_grace:
            rows = conn.execute(
                """
                SELECT id, kind, label, path_or_ref, agent_id, seen_at_ms, reason
                FROM board_unattributed_queue
                WHERE state = 'open'
                ORDER BY seen_at_ms DESC LIMIT ?
                """,
                (max(1, min(int(limit), 500)),),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT id, kind, label, path_or_ref, agent_id, seen_at_ms, reason
                FROM board_unattributed_queue
                WHERE state = 'open' AND seen_at_ms <= ?
                ORDER BY seen_at_ms DESC LIMIT ?
                """,
                (cutoff_ms, max(1, min(int(limit), 500))),
            ).fetchall()
        return [
            {
                "id": str(r[0]),
                "kind": str(r[1]),
                "label": str(r[2]),
                "pathOrRef": str(r[3]),
                "agentId": str(r[4]),
                "seenAtMs": int(r[5]),
                "reason": str(r[6]),
            }
            for r in rows
        ]
    finally:
        conn.close()


def resolve_unattributed(
    *,
    entry_id: str,
    action: str,
    item_id: str | None = None,
    actor: str = "user",
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Link an unattributed item to a chosen ticket or dismiss it (writing a tombstone)."""
    clean_action = action.strip().lower()
    if clean_action not in ("link", "dismiss"):
        raise ValueError("action must be 'link' or 'dismiss'")
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id, kind, path_or_ref, envelope_json, state FROM board_unattributed_queue WHERE id = ?",
            (entry_id,),
        ).fetchone()
        if row is None:
            conn.rollback()
            raise ValueError(f"Unknown unattributed entry: {entry_id}")
        uid, kind, path_or_ref, env_raw, state = row
        envelope = json.loads(env_raw) if env_raw else {}

        if clean_action == "dismiss":
            conn.execute(
                """
                UPDATE board_unattributed_queue
                SET state = 'dismissed', resolved_by = ?, resolved_at_ms = ?
                WHERE id = ?
                """,
                (actor or "user", ts_ms, uid),
            )
            # Record global dismissal tombstone on item_id='*' so audit won't re-surface
            conn.execute(
                """
                INSERT OR REPLACE INTO board_link_tombstones
                (item_id, link_kind, target_key, removed_by, removed_at_ms)
                VALUES ('*', ?, ?, ?, ?)
                """,
                (str(kind), str(path_or_ref), actor or "user", ts_ms),
            )
            conn.commit()
            return {"resolved": True, "id": str(uid), "action": "dismiss"}

        # action == 'link'
        resolved_item = board_store.resolve_item_id_by_ref_conn(conn, str(item_id or ""))
        if resolved_item is None:
            conn.rollback()
            raise ValueError(f"Unknown board item: {item_id}")
        conn.execute(
            """
            UPDATE board_unattributed_queue
            SET state = 'linked', resolved_item_id = ?, resolved_by = ?, resolved_at_ms = ?
            WHERE id = ?
            """,
            (resolved_item, actor or "user", ts_ms, uid),
        )
        _record_activity_conn(conn, item_id=resolved_item, envelope=envelope, rule="manual")
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    links: list[dict[str, Any]] = []
    for spec in _auto_link_specs_for_envelope(envelope):
        links.append(
            board_store.add_link(
                from_id=resolved_item,
                kind=spec["kind"],
                to_type=spec["toType"],
                to_ref=spec["toRef"],
                to_version=spec.get("toVersion"),
                metadata=spec.get("metadata"),
                actor=actor or "user",
                origin="manual",
                rule="manual",
                doc_state=spec.get("docState"),
            )
        )
    env_payload = envelope.get("payload") if isinstance(envelope.get("payload"), dict) else {}
    promoted = _promote_unattributed_for_branch(
        item_id=resolved_item,
        branch=str(env_payload.get("branch") or ""),
        worktree=str(env_payload.get("worktree") or ""),
        actor=actor or "user",
        now_ms=ts_ms,
    )
    return {
        "resolved": True,
        "id": entry_id,
        "action": "link",
        "itemId": resolved_item,
        "links": links,
        "promoted": promoted,
    }


# ── Nerve Center filesystem watcher (§10.4) ──────────────────────────────────

_IGNORED_DIRS = frozenset({".git", "__pycache__", "node_modules"})


def _is_ignored_nerve_center_path(root: Path, path: Path) -> bool:
    try:
        rel = path.relative_to(root)
    except ValueError:
        return True
    for part in rel.parts:
        if part in _IGNORED_DIRS:
            return True
        if part.startswith(".") and part != ".pm-handoff":
            return True
    name = path.name
    if name.endswith((".tmp", ".part", "~", ".swp")):
        return True
    # Reject symlinks resolving outside Nerve Center root (§10.10)
    try:
        if path.is_symlink():
            resolved = path.resolve(strict=True)
            resolved.relative_to(root.resolve())
        st = path.stat()
        if not stat.S_ISREG(st.st_mode):
            return True
    except (OSError, ValueError):
        return True
    return False


def scan_nerve_center_once(
    root: Path,
    *,
    seen_hashes: dict[str, str] | None = None,
    agent_id: str = "",
    now_ms: int | None = None,
) -> list[dict[str, Any]]:
    """Deterministically scan Nerve Center docs and ingest new/changed files."""
    if not root.exists() or not root.is_dir():
        return []
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    results: list[dict[str, Any]] = []
    cache = seen_hashes if seen_hashes is not None else {}

    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d
            for d in dirnames
            if d not in _IGNORED_DIRS and (not d.startswith(".") or d == ".pm-handoff")
        ]
        for fname in sorted(filenames):
            fpath = Path(dirpath) / fname
            if _is_ignored_nerve_center_path(root, fpath):
                continue
            if not fname.lower().endswith((".md", ".html")):
                continue
            try:
                if fpath.stat().st_size > 512 * 1024:
                    continue
                raw = fpath.read_bytes()
            except OSError:
                continue
            content_sha = hashlib.sha256(raw).hexdigest()
            rel_path = fpath.relative_to(root).as_posix()
            if cache.get(rel_path) == content_sha:
                continue
            cache[rel_path] = content_sha
            text = raw.decode("utf-8", errors="replace")
            rec = recognize_document(rel_path, text)
            env = {
                "schemaVersion": 1,
                "eventId": f"evt_doc_{content_sha[:16]}",
                "idempotencyKey": f"fs.nerve_center:{rel_path}:{content_sha}",
                "timestampMs": ts_ms,
                "source": "fs.nerve_center",
                "agentId": agent_id,
                "sessionId": "fs.nerve_center",
                "harness": None,
                "cwd": str(root),
                "kind": "doc.upsert",
                "exitCode": 0,
                "durationMs": 0,
                "payload": {
                    "path": rel_path,
                    "docKind": rec["kind"],
                    "docState": rec["docState"],
                    "title": rec["title"],
                    "docMeta": {
                        "frontMatterTickets": rec["frontMatterTickets"],
                        "headings": rec["headings"],
                    },
                },
            }
            results.append(ingest_event(env))
    return results


class NerveCenterWatcher:
    """Debounced (1.5s) deterministic Nerve Center watcher (zero LLM, zero external deps)."""

    def __init__(
        self,
        root: Path,
        *,
        debounce_sec: float = NERVE_CENTER_DEBOUNCE_SEC,
        poll_interval_sec: float = 1.0,
    ) -> None:
        self._root = Path(root)
        self._debounce_sec = max(0.05, float(debounce_sec))
        self._poll_interval_sec = max(0.05, float(poll_interval_sec))
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._seen_hashes: dict[str, str] = {}
        self._pending_mtimes: dict[str, tuple[int, float]] = {}

    def poll_once(self, *, now: float | None = None) -> list[dict[str, Any]]:
        """Check mtimes; ingest any file stable for >= debounce_sec."""
        t = now if now is not None else time.monotonic()
        if not self._root.exists() or not self._root.is_dir():
            return []
        ready: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(self._root):
            dirnames[:] = [
                d
                for d in dirnames
                if d not in _IGNORED_DIRS and (not d.startswith(".") or d == ".pm-handoff")
            ]
            for fname in filenames:
                if not fname.lower().endswith((".md", ".html")):
                    continue
                fpath = Path(dirpath) / fname
                if _is_ignored_nerve_center_path(self._root, fpath):
                    continue
                try:
                    mtime_ns = fpath.stat().st_mtime_ns
                except OSError:
                    continue
                rel = fpath.relative_to(self._root).as_posix()
                prev = self._pending_mtimes.get(rel)
                if prev is None or prev[0] != mtime_ns:
                    self._pending_mtimes[rel] = (mtime_ns, t)
                elif (t - prev[1]) >= self._debounce_sec:
                    ready.append(fpath)
        results: list[dict[str, Any]] = []
        for fpath in ready:
            try:
                if fpath.stat().st_size > 512 * 1024:
                    continue
                raw = fpath.read_bytes()
            except OSError:
                continue
            rel = fpath.relative_to(self._root).as_posix()
            sha = hashlib.sha256(raw).hexdigest()
            if self._seen_hashes.get(rel) == sha:
                continue
            self._seen_hashes[rel] = sha
            rec = recognize_document(rel, raw.decode("utf-8", errors="replace"))
            results.append(
                ingest_event(
                    {
                        "schemaVersion": 1,
                        "eventId": f"evt_doc_{sha[:16]}",
                        "idempotencyKey": f"fs.nerve_center:{rel}:{sha}",
                        "timestampMs": int(time.time() * 1000),
                        "source": "fs.nerve_center",
                        "agentId": "",
                        "sessionId": "fs.nerve_center",
                        "harness": None,
                        "cwd": str(self._root),
                        "kind": "doc.upsert",
                        "exitCode": 0,
                        "durationMs": 0,
                        "payload": {
                            "path": rel,
                            "docKind": rec["kind"],
                            "docState": rec["docState"],
                            "title": rec["title"],
                            "docMeta": {
                                "frontMatterTickets": rec["frontMatterTickets"],
                                "headings": rec["headings"],
                            },
                        },
                    }
                )
            )
        return results

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="lens-nerve-center-watcher", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 2.0) -> None:
        self._stop.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=timeout)
        self._thread = None

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.poll_once()
            except Exception as exc:
                logger.warning("[board.attribution.watcher_poll_failed] nerve center watcher poll failed: %s", exc)
            self._stop.wait(self._poll_interval_sec)


# ── Spool drain for Nexus userland hooks.d observer ──────────────────────────


def default_spool_dir() -> Path:
    override = os.environ.get("LENS_ATTRIBUTION_SPOOL_DIR")
    if override and override.strip():
        return Path(override.strip())
    return Path.home() / ".local/state/lens/attribution-spool"


def drain_attribution_spool(spool_dir: Path | None = None) -> dict[str, Any]:
    """Drain spooled JSONL §10.2 envelopes written by Nexus userland hooks."""
    base = spool_dir if spool_dir is not None else default_spool_dir()
    events_file = base / "events.jsonl"
    cursor_file = base / "cursor.offset"
    if not events_file.exists() or events_file.is_symlink():
        return {"processed": 0, "errors": 0}
    try:
        offset = int(cursor_file.read_text(encoding="ascii").strip()) if cursor_file.exists() else 0
    except (OSError, ValueError):
        offset = 0
    try:
        size = events_file.stat().st_size
    except OSError:
        return {"processed": 0, "errors": 0}
    if offset > size:
        offset = 0
    processed = 0
    errors = 0
    new_offset = offset
    try:
        with events_file.open("rb") as fh:
            fh.seek(offset)
            while True:
                line = fh.readline()
                if not line:
                    break
                if not line.endswith(b"\n"):
                    # Wait for complete line write
                    break
                line_end = fh.tell()
                raw = line.decode("utf-8", errors="replace").strip()
                if not raw:
                    new_offset = line_end
                    continue
                try:
                    env = json.loads(raw)
                except ValueError as exc:
                    # Skip malformed JSON line permanently so it doesn't wedge the spool
                    logger.warning(
                        "[board.attribution.spool_ingest_failed] skipping malformed JSON line at offset=%d: %s",
                        new_offset,
                        exc,
                    )
                    errors += 1
                    new_offset = line_end
                    continue
                if not isinstance(env, dict):
                    new_offset = line_end
                    continue
                try:
                    ingest_event(env)
                    processed += 1
                    new_offset = line_end
                except Exception as exc:
                    # Keep cursor before failed event so transient DB errors retry next tick
                    logger.error(
                        "[board.attribution.spool_ingest_failed] ingest_event failed at offset=%d: %s",
                        new_offset,
                        exc,
                    )
                    errors += 1
                    break
        if new_offset != offset:
            base.mkdir(parents=True, exist_ok=True)
            tmp = base / "cursor.offset.tmp"
            tmp.write_text(f"{new_offset}\n", encoding="ascii")
            os.replace(tmp, cursor_file)
    except OSError as exc:
        logger.warning("[board.attribution.spool_ingest_failed] spool I/O error (%s): %s", events_file, exc)
    return {"processed": processed, "errors": errors}


# ── Periodic deterministic 15-min audit (§10.7, O14) ─────────────────────────


def run_deterministic_audit(
    *,
    nerve_center_root: Path | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Run the periodic deterministic audit (zero LLM, idempotent, respects manual links & tombstones)."""
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    promoted = 0
    reattributed = 0
    orphans_past_grace = 0

    # First drain any new spooled hook envelopes
    spool_res = drain_attribution_spool()

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        # 1. Drain unattributed_queue
        open_rows = conn.execute(
            "SELECT id, kind, path_or_ref, agent_id, seen_at_ms, envelope_json FROM board_unattributed_queue WHERE state = 'open'"
        ).fetchall()
    finally:
        conn.close()

    for uid, kind, path_or_ref, agent_id, seen_at_ms, env_raw in open_rows:
        env = json.loads(env_raw) if env_raw else {}
        # Re-read Nerve Center doc if it exists on disk to pick up newly added front matter
        if kind == "doc.upsert" and nerve_center_root is not None and path_or_ref:
            candidate = nerve_center_root / str(path_or_ref)
            if not _is_ignored_nerve_center_path(nerve_center_root, candidate):
                try:
                    rec = recognize_document(str(path_or_ref), candidate.read_text(encoding="utf-8", errors="replace"))
                    payload = dict(env.get("payload") or {})
                    payload["docKind"] = rec["kind"]
                    payload["docState"] = rec["docState"]
                    payload["title"] = rec["title"]
                    payload["docMeta"] = {
                        "frontMatterTickets": rec["frontMatterTickets"],
                        "headings": rec["headings"],
                    }
                    env["payload"] = payload
                except OSError:
                    pass
        conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(conn)
            res = resolve_attribution_conn(conn, env)
        finally:
            conn.close()
        if res["targets"]:
            target_item_id = res["targets"][0][0]
            # Promote with origin='auto', rule='audit' (respecting tombstones)
            for spec in _auto_link_specs_for_envelope(env):
                board_store.add_link(
                    from_id=target_item_id,
                    kind=spec["kind"],
                    to_type=spec["toType"],
                    to_ref=spec["toRef"],
                    to_version=spec.get("toVersion"),
                    metadata=spec.get("metadata"),
                    actor="audit",
                    origin="auto",
                    rule="audit",
                    doc_state=spec.get("docState"),
                )
            conn = _connect_ui_cache_db()
            try:
                ensure_board_schema(conn)
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """
                    UPDATE board_unattributed_queue
                    SET state = 'linked', resolved_item_id = ?, resolved_by = 'audit', resolved_at_ms = ?
                    WHERE id = ?
                    """,
                    (target_item_id, ts_ms, uid),
                )
                _record_activity_conn(conn, item_id=target_item_id, envelope=env, rule="audit")
                conn.commit()
                promoted += 1
            finally:
                conn.close()

    # 2. Re-attribute misattributed origin='auto', rule='active_ticket' links when an explicit ref now exists
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        auto_active_links = conn.execute(
            """
            SELECT id, from_id, kind, to_type, to_ref, to_version, metadata_json
            FROM board_links
            WHERE state = 'active'
              AND json_extract(metadata_json, '$.origin') = 'auto'
              AND json_extract(metadata_json, '$.rule') = 'active_ticket'
            """
        ).fetchall()
    finally:
        conn.close()

    for lid, from_id, lkind, to_type, to_ref, to_ver, meta_raw in auto_active_links:
        meta = json.loads(meta_raw) if meta_raw else {}
        explicit_refs: list[str] = []
        if to_type == "document" and nerve_center_root is not None:
            doc_path = nerve_center_root / str(to_ref)
            if not _is_ignored_nerve_center_path(nerve_center_root, doc_path):
                try:
                    rec = recognize_document(str(to_ref), doc_path.read_text(encoding="utf-8", errors="replace"))
                    explicit_refs = list(rec["frontMatterTickets"])
                except OSError:
                    pass
        if not explicit_refs:
            explicit_refs = extract_ticket_refs(str(to_ref))
        if not explicit_refs:
            continue

        conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(conn)
            new_item_id = board_store.resolve_item_id_by_ref_conn(conn, explicit_refs[0])
            if new_item_id is None or new_item_id == from_id:
                continue
            if board_store._is_link_tombstoned_conn(conn, new_item_id, lkind, to_type, to_ref):
                continue
            # Atomically move link from old item to new item and append audit.reattributed on both
            conn.execute("BEGIN IMMEDIATE")
            now = time.time()
            conn.execute(
                "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
                (now, lid),
            )
            new_meta = dict(meta)
            new_meta["origin"] = "auto"
            new_meta["rule"] = "audit"
            board_store._insert_link_conn(
                conn,
                from_id=new_item_id,
                kind=lkind,
                to_type=to_type,
                to_ref=to_ref,
                to_version=to_ver,
                metadata=new_meta,
                now=now,
            )
            event_payload = {
                "fromItemId": from_id,
                "toItemId": new_item_id,
                "linkKind": lkind,
                "toType": to_type,
                "toRef": to_ref,
                "actor": "audit",
            }
            board_store._stage_board_event(
                conn,
                event_type="audit.reattributed",
                item_id=from_id,
                actor="audit",
                payload=event_payload,
            )
            board_store._stage_board_event(
                conn,
                event_type="audit.reattributed",
                item_id=new_item_id,
                actor="audit",
                payload=event_payload,
            )
            conn.commit()
            board_lane.committed()
            reattributed += 1
        except Exception:
            conn.rollback()
            board_lane.discard()
        finally:
            conn.close()

    # 3. Orphan check (past 30-min grace window)
    orphans = list_unattributed(include_within_grace=False, now_ms=ts_ms)
    orphans_past_grace = len(orphans)

    result = {
        "ranAtMs": ts_ms,
        "spoolProcessed": spool_res["processed"],
        "promoted": promoted,
        "reattributed": reattributed,
        "orphansPastGrace": orphans_past_grace,
    }
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_audit_state (id, last_run_at_ms, last_result_json)
            VALUES ('default', ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                last_run_at_ms = excluded.last_run_at_ms,
                last_result_json = excluded.last_result_json
            """,
            (ts_ms, json.dumps(result, ensure_ascii=False)),
        )
        conn.commit()
    finally:
        conn.close()
    return result


def maybe_run_periodic_audit(
    *,
    interval_ms: int = AUDIT_INTERVAL_MS,
    nerve_center_root: Path | None = None,
    now_ms: int | None = None,
) -> dict[str, Any] | None:
    """Run ``run_deterministic_audit`` only if >= ``interval_ms`` elapsed since last run."""
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        row = conn.execute("SELECT last_run_at_ms FROM board_audit_state WHERE id = 'default'").fetchone()
    finally:
        conn.close()
    if row is not None and (ts_ms - int(row[0])) < interval_ms:
        return None
    return run_deterministic_audit(nerve_center_root=nerve_center_root, now_ms=ts_ms)
