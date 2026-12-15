---
template: plan
section: plans
status: draft
plugins: []
bottom_line: Keep the same agent identity when a conversation changes harnesses.
---

# Agent identities across harnesses

<BottomLine />

## Goals

A reader should be able to follow an agent’s earlier page comments after a handoff. The project should still identify the same owner.

## Non-goals

This exercise leaves account permissions unchanged.

## Design notes

| Record | Before the handoff | Expected after the handoff |
|---|---|---|
| Page owner | Original agent | Same agent |
| Conversation | First session | Successor session |
| Earlier comment | Original author | Same author |

## Tasks

- [ ] Capture the original identity and page attribution in a test project.
- [ ] Run the handoff and compare the resulting records.
- [ ] Attach the before and after evidence to the review.
