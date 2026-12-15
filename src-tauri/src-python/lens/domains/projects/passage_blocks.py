"""Passive Markdown block projection with lossless source coordinates."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import re

from markdown_it import MarkdownIt

from lens.project_document_rules import _document_header


@dataclass(frozen=True)
class Block:
    kind: str
    digest: str
    text: str
    labels: str
    headings: tuple[str, ...]
    span: dict[str, int]
    parent: dict[str, int]


class IncompletePage(ValueError):
    """The complete document cannot be projected within bounds."""


def parse_blocks(raw: bytes) -> tuple[dict, str | None, list[Block]]:
    """Parse structure only. No HTML, component dispatch, link resolution or rendering."""
    source = raw.decode("utf-8")
    if "\0" in source:
        raise IncompletePage("Not text")
    starts = [0, *(match.end() for match in re.finditer(rb"\r\n?|\n", raw))]
    lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    first = 0
    if lines[0].strip() == "---":
        first = next((i + 1 for i in range(1, len(lines)) if lines[i].strip() == "---"), 0)
        if not first:
            raise IncompletePage("Unclosed frontmatter")
    header = _document_header(source) if first else {}

    def span(begin: int, end: int) -> dict[str, int]:
        last = end - 1
        return dict(start_line=begin + 1, end_line=end, start_byte=starts[begin],
                    end_byte=starts[last] + len(lines[last].encode("utf-8")))

    parser = MarkdownIt("commonmark").enable("table")
    tokens = []
    parser.block.parse("\n".join(lines[first:]), parser, {}, tokens)
    # All offsets below are zero-based source lines with an exclusive end.
    pieces = []
    table = ""
    for i, token in enumerate(tokens):
        if token.map is None:
            continue
        start, stop = (n + first for n in token.map)
        while stop > start and not lines[stop - 1].strip():
            stop -= 1
        if stop <= start:
            continue
        tag = token.type
        depth = 0
        title = labels = ""
        if token.level == 0 and tag == "heading_open":
            depth = int(token.tag[1:])
            title = tokens[i + 1].content.strip()[:160]
            kind = "heading"
        elif tag == "thead_open" and token.level == 1:
            table = lines[start].strip(" |\t")[:320]
            continue
        elif tag == "tr_open" and token.level == 2:
            if tokens[i + 1].type == "th_open":
                continue
            kind, labels = "table_row", table
        elif tag == "list_item_open" and token.level == 1:
            kind = "list_item"
        elif token.level == 0 and tag in {"fence", "code_block", "html_block", "paragraph_open", "blockquote_open"}:
            kind = {"fence": "code", "code_block": "code", "html_block": "markup"}.get(tag, tag.removesuffix("_open"))
        else:
            continue
        pieces.append((start, stop, kind, depth, title, labels))
        if len(pieces) > 8192:
            raise IncompletePage("Too many blocks")

    # Compute section boundaries once, including nested subsections. A heading
    # rename changes the ancestry of its descendants but not their source hashes.
    last = len(lines)
    while last > first and not lines[last - 1].strip():
        last -= 1
    boundaries = [last] * 7
    sections = {}
    for start, _, _, depth, _, _ in reversed(pieces):
        if depth:
            sections[start] = span(start, boundaries[depth])
            boundaries[depth:] = [start] * (7 - depth)
            boundaries[0] = start

    blocks = []
    title = None
    stack = []
    for start, stop, kind, depth, label, labels in pieces:
        if depth:
            while stack and stack[-1][0] >= depth:
                stack.pop()
            stack.append((depth, label, sections[start]))
            if depth == 1 and title is None:
                title = label
        coords = span(start, stop)
        body = raw[coords["start_byte"]:coords["end_byte"]]
        digest = hashlib.sha256(kind.encode() + b"\0" + body).hexdigest()
        parent = stack[-1][2] if stack else span(first, boundaries[0])
        blocks.append(Block(kind, digest, body.decode("utf-8"), labels,
                            tuple(item[1] for item in stack), coords, parent))
    return header, title, blocks
