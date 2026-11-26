"""Relocating a file comment by its anchor text (crit's model) and the short
change diff recorded when a commented file changes."""
from __future__ import annotations

from lens.domains.comments.file_anchors import Placement, relocate, short_diff, split_lines

DOC = """# Plan

Intro paragraph that explains the plan.

| Step | Owner |
| ---- | ----- |
| One  | Ada   |

```py
print("hi")
```
"""


def lines(text: str) -> list[str]:
    return split_lines(text)


def test_unchanged_file_keeps_the_placement():
    old = lines(DOC)
    anchor = "| Step | Owner |\n| ---- | ----- |\n| One  | Ada   |"
    assert relocate(anchor, 5, 7, old, old) == Placement(5, 7, "placed")


def test_lines_shift_and_the_anchor_text_finds_the_block():
    old = lines(DOC)
    new = lines("Preface line.\n\nAnother line.\n" + DOC)
    anchor = "| Step | Owner |\n| ---- | ----- |\n| One  | Ada   |"
    assert relocate(anchor, 5, 7, old, new) == Placement(8, 10, "placed")


def test_nearest_copy_wins_when_the_anchor_text_repeats():
    new = ["same", "x", "same", "y", "same"]
    assert relocate("same", 3, 3, None, new) == Placement(3, 3, "placed")
    assert relocate("same", 5, 5, None, new) == Placement(5, 5, "placed")
    # With the previous text the old line is mapped through the change first:
    # line 4 became line 5, so the copy at 5 wins over the equally near 3.
    old = ["intro", "same", "mid", "same"]
    assert relocate("same", 4, 4, old, ["new", *old]) == Placement(5, 5, "placed")


def test_whitespace_only_edits_still_count_as_placed():
    new = lines(DOC.replace("Intro paragraph that explains the plan.", "Intro  paragraph that explains   the plan. "))
    assert relocate("Intro paragraph that explains the plan.", 3, 3, lines(DOC), new) == Placement(3, 3, "placed")


def test_lightly_rewritten_anchor_is_located_and_marked_edited():
    new = lines(DOC.replace("Intro paragraph that explains the plan.", "Intro paragraph that explains the new plan."))
    assert relocate("Intro paragraph that explains the plan.", 3, 3, lines(DOC), new) == Placement(3, 3, "edited")


def test_removed_or_heavily_rewritten_anchor_drifts_near_its_old_place():
    old = lines(DOC)
    new = lines(DOC.replace("Intro paragraph that explains the plan.", "Totally different words now."))
    placement = relocate("Intro paragraph that explains the plan.", 3, 3, old, new)
    assert placement == Placement(3, 3, "drifted")
    gone = lines("# Plan\n")
    drifted = relocate("```py\nprint(\"hi\")\n```", 9, 11, old, gone)
    assert drifted.state == "drifted"
    assert 1 <= drifted.start_line <= drifted.end_line <= len(gone)


def test_truncated_anchor_keeps_the_original_extent():
    old = [f"row {n}" for n in range(1, 21)]
    new = ["new top", *old]
    assert relocate("row 4\nrow 5", 4, 9, old, new) == Placement(5, 10, "placed")


def test_short_diff_is_bounded_and_counts_lines():
    old = lines(DOC)
    new = lines(DOC.replace("| One  | Ada   |", "| One  | Bea   |\n| Two  | Cy    |"))
    diff = short_diff(old, new)
    assert (diff.added, diff.removed) == (2, 1)
    assert "-| One  | Ada   |" in diff.text.splitlines()
    assert "+| Two  | Cy    |" in diff.text.splitlines()
    assert not diff.text.startswith("---")
    big = short_diff([], [f"line {n}" for n in range(1000)], max_lines=20)
    assert big.added == 1000 and big.truncated
    assert len(big.text.splitlines()) <= 21


# Highlights: a comment on selected words stores them as its quote. When its
# lines no longer read as they did, the words themselves are looked for (as
# the reader shows them: Markdown marks and whitespace set aside), so a later
# edit around them never reports a comment drifted while its words are there.

SECTION = [
    "**Q1. After-receipt notes (read receipts, emoji reactions and the like).**",
    "Today a hook can add a note to a message after it arrives.",
    "Question: keep saving it in both, or only in the Gateway?",
    "- a. Only the Gateway (recommended).",
    "- b. Keep both.",
]


def test_highlighted_words_are_found_after_their_section_is_rewritten_around_them():
    old = ["## 10. Questions", "", *SECTION, "", "**Q2. Next.**"]
    new = ["## 10. Questions", "", "Rewritten opening.", "Another new line.", SECTION[2],
           "", "> **Earl (answer: a).** Only the Gateway, and keep reactions.", "", "**Q2. Next.**"]
    anchor = "\n".join(SECTION)
    assert relocate(anchor, 3, 7, old, new) == Placement(3, 7, "drifted")
    assert relocate(anchor, 3, 7, old, new, quote="keep saving it in both") == Placement(5, 5, "placed")


def test_highlighted_words_are_found_through_markup_and_across_lines():
    new = ["- Hook scripts are not safe to repeat. `after_receipt` is already",
           "  documented as **at-least-once**; the custom script is not."]
    assert relocate("gone", 1, 1, None, new, quote="after_receipt is already") == Placement(1, 1, "placed")
    assert relocate("gone", 1, 1, None, new, quote="is already\ndocumented as at-least-once") == Placement(1, 2, "placed")
    # Quoted from the source view, marks and list marker included.
    assert relocate("gone", 1, 1, None, new, quote="- Hook scripts are") == Placement(1, 1, "placed")


def test_repeated_highlighted_words_go_to_the_copy_nearest_their_old_place():
    new = ["We ship it.", "x", "y", "Then we ship it again.", "z"]
    assert relocate("gone", 4, 4, None, new, quote="ship it") == Placement(4, 4, "placed")
    assert relocate("gone", 1, 1, None, new, quote="ship it") == Placement(1, 1, "placed")


def test_highlighted_words_that_are_gone_still_drift_and_an_intact_anchor_still_wins():
    old = ["Intro.", "", *SECTION]
    new = ["Intro.", "", "Nothing left of it."]
    assert relocate("\n".join(SECTION), 3, 7, old, new, quote="keep saving it in both").state == "drifted"
    moved = ["New top.", *old]
    assert relocate(SECTION[1], 4, 4, old, moved, quote="Gateway") == Placement(5, 5, "placed")


LIST = """## Decisions

1. **Ratify the editor door?**
   Plugins must declare it.
   **Recommendation: Yes.**

2. **Open mixed line endings read-only?**
   Pure files stay editable.
   **Recommendation: Yes.**

3. **Keep Vim behind the switch?**
   Menu stays on.
   **Recommendation: Yes.**
"""

ITEM_TWO = "2. **Open mixed line endings read-only?**\n   Pure files stay editable.\n   **Recommendation: Yes.**"


def test_a_list_item_is_found_after_an_item_is_inserted_above_it():
    old = lines(LIST)
    new = lines(LIST.replace("1. **Ratify", "1. **A new first item?**\n   New.\n\n1. **Ratify"))
    assert relocate(ITEM_TWO, 7, 9, old, new, block="list_item") == Placement(10, 12, "placed")


def test_a_renumbered_list_item_is_still_the_same_item():
    old = lines(LIST)
    renumbered = LIST.replace("3. **Keep", "4. **Keep").replace("2. **Open", "3. **Open").replace(
        "1. **Ratify", "1. **A new first item?**\n   New.\n\n2. **Ratify")
    assert relocate(ITEM_TWO, 7, 9, old, lines(renumbered), block="list_item") == Placement(10, 12, "placed")


def test_bullets_are_not_numbers_and_a_changed_number_inside_the_text_still_counts_as_edited():
    old = ["- Ship in 2 weeks", "- Then review"]
    new = ["- Ship in 3 weeks", "- Then review"]
    assert relocate("- Ship in 2 weeks", 1, 1, old, new).state == "edited"

def test_item_renumbering_cannot_move_a_list_comment_into_a_code_sample():
    old = ["2. Invoice check"]
    for example in ("2. Invoice check", "3. Invoice check"):
        new = ["~~~", example, "~~~", "", "4. Invoice check"]
        assert relocate(old[0], 1, 1, old, new, block="list_item") == Placement(5, 5, "placed")
