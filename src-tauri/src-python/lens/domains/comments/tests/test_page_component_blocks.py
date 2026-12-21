"""Nerve Center page comments (C-057): a comment on a page component block is
an ordinary ``file`` comment with block ``component``, over the tag's source
lines, and it follows its tag text when the page is edited. A component whose
tag is rewritten past recognition drifts and is kept, never dropped."""
from __future__ import annotations

from pathlib import Path

import pytest

from lens.domains.comments.subjects import FILE_BLOCKS, validate_subject
from lens.domains.comments.tests.test_comment_admission import store  # noqa: F401 - fixture
from lens.domains.comments.tests.test_file_threads import (
    anchor_of,
    doc,  # noqa: F401 - fixture
    file_subject,
    list_file_threads,
    observe,
    open_file_thread,
    write,
)

PAGE = """---
template: brief
author: Recorder
plugins: [action-board]
---

# Plan review

<BottomLine />

<Timeline>
  12:10 | Saved
</Timeline>

<Decision id="D-112" />
"""
TICKET = '<Timeline>\n  12:10 | Saved\n</Timeline>'


def test_component_is_a_file_block_kind():
    assert "component" in FILE_BLOCKS
    subject = validate_subject(file_subject(Path("/repo/brief.md"), 11, 13, TICKET, "component"))
    assert subject.value["block"] == "component"
    assert subject.value["anchor"] == TICKET


def test_unknown_block_kinds_are_still_refused():
    with pytest.raises(RuntimeError, match="invalid file block kind"):
        validate_subject(file_subject(Path("/repo/brief.md"), 11, 13, TICKET, "widget"))


def test_component_comment_follows_its_tag_when_the_page_moves_it(doc):
    write(doc, PAGE, 1_000_000_000)
    ticket = open_file_thread(file_subject(doc, 11, 13, TICKET, "component"))
    observe(doc)

    moved = PAGE.replace("# Plan review\n", "# Plan review\n\nTwo cards are ready.\n\nOne needs a decision.\n")
    write(doc, moved, 2_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, ticket.id)
    assert (anchor.start_line, anchor.end_line, anchor.state) == (15, 17, "placed")


def test_component_comment_is_kept_when_its_tag_is_rewritten_past_recognition(doc):
    write(doc, PAGE, 1_000_000_000)
    ticket = open_file_thread(file_subject(doc, 11, 13, TICKET, "component"))
    observe(doc)

    rewritten = PAGE.replace(TICKET, "Nothing is ready to close today.")
    write(doc, rewritten, 3_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, ticket.id)
    assert anchor.state == "drifted"
    (kept,) = [thread for thread in list_file_threads(doc) if thread.id == ticket.id]
    assert kept.subject["block"] == "component"
    assert kept.subject["anchor"] == TICKET
