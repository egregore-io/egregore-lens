"""Relate CommonMark list items across two observed revisions of a file."""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from difflib import SequenceMatcher
from functools import cached_property

from markdown_it import MarkdownIt


ORDERED_MARKER = re.compile(r"^(\s*(?:>\s?)*)([0-9]{1,9})([.)])(?=\s|$)")


_QUOTE = re.compile(r"^[ \t]*>[ \t]?")
_ITEM_PREFIX = re.compile(r"^ *(?:[0-9]{1,9}[.)]|[-+*])(?: +|$)")
# The file reader's anchorText() crops a long first line at 5000 UTF-16 units.
_CAPTURE_LIMIT = 5000


def _unquote(line: str, depth: int | None = None) -> str:
    while depth is None or depth > 0:
        marker = _QUOTE.match(line)
        if not marker:
            break
        line = line[marker.end():]
        if depth is not None:
            depth -= 1
    return line


def _without_ordinal(line: str, keep_number: bool) -> str:
    return line if keep_number else ORDERED_MARKER.sub(r"\g<1>#\g<3>", line, count=1)


def _title(first: str, keep_number: bool = False) -> str:
    return " ".join(_without_ordinal(first, keep_number).split())


def item_text(lines: list[str], *, keep_number: bool = False) -> list[tuple[int, str]]:
    """Compare continuation indentation relative to the item's own content column."""
    first = _unquote(lines[0]).expandtabs(4)
    prefix = _ITEM_PREFIX.match(first)
    margin = prefix.end() if prefix else 0
    text = [(0, _title(lines[0], keep_number))]
    for line in lines[1:]:
        body = _unquote(line).expandtabs(4)
        indent = len(body) - len(body.lstrip(" "))
        text.append((indent - margin if body.strip() else 0, " ".join(line.split())))
    return text


@dataclass(frozen=True)
class ListBlock:
    start: int
    level: int
    kind: str
    introduction: str | None


@dataclass(frozen=True)
class Item:
    start: int  # 0-based, inclusive
    stop: int   # exclusive, without trailing blank separator lines
    title: str
    block: ListBlock
    section: tuple[str, ...]
    parents: tuple[str, ...]

    def shares_scope(self, other: Item) -> bool:
        return self.section == other.section and self.parents == other.parents


@dataclass
class ItemIndex:
    items: list[Item]
    sections: set[tuple[str, ...]]
    paragraphs: set[str]


def _parse(lines: list[str]) -> ItemIndex:
    headings: list[tuple[int, str]] = []
    parents: list[str] = []
    items: list[Item] = []
    sections: set[tuple[str, ...]] = {()}
    lists: list[ListBlock] = []
    preceding: dict[int, str] = {}
    paragraphs: set[str] = set()
    quote_depth = 0
    for token in MarkdownIt("commonmark").disable("inline").parse("\n".join(lines)):
        if token.nesting < 0:
            preceding.pop(token.level + 1, None)
        elif token.map and token.block and token.type != "inline":
            introduction = preceding.pop(token.level, None)
            if token.type in ("ordered_list_open", "bullet_list_open"):
                lists.append(ListBlock(token.map[0], token.level, token.tag, introduction))
            elif token.type == "paragraph_open":
                preceding[token.level] = "\n".join(lines[token.map[0]:token.map[1]])
                paragraphs.add(preceding[token.level])

        if token.type == "heading_open" and token.level == 0 and token.map:
            level = int(token.tag[1:])
            while headings and headings[-1][0] >= level:
                headings.pop()
            headings.append((level, "\n".join(lines[token.map[0]:token.map[1]])))
            sections.add(tuple(text for _, text in headings))
        elif token.type == "blockquote_open":
            quote_depth += 1
        elif token.type == "blockquote_close":
            quote_depth -= 1
        elif token.type == "list_item_open" and token.map:
            start, stop = token.map
            while stop > start + 1 and not _unquote(lines[stop - 1], quote_depth).strip():
                stop -= 1
            title = _title(lines[start])
            items.append(Item(start, stop, title, lists[-1], tuple(text for _, text in headings), tuple(parents)))
            parents.append(title)
        elif token.type == "list_item_close":
            parents.pop()
        elif token.type in ("ordered_list_close", "bullet_list_close"):
            lists.pop()
    return ItemIndex(items, sections, paragraphs)


def _between_neighbors(previous: Item, before: list[Item], after: list[Item]) -> Item | None:
    """A repeated title belongs between the same independently identifiable siblings."""
    before_count = Counter(item.title for item in before)
    after_count = Counter(item.title for item in after)
    landmarks = {item.title: item for item in after if before_count[item.title] == after_count[item.title] == 1}
    left = next((item for item in reversed(before) if item.start < previous.start and item.title in landmarks), None)
    right = next((item for item in before if item.start > previous.start and item.title in landmarks), None)

    def copies(items: list[Item], low: Item | None, high: Item | None) -> list[Item]:
        return [item for item in items if item.title == previous.title
                and (low is None or low.start < item.start) and (high is None or item.start < high.start)]

    if len(copies(before, left, right)) != 1:
        return None
    choices = copies(after, landmarks[left.title] if left else None, landmarks[right.title] if right else None)
    return choices[0] if len(choices) == 1 else None


class ListItemRevisions:
    """Shared for one observation. Parse each revision only when an item comment needs it."""
    def __init__(self, old_lines: list[str] | None, new_lines: list[str]):
        self.old_lines = old_lines
        self.new_lines = new_lines

    @cached_property
    def before(self) -> ItemIndex:
        return _parse(self.old_lines) if self.old_lines is not None else ItemIndex([], set(), set())

    @cached_property
    def after(self) -> ItemIndex:
        return _parse(self.new_lines)

    @staticmethod
    def _lists_in_scope(index: ItemIndex, previous: Item) -> dict[ListBlock, list[Item]]:
        by_list: dict[ListBlock, list[Item]] = defaultdict(list)
        for item in index.items:
            if item.shares_scope(previous) and item.block.kind == previous.block.kind:
                by_list[item.block].append(item)
        return by_list

    @staticmethod
    def _list_source(lines: list[str], members: list[Item]) -> list[str]:
        return lines[members[0].start:members[-1].stop]

    def _siblings(self, previous: Item, hint: int) -> tuple[list[Item], list[Item]]:
        """Find the corresponding parsed list before matching any of its items."""
        old = self._lists_in_scope(self.before, previous)
        new = self._lists_in_scope(self.after, previous)
        siblings = old[previous.block]
        if not new:
            # A newly enclosing heading can change the scope of an intact list.
            # Require the unique item at its mapped line, and reject a move into
            # a different section that already existed in the previous revision.
            moved = [item for item in self.after.items if item.title == previous.title
                     and item.start == hint and item.block.kind == previous.block.kind
                     and item.parents == previous.parents and item.section not in self.before.sections]
            if len(old) == len(moved) == 1:
                return siblings, [item for item in self.after.items if item.block == moved[0].block]
            return siblings, []

        # An introductory paragraph or independently surviving sibling must
        # identify one list on both sides. Competing witnesses indicate a split.
        witnesses: set[ListBlock] = set()
        intro = previous.block.introduction
        if intro and sum(block.introduction == intro for block in old) == 1:
            matches = [block for block in new if block.introduction == intro]
            if len(matches) == 1:
                witnesses.add(matches[0])

        def owners(groups: dict[ListBlock, list[Item]]) -> dict[str, set[ListBlock]]:
            result: dict[str, set[ListBlock]] = defaultdict(set)
            for block, members in groups.items():
                for member in members:
                    result[member.title].add(block)
            return result

        if len(old) == len(new) == 1:
            candidate = next(iter(new))
            if candidate.introduction == intro:
                return siblings, new[candidate]
        old_owners, new_owners = owners(old), owners(new)
        for item in siblings:
            targets = new_owners.get(item.title)
            if item.title != previous.title and len(old_owners[item.title]) == 1 and targets and len(targets) == 1:
                witnesses.update(targets)
        # The complete list can also identify its container when introductions
        # repeat. A list cannot acquire an existing other list's introduction
        # merely because the same text appeared there.
        assert self.old_lines is not None
        original = self._list_source(self.old_lines, siblings)
        if sum(self._list_source(self.old_lines, group) == original for group in old.values()) == 1:
            copies = [block for block, group in new.items() if self._list_source(self.new_lines, group) == original]
            if len(copies) == 1:
                witnesses.add(copies[0])
        if len(witnesses) == 1:
            candidate = witnesses.pop()
            if candidate.introduction == intro or (intro not in self.after.paragraphs
                                                   and candidate.introduction not in self.before.paragraphs):
                return siblings, new[candidate]
        return siblings, []

    def match(self, previous: Item, hint: int) -> Item | None:
        before, after = self._siblings(previous, hint)
        if not after:
            return None
        old_copies = [item for item in before if item.title == previous.title]
        new_copies = [item for item in after if item.title == previous.title]
        if len(old_copies) == len(new_copies) == 1:
            return new_copies[0]
        if new_copies:
            # Compare the entire previously observed item, including any tail
            # omitted from its saved anchor. Equal titles alone identify no twin.
            assert self.old_lines is not None
            if self._list_source(self.old_lines, before) == self._list_source(self.new_lines, after):
                return after[before.index(previous)]

            def body(lines: list[str], item: Item) -> list[tuple[int, str]]:
                return item_text(lines[item.start:item.stop])

            original = body(self.old_lines, previous)
            same = [item for item in new_copies if body(self.new_lines, item) == original]
            if len(same) == 1 and sum(body(self.old_lines, item) == original for item in old_copies) == 1:
                return same[0]
            candidate = _between_neighbors(previous, before, after)
            if candidate and candidate not in same:
                current = body(self.new_lines, candidate)
                if same or any(body(self.old_lines, other) == current for other in old_copies if other != previous):
                    return None
            return candidate

        # A rewritten title needs both the mapped position and a similar title.
        choices = [item for item in after if item.start == hint and
                   not any(old.title == item.title for old in before) and
                   SequenceMatcher(None, previous.title[:512], item.title[:512]).ratio() >= 0.6]
        return choices[0] if len(choices) == 1 else None

    def locate(self, target: list[str], start: int, stop: int, hint: int, state: str,
               captured_height: int, quoted_number: bool) -> tuple[int, int, str] | None:
        """Return the proved item and its state, or leave the discussion drifted."""
        if state == "drifted":
            return None
        captured = item_text(target, keep_number=quoted_number)
        capped_line = len(target) == 1 and len(target[0].encode("utf-16-le", errors="surrogatepass")) == 2 * _CAPTURE_LIMIT
        cropped = len(target) < captured_height or capped_line

        def captured_prefix(lines: list[str]) -> bool:
            if capped_line:
                # JavaScript can cut between the two UTF-16 units of a character.
                prefix = _without_ordinal(target[0], quoted_number).encode("utf-16-le", errors="surrogatepass")
                first = _without_ordinal(lines[0], quoted_number)[:_CAPTURE_LIMIT + 1]
                return first.encode("utf-16-le", errors="surrogatepass").startswith(prefix)
            return item_text(lines[:len(target)], keep_number=quoted_number) == captured

        if self.old_lines is None:
            # The first observation has the captured range and text. Identical
            # copies elsewhere cannot displace the actual selection.
            hits = []
            for item in self.after.items:
                if item.start != start:
                    continue
                size = item.stop - item.start
                fits = size >= captured_height if quoted_number else size == captured_height
                if fits and captured_prefix(self.new_lines[item.start:item.stop]):
                    hits.append(item)
            if len(hits) == 1:
                item = hits[0]
                return item.start, item.start + captured_height, "placed"
            return None

        previous_items = [item for item in self.before.items if item.start == start
                          and (item.stop >= stop if quoted_number else item.stop == stop)]
        if len(previous_items) != 1:
            return None
        previous = previous_items[0]
        previous_lines = self.old_lines[previous.start:previous.stop]
        # A placed old item must still be the one the stored anchor described.
        # An edited anchor follows the last observation's actual item instead.
        if state == "placed" and not captured_prefix(previous_lines):
            return None
        item = self.match(previous, hint)
        if item is None:
            return None
        current = self.new_lines[item.start:item.stop]
        if quoted_number:
            current = current[:len(target)]
            matches = item_text(current, keep_number=True) == captured
        elif cropped:
            # The unsaved tail can be checked against the previous full item
            # while that revision still had a proved placement.
            matches = state == "placed" and item_text(previous_lines) == item_text(current)
        else:
            matches = item_text(current) == captured
        return item.start, item.start + len(current), "placed" if matches else "edited"
