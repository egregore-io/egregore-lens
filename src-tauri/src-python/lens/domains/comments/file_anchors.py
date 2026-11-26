"""Where a file comment's anchor is now, and what changed in the file.

Crit's model: a comment on a file stores ``startLine``/``endLine`` (1-based
source lines), ``anchor`` (the full text of those lines when it was placed)
and, for a highlight, ``quote`` (the exact selected words). When the file
changes, the comment is located again by its anchor TEXT, never trusted by
its line numbers:

1. the exact anchor lines (nearest copy to where the old line now is);
2. the same lines ignoring whitespace differences, and a list item's number
   (an item inserted above renumbers the items under it; it is the same item);
3. for a highlight, its quoted words, as the reader shows them (Markdown
   marks and whitespace set aside, as the reader places a selection): the
   comment is on those words, so it is ``placed`` on the lines holding
   them, however the lines around them were edited;
4. the most similar window of about the same height (``edited``);
5. otherwise the comment is ``drifted``: kept, near where its line went, with
   its original anchor shown. A comment is never dropped.

The old position is first mapped through the change (when the previous text
is known), so a repeated block resolves to the copy that the edit moved.
Pure functions over lists of lines; nothing here reads a file.
"""
from __future__ import annotations

import difflib
import re
from collections.abc import Callable
from dataclasses import dataclass

from markdown_it import MarkdownIt

#: A window at least this similar to the anchor is the same block, edited.
EDITED_RATIO = 0.6
#: Above this many lines the similarity search stays near the mapped line.
_FULL_SEARCH_LINES = 4000
_NEAR_WINDOW = 1000


@dataclass(frozen=True)
class Placement:
    start_line: int
    end_line: int
    #: ``placed`` (the anchor text is there), ``edited`` (a similar block is
    #: there) or ``drifted`` (the anchor text is gone or heavily rewritten).
    state: str


@dataclass(frozen=True)
class ShortDiff:
    text: str
    added: int
    removed: int
    truncated: bool


def split_lines(text: str) -> list[str]:
    """Source lines as the reader numbers them (``\\r\\n`` and ``\\r`` are breaks)."""
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _normal(line: str) -> str:
    return " ".join(line.split())


# An ordered list item's number at the start of a line (inside quotes too).
_ITEM_NUMBER = re.compile(r"^(\s*(?:>\s?)*)([0-9]{1,9})([.)])(?=\s|$)")


def list_item_starts(lines: list[str]) -> set[int]:
    """Zero-based markdown item starts. Fences and indented examples have no list-item token."""
    tokens = MarkdownIt("commonmark").disable("inline").parse("\n".join(lines))
    return {token.map[0] for token in tokens if token.type == "list_item_open" and token.map}


def _unnumbered(line: str) -> str:
    return _normal(_ITEM_NUMBER.sub(r"\g<1>#\g<3>", line))


def map_line(old_lines: list[str], new_lines: list[str], line: int) -> int:
    """The 1-based line in ``new_lines`` that 1-based ``line`` of ``old_lines`` became."""
    index = line - 1
    if not new_lines:
        return 1
    matcher = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if i1 <= index < i2:
            if tag == "equal":
                return j1 + (index - i1) + 1
            return j1 + min(index - i1, max(j2 - j1 - 1, 0)) + 1
    return len(new_lines)


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(value, high))


# Words compared as the reader compares a selection with the source
# (src/ui/features/comments/fileComments.ts): inline marks and whitespace set
# aside on both sides; block markers, link targets, entities, tags and lines
# that render no text only on the source side; code fence lines as shown.
_INLINE_MARKS = re.compile(r"[\[\]*_`~|\\]")
_WHITESPACE = re.compile(r"\s+")
_QUOTE_MARKERS = re.compile(r"^\s*(?:>\s?)+")
_LINE_MARKER = re.compile(r"^\s*(?:#{1,6}(?=\s|$)|[-+*](?=\s)(?:\s+\[[ xX]\](?=\s))?|\d+[.)](?=\s))")
_TEXTLESS_LINE = re.compile(r"^\s*(?:(?:[-*_=]\s*){3,}|\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?)\s*$")
_FENCE = re.compile(r"^\s*(?:>\s?)*\s*(`{3,}|~{3,})")
_LINK_TARGET = re.compile(r"\]\([^)]*\)")
_TAG = re.compile(r"</?[A-Za-z][^>]*>")
_ENTITIES = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'", "nbsp": " ", "#39": "'"}
_ENTITY = re.compile(r"&(amp|lt|gt|quot|apos|nbsp|#39);")


def comparable_text(text: str) -> str:
    """Text as compared: no inline marks, no whitespace, lower case."""
    return _WHITESPACE.sub("", _INLINE_MARKS.sub("", text)).lower()


def comparable_lines(lines: list[str], *, tags: bool = False) -> list[str]:
    """Each source line as the reader shows it, compared as ``comparable_text``."""
    out: list[str] = []
    fence: str | None = None
    for text in lines:
        opens = _FENCE.match(text)
        if fence is not None:
            if opens and opens.group(1)[0] == fence[0] and len(opens.group(1)) >= len(fence):
                fence = None
                out.append("")
            else:
                out.append(comparable_text(text))
            continue
        if opens:
            fence = opens.group(1)
            out.append(comparable_text(text[opens.end():]))
            continue
        if _TEXTLESS_LINE.match(text):
            out.append("")
            continue
        body = _LINK_TARGET.sub("", _LINE_MARKER.sub("", _QUOTE_MARKERS.sub("", text)))
        body = _ENTITY.sub(lambda found: _ENTITIES.get(found.group(1), ""), body)
        out.append(comparable_text(_TAG.sub("", body) if tags else body))
    return out


def find_quote(quote: str, lines: list[str], hint: int, *, keep_number: bool = False) -> tuple[int, int] | None:
    """The 1-based lines holding ``quote`` (the copy nearest line ``hint``), or None."""
    def nearest_span(needles: list[str], texts: list[str]) -> tuple[int, int] | None:
        haystack = "".join(texts)
        line_of = [number for number, text in enumerate(texts, start=1) for _ in text]
        for needle in needles:
            spans: list[tuple[int, int]] = []
            at = haystack.find(needle)
            while at >= 0:
                spans.append((line_of[at], line_of[at + len(needle) - 1]))
                at = haystack.find(needle, at + 1)
            if spans:
                return min(spans, key=lambda span: (abs(span[0] - hint), span[0]))
        return None

    shown = comparable_text(quote)
    if keep_number and shown:
        # A selected ordinal, or one inside literal code, is part of the
        # quote. Keep the reader's whitespace/inline comparison without
        # stripping that number as Markdown list syntax.
        return nearest_span([shown], [comparable_text(line) for line in lines])
    # A quote taken in the source view holds its lines' markers too.
    source = "".join(comparable_lines(split_lines(quote)))
    needles = [needle for needle in dict.fromkeys((shown, source)) if needle]
    for tags in (False, True):
        span = nearest_span(needles, comparable_lines(lines, tags=tags))
        if span is not None:
            return span
    return None


def relocate(
    anchor: str, start_line: int, end_line: int,
    old_lines: list[str] | None, new_lines: list[str],
    *, quote: str | None = None, block: str | None = None,
    item_starts: Callable[[], set[int]] | None = None,
) -> Placement:
    """Locate ``anchor`` (last at ``start_line``-``end_line`` of ``old_lines``) in ``new_lines``.

    ``quote``: a highlight's words, looked for when the anchor lines are not there as they were.
    """
    target = split_lines(anchor)
    while len(target) > 1 and target[-1] == "":
        target.pop()
    height = len(target)
    # A long anchor may be stored truncated: keep the comment's own extent.
    extent = max(height, end_line - start_line + 1)
    hint = map_line(old_lines, new_lines, start_line) if old_lines is not None else start_line
    total = len(new_lines)
    last = max(total, 1)

    def at(index: int, state: str) -> Placement:
        start = index + 1
        return Placement(start, _clamp(start + extent - 1, start, last), state)

    def nearest(indices: list[int]) -> int:
        return min(indices, key=lambda index: (abs(index + 1 - hint), index))

    marker = _ITEM_NUMBER.match(target[0])
    # A source selection can include the ordinal itself, including part of a
    # multi-digit ordinal. It is authored text for that highlight.
    quote_at = anchor.find(quote) if quote else -1
    quoted_number = bool(quote and marker and 0 <= quote_at < marker.end(2)
                         and quote_at + len(quote) > marker.start(2))
    item_anchor = block == "list_item" and (not quote or quoted_number)
    indices: range | set[int] = range(total - height + 1)
    if item_anchor:
        indices = item_starts() if item_starts else list_item_starts(new_lines)
    exact = [i for i in indices if new_lines[i:i + height] == target]
    if exact:
        return at(nearest(exact), "placed")
    normal_target = [_normal(line) for line in target]
    normal_lines = [_normal(line) for line in new_lines]
    loose = [i for i in indices if normal_lines[i:i + height] == normal_target]
    if loose:
        return at(nearest(loose), "placed")
    if item_anchor and marker:
        first = _unnumbered(target[0])
        renumbered = [i for i in indices if _unnumbered(new_lines[i]) == first
                      and normal_lines[i + 1:i + height] == normal_target[1:]]
        if renumbered:
            return at(nearest(renumbered), "edited" if quoted_number else "placed")
    if quote and quote.strip():
        numbered_code = block == "code" and any(_ITEM_NUMBER.match(line) for line in split_lines(quote))
        words = find_quote(quote, new_lines, hint, keep_number=quoted_number or numbered_code)
        if words is not None:
            return Placement(words[0], words[1], "placed")
    similar = _most_similar("\n".join(target), height, new_lines, hint - 1)
    if similar is not None:
        index, size = similar
        start = index + 1
        return Placement(start, _clamp(start + max(size, extent) - 1, start, last), "edited")
    start = _clamp(hint, 1, last)
    return Placement(start, _clamp(start + extent - 1, start, last), "drifted")


def _most_similar(text: str, height: int, new_lines: list[str], hint_index: int) -> tuple[int, int] | None:
    matcher = difflib.SequenceMatcher(None, autojunk=False)
    matcher.set_seq2(text)  # b is cached; each window is a cheap a
    total = len(new_lines)
    low, high = 0, total
    if total > _FULL_SEARCH_LINES:
        low, high = max(0, hint_index - _NEAR_WINDOW), min(total, hint_index + _NEAR_WINDOW)
    best: tuple[tuple[float, int], int, int] | None = None
    for size in sorted({max(1, height + delta) for delta in (-1, 0, 1)}):
        for index in range(low, min(high, total - size + 1)):
            window = "\n".join(new_lines[index:index + size])
            if not window.strip():
                continue
            matcher.set_seq1(window)
            if matcher.real_quick_ratio() < EDITED_RATIO or matcher.quick_ratio() < EDITED_RATIO:
                continue
            ratio = matcher.ratio()
            if ratio < EDITED_RATIO:
                continue
            key = (ratio, -abs(index - hint_index))
            if best is None or key > best[0]:
                best = (key, index, size)
    return None if best is None else (best[1], best[2])


def short_diff(old_lines: list[str], new_lines: list[str], *, context: int = 1,
               max_lines: int = 120, max_chars: int = 8000) -> ShortDiff:
    """Unified hunks of the change (no file header), bounded; counts are exact."""
    matcher = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    added = removed = 0
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag in ("replace", "delete"):
            removed += i2 - i1
        if tag in ("replace", "insert"):
            added += j2 - j1
    body = list(difflib.unified_diff(old_lines, new_lines, lineterm="", n=context))[2:]
    kept: list[str] = []
    size = 0
    for line in body:
        if len(kept) >= max_lines or size + len(line) + 1 > max_chars:
            break
        kept.append(line)
        size += len(line) + 1
    truncated = len(kept) < len(body)
    if truncated:
        kept.append(f"… {len(body) - len(kept)} more diff lines")
    return ShortDiff("\n".join(kept), added, removed, truncated)
