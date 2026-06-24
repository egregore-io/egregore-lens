# Lens Product Backlog

User-captured product work that needs triage, design, and implementation
planning before it moves into `features.md` or a phase plan.

## Workspace Surfaces

- [ ] Revamp the Context Explorer page.

## Session Surfaces

- [ ] Add a dedicated Session Info page that shows:
  - created artifacts
  - past files opened
  - current branch
  - current operating folder
  - running tasks and commands
  - model card
  - provider card
  - loaded auxiliaries
  - loaded skills

## Auxiliary Surfaces

- [ ] Add profile pages for auxiliaries.

## Projects

- [ ] Revisit the Projects page.

## Data Identity

- [ ] **Thread the pact component id through to the UI FileBlock.** egregore's
  `FileBlock(ScaffoldComponent → XMLComponent)` IS a pact component and carries a
  provenance-free local `id` minted at construction (see
  `egregore/core/context_scaffolds/base/component.py`). But the projection to the
  Lens `FileManagerState.files` / `FileBlock` (`src/lib/types.ts`) drops it —
  identity survives only as the `files` Record KEY (a path), which
  `AuxiliaryChatBar` discards via `Object.values(...)`. Result: pill keys fall back
  to `path || "untitled"` and collide (React duplicate-key warning, patched with an
  index fallback). Real fix: carry the pact component id onto the UI FileBlock and
  key by it. Applies to all ScaffoldComponents (notes, shell command entries,
  tasks), not just files.
