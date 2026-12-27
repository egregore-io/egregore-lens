"""Where a file comment's anchor is now, and what changed in the file.

Crit's model: a comment on a file stores ``startLine``/``endLine`` (1-based
source lines), ``anchor`` (the full text of those lines when it was placed)
and, for a highlight, ``quote`` (the exact selected words). When the file
changes, the comment is located again by its anchor TEXT, never trusted by
its line numbers:

1. the exact anchor lines (nearest copy to where the old line now is);
2. the same lines ignoring whitespace differences and whether a check box is ticked;
3. for a highlight, its quoted words, as the reader shows them (Markdown
   marks and whitespace set aside, as the reader places a selection): the
   comment is on those words, so it is ``placed`` on the lines holding
   them, however the lines around them were edited;
4. the most similar window of about the same height (``edited``);
5. otherwise the comment is ``drifted``: kept, near where its line went, with
   its original anchor shown. A comment is never dropped.

All file comment blocks — including explicit list items — are relocated by
their saved anchor text so edits elsewhere in the file never hide a thread.

The old position is first mapped through the change (when the previous text
is known), so a repeated block resolves to the copy that the edit moved.
Pure functions over lists of lines; nothing here reads a file.

Project pages require a unique block or passage. Neither proximity nor an
approximate replacement is sufficient evidence for moving a page review.
"""
from __future__ import annotations

import difflib
import re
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
    #: Unclamped 1-based insertion boundary when a ``drifted`` anchor was
    #: clamped onto the last line (e.g. ``len(lines) + 1`` after deleting the
    #: final item under a heading with no trailing newline), keeping its owning
    #: heading distinct from its clamped display line.
    drift_line: int | None = None


@dataclass(frozen=True)
class ShortDiff:
    text: str
    added: int
    removed: int
    truncated: bool


def split_lines(text: str) -> list[str]:
    """Source lines as the reader numbers them (``\\r\\n`` and ``\\r`` are breaks)."""
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


#: A ticked item is the same item: its box says how far it is, not what it is.
_TICKED = re.compile(r"^((?:>\s?)*(?:(?:[-+*]|[0-9]{1,9}[.)])\s)+\[)[xX](?=\]\s)")


def _normal(line: str) -> str:
    return _TICKED.sub(r"\1 ", " ".join(line.split()))


def _canonical_key(line: str, *, normalize_ordinal: bool) -> str:
    normal = _normal(line)
    if normalize_ordinal and ORDERED_MARKER.match(normal):
        return ORDERED_MARKER.sub(r"\1#\3", normal, count=1)
    return normal


def map_line(old_lines: list[str], new_lines: list[str], line: int) -> int:
    """The 1-based line in ``new_lines`` that 1-based ``line`` of ``old_lines`` became."""
    index = line - 1
    if not new_lines:
        return 1
    matcher = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    opcodes = matcher.get_opcodes()
    if index >= len(old_lines):
        # An unclamped EOF boundary (after the last line of old_lines) stays
        # immediately after wherever the last line of old_lines mapped.
        for _tag, i1, i2, _j1, j2 in reversed(opcodes):
            if i2 > i1:
                return j2 + 1
        return len(new_lines) + 1
    for tag, i1, i2, j1, j2 in opcodes:
        if i1 <= index < i2:
            if tag == "equal":
                return j1 + (index - i1) + 1
            return j1 + min(index - i1, max(j2 - j1 - 1, 0)) + 1
    return len(new_lines) + 1


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(value, high))


# Words compared as the reader compares a selection with the source
# (src/ui/features/comments/fileComments.ts): inline marks and whitespace set
# aside on both sides; block markers, link targets, entities, tags and lines
# that render no text only on the source side; code fence lines as shown.
_INLINE_MARKS = re.compile(r"==|[\[\]*_`~|\\]")
_WHITESPACE = re.compile(r"\s+")
ORDERED_MARKER = re.compile(r"^(\s*(?:>\s?)*)([0-9]{1,9})([.)])(?=\s|$)")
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


_HEADING = re.compile(r"^\s*#{1,6}\s+(.+?)\s*#*\s*$")


def _heading_occurrence_at(lines: list[str], index: int) -> tuple[str, int, int] | None:
    """Nearest Markdown ATX heading above ``index`` as ``(title, line_index, ordinal)``.

    ``ordinal`` counts earlier headings with the same normalized title so two
    adjacent sections sharing a title (e.g. two ``# Notes``) remain distinct.
    """
    fence: str | None = None
    heading: tuple[str, int, int] | None = None
    counts: dict[str, int] = {}
    limit = min(max(index, 0), len(lines))
    for line_idx, text in enumerate(lines[:limit]):
        opens = _FENCE.match(text)
        if fence is not None:
            if opens and opens.group(1)[0] == fence[0] and len(opens.group(1)) >= len(fence):
                fence = None
            continue
        if opens:
            fence = opens.group(1)
            continue
        match = _HEADING.match(text)
        if match:
            title = _normal(match.group(1))
            ordinal = counts.get(title, 0)
            counts[title] = ordinal + 1
            heading = (title, line_idx, ordinal)
    return heading


def _neighbor_lines(lines: list[str], start: int, end: int) -> tuple[str | None, str | None]:
    before = next((_normal(lines[i]) for i in range(start - 1, max(-1, start - 3), -1) if lines[i].strip()), None)
    after = next((_normal(lines[i]) for i in range(end, min(len(lines), end + 2)) if lines[i].strip()), None)
    return before, after


def _find_quote_spans(
    quote: str, lines: list[str], *, keep_number: bool = False, limit: int | None = None,
) -> list[tuple[int, int]]:
    """All 1-based ``(start, end)`` line spans holding ``quote`` in ``lines``."""
    def spans_for(needles: list[str], texts: list[str]) -> list[tuple[int, int]]:
        haystack = "".join(texts)
        line_of = [number for number, text in enumerate(texts, start=1) for _ in text]
        for needle in needles:
            spans: list[tuple[int, int]] = []
            at = haystack.find(needle)
            while at >= 0:
                spans.append((line_of[at], line_of[at + len(needle) - 1]))
                if limit is not None and len(spans) >= limit:
                    break
                at = haystack.find(needle, at + 1)
            if spans:
                return spans
        return []

    shown = comparable_text(quote)
    if keep_number and shown:
        return spans_for([shown], [comparable_text(line) for line in lines])
    source = "".join(comparable_lines(split_lines(quote)))
    needles = [needle for needle in dict.fromkeys((shown, source)) if needle]
    for tags in (False, True):
        spans = spans_for(needles, comparable_lines(lines, tags=tags))
        if spans:
            return spans
    return []


def find_quote(quote: str, lines: list[str], hint: int, *, keep_number: bool = False) -> tuple[int, int] | None:
    """The 1-based lines holding ``quote`` (the copy nearest line ``hint``), or None."""
    spans = _find_quote_spans(quote, lines, keep_number=keep_number)
    if not spans:
        return None
    return min(spans, key=lambda span: (abs(span[0] - hint), span[0]))


def relocate(
    anchor: str, start_line: int, end_line: int,
    old_lines: list[str] | None, new_lines: list[str],
    *, quote: str | None = None, block: str | None = None,
    capture_hash: str | None = None, current_hash: str | None = None,
    current_state: str = "placed", placed_start_line: int | None = None,
    drift_line: int | None = None, page: bool = False,
) -> Placement:
    """Locate ``anchor`` (last at ``start_line``-``end_line`` of ``old_lines``) in ``new_lines``.

    ``quote``: a highlight's words, looked for when the anchor lines are not there as they were.
    """
    target = split_lines(anchor)
    while len(target) > 1 and target[-1] == "":
        target.pop()
    height = len(target)
    has_quote = bool(quote and quote.strip())
    current_span = max(1, end_line - start_line + 1)
    # A long anchor may be stored truncated (keep its stored extent), while a
    # quoted highlight already proved on a narrower span keeps that proved span
    # across later edits instead of widening back to the full captured block.
    narrowed_quote = has_quote and current_state in ("placed", "edited") and current_span < height
    span_len = current_span if narrowed_quote else height
    extent = current_span if narrowed_quote else max(height, current_span)
    effective_start = drift_line if current_state == "drifted" and drift_line is not None else start_line
    hint = map_line(old_lines, new_lines, effective_start) if old_lines is not None else effective_start
    total = len(new_lines)
    last = max(total, 1)

    def at(index: int, state: str) -> Placement:
        start = index + 1
        return Placement(start, _clamp(start + extent - 1, start, last), state)

    def drifted_at() -> Placement:
        start = _clamp(hint, 1, last)
        unclamped = hint if hint > last else None
        return Placement(start, _clamp(start + extent - 1, start, last), "drifted", drift_line=unclamped)

    def nearest(indices: list[int]) -> int:
        return min(indices, key=lambda index: (abs(index + 1 - hint), index))

    marker = ORDERED_MARKER.match(target[0])
    # A source selection can include the ordinal itself, including part of a
    # multi-digit ordinal. It is authored text for that highlight.
    quote_at = anchor.find(quote) if quote else -1
    quoted_number = bool(quote and marker and 0 <= quote_at < marker.end(2)
                         and quote_at + len(quote) > marker.start(2))
    indices = range(total - height + 1)
    span_indices = range(total - span_len + 1)
    normal_target = [_normal(line) for line in target]
    normal_lines = [_normal(line) for line in new_lines]

    is_list_item = block == "list_item"
    numbered_code = block == "code" and bool(quote) and any(
        ORDERED_MARKER.match(line) for line in split_lines(quote or "")
    )
    keep_quote_number = quoted_number or numbered_code
    renumbered_target = (
        [ORDERED_MARKER.sub(r"\1#\3", normal_target[0], count=1), *normal_target[1:]]
        if is_list_item and marker and not quoted_number
        else None
    )

    def matches_item(index: int) -> bool:
        if index < 0 or index > total - height:
            return False
        if new_lines[index:index + height] == target:
            return True
        if normal_lines[index:index + height] == normal_target:
            return True
        if renumbered_target is not None:
            return [
                ORDERED_MARKER.sub(r"\1#\3", normal_lines[index], count=1),
                *normal_lines[index + 1:index + height],
            ] == renumbered_target
        return False

    def quote_in_span(index: int, length: int) -> bool:
        if not has_quote or index < 0 or index + length > total:
            return False
        return bool(_find_quote_spans(quote or "", new_lines[index:index + length], keep_number=keep_quote_number))

    def classify_mapped(index: int) -> Placement:
        if narrowed_quote:
            return at(index, "placed" if quote_in_span(index, span_len) else "edited")
        if matches_item(index) or quote_in_span(index, span_len):
            return at(index, "placed")
        return at(index, "edited")

    if page and not is_list_item:
        # List items already have occurrence-aware rules for renumbering below.
        original = (placed_start_line if placed_start_line is not None else start_line) - 1
        if capture_hash and capture_hash == current_hash and matches_item(original):
            return at(original, "placed")
        hits = (i for i in indices if matches_item(i))
        match = next(hits, None)
        if next(hits, None) is not None:
            return drifted_at()

        def unique_quote(lines: list[str]) -> tuple[int, int] | None:
            spans = _find_quote_spans(quote or "", lines, keep_number=keep_quote_number, limit=2)
            if len(spans) != 1:
                return None
            first, last_line = spans[0]
            # Never assemble the selected words across unrelated paragraphs.
            return spans[0] if all(line.strip() for line in lines[first - 1:last_line]) else None

        if current_state == "drifted":
            if match is None or old_lines is None:
                return drifted_at()
            # Fall through to the same-heading, in-place restoration rule.
        else:
            if old_lines is not None:
                # An apparently unique survivor may be the other copy after
                # deletion. Check the last proved range as well as the new text.
                previous = [_normal(line) for line in old_lines]
                old_hits = (i for i in range(len(previous) - height + 1)
                            if previous[i:i + height] == normal_target)
                prior = next(old_hits, None)
                if next(old_hits, None) is not None:
                    return drifted_at()
                if prior != start_line - 1:
                    prior_quote = unique_quote(old_lines) if has_quote else None
                    if not prior_quote or not (start_line <= prior_quote[0] <= prior_quote[1] <= end_line):
                        return drifted_at()
            if match is not None:
                if has_quote and not unique_quote(new_lines[match:match + height]):
                    return drifted_at()
                return Placement(match + 1, match + height, "placed")
            if has_quote:
                if old_lines is not None:
                    prior_quote = unique_quote(old_lines)
                    if not prior_quote or not (start_line <= prior_quote[0] <= prior_quote[1] <= end_line):
                        return drifted_at()
                found = unique_quote(new_lines)
                if found:
                    return Placement(*found, "placed")
            return drifted_at()

    if old_lines is not None:
        normalize_ordinal = is_list_item and not quoted_number
        old_keys = [_canonical_key(line, normalize_ordinal=normalize_ordinal) for line in old_lines]
        new_keys = [_canonical_key(line, normalize_ordinal=normalize_ordinal) for line in new_lines]
        hint = map_line(old_keys, new_keys, effective_start)
        old_idx = max(0, min(effective_start - 1, len(old_lines)))
        old_end = min(len(old_lines), old_idx + span_len)
        old_occurrence_keys = old_keys[old_idx:old_end]
        opcodes = difflib.SequenceMatcher(None, old_keys, new_keys, autojunk=False).get_opcodes()
        claimed_by_other: set[int] = set()
        old_to_new: dict[int, int] = {}
        new_to_old: dict[int, int] = {}
        mapped_spans: list[tuple[int, int]] = []
        direct_equal: int | None = None
        for tag, i1, i2, j1, j2 in opcodes:
            if tag == "equal":
                for offset in range(i2 - i1):
                    old_to_new[i1 + offset] = j1 + offset
                    new_to_old[j1 + offset] = i1 + offset
                    if not (old_idx <= i1 + offset < old_end):
                        claimed_by_other.add(j1 + offset)
                if i1 <= old_idx and old_end <= i2 and old_end - old_idx == span_len:
                    direct_equal = j1 + (old_idx - i1)
            if i1 < old_end and i2 > old_idx:
                if tag == "equal":
                    sub_start = max(i1, old_idx)
                    sub_end = min(i2, old_end)
                    mapped_spans.append((j1 + (sub_start - i1), j1 + (sub_end - i1)))
                else:
                    mapped_spans.append((j1, j2))
        original_idx = (placed_start_line if placed_start_line is not None else start_line) - 1
        if (
            capture_hash is not None
            and current_hash is not None
            and capture_hash == current_hash
            and matches_item(original_idx)
        ):
            orig_start = original_idx + 1
            orig_extent = max(height, current_span)
            return Placement(orig_start, _clamp(orig_start + orig_extent - 1, orig_start, last), "placed")
        old_heading = _heading_occurrence_at(old_lines, old_idx)
        old_before, old_after = _neighbor_lines(old_keys, old_idx, old_end)

        def same_heading_section(new_heading: tuple[str, int, int] | None) -> bool:
            if old_heading is None and new_heading is None:
                return True
            if old_heading is None or new_heading is None:
                return False
            old_title, old_h_idx, old_ord = old_heading
            new_title, new_h_idx, new_ord = new_heading
            if old_title != new_title:
                return False
            if old_h_idx in old_to_new:
                return old_to_new[old_h_idx] == new_h_idx
            if new_h_idx in new_to_old:
                return new_to_old[new_h_idx] == old_h_idx
            return old_ord == new_ord

        def context_score(idx: int) -> tuple[int, int]:
            same_heading = int(same_heading_section(_heading_occurrence_at(new_lines, idx)))
            before, after = _neighbor_lines(new_keys, idx, idx + span_len)
            neighbors = int(before == old_before) + int(after == old_after)
            return (same_heading, neighbors)

        def pick_unique_occurrence(candidates: list[int]) -> int | None:
            if not candidates:
                return None
            if len(candidates) == 1:
                return candidates[0]
            scored = sorted(((context_score(i), i) for i in candidates), key=lambda item: item[0], reverse=True)
            best_score, best_idx = scored[0]
            if best_score <= scored[1][0]:
                return None
            if any(other != best_idx and abs(other - best_idx) == span_len for other in candidates):
                return None
            return best_idx

        if current_state == "drifted":
            # An already-outdated anchor has no live line in old_lines and
            # never rebinds by label alone; it restores only on exact revision
            # recovery (above) or unique in-place restoration at its mapped
            # drift point under the same heading occurrence.
            restored = [
                i for i in indices
                if matches_item(i)
                and not all(pos in claimed_by_other for pos in range(i, i + height))
                and abs((i + 1) - hint) <= 1
                and same_heading_section(_heading_occurrence_at(new_lines, i))
            ]
            if len(restored) == 1:
                return at(restored[0], "placed")
            return drifted_at()

        # Live anchor (placed or edited): carry by diff position first, then
        # classify placed vs edited against the stored original anchor (or, for
        # a quoted highlight, preserve placed while the exact quote remains in
        # the mapped occurrence).
        # When an edit also introduces an unclaimed twin with the same canonical
        # label, an equal mapping is only a candidate: require surrounding
        # structure to distinguish it instead of taking difflib's arbitrary tie.
        if direct_equal is not None and 0 <= direct_equal <= total - span_len:
            unclaimed_same = [
                i for i in span_indices
                if len(old_occurrence_keys) == span_len
                and new_keys[i:i + span_len] == old_occurrence_keys
                and not all(pos in claimed_by_other for pos in range(i, i + span_len))
            ]
            if len(unclaimed_same) <= 1:
                return classify_mapped(direct_equal)
            chosen = pick_unique_occurrence(unclaimed_same)
            if chosen is not None:
                return classify_mapped(chosen)
            return drifted_at()
        if mapped_spans:
            span_start = max(0, min(s for s, _ in mapped_spans))
            span_end = min(total, max(e for _, e in mapped_spans))
            if span_end > span_start:
                hunk_indices = range(span_start, max(span_start, span_end - span_len + 1))
                if len(old_occurrence_keys) == span_len:
                    same_in_hunk = [
                        i for i in hunk_indices
                        if new_keys[i:i + span_len] == old_occurrence_keys
                        and not all(pos in claimed_by_other for pos in range(i, i + span_len))
                    ]
                    if same_in_hunk:
                        chosen = pick_unique_occurrence(same_in_hunk)
                        if chosen is not None:
                            return classify_mapped(chosen)
                        return drifted_at()
                local_excluded = set(range(total)) - set(range(span_start, span_end))
                if current_state == "edited":
                    if len(old_occurrence_keys) == span_len:
                        similar = _most_similar(
                            "\n".join(old_occurrence_keys), span_len, new_keys, hint - 1,
                            excluded=claimed_by_other | local_excluded,
                        )
                        if similar is not None:
                            index, size = similar
                            if (
                                matches_item(index)
                                and index + height <= span_end
                                and not any(pos in claimed_by_other for pos in range(index, index + height))
                            ):
                                return at(index, "placed")
                            if has_quote:
                                restored_spans = [
                                    (index + q_start, index + q_end)
                                    for q_start, q_end in _find_quote_spans(
                                        quote or "",
                                        new_lines[index:index + size],
                                        keep_number=keep_quote_number,
                                    )
                                    if span_start <= (index + q_start - 1)
                                    and (index + q_end) <= span_end
                                    and not any(
                                        pos in claimed_by_other
                                        for pos in range(index + q_start - 1, index + q_end)
                                    )
                                ]
                                if len(restored_spans) == 1:
                                    return Placement(restored_spans[0][0], restored_spans[0][1], "placed")
                            start = index + 1
                            return Placement(start, _clamp(start + max(size, extent) - 1, start, last), "edited")
                    local_matches = [
                        i for i in hunk_indices
                        if matches_item(i)
                        and i + height <= span_end
                        and not any(pos in claimed_by_other for pos in range(i, i + height))
                    ]
                    if local_matches:
                        return at(nearest(local_matches), "placed")
                else:
                    if not narrowed_quote:
                        local_matches = [
                            i for i in hunk_indices
                            if matches_item(i)
                            and i + height <= span_end
                            and not any(pos in claimed_by_other for pos in range(i, i + height))
                        ]
                        if local_matches:
                            return at(nearest(local_matches), "placed")
                    if has_quote:
                        hunk_quote_spans = [
                            span for span in _find_quote_spans(quote or "", new_lines, keep_number=keep_quote_number)
                            if span_start <= span[0] - 1 and span[1] <= span_end
                            and not any(pos in claimed_by_other for pos in range(span[0] - 1, span[1]))
                        ]
                        if len(hunk_quote_spans) == 1:
                            return Placement(hunk_quote_spans[0][0], hunk_quote_spans[0][1], "placed")
                    if len(old_occurrence_keys) == span_len:
                        similar = _most_similar(
                            "\n".join(old_occurrence_keys), span_len, new_keys, hint - 1,
                            excluded=claimed_by_other | local_excluded,
                        )
                        if similar is not None:
                            index, size = similar
                            start = index + 1
                            return Placement(start, _clamp(start + max(size, extent) - 1, start, last), "edited")
        # Cut-and-paste move: follow only unclaimed occurrences of the anchor's
        # current canonical text (never a stale original label).
        if len(old_occurrence_keys) == span_len:
            unclaimed = [
                i for i in span_indices
                if new_keys[i:i + span_len] == old_occurrence_keys
                and not all(pos in claimed_by_other for pos in range(i, i + span_len))
            ]
            chosen = pick_unique_occurrence(unclaimed)
            if chosen is not None:
                return classify_mapped(chosen)
        if current_state == "placed" and has_quote:
            quote_spans = [
                span for span in _find_quote_spans(quote or "", new_lines, keep_number=keep_quote_number)
                if not any(pos in claimed_by_other for pos in range(span[0] - 1, span[1]))
            ]
            if len(quote_spans) == 1:
                return Placement(quote_spans[0][0], quote_spans[0][1], "placed")
        return drifted_at()

    # Fallback when no prior snapshot exists at all (old_lines is None).
    if current_state == "drifted":
        # Without prior bytes, an already-outdated thread must never reattach
        # based on uniqueness in a different revision (which may be the only
        # surviving duplicate in another section). Restore only on exact
        # revision recovery at the captured line.
        original_idx = (placed_start_line if placed_start_line is not None else start_line) - 1
        if (
            capture_hash is not None
            and current_hash is not None
            and capture_hash == current_hash
            and matches_item(original_idx)
        ):
            orig_start = original_idx + 1
            orig_extent = max(height, current_span)
            return Placement(orig_start, _clamp(orig_start + orig_extent - 1, orig_start, last), "placed")
        return drifted_at()

    if is_list_item:
        # Without prior bytes, a differing capture_hash proves the file moved on
        # since capture; uniqueness in the newer revision cannot prove that a
        # surviving item is the captured occurrence (it may be a surviving twin).
        if (
            capture_hash is not None
            and current_hash is not None
            and capture_hash != current_hash
        ):
            start = _clamp(hint, 1, last)
            return Placement(start, _clamp(start + extent - 1, start, last), "drifted")
        # Never guess between repeated occurrences unless the captured revision
        # matches the current file at the captured line.
        candidates = [i for i in indices if matches_item(i)]
        if len(candidates) == 1:
            return at(candidates[0], "placed")
        if (
            len(candidates) > 1
            and capture_hash is not None
            and current_hash is not None
            and capture_hash == current_hash
            and (start_line - 1) in candidates
        ):
            return at(start_line - 1, "placed")
        if not candidates and quote and quote.strip():
            quote_spans = _find_quote_spans(quote, new_lines, keep_number=keep_quote_number)
            if len(quote_spans) == 1:
                return Placement(quote_spans[0][0], quote_spans[0][1], "placed")
        start = _clamp(hint, 1, last)
        return Placement(start, _clamp(start + extent - 1, start, last), "drifted")

    exact = [i for i in indices if new_lines[i:i + height] == target]
    if exact:
        return at(nearest(exact), "placed")
    loose = [i for i in indices if normal_lines[i:i + height] == normal_target]
    if loose:
        return at(nearest(loose), "placed")
    if quote and quote.strip():
        words = find_quote(quote, new_lines, hint, keep_number=keep_quote_number)
        if words is not None:
            return Placement(words[0], words[1], "placed")
    similar = _most_similar("\n".join(target), height, new_lines, hint - 1)
    if similar is not None:
        index, size = similar
        start = index + 1
        return Placement(start, _clamp(start + max(size, extent) - 1, start, last), "edited")
    start = _clamp(hint, 1, last)
    return Placement(start, _clamp(start + extent - 1, start, last), "drifted")


def _most_similar(
    text: str,
    height: int,
    new_lines: list[str],
    hint_index: int,
    *,
    excluded: set[int] | None = None,
) -> tuple[int, int] | None:
    matcher = difflib.SequenceMatcher(None, autojunk=False)
    matcher.set_seq2(text)  # b is cached; each window is a cheap a
    total = len(new_lines)
    low, high = 0, total
    if total > _FULL_SEARCH_LINES:
        low, high = max(0, hint_index - _NEAR_WINDOW), min(total, hint_index + _NEAR_WINDOW)
    best: tuple[tuple[float, int], int, int] | None = None
    for size in sorted({max(1, height + delta) for delta in (-1, 0, 1)}):
        for index in range(low, min(high, total - size + 1)):
            if excluded and any(pos in excluded for pos in range(index, index + size)):
                continue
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
