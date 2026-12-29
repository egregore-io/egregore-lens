"""Apply text changes to the staged deck without rebuilding formatted text boxes."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from lens_slides.officecli import OfficeCliError, get_node, run_officecli_json


_UNSUPPORTED = (
    "Lens cannot preserve the formatting of this edit. "
    "Change one formatted section at a time or edit the text in PowerPoint."
)


def _children(parent: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    children = parent.get("children")
    if not isinstance(children, list) or parent.get("childCount") != len(children):
        raise OfficeCliError(_UNSUPPORTED)
    for index, child in enumerate(children, 1):
        if (
            not isinstance(child, dict)
            or child.get("type") != kind
            or child.get("path") != f"{parent['path']}/{kind}[{index}]"
            or not isinstance(child.get("text", ""), str)
        ):
            raise OfficeCliError(_UNSUPPORTED)
    return children


def _changed_run(runs: list[dict[str, Any]], before: str, after: str) -> tuple[str, str]:
    # The editor supplies no caret position. Match from both ends independently:
    # in AA -> A either A could be the deleted one. The entire range of possible
    # edits must belong to one run, including both ends of a possible insertion.
    shorter = min(len(before), len(after))
    prefix = suffix = 0
    while prefix < shorter and before[prefix] == after[prefix]:
        prefix += 1
    while suffix < shorter and before[-1 - suffix] == after[-1 - suffix]:
        suffix += 1

    delta = len(after) - len(before)
    start = min(prefix, shorter - suffix)
    end = max(len(before) - suffix, prefix + max(0, -delta))
    offset = 0
    for run in runs:
        limit = offset + len(run.get("text", ""))
        if offset <= start and end <= limit:
            if delta > 0 and ((start == offset and offset > 0) or
                              (end == limit and limit < len(before))):
                raise OfficeCliError(_UNSUPPORTED)
            return run["path"], after[offset:limit + delta]
        offset = limit
    raise OfficeCliError(_UNSUPPORTED)


def _plain(node: dict[str, Any]) -> bool:
    # Only inherited defaults and the language may be present when reflowing
    # plain text. A bullet, link or explicit style needs its original node.
    return all(key == "lang" or key.startswith("effective.") for key in node.get("format", {}))


def set_text(path: Path, data_path: str, text: str, *, binary: Path) -> None:
    """Plan all changes before mutating the backend's rollback-protected stage."""
    shape = get_node(path, data_path, binary=binary, depth=2)
    if shape["path"] != data_path or shape.get("type") not in {
        "title", "subtitle", "placeholder", "textbox", "shape",
    }:
        raise OfficeCliError(_UNSUPPORTED)

    paragraphs = _children(shape, "paragraph")
    lines = text.replace("\r\n", "\n").split("\n")
    original = [paragraph.get("text", "") for paragraph in paragraphs]
    if "\n".join(original) != shape.get("text", ""):
        raise OfficeCliError(_UNSUPPORTED)
    edits = []
    plain = True
    for index, paragraph in enumerate(paragraphs):
        runs = _children(paragraph, "run")
        if "".join(run.get("text", "") for run in runs) != original[index]:
            raise OfficeCliError(_UNSUPPORTED)
        plain = plain and len(runs) <= 1 and _plain(paragraph) and all(map(_plain, runs))
        if len(lines) == len(paragraphs) and original[index] != lines[index]:
            if runs:
                target, replacement = _changed_run(runs, original[index], lines[index])
                edits.append(["set", str(path), target, "--prop", f"text={replacement}"])
            else:
                edits.append(["add", str(path), paragraph["path"], "--type", "run",
                              "--prop", f"text={lines[index]}"])

    if len(lines) != len(paragraphs):
        if not plain:
            raise OfficeCliError(_UNSUPPORTED)
        edits.append(["set", str(path), data_path, "--prop", "text=" + "\n".join(lines)])

    for edit in edits:
        run_officecli_json(edit, binary=binary)
