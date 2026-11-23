"""Where a file comment's anchor is now, and what changed in the file.

Crit's model: a comment on a file stores ``startLine``/``endLine`` (1-based
source lines), ``anchor`` (the full text of those lines when it was placed)
and, for a highlight, ``quote`` (the exact selected words). When the file
changes, the comment is located again by its anchor TEXT, never trusted by
its line numbers:

1. the exact anchor lines (nearest copy to where the old line now is);
2. the same lines ignoring whitespace differences;
3. the most similar window of about the same height (``edited``);
4. otherwise the comment is ``drifted``: kept, near where its line went, with
   its original anchor shown. A comment is never dropped.

The old position is first mapped through the change (when the previous text
is known), so a repeated block resolves to the copy that the edit moved.
Pure functions over lists of lines; nothing here reads a file.
"""
from __future__ import annotations

import difflib
from dataclasses import dataclass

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


def relocate(
    anchor: str, start_line: int, end_line: int,
    old_lines: list[str] | None, new_lines: list[str],
) -> Placement:
    """Locate ``anchor`` (last at ``start_line``-``end_line`` of ``old_lines``) in ``new_lines``."""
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

    exact = [i for i in range(total - height + 1) if new_lines[i:i + height] == target]
    if exact:
        return at(nearest(exact), "placed")
    normal_target = [_normal(line) for line in target]
    normal_lines = [_normal(line) for line in new_lines]
    loose = [i for i in range(total - height + 1) if normal_lines[i:i + height] == normal_target]
    if loose:
        return at(nearest(loose), "placed")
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
