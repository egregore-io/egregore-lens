"""Agent correction loop with the six original questions and isolated receipts."""
from __future__ import annotations

import hashlib
from copy import deepcopy
from types import SimpleNamespace

import pytest

from lens.project_decision_rows import MARKER, plan_decision_rows
from lens.project_document_rules import check_page


TABLE = """| Question | Original proposal |
|---|---|
| Which example will we use throughout? | Agent identities, with one real linked ticket, one approved design and two audience-specific guides. |
| How should authors organize long documents? | Keep single-file Markdown. Support ordered collections with stable IDs and explicit chapter order. |
| What may a page declare? | Reviewed declarative components with pinned versions. Discuss isolated scripted components separately. |
| What can the pipeline publish without review? | Begin with drafts only. Evaluate verified generated tables after the pilot. |
| Which work belongs to T-1138? | Agree on the boundary between the current Project Center delivery and follow-on work before assigning tickets. |
| When do we choose Rust, a port or a fork? | After a reproducible comparison in Phase 4. Keep source and retrieval contracts independent of that choice. |
"""
SOURCE = "# Plan\n\n" + MARKER + "\n" + TABLE
REVIEW = "## Decisions for our first review\n**Current decisions** · Keep the original questions.\n\n"


def plan(source=SOURCE, records=None, *, project="p", document="plan"):
    return plan_decision_rows(source, project_id=project, document_id=document, decisions=records)


def receipts(rows):
    return {
        row.key: {
            "id": f"decision-{i}", "project_id": "p", "ref": f"D-{100 + i}",
            "title": row.question, "revision": 4, "state": "decided",
            "answer": {"text": f"Recorded ruling {i}"},
        }
        for i, row in enumerate(rows)
    }


def test_agent_corrects_six_questions_once_and_preserves_rulings_across_reorder():
    first = plan()
    assert first.base_sha256 == hashlib.sha256(SOURCE.encode()).hexdigest()
    assert not first.changed and first.content == SOURCE
    assert first.pending == first.rows and len(first.pending) == 6
    assert [row.line for row in first.rows] == list(range(6, 12))
    assert all(row.ref is None and row.decision_id is None for row in first.rows)

    records = receipts(first.pending)
    before = deepcopy(records)
    corrected = plan(first.content, records)
    assert corrected.changed and not corrected.pending
    assert corrected.content.count("| Decision |") == 1
    assert "Recorded ruling" not in corrected.content
    assert check_page(corrected.content) == []
    for row in corrected.rows:
        assert row.decision_id == records[row.key]["id"]
        assert row.ref == records[row.key]["ref"]
        assert corrected.content.count(f"| {row.question} | {row.proposal} | {row.ref} |") == 1

    repeat = plan(corrected.content, records)
    assert not repeat.changed and repeat.content == corrected.content
    lines = corrected.content.splitlines(keepends=True)
    reordered = "".join(lines[:5] + lines[5:][::-1])
    again = plan(reordered, records)
    assert not again.changed and not again.pending and again.content == reordered
    assert [row.key for row in again.rows] == [row.key for row in reversed(corrected.rows)]
    assert [row.ref for row in again.rows] == [row.ref for row in reversed(corrected.rows)]
    assert records == before


def test_natural_first_pass_scopes_to_the_exact_review_section_and_schema():
    suffix = "\n### Review record\n\n" + TABLE
    text = REVIEW + TABLE + suffix
    rows = plan(text).pending
    assert rows == plan().pending
    result = plan(text, receipts(rows))
    assert result.content.startswith(REVIEW)
    assert result.content.endswith(suffix)
    assert result.content.count("| Decision |") == 1
    assert not plan(text.replace("first review", "next review")).rows
    assert not plan(text.replace("Original proposal", "Answer")).rows


def test_partial_receipts_then_replay_respects_bytes_and_objects():
    page = SOURCE.rstrip("\n").replace("\n", "\r\n")
    rows = plan(page).pending
    records = receipts(rows)
    partial = plan(page, {rows[0].key: SimpleNamespace(**records[rows[0].key])})
    assert partial.pending == rows[1:]
    assert partial.content.count("| D-") == 1
    full = plan(partial.content, records)
    assert full.content == plan(page, records).content
    assert full.content.count("\r\n") == page.count("\r\n")
    assert full.content.endswith("D-105 |")


def test_stable_keys_bind_project_and_document_but_ignore_proposal_edits_and_spacing():
    first = plan().rows[0]
    revised = SOURCE.replace("Which example", "Which   example").replace("Agent identities", "New plan")
    assert plan(revised).rows[0].key == first.key
    assert plan(project="other").rows[0].key != first.key
    assert plan(document="other").rows[0].key != first.key
    assert plan(SOURCE.replace("Which example", "Which illustration")).rows[0].key != first.key


def test_unverified_existing_alias_or_changed_question_keeps_frozen_ruling_out_of_scope():
    records = receipts(plan().pending)
    linked = plan(SOURCE, records).content
    for text, supplied in (
        (linked, None),
        (linked.replace("D-100", "D-999"), records),
        (linked.replace("Which example", "Which other example"), records),
    ):
        with pytest.raises(ValueError, match="existing reference"):
            plan(text, supplied)


@pytest.mark.parametrize("field", ["id", "ref"])
def test_different_questions_cannot_share_id_or_alias(field):
    rows = plan().pending
    records = receipts(rows)
    records[rows[-1].key][field] = records[rows[0].key][field]
    with pytest.raises(ValueError, match="reused Board"):
        plan(SOURCE, records)


@pytest.mark.parametrize("field, value", [
    ("id", ""), ("project_id", "elsewhere"), ("title", "A different question"),
    ("ref", "D-01"), ("ref", "D-0"), ("ref", "D-2 | injected |"), ("ref", None),
])
def test_invalid_receipts_are_rejected_before_editing(field, value):
    rows = plan().pending
    records = receipts(rows)
    records[rows[-1].key][field] = value
    with pytest.raises(ValueError):
        plan(SOURCE, records)


def test_duplicate_normalized_questions_fail_even_across_tables():
    extra = "\n" + MARKER + "\n" + TABLE.replace("Which example", "Which   example")
    with pytest.raises(ValueError, match="duplicate decision question"):
        plan(SOURCE + extra)


def test_escaped_pipes_keep_the_author_source_unchanged():
    page = SOURCE.replace("Which example", r"Which A \| B example")
    rows = plan(page).pending
    assert rows[0].question == "Which A | B example will we use throughout?"
    assert r"Which A \| B" in plan(page, receipts(rows)).content


@pytest.mark.parametrize("example", [
    "~~~markdown\n" + SOURCE + "~~~\n", "```\n" + REVIEW + TABLE + "```",
    "---\n" + SOURCE + "---\n", "    " + SOURCE.replace("\n", "\n    "), TABLE,
])
def test_examples_and_ordinary_tables_are_inert(example):
    result = plan(example)
    assert result.content == example and not result.rows


@pytest.mark.parametrize("bad", [
    MARKER, MARKER + "\nnot a table", SOURCE.replace("Question", "Answer"),
    SOURCE.replace("|---|---|", "|---|"), SOURCE.split("Which example")[0],
    SOURCE.replace("Which example", "A" * 201), SOURCE.replace("Which example", "A | B"),
])
def test_malformed_marked_tables_are_refused(bad):
    with pytest.raises(ValueError):
        plan(bad)
