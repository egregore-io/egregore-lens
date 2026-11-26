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


def test_shared_start_nested_item_and_parent_keep_their_distinct_extents():
    old = ["- - Delta", "  - Echo", "- Ship"]
    new = ["- - Delta", "    Finish the draft.", "  - Echo", "- Ship"]
    child = relocate(old[0], 1, 1, old, new, block="list_item")
    parent = relocate("\n".join(old[:2]), 1, 2, old, new, block="list_item")
    assert child == Placement(1, 2, "edited")
    assert parent == Placement(1, 3, "edited")


def test_removing_one_same_list_duplicate_does_not_take_the_survivors_thread():
    old = ["- Alpha", "- Same", "- Bridge", "- Same", "- Omega"]
    new = ["- Alpha", "- Bridge", "- Same", "- Omega"]
    removed = relocate("- Same", 2, 2, old, new, block="list_item")
    survivor = relocate("- Same", 4, 4, old, new, block="list_item")
    assert removed.state == "drifted"
    assert survivor == Placement(3, 3, "placed")


def test_cropped_item_anchor_never_retains_sibling_lines_after_the_item_shrinks():
    # The reader keeps complete anchor lines up to 5000 characters. The
    # first line is all it can store, even though this item's range is 1–4.
    long_line = "  " + "x" * 5000
    old = ["- Build", long_line, "  Package.", "  Verify.", "- Ship"]
    new = ["- Build", long_line, "- Ship", "- Announce", "- Archive"]
    assert relocate("- Build", 1, 4, old, new, block="list_item") == Placement(1, 2, "edited")


def test_item_ranges_exclude_outer_quote_separators_and_include_inner_quote_lines():
    outer_quote = ["> - A", ">", "> - B"]
    assert relocate(outer_quote[0], 1, 1, None, outer_quote, block="list_item") == Placement(1, 1, "placed")
    inner_quote = ["- > A", "  >", "  >"]
    assert relocate("\n".join(inner_quote), 1, 3, None, inner_quote, block="list_item") == Placement(1, 3, "placed")


def test_changing_nested_item_structure_edits_the_parent_even_when_its_extent_matches():
    old = ["- Parent", "  - Alpha", "    - Delta", "  - Echo"]
    new = ["- Parent", "  - Alpha", "  - Delta", "  - Echo"]
    assert relocate("\n".join(old), 1, 4, old, new, block="list_item") == Placement(1, 4, "edited")


def test_a_long_single_line_item_can_be_located_from_its_captured_prefix():
    line = "- " + "x" * 6000
    assert relocate(line[:5000], 1, 1, None, [line], block="list_item") == Placement(1, 1, "placed")


def test_reusing_an_item_title_in_a_different_existing_section_does_not_transfer_a_thread():
    old = ["# Alpha", "1. Same", "2. Other", "", "# Beta", "- Beta task"]
    new = ["# Alpha", "1. Different", "2. Other", "", "# Beta", "- Beta task", "", "1. Same"]
    assert relocate("1. Same", 2, 2, old, new, block="list_item").state != "placed"


def test_first_observation_without_the_original_item_does_not_adopt_a_remote_copy():
    current = ["# Alpha", "- New", "", "# Beta", "- Same"]
    assert relocate("- Same", 2, 2, None, current, block="list_item").state == "drifted"


def test_cropped_item_prefix_survives_renumbering_and_the_following_observation():
    item = "1. " + "x" * 6000
    new = ["1. First", "2." + item[2:]]
    anchor = item[:5000]
    assert relocate(anchor, 1, 1, [item], new, block="list_item") == Placement(2, 2, "placed")
    assert relocate(anchor, 2, 2, new, ["# Plan", "", *new], block="list_item") == Placement(4, 4, "placed")


def test_prefix_cropped_between_unicode_surrogates_keeps_the_item_placement():
    line = "- " + "a" * 4997 + "😀"
    captured = line.encode("utf-16-le")[:10000].decode("utf-16-le", errors="surrogatepass")
    assert relocate(captured, 1, 1, None, [line], block="list_item") == Placement(1, 1, "placed")


def test_an_item_tracks_its_list_intro_when_lists_are_reordered_and_inserted():
    north = "North rollout:\n\n- Verify"
    south = "South rollout:\n\n- Verify"
    west = "West rollout:\n\n- Verify"
    old = lines("\n\n".join(["# Rollout", north, south]))
    new = lines("\n\n".join(["# Rollout", west, south, north]))
    assert relocate("- Verify", 5, 5, old, new, block="list_item") == Placement(13, 13, "placed")
    assert relocate("- Verify", 9, 9, old, new, block="list_item") == Placement(9, 9, "placed")


def test_deleted_validate_item_cannot_adopt_a_survivor_with_a_different_body():
    north = ["- Validate", "  north deployment"]
    south = ["- Validate", "  south deployment"]
    old = north + south
    removed = relocate("\n".join(north), 1, 2, old, south, block="list_item")
    survivor = relocate("\n".join(south), 3, 4, old, south, block="list_item")
    assert removed.state == "drifted"
    assert survivor == Placement(1, 2, "placed")


def test_indistinguishable_twin_lists_drift_when_the_number_of_copies_changes():
    twin = "Rollout:\n\n- Verify"
    old = lines("\n\n".join([twin, twin]))
    for new in (lines(twin), lines("\n\n".join([twin] * 3))):
        for start in (3, 7):
            assert relocate("- Verify", start, start, old, new, block="list_item").state == "drifted"


def test_an_unchanged_list_keeps_its_items_when_only_its_preamble_changes():
    old = ["- Verify", "- Verify"]
    new = ["Release checklist:", "", *old]
    for old_start in (1, 2):
        assert relocate("- Verify", old_start, old_start, old, new, block="list_item") == Placement(
            old_start + 2, old_start + 2, "placed")


def test_identical_introductory_paragraphs_can_still_have_distinct_complete_lists():
    old = ["Deploy:", "", "- Validate", "  North.", "", "Deploy:", "", "- Validate", "  South."]
    new = [*old, "", "Footer."]
    for start in (3, 8):
        anchor = "\n".join(old[start - 1:start + 1])
        assert relocate(anchor, start, start + 1, old, new, block="list_item") == Placement(start, start + 1, "placed")


def test_inserting_a_transferred_sibling_preserves_only_the_receiving_lists_confirm():
    def document(upper, lower):
        return ["# Plan", "", *upper, "", "---", "", *lower]

    receiving = ["- Confirm", "- Stay"]
    donating = ["- Confirm", "- Move"]
    for upwards in (False, True):
        old = document(receiving, donating) if upwards else document(donating, receiving)
        for position in range(3):
            extended = [*receiving[:position], "- Move", *receiving[position:]]
            new = document(extended, ["- Replacement"]) if upwards else document(["- Replacement"], extended)
            line = new.index("- Confirm") + 1
            survivor, removed = (3, 8) if upwards else (8, 3)
            assert relocate("- Confirm", survivor, survivor, old, new, block="list_item") == Placement(line, line, "placed")
            assert relocate("- Confirm", removed, removed, old, new, block="list_item").state == "drifted"


def test_a_new_unrelated_section_cannot_claim_the_last_list_of_a_surviving_section():
    old = ["# North", "- Confirm", "", "# South", "- Ship"]
    new = ["# North", "Cancelled.", "", "# South", "- Ship", "", "# West", "- Confirm"]
    assert relocate("- Confirm", 2, 2, old, new, block="list_item").state == "drifted"


def test_stable_dividers_keep_items_in_their_lists_when_both_lists_are_edited():
    old = ["# Plan", "- Verify", "- Ship", "", "---", "", "- Verify", "- Proof"]
    new = ["# Plan", "- Verify", "  First.", "- Ship", "", "---", "", "- Verify", "- Proof later"]
    assert relocate("- Ship", 3, 3, old, new, block="list_item") == Placement(4, 4, "placed")
    assert relocate("- Verify", 7, 7, old, new, block="list_item") == Placement(8, 8, "placed")


def test_removing_the_other_list_preserves_a_twin_between_unchanged_boundaries():
    old = ["# Plan", "- Verify", "", "---", "", "- Verify", "", "Footer."]
    for erased, survivor in ((1, 6), (5, 2)):
        new = old.copy()
        new[erased] = "Cancelled."
        assert relocate("- Verify", survivor, survivor, old, new, block="list_item") == Placement(
            survivor, survivor, "placed")


def test_swapped_then_extended_lists_keep_the_discussion_with_its_distinct_siblings():
    north = ["- Confirm", "- Alpha", "- North"]
    south = ["- Confirm", "- Beta", "- South"]
    old = ["# Plan", "", *north, "", "---", "", *south]
    new = ["# Plan", "", *south, "- Export", "", "---", "", *north, "- Archive"]
    for before, after in ((3, 10), (9, 3)):
        assert relocate("- Confirm", before, before, old, new, block="list_item") == Placement(after, after, "placed")


def test_intact_move_with_two_distinctive_members_survives_one_incoming_sibling():
    north = ["- Confirm", "- Alpha", "- North"]
    south = ["- Confirm", "- Beta", "- South"]
    third = ["- Log", "- Move"]

    def document(first, second, last):
        return ["# Plan", "", *first, "", "---", "", *second, "", "---", "", *last]

    old = document(north, south, third)
    new = document([*south, "- Move"], [*north, "- Export"], ["- Log"])
    for before, after in ((3, 10), (9, 3)):
        assert relocate("- Confirm", before, before, old, new, block="list_item") == Placement(after, after, "placed")


def test_transferred_sibling_can_make_the_receiver_look_exactly_like_the_old_donor():
    old = ["# Plan", "", "- Confirm", "- Move", "", "---", "", "- Confirm"]
    for rule in ("---", "***"):
        new = ["# Plan", "", "- Replacement", "", rule, "", "- Confirm", "- Move"]
        assert relocate("- Confirm", 3, 3, old, new, block="list_item").state == "drifted"
        if rule == "---":
            assert relocate("- Confirm", 8, 8, old, new, block="list_item") == Placement(7, 7, "placed")


def test_two_transferred_siblings_cannot_displace_the_intact_list_in_its_slot():
    old = ["# Plan", "", "- Confirm", "- Move A", "- Move B", "", "---", "", "- Confirm", "- Stay",
           "", "---", "", "- Stay", "- Archive"]
    new = ["# Plan", "", "- Replacement", "", "---", "", "- Confirm", "- Stay", "- Move A", "- Move B",
           "", "---", "", "- Stay", "- Archive"]
    assert relocate("- Confirm", 3, 3, old, new, block="list_item").state == "drifted"
    assert relocate("- Confirm", 9, 9, old, new, block="list_item") == Placement(7, 7, "placed")


def test_new_heading_does_not_let_a_shared_donor_claim_an_extended_list():
    old = ["- Confirm", "- Move", "", "---", "", "- Confirm"]
    new = ["# Plan", "", "- Replacement", "", "---", "", "- Confirm", "- Move"]
    assert relocate("- Confirm", 1, 1, old, new, block="list_item").state == "drifted"


def test_wrapping_unchanged_lists_in_a_heading_preserves_their_shared_items():
    old = ["- Confirm", "- Move", "", "---", "", "- Confirm"]
    new = ["# Plan", "", *old]
    for line in (1, 6):
        assert relocate("- Confirm", line, line, old, new, block="list_item") == Placement(
            line + 2, line + 2, "placed")
