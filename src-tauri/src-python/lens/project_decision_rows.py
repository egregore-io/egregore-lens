"""Plan an idempotent Markdown edit using decisions already returned by C43.

First call plan_decision_rows with the saved page and its stable document ID.
For each pending row an authorized caller may obtain a Board receipt and
persist its association with row.key. Call again with those authoritative
records, keyed by row.key. Save only against the returned base_sha256.

Nothing here allocates aliases, changes decisions, sends messages or writes
files. A bare D-n in its own column uses the existing Markdown reference chip.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

MARKER = "<!-- lens:decisions -->"
_REVIEW_HEADING = "## Decisions for our first review"
_HEADERS = ["Question", "Original proposal"]
_LIMIT = 2 * 1024 * 1024
_ALIAS = re.compile(r"D-[1-9][0-9]{0,15}")
_BAD_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")


@dataclass(frozen=True)
class DecisionRow:
    key: str
    question: str
    proposal: str
    line: int
    decision_id: str | None = None
    ref: str | None = None


@dataclass(frozen=True)
class DecisionRowPlan:
    content: str
    base_sha256: str
    rows: tuple[DecisionRow, ...]
    changed: bool

    @property
    def pending(self) -> tuple[DecisionRow, ...]:
        return tuple(row for row in self.rows if row.ref is None)


def _normalize(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).split())


def _row_key(project_id: str, document_id: str, question: str) -> str:
    # An edited question is a new proposal. Do not bind it to a frozen ruling
    # merely because the old question occupied the same row.
    scope = ["lens-decision-row-v1", project_id, document_id, _normalize(question)]
    return hashlib.sha256(json.dumps(scope, separators=(",", ":")).encode()).hexdigest()


def _cells(line: str) -> list[str]:
    line = line.strip(" \t\r\n")
    if len(line) < 2 or not line.startswith("|") or not line.endswith("|"):
        return []
    return [c.strip().replace(r"\|", "|") for c in re.split(r"(?<!\\)\|", line[1:-1])]


def _headers(lines: list[str]):
    """Recognize an opt-in marker or the plan's exact review table outside examples."""
    i = 0
    if lines and lines[0].strip() == "---":
        i = next((n + 1 for n, line in enumerate(lines[1:], 1) if line.strip() == "---"), len(lines))
    review = marked = False
    fence = ""
    while i < len(lines):
        raw = lines[i]
        i += 1
        text = raw.strip()
        if fence:
            if len(text) >= len(fence) and not text.strip(fence[0]):
                fence = ""
            continue
        if not text:
            continue
        if marked:
            marked = False
            if raw.startswith(("    ", "\t")) or not _cells(raw):
                raise ValueError(f"Line {i}: expected a decision table after the marker")
            yield i - 1
            continue
        if raw.startswith(("    ", "\t")):
            continue
        if match := re.match(r"(`{3,}|~{3,})", text):
            fence = match[1]
        elif text == MARKER:
            marked = True
        elif re.match(r"^#{1,6}(?:\s|$)", text):
            review = text in ("## Decisions", _REVIEW_HEADING)
        elif review and _cells(raw) in (_HEADERS, [*_HEADERS, "Decision"]):
            yield i - 1
    if marked:
        raise ValueError("Missing decision table after the marker")


def unlinked_line(content: str) -> int | None:
    """Locate a missing chip, without asserting that present aliases resolve."""
    lines = content.splitlines()
    for start in _headers(lines):
        labels = _cells(lines[start])
        if labels not in (_HEADERS, [*_HEADERS, "Decision"]):
            continue
        for index in range(start + 2, len(lines)):
            row = _cells(lines[index])
            if len(row) != len(labels):
                break
            if len(row) == 2 or not row[2]:
                return index + 1
    return None


def _resolve(record: Any, project_id: str, question: str, line: int) -> tuple[str, str]:
    # Accept a C43 ActionDecision or its serialized form. Never read the answer.
    def field(name: str):
        return record.get(name) if isinstance(record, Mapping) else getattr(record, name, None)

    if field("project_id") != project_id:
        raise ValueError(f"Line {line}: decision belongs to another project")
    title = field("title")
    if not isinstance(title, str) or _normalize(title) != _normalize(question):
        raise ValueError(f"Line {line}: frozen decision question differs")
    identity, ref = field("id"), field("ref")
    if not isinstance(identity, str) or not identity.strip() or not isinstance(ref, str) or not _ALIAS.fullmatch(ref):
        raise ValueError(f"Line {line}: invalid Board decision identity or reference")
    return identity, ref


def _append(line: str, value: str) -> str:
    end = line.rindex("|") + 1
    return line[:end] + " " + value + " |" + line[end:]


def plan_decision_rows(
    content: str,
    *,
    project_id: str,
    document_id: str,
    decisions: Mapping[str, Any] | None = None,
) -> DecisionRowPlan:
    """Identify review questions, preserving proposals, order, line endings and rulings.

    Unmarked tables outside the designated review section are ignored. Elsewhere
    place MARKER immediately above a Question / Original proposal table. Refuse
    ambiguous bindings atomically. No authoritative match means no new chip.
    """
    if not project_id.strip() or not document_id.strip():
        raise ValueError("A project and stable document ID are required")
    raw = content.encode("utf-8")
    if len(raw) > _LIMIT:
        raise ValueError("Page exceeds 2 MiB")
    records = decisions if decisions is not None else {}
    lines = content.splitlines(keepends=True)
    edits: dict[int, str] = {}
    rows: list[DecisionRow] = []
    keys: set[str] = set()
    ids: set[str] = set()
    aliases: set[str] = set()
    for start in _headers(lines):
        labels = _cells(lines[start])
        linked = labels == [*_HEADERS, "Decision"]
        if not linked and labels != _HEADERS:
            raise ValueError(f"Line {start + 1}: expected Question and Original proposal columns")
        rules = _cells(lines[start + 1]) if start + 1 < len(lines) else []
        if len(rules) != len(labels) or not all(re.fullmatch(r":?-{3,}:?", rule) for rule in rules):
            raise ValueError(f"Line {start + 2}: invalid decision table delimiter")
        first = len(rows)
        for idx in range(start + 2, len(lines)):
            text = lines[idx]
            if not text.strip() or not text.lstrip().startswith("|"):
                break
            cells = _cells(text)
            line = idx + 1
            if len(cells) != len(labels):
                raise ValueError(f"Line {line}: wrong number of decision cells")
            question, proposal = cells[:2]
            if (not question or len(question) > 200 or len(proposal) > 2000
                    or _BAD_TEXT.search(question) or _BAD_TEXT.search(proposal)):
                raise ValueError(f"Line {line}: invalid question or proposal")
            key = _row_key(project_id, document_id, question)
            if key in keys:
                raise ValueError(f"Line {line}: duplicate decision question")
            keys.add(key)
            prior = cells[2] if linked else ""
            identity = ref = None
            if key in records:
                identity, ref = _resolve(records[key], project_id, question, line)
                if identity in ids or ref in aliases:
                    raise ValueError(f"Line {line}: reused Board decision or alias")
                ids.add(identity)
                aliases.add(ref)
            if prior and prior != ref:
                raise ValueError(f"Line {line}: existing reference lacks a matching Board record")
            rows.append(DecisionRow(key, question, proposal, line, identity, ref))
        batch = rows[first:]
        if not batch:
            raise ValueError(f"Line {start + 1}: empty decision table")
        if not any(row.ref for row in batch):
            continue
        if not linked:
            edits[start] = _append(lines[start], "Decision")
            edits[start + 1] = _append(lines[start + 1], "---")
        for row in batch:
            idx = row.line - 1
            if not linked:
                edits[idx] = _append(lines[idx], row.ref or "")
            elif row.ref and not _cells(lines[idx])[2]:
                end = lines[idx].rindex("|")
                edits[idx] = lines[idx][:end].rstrip() + " " + row.ref + " " + lines[idx][end:]
    for index, value in edits.items():
        lines[index] = value
    result = "".join(lines)
    if len(result.encode("utf-8")) > _LIMIT:
        raise ValueError("Proposed page exceeds 2 MiB")
    return DecisionRowPlan(result, hashlib.sha256(raw).hexdigest(), tuple(rows), result != content)
