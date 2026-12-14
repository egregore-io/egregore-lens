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

# Required headings and suggested headings. A title is required on every
# managed page. Existing Markdown without a template remains editable.
HEADINGS = {
    "plan": (("Goals", "Tasks"), ("Non-goals", "Design notes")),
    "design": (("The design",), ("Versions", "Verdicts")),
    "brief": (("What changed", "What you need to do"), ()),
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
_MESSAGE_STARTERS = {
    "ticket": "Describe the change in a short title\n\nOutcome\n\nAcceptance checks\n",
    "update": "What changed, evidence, next action. Mention @recipient and link longer notes.\n",
}
_LIMIT = 2 * 1024 * 1024
TEMPLATE_MAX_BYTES = 256 * 1024
TEMPLATE_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}\Z")
_ATTR = re.compile(r"""\s+([a-zA-Z][\w-]*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')""")
_TAG = re.compile(r"</?([A-Z][a-zA-Z0-9_]*)")
_PATH = re.compile(r"(?:^|\s)(?:[a-zA-Z]:[\\/]|[~.]?/|\w+/(?:\w+/)*[^\s]+\.[a-z]{1,10}\b|https?://)")
_LINK = re.compile(r"\[[^\]\n]+\]\([^)]+\)|https?://\S+|\S+\.mdx?\b")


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


def _rows(lines, first):
    """Omit code examples from the tag and heading grammar while keeping locations."""
    fence = ""
    for number, line in enumerate(lines[first:], first + 1):
        stripped = line.lstrip()
        if fence:
            if re.fullmatch(re.escape(fence[0]) + "{" + str(len(fence)) + r",}\s*", stripped):
                fence = ""
            continue
        start = re.match(r"([~]{3,}|[\x60]{3,})", stripped)
        if start:
            fence = start.group(1)
            continue
        yield number, re.sub(r"(\x60+)[^\x60]*\1", "", line)


def check_page(content: str, *, sources: Mapping[str, Path] | None = None,
               resolve_ref: Callable[[str], bool] | None = None, strict: bool = False,
               starter_id: str | None = None) -> list[Issue]:
    if starter_id is not None:
        if not TEMPLATE_ID.fullmatch(starter_id):
            return [Issue("name", 1, "Use a template name with 1–64 lowercase letters, digits and hyphens.")]
        if len(content.encode("utf-8")) > TEMPLATE_MAX_BYTES:
            return [Issue("size", 1, "Reduce the template to at most 256 KiB.")]
        content = re.sub(r"\{\{[a-z][a-z0-9_]{0,31}\}\}", "Example", content)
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
    allowed = header.get("allowed_components", list(PROPS))
    if not isinstance(allowed, list) or not set(allowed) <= PROPS.keys():
        return [Issue("component", 1, "Declare allowed_components as a list of reviewed component names.")]
    strict = strict or bool(template)
    lines = content.splitlines()
    problems = []
    headings = set()
    title = False
    start = 0
    if lines and lines[0].strip() == "---":
        start = next((n for n, s in enumerate(lines[1:], 2) if s.strip() == "---"), 0)
        if not start and (strict or any(s.startswith("template:") for s in lines)):
            problems.append(Issue("header", 1, "Close the header with ---."))
    stack = []
    columns = None
    for number, line in _rows(lines, start):
        if len(problems) >= 20:
            break
        if re.match(r"^#\s+\S", line):
            title = True
        if line.startswith("## "):
            headings.add(line[3:].strip().lower())
        if strict and (re.match(r"\s*(?:import|export)\s+", line)
                       or re.search(r"</?[a-z][\w-]*(?:\s|/?>)|\{[^{}]*\}", line)):
            problems.append(Issue("markup", number, "Use Markdown or a reviewed component. Put code in a fenced block."))
        stripped = line.strip()
        if stripped.startswith("|") and stripped.endswith("|") and len(stripped) > 1:
            cells = len(re.split(r"(?<!\\)\|", stripped[1:-1]))
            if columns is not None and columns != cells:
                problems.append(Issue("table", number, f"Use {columns} cells to match the table header."))
            columns = columns or cells
        else:
            columns = None
        cursor = 0
        while match := _TAG.search(line, cursor):
            name = match.group(1)
            end = line.find(">", match.end())
            if end == -1:
                problems.append(Issue("component", number, f"Finish the {name} tag on this line."))
                break
            cursor = end + 1
            raw = line[match.end():end].rstrip()
            if line[match.start()+1] == "/":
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
    if stack:
        problems.append(Issue("component", stack[-1][1], f"Close <{stack[-1][0]}>."))
    if strict and not title:
        problems.append(Issue("title", start + 1, "Start the page with # and a descriptive title."))
    for heading in dict.fromkeys([*HEADINGS.get(template, ((), ()))[0], *required]):
        if heading.lower() not in headings:
            problems.append(Issue("sections", start + 1, f"Add the section ## {heading}."))
    return problems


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
    mode.add_argument("--post-write", action="store_true", help="warn the harness after a write")
    mode.add_argument("--starter", choices=[*HEADINGS, *_MESSAGE_STARTERS])
    mode.add_argument("--message", choices=list(_MESSAGE_STARTERS))
    p.add_argument("--source", action="append", type=Path, help="linked source root, repeatable")
    p.add_argument("paths", nargs="*", type=Path)
    args = p.parse_args(argv)
    if args.starter:
        name = args.starter
        print(_MESSAGE_STARTERS[name] if name in _MESSAGE_STARTERS else
              (Path(__file__).parent / "domains" / "projects" / "templates" / (name + ".md")).read_text(encoding="utf-8"), end="")
        return 0
    sources = source_roots(args.source or [Path.cwd()])
    failed = False
    if args.message:
        inputs = [(args.message, sys.stdin.read())]
    elif args.post_write:
        inputs = _written_files(args.paths)
    else:
        inputs = _staged() if args.staged else ((str(path), path.read_text(encoding="utf-8")) for path in args.paths)
    for name, content in inputs:
        starter_id = Path(name).stem if Path(name).parent.name == "templates" else None
        issues = (check_message(args.message, content) if args.message
                  else check_page(content, sources=sources, starter_id=starter_id))
        for issue in issues:
            print(f"{name}:{issue.line}: {issue.level} {issue}", file=sys.stderr)
            failed |= issue.level == "error"
    return int(failed and not args.post_write)


if __name__ == "__main__":
    raise SystemExit(main())
