"""Comment thread subjects: versioned, discriminated, bounded objects.

A subject is ``{kind, v, ...}``. Each ``(kind, v)`` has a strict validator:
every field is checked and bounded, unknown fields are refused, and the
encoded subject is at most 16 KiB. Unknown kinds and versions are refused.
Adding a kind is a code change here; the table needs no migration.

``task`` revision 1: ``{kind: "task", v: 1, taskId}``, the task's stable primary id.

``decision`` revision 1: ``{kind: "decision", v: 1, decisionId}``, an Action Board
decision's stable primary id (C43). Like a task, it carries no project: the
thread's project is the decision's own, read when the thread opens.

``file_range`` revision 1: a CAPTURED reference to a span of a file. It is not
permission to read the path and not proof that the file still matches; the
``quote`` is kept so the comment stays meaningful after the file changes.

- ``projectId?``: the Lens project the path is relative to.
- ``resourceId?``: an opaque workspace/resource identity (for example a
  project resource id); stored, never resolved.
- ``path``: relative POSIX path, normalised (no ``.`` or empty segments),
  no ``..``, no leading ``/``, no backslash, no drive letter.
- ``range``: ``{startLine, endLine, startColumn?, endColumn?}`` in the
  CodeMirror convention this repo's editor uses: lines are 1-based; columns
  are 0-based offsets in UTF-16 code units within the line; the start
  position is inclusive and the end position exclusive. Without columns the
  range covers whole lines ``startLine`` to ``endLine`` inclusive.
- ``quote``: the highlighted text when the thread was opened.
- ``revision?`` (e.g. a commit) and ``contentHash?`` (e.g. ``sha256:<hex>``)
  identify the content the range was captured against, when known.
- ``before?``/``after?``: short context around the quote.
- ``headingPath?``: markdown heading titles enclosing the range.
- ``language?``: a language or mime-like token.

``file`` revision 1: a comment placed in the file reader on a local file, located
the way crit locates comments (``lens.domains.comments.file_anchors``):

- ``path``: the absolute, normalised POSIX path the reader opened.
- ``startLine``/``endLine``: 1-based source lines (inclusive) when placed.
- ``block``: what was pointed at (``paragraph``, ``heading``, ``list``, ``list_item``,
  ``table``, ``code``, ``image``, ``blockquote``, ``html``, ``rule``,
  ``math`` or ``block``).
- ``anchor``: the full source text of those lines when placed (it may be
  cut at a line boundary for a very long block).
- ``quote?``: the exact selected words of a highlight.
- ``contentHash?``: for an explicit list item, the SHA-256 of the captured file bytes.
- ``projectId?``: the project the host knows the file belongs to.

The subject is the placement as captured and never changes; where the
comment is NOW lives beside it (``file_comment_anchors``).

Canonical keys (``subject_key``) make "threads for this task" and "threads
for this file" one indexed lookup: task -> the task id; decision -> the
decision id; file_range ->
``"<projectId or empty>:<path>"``; file -> the absolute path.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

from lens.domains.projects._helpers import _validate_project_id
from lens.domains.projects.action_board_rules import (
    entity_id,
    has_control_character,
    multiline_text,
    single_line_text,
)

SUBJECT_MAX_BYTES = 16 * 1024
_PATH_MAX = 1024
_QUOTE_MAX = 4000
_CONTEXT_MAX = 500
_HEADINGS_MAX = 12
_HEADING_MAX = 200
_LINE_MAX = 10_000_000
_COLUMN_MAX = 1_000_000
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+/-]{0,63}")
_REVISION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:+/-]{0,127}")
_CONTENT_HASH = re.compile(r"[a-z0-9-]{1,16}:[A-Za-z0-9+/=_-]{1,128}")
_DRIVE = re.compile(r"[A-Za-z]:")


@dataclass(frozen=True)
class Subject:
    kind: str
    version: int
    key: str
    value: dict[str, Any]
    project_id: str | None
    task_id: str | None = None
    decision_id: str | None = None

    def json(self) -> str:
        return json.dumps(self.value, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


def _fields(raw: dict[str, Any], required: set[str], optional: set[str], label: str) -> None:
    keys = set(raw)
    missing = required - keys
    if missing:
        raise RuntimeError(f"{label} subject is missing {', '.join(sorted(missing))}")
    unknown = keys - required - optional
    if unknown:
        raise RuntimeError(f"{label} subject has unknown fields: {', '.join(sorted(unknown))}")


def _int(value: Any, label: str, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise RuntimeError(f"{label} must be an integer from {low} to {high}")
    return value


def _path(value: Any) -> str:
    if not isinstance(value, str) or not value:
        raise RuntimeError("file_range path cannot be empty")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise RuntimeError("file_range path is not valid text") from exc
    if has_control_character(value) or "\\" in value:
        raise RuntimeError("file_range path contains control characters or backslashes")
    if value.startswith("/"):
        raise RuntimeError("file_range path must be relative")
    path = "/".join(segment for segment in value.split("/") if segment not in ("", "."))
    _require_canonical_relative(path)
    if len(path) > _PATH_MAX:
        raise RuntimeError(f"file_range path exceeds {_PATH_MAX} characters")
    return path


def _require_canonical_relative(path: str) -> None:
    """Re-check the NORMALISED path (string rules only; never touches the filesystem).

    It must be non-empty and relative: no leading separator (absolute or UNC),
    no backslash, no drive designator in any segment (``C:``, ``C:x``), and no
    ``.``, ``..`` or empty segment.
    """
    if not path:
        raise RuntimeError("file_range path cannot be empty")
    if path.startswith("/") or "\\" in path:
        raise RuntimeError("file_range path must be relative")
    for segment in path.split("/"):
        if segment in ("", "."):
            raise RuntimeError("file_range path must be relative")
        if segment == "..":
            raise RuntimeError("file_range path cannot traverse with ..")
        if _DRIVE.match(segment):
            raise RuntimeError("file_range path must be relative, not a drive path")


def _range(value: Any) -> dict[str, int]:
    if not isinstance(value, dict):
        raise RuntimeError("file_range range must be an object")
    _fields(value, {"startLine", "endLine"}, {"startColumn", "endColumn"}, "file_range range")
    out = {
        "startLine": _int(value["startLine"], "range.startLine", 1, _LINE_MAX),
        "endLine": _int(value["endLine"], "range.endLine", 1, _LINE_MAX),
    }
    for name in ("startColumn", "endColumn"):
        if name in value:
            out[name] = _int(value[name], f"range.{name}", 0, _COLUMN_MAX)
    if ("startColumn" in out) != ("endColumn" in out):
        raise RuntimeError("range needs both startColumn and endColumn, or neither")
    start = (out["startLine"], out.get("startColumn", 0))
    end = (out["endLine"], out.get("endColumn", 0))
    if end < start:
        raise RuntimeError("range end must not be before its start")
    return out


def _token(value: Any, pattern: re.Pattern[str], label: str) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise RuntimeError(f"invalid {label}")
    return value


def _parse_task_subject(raw: dict[str, Any]) -> Subject:
    _fields(raw, {"kind", "v", "taskId"}, set(), "task")
    task_id = entity_id(raw["taskId"], "subject taskId")
    return Subject("task", 1, task_id, {"kind": "task", "v": 1, "taskId": task_id}, None, task_id)


def _parse_decision_subject(raw: dict[str, Any]) -> Subject:
    _fields(raw, {"kind", "v", "decisionId"}, set(), "decision")
    decision_id = entity_id(raw["decisionId"], "subject decisionId")
    value = {"kind": "decision", "v": 1, "decisionId": decision_id}
    return Subject("decision", 1, decision_id, value, None, decision_id=decision_id)


def _parse_file_range_subject(raw: dict[str, Any]) -> Subject:
    _fields(
        raw,
        {"kind", "v", "path", "range", "quote"},
        {"projectId", "resourceId", "revision", "contentHash", "before", "after", "headingPath", "language"},
        "file_range",
    )
    value: dict[str, Any] = {"kind": "file_range", "v": 1}
    project_id = None
    if "projectId" in raw:
        project_id = _validate_project_id(raw["projectId"]) if isinstance(raw["projectId"], str) else None
        if project_id is None:
            raise RuntimeError("invalid project id")
        value["projectId"] = project_id
    if "resourceId" in raw:
        value["resourceId"] = entity_id(raw["resourceId"], "subject resourceId")
    value["path"] = _path(raw["path"])
    value["range"] = _range(raw["range"])
    quote = multiline_text(raw["quote"], "file_range quote", max_len=_QUOTE_MAX)
    if not quote.strip():
        raise RuntimeError("file_range quote cannot be empty")
    value["quote"] = quote
    if "revision" in raw:
        value["revision"] = _token(raw["revision"], _REVISION, "file_range revision")
    if "contentHash" in raw:
        value["contentHash"] = _token(raw["contentHash"], _CONTENT_HASH, "file_range contentHash")
    for name in ("before", "after"):
        if name in raw:
            value[name] = multiline_text(raw[name], f"file_range {name}", max_len=_CONTEXT_MAX)
    if "headingPath" in raw:
        headings = raw["headingPath"]
        if not isinstance(headings, list) or len(headings) > _HEADINGS_MAX:
            raise RuntimeError(f"file_range headingPath must be a list of at most {_HEADINGS_MAX}")
        value["headingPath"] = [
            single_line_text(item, "file_range heading", max_len=_HEADING_MAX, required=True)
            for item in headings
        ]
    if "language" in raw:
        value["language"] = _token(raw["language"], _TOKEN, "file_range language")
    key = f"{project_id or ''}:{value['path']}"
    return Subject("file_range", 1, key, value, project_id)


#: ``component``: a page component tag (``<TicketClose id="T-1" />``) in a
#: Nerve Center page, over its source lines; it re-anchors by its tag text
#: like any other block.
FILE_BLOCKS = frozenset({
    "paragraph", "heading", "list", "list_item", "table", "code", "image", "blockquote", "html", "rule", "math", "block",
    "component",
})
_ABSOLUTE_PATH_MAX = 4096
_ANCHOR_MAX = 6000
_FILE_QUOTE_MAX = 2000
_FILE_CONTENT_HASH = re.compile(r"sha256:[0-9a-f]{64}")
_FILE_COMMIT = re.compile(r"[0-9a-fA-F]{7,64}")
_FILE_BRANCH_MAX = 256


def _parse_file_revision(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise RuntimeError("file revision must be an object")
    _fields(raw, {"commit"}, {"branch"}, "file revision")
    out: dict[str, str] = {"commit": _token(raw["commit"], _FILE_COMMIT, "file revision commit").lower()}
    if "branch" in raw:
        branch = single_line_text(raw["branch"], "file revision branch", max_len=_FILE_BRANCH_MAX, required=True)
        if branch.startswith("-") or ".." in branch or "\\" in branch or any(ch.isspace() for ch in branch):
            raise RuntimeError("invalid file revision branch")
        out["branch"] = branch
    return out


def absolute_path(value: Any, label: str = "file path") -> str:
    """An absolute, normalised POSIX path (string rules only; never touches the filesystem)."""
    if not isinstance(value, str) or not value:
        raise RuntimeError(f"{label} cannot be empty")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise RuntimeError(f"{label} is not valid text") from exc
    if has_control_character(value):
        raise RuntimeError(f"{label} contains control characters")
    if not value.startswith("/"):
        raise RuntimeError(f"{label} must be absolute")
    segments = value.split("/")[1:]
    if value != "/" and any(segment in ("", ".", "..") for segment in segments):
        raise RuntimeError(f"{label} must be normalised")
    if len(value) > _ABSOLUTE_PATH_MAX:
        raise RuntimeError(f"{label} exceeds {_ABSOLUTE_PATH_MAX} characters")
    return value


def _parse_file_subject(raw: dict[str, Any]) -> Subject:
    optional = {"quote", "projectId", "revision"}
    if raw.get("block") == "list_item":
        optional.add("contentHash")
    _fields(raw, {"kind", "v", "path", "startLine", "endLine", "block", "anchor"}, optional, "file")
    value: dict[str, Any] = {"kind": "file", "v": 1, "path": absolute_path(raw["path"])}
    start = _int(raw["startLine"], "startLine", 1, _LINE_MAX)
    end = _int(raw["endLine"], "endLine", 1, _LINE_MAX)
    if end < start:
        raise RuntimeError("endLine must not be before startLine")
    value["startLine"], value["endLine"] = start, end
    if not isinstance(raw["block"], str) or raw["block"] not in FILE_BLOCKS:
        raise RuntimeError("invalid file block kind")
    value["block"] = raw["block"]
    if "contentHash" in raw:
        value["contentHash"] = _token(raw["contentHash"], _FILE_CONTENT_HASH, "file contentHash")
    if "revision" in raw:
        value["revision"] = _parse_file_revision(raw["revision"])
    anchor = multiline_text(raw["anchor"], "file anchor", max_len=_ANCHOR_MAX)
    if not anchor.strip():
        raise RuntimeError("file anchor cannot be empty")
    value["anchor"] = anchor
    if "quote" in raw:
        quote = multiline_text(raw["quote"], "file quote", max_len=_FILE_QUOTE_MAX)
        if not quote.strip():
            raise RuntimeError("file quote cannot be empty")
        value["quote"] = quote
    project_id = None
    if "projectId" in raw:
        project_id = _validate_project_id(raw["projectId"]) if isinstance(raw["projectId"], str) else None
        if project_id is None:
            raise RuntimeError("invalid project id")
        value["projectId"] = project_id
    return Subject("file", 1, value["path"], value, project_id)


_VALIDATORS = {
    ("task", 1): _parse_task_subject,
    ("decision", 1): _parse_decision_subject,
    ("file_range", 1): _parse_file_range_subject,
    ("file", 1): _parse_file_subject,
}


def validate_subject(raw: Any) -> Subject:
    """Validate a full subject object; returns its canonical form and key."""
    if not isinstance(raw, dict):
        raise RuntimeError("comment subject must be an object")
    kind, version = raw.get("kind"), raw.get("v")
    if not isinstance(kind, str) or kind not in {k for k, _v in _VALIDATORS}:
        raise RuntimeError("unsupported comment subject kind")
    if type(version) is not int or (kind, version) not in _VALIDATORS:
        raise RuntimeError(f"unsupported {kind} subject version")
    subject = _VALIDATORS[(kind, version)](raw)
    if len(subject.json().encode("utf-8")) > SUBJECT_MAX_BYTES:
        raise RuntimeError(f"comment subject exceeds {SUBJECT_MAX_BYTES} bytes")
    return subject


def subject_filter(raw: Any) -> tuple[str, str]:
    """``(kind, key)`` from a subject's key fields, for listing threads."""
    if not isinstance(raw, dict):
        raise RuntimeError("comment subject filter must be an object")
    kind = raw.get("kind")
    if kind == "task":
        _fields(raw, {"kind", "taskId"}, {"v"}, "task filter")
        return "task", entity_id(raw["taskId"], "subject taskId")
    if kind == "decision":
        _fields(raw, {"kind", "decisionId"}, {"v"}, "decision filter")
        return "decision", entity_id(raw["decisionId"], "subject decisionId")
    if kind == "file_range":
        _fields(raw, {"kind", "path"}, {"v", "projectId"}, "file_range filter")
        project_id = ""
        if "projectId" in raw:
            if not isinstance(raw["projectId"], str):
                raise RuntimeError("invalid project id")
            project_id = _validate_project_id(raw["projectId"])
        return "file_range", f"{project_id}:{_path(raw['path'])}"
    if kind in ("file", "file_mark"):
        _fields(raw, {"kind", "path"}, {"v"}, "file filter")
        return kind, absolute_path(raw["path"])
    raise RuntimeError("unsupported comment subject kind")
