"""Legacy plan selections keep their original text and review round."""
from __future__ import annotations

from lens.domains.projects import plan_comments as plans
from lens.schemas import ProjectPlanComment, ProjectPlanCommentsResult


def test_quote_offset_counts_reflowed_and_overlapping_copies():
    assert plans._find_quote_offset("target phrase\n\nTarget\nphrase", "target phrase") == 0
    assert plans._find_quote_offset("target phrase\n\ntarget\nphrase", "target phrase") is None
    assert plans._find_quote_offset("ababa", "aba") is None
    assert plans._find_quote_offset("target\n\nphrase", "target phrase") is None
    assert plans._find_quote_offset("📚 target\nphrase", "target phrase") == 3
    assert plans._find_quote_offset("x", " ") is None


def test_reanchor_keeps_legacy_notes_and_flags_ambiguous_or_missing_passages(tmp_path, monkeypatch):
    path = tmp_path / "pilot.json"
    monkeypatch.setattr(plans, "_project_plan_comments_path", lambda *_args: path)
    note = ProjectPlanComment(
        id="original", quote="ship today", quote_offset=0, anchor="selection:0", body="Confirm?",
        created_at=1, updated_at=1,
    )
    result = ProjectPlanCommentsResult(
        project_id="pilot", kind="plans", slug="launch", path=str(path), round=4,
        comments=[note, note.model_copy(update={"id": "closed", "resolved": True}),
                  note.model_copy(update={"id": "whole-page", "quote": ""})],
    )
    plans._write_project_plan_comments_payload(result)

    def reanchor(text: str):
        return plans._reanchor_project_plan_comments("pilot", "plans", "launch", text)

    moved = reanchor("x" * 2000 + "\nship today")
    assert moved.comments[0].quote_offset == 2001
    ambiguous = reanchor("ship  today\n" + "x" * 2000 + "\nship today")
    current, closed, page = ambiguous.comments
    assert (current.drifted, current.drifted_on_round, current.quote_offset) == (True, 4, 2001)
    assert current.body == note.body and current.anchor == note.anchor and current.quote == note.quote
    assert closed.resolved and not closed.drifted and closed.updated_at == 1
    assert not page.drifted and page.updated_at == 1
    assert reanchor("removed").comments == ambiguous.comments
    restored = reanchor("ship today").comments[0]
    assert (restored.drifted, restored.drifted_on_round, restored.quote_offset) == (False, None, 0)
    assert reanchor("gone").comments[0].drifted
