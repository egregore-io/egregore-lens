"""Relate CommonMark list items across two observed revisions of a file."""
from __future__ import annotations

import re
from bisect import bisect_right
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from difflib import SequenceMatcher
from functools import cache, cached_property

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


@dataclass
class ItemIndex:
    items: list[Item]
    sections: set[tuple[str, ...]]
    paragraphs: set[str]

    @cached_property
    def lists(self) -> dict[ListBlock, list[Item]]:
        groups: dict[ListBlock, list[Item]] = defaultdict(list)
        for item in self.items:
            groups[item.block].append(item)
        return groups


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
    def _list_source(lines: list[str], members: list[Item]) -> list[str]:
        return lines[members[0].start:members[-1].stop]

    @cached_property
    def list_matches(self) -> dict[ListBlock, ListBlock]:
        """One assignment for the entire observation, independent of which items have threads."""
        assert self.old_lines is not None
        old, new = self.before.lists, self.after.lists
        result: dict[ListBlock, ListBlock] = {}
        reserved: set[ListBlock] = set()

        def bind(pairs: Iterable[tuple[ListBlock, ListBlock]]) -> None:
            # Accept a correspondence only if neither endpoint has a competing claim.
            available = {(a, b) for a, b in pairs if a not in result and b not in reserved
                         and (a.introduction == b.introduction or
                              (a.introduction not in self.after.paragraphs and b.introduction not in self.before.paragraphs))}
            sources = Counter(a for a, _ in available)
            targets = Counter(b for _, b in available)
            for a, b in available:
                if sources[a] == targets[b] == 1:
                    result[a] = b
                    reserved.add(b)

        def member_bodies(groups: dict[ListBlock, list[Item]], lines: list[str]):
            return {block: [tuple(item_text(lines[i.start:i.stop])) for i in members]
                    for block, members in groups.items()}

        old_bodies = member_bodies(old, self.old_lines)
        new_bodies = member_bodies(new, self.new_lines)

        def evidence(groups: dict[ListBlock, list[Item]], lines: list[str], bodies: dict) -> dict[tuple, list[ListBlock]]:
            index: dict[tuple, list[ListBlock]] = defaultdict(list)
            occupied = [i for i, line in enumerate(lines) if line.strip()]
            counts = Counter(lines[i] for i in occupied)
            for block, items in groups.items():
                scope = (items[0].section, items[0].parents, block.kind)
                source = tuple(self._list_source(lines, items))
                index["scope", scope].append(block)
                index["body", scope, source].append(block)
                index["whole", block.kind, source].append(block)
                # Two intact edges can identify this slot even when a neighbouring
                # list becomes prose. At least one actual boundary must be unique:
                # a repeated introduction next to EOF cannot distinguish deleted copies.
                left = bisect_right(occupied, block.start - 1) - 1
                right = bisect_right(occupied, items[-1].stop - 1)
                preceding = lines[occupied[left]] if left >= 0 else None
                following = lines[occupied[right]] if right < len(occupied) else None
                for side, boundary in enumerate((preceding, following)):
                    if counts[boundary] == 1:
                        index["edges", scope, block.level, preceding, following, side].append(block)
                        index["edge", scope, block.level, side, boundary].append(block)
                for body in set(bodies[block]):
                    index["member", scope, body].append(block)
                if block.introduction:
                    index["intro", scope, block.introduction].append(block)
            return index

        before = evidence(old, self.old_lines, old_bodies)
        after = evidence(new, self.new_lines, new_bodies)

        def witnesses(kinds: set[str]) -> Iterator[tuple[ListBlock, ListBlock]]:
            for key, blocks in before.items():
                if key[0] in kinds and len(blocks) == 1 and len(after.get(key, ())) == 1:
                    yield blocks[0], after[key][0]

        def retains_members(a: ListBlock, b: ListBlock) -> bool:
            remaining = iter(new_bodies[b])
            return all(body in remaining for body in old_bodies[a])

        bind(self._lists_outside_edit(before, after))
        bind(witnesses({"intro"}))
        slots = set(witnesses({"edges"})) | self._separated_lists(before, after)
        # An unchanged divider and an incumbent's complete sequence establish
        # its destination even when every member also occurs in another list.
        bind((a, b) for a, b in slots if retains_members(a, b))

        # Each full member body votes once per list. An intact list can move
        # across a divider and gain siblings when two distinct bodies identify
        # its source and destination. One sibling alone can change lists.
        member_votes = Counter(witnesses({"member"}))
        bind((a, b) for (a, b), votes in member_votes.items() if votes >= 2 and retains_members(a, b))

        # A duplicate label and one moved sibling can even reproduce the
        # donor's exact old text. Raw text or a matching diff alone cannot
        # relocate that composite without corroborating container context.
        def shared_members(index: dict[tuple, list[ListBlock]]) -> set[ListBlock]:
            return {block for key, blocks in index.items() if key[0] == "member" and len(blocks) > 1
                    for block in blocks}

        shared_old, shared_new = shared_members(before), shared_members(after)
        edges = set(witnesses({"edge"}))

        def corroborated(a: ListBlock, b: ListBlock) -> bool:
            return (a, b) in edges or member_votes[a, b] >= 2 or (a not in shared_old and b not in shared_new)

        bind((a, b) for a, b in witnesses({"body"}) if corroborated(a, b))
        sources_with_votes = {a for a, _ in member_votes}
        targets_with_votes = {b for _, b in member_votes}
        bind((a, b) for a, b in slots
             if (a, b) in member_votes or (a not in sources_with_votes and b not in targets_with_votes
                                          and not set(old_bodies[a]).isdisjoint(new_bodies[b])))
        bind((a, b) for a, b in self._unchanged_lists(before, after) if corroborated(a, b))

        # A sole list can be edited throughout while its container persists.
        bind({(a, b) for a, b in witnesses({"scope"}) if a.introduction == b.introduction})

        @cache
        def wrapped_siblings(old_scope: tuple, new_scope: tuple) -> frozenset[tuple[ListBlock, ListBlock]]:
            sources, targets = before["scope", old_scope], after["scope", new_scope]
            if len(sources) != len(targets):
                return frozenset()
            original = self.old_lines[sources[0].start:old[sources[-1]][-1].stop]
            current = self.new_lines[targets[0].start:new[targets[-1]][-1].stop]
            return frozenset(zip(sources, targets)) if original == current else frozenset()

        def wrapped_owner(a: ListBlock, b: ListBlock) -> bool:
            if a not in shared_old and b not in shared_new:
                return True
            source = old[a][0].section, old[a][0].parents, a.kind
            target = new[b][0].section, new[b][0].parents, b.kind
            distinctive = sum(len(before["member", source, body]) == len(after["member", target, body]) == 1
                              for body in set(old_bodies[a]))
            return distinctive >= 2 or (a, b) in wrapped_siblings(source, target)

        # A heading can change the scope of an intact group. Shared member
        # bodies still need independent evidence of their original container.
        bind((a, b) for a, b in witnesses({"whole"})
             if new[b][0].section not in self.before.sections and old[a][0].parents == new[b][0].parents
             and (old[a][0].section not in self.after.sections or
                  new[b][0].section[:len(old[a][0].section)] == old[a][0].section)
             and wrapped_owner(a, b))
        return result

    def _lists_outside_edit(self, before: dict[tuple, list[ListBlock]],
                            after: dict[tuple, list[ListBlock]]) -> Iterator[tuple[ListBlock, ListBlock]]:
        """Map intact parsed lists across one insertion or removal of complete source lines."""
        assert self.old_lines is not None
        old, new = self.old_lines, self.new_lines
        shift = len(new) - len(old)
        if not shift:
            return
        shorter, longer = (old, new) if shift > 0 else (new, old)
        split = next((i for i, line in enumerate(shorter) if line != longer[i]), len(shorter))
        if shorter[split:] != longer[split + abs(shift):]:
            return
        old_suffix = split + max(-shift, 0)
        for key, blocks in before.items():
            targets = after.get(key, ())
            # The body key includes the whole parsed list source and scope.
            # An extra indistinguishable copy leaves the original uncertain.
            if key[0] != "body" or len(blocks) != len(targets):
                continue
            destinations = {(b.start, b.level): b for b in targets}
            for block in blocks:
                if block.start >= old_suffix:
                    start = block.start + shift
                elif self.before.lists[block][-1].stop <= split:
                    start = block.start
                else:
                    continue
                target = destinations.get((start, block.level))
                if target is not None:
                    yield block, target

    def _separated_lists(self, before: dict[tuple, list[ListBlock]],
                         after: dict[tuple, list[ListBlock]]) -> set[tuple[ListBlock, ListBlock]]:
        """Match surviving items on the same side of unchanged separators."""
        assert self.old_lines is not None
        old, new = self.before.lists, self.after.lists

        def separators(lines: list[str], lists: dict[ListBlock, list[Item]], blocks: list[ListBlock]):
            for left, right in zip(blocks, blocks[1:]):
                yield lines[lists[left][-1].stop:right.start]

        pairs = set()
        for key, blocks in before.items():
            if key[0] != "scope" or len(blocks) < 2:
                continue
            targets = after.get(key, [])
            if len(blocks) != len(targets) or any(a.level != b.level for a, b in zip(blocks, targets)):
                continue
            # Positions alone cannot distinguish copies after a list was inserted,
            # removed or split. Require the same ordered, nonempty boundaries.
            gaps = zip(separators(self.old_lines, old, blocks), separators(self.new_lines, new, targets))
            if any(a != b or not any(line.strip() for line in a) for a, b in gaps):
                continue
            pairs.update(zip(blocks, targets))
        return pairs

    def _unchanged_lists(self, before: dict[tuple, list[ListBlock]],
                         after: dict[tuple, list[ListBlock]]) -> set[tuple[ListBlock, ListBlock]]:
        assert self.old_lines is not None
        old, new = self.before.lists, self.after.lists
        # Preserve complete old spans in unchanged regions, even when several
        # lists have the same text. Require stable copy counts for identical
        # lists. For an extended list also require its preceding boundary to
        # have survived: moving one sibling across a divider proves no transfer.
        runs = SequenceMatcher(None, self.old_lines, self.new_lines).get_matching_blocks()
        starts = [run.a for run in runs]
        destinations = {(item.start, item.block.level): item for item in self.after.items}
        unchanged = set()
        for key, blocks in before.items():
            if key[0] != "body":
                continue
            for block in blocks:
                members = old[block]
                mapped = []
                for item in members:
                    position = bisect_right(starts, item.start) - 1
                    if position < 0:
                        break
                    run = runs[position]
                    start = run.b + item.start - run.a
                    dest = destinations.get((start, block.level))
                    if (item.stop > run.a + run.size or dest is None or dest.stop - dest.start != item.stop - item.start
                            or (dest.section, dest.parents, dest.block.kind) != (item.section, item.parents, block.kind)):
                        break
                    mapped.append((dest, run))
                if len(mapped) != len(members):
                    continue
                first, left_run = mapped[0]
                last, right_run = mapped[-1]
                target = first.block
                if any(item.block != target for item, _ in mapped):
                    continue
                count_after = len(after.get(key, ()))
                if len(members) == len(new[target]):
                    if len(blocks) == count_after:
                        unchanged.add((block, target))
                elif len(blocks) == 1 and count_after == 0:
                    # Direct siblings can be inserted anywhere. Require the
                    # old list's unchanged items to retain a boundary too.
                    left = first == new[target][0] and (block.start == target.start == 0 or
                           any(line.strip() for line in self.old_lines[left_run.a:block.start]))
                    end = members[-1].stop
                    right = last == new[target][-1] and ((end == len(self.old_lines) and last.stop == len(self.new_lines)) or
                            any(line.strip() for line in self.old_lines[end:right_run.a + right_run.size]))
                    if left or right:
                        unchanged.add((block, target))
        return unchanged

    def match(self, previous: Item, hint: int) -> Item | None:
        block = self.list_matches.get(previous.block)
        if block is None:
            return None
        before, after = self.before.lists[previous.block], self.after.lists[block]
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
