---
date: 2026-05-31
status: active
topic: Monitorable task board for the workbench and chat migration
---

# 09 - Phase Task Board

This board is the live checklist for the migration. Target architecture wins
over legacy behavior. If the target path is cleaner and has a validation gate,
the old path gets removed instead of preserved as another mode.
The Lens design primitives are the UI authority now; do not reintroduce
shadcn compatibility wrappers while migrating.

## Phase 0 - Audit And Quarantine

- [x] Map chat token, reasoning, tool-call, and hydration paths.
- [x] Create removal ledger with replacement owners.
- [x] Identify duplicate/experimental stream reconciliation paths.
- [ ] Mark every remaining compatibility adapter with a removal phase.
- [x] Add a single owner index for large pre-migration UI islands.

Validation:

- [x] Build passes with no intentional behavior change.
- [x] Tool row and token row paths are documented.
- [ ] Compatibility adapters have explicit owners and delete gates.

## Phase 1 - Design Foundations

- [x] Add centralized Lens foundation tokens.
- [x] Split foundation CSS by responsibility.
- [x] Preserve temporary compatibility aliases while old UI is still mounted.
- [ ] Remove duplicated or hardcoded color/spacing/radius values from large UI
  surfaces.
- [ ] Add a recurring hardcoded-style audit gate.

Validation:

- [x] App renders through Lens foundation CSS.
- [ ] No new hardcoded visual values outside foundation files unless documented
  as a localized override.
- [ ] Theme/appearance controls round-trip through foundation variables.

## Phase 2 - Primitives And Patterns

- [x] Add reusable controls, overlays, layout primitives, and composed patterns.
- [x] Add reusable chips, pills, frames, toasts, rows, and tab strips.
- [x] Start replacing raw explorer controls with design primitives.
- [x] Remove unused shadcn button/input/tabs/resizable wrappers.
- [x] Remove the remaining `src/ui/components/ui/*` compatibility wrappers.
- [x] Move overlay, scroll, and separator behavior directly into
  `src/ui/design/primitives`.
- [ ] Replace feature-local buttons, pill groups, popovers, and toolbar shells
  with design primitives or patterns.
- [ ] Split any primitive or pattern file before it exceeds reviewable size.

Validation:

- [x] Design controls do not import feature/store/runtime code.
- [x] `src/ui/components/ui` is empty or deleted.
- [x] No shadcn compatibility wrapper tree remains.
- [ ] Raw interactive HTML appears only inside design primitives or documented
  unavoidable host elements.
- [x] Typecheck and build pass.

## Phase 3 - ChatPort Adapter

- [x] Route chat, provider, profile, scaffold, session chrome, and layout reads
  through ports.
- [x] Remove raw bridge imports from chat feature code.
- [x] Delete the old workspace provider compatibility layer.
- [ ] Tighten the public `ChatPort` contract so feature components cannot reach
  session-runtime internals.
- [ ] Add a small mocked `ChatPort` fixture for UI-only verification.

Validation:

- [x] Real chat renders through `ChatPort`.
- [x] Model selection and cancellation are still wired.
- [ ] Mocked chat can render without starting the runtime.
- [ ] No feature component imports `src/lib/ipc.ts`.

## Phase 4 - Session Store

- [x] Move stream buffers, live response segment logic, tool hydration,
  PACT stream rows, scaffold queues, and reset logic out of the provider file.
- [x] Remove old `workspace/*` source layer.
- [ ] Keep visible live rows as UI truth until historical validation is needed.
- [ ] Attach committed PACT ids to completed rows without using PACT head as
  live display truth.
- [ ] Stop transient stream content from being written into sqlite display
  cache.
- [ ] Add background-session stream verification.

Validation:

- [ ] Two sessions stream independently.
- [ ] Switching sessions preserves row order.
- [ ] Tool rows do not disappear during or after hydration.
- [ ] Hard cancel clears only uncommitted live rows.

## Phase 5 - Chat Feature

- [x] Keep `CodexChatHistory` as the single retained chat surface.
- [x] Remove duplicate chat render modes and simulator UI.
- [x] Split `CodexChatHistory` into row virtualization, row components,
  transcript chrome, and scroll management modules.
- [ ] Keep tool groups virtualized and collapsed by default until complete.
- [ ] Render streaming rows by stable chunk/node ids instead of text matching.
- [ ] Remove pre-architecture UI hacks for hidden/disappearing tool/thought
  rows.

Validation:

- [ ] No duplicate user rows.
- [ ] No duplicate assistant text.
- [ ] Tool chips remain stable across streaming, reload, and hydration.
- [ ] Reasoning rows stream and hydrate as separate rows.

## Phase 6 - Docked Workbench

- [x] Add generic left/main/right/bottom workbench slots.
- [x] Route native and extension panes through pane contributions.
- [x] Move app pages/settings into main-slot panes.
- [ ] Make left rail, right inspector, bottom dock, and main window fully
  contribution-driven.
- [ ] Remove hardcoded extension/header/sidebar assumptions.
- [ ] Split giant chrome files into rail, header controls, profile controls,
  layout controls, and pane controls.

Validation:

- [x] Workbench root is the active shell renderer.
- [ ] Any extension can contribute to left, main, right, bottom, or floating
  targets through one protocol.
- [ ] Pane activation, close, float, and restore all route through `WindowPort`.

## Phase 7 - Floating Window Protocol

- [x] Add floating window layer and frame primitives.
- [ ] Define stable floating-window contribution protocol.
- [ ] Add persistence for floating layout state.
- [ ] Remove feature-owned floating window behavior.

Validation:

- [ ] Floating panes can open, focus, close, dock, and restore.
- [ ] Floating windows survive session switch when configured to persist.
- [ ] Extension floating panes use the same protocol as native panes.

## Phase 8 - Extension Host Migration

- [x] Register bundled Action Board rail/detail panes through extension
  contribution paths.
- [ ] Make all extension surfaces use the same contribution registry.
- [ ] Remove extension-specific branching from workbench chrome.
- [ ] Add typed extension UI capabilities for panes, commands, modals, toasts,
  chips, and dock items.

Validation:

- [ ] Native and extension panes resolve through the same registry.
- [ ] Extension code cannot import private feature/store/runtime internals.
- [ ] Extension unload removes its panes and commands cleanly.

## Phase 9 - Delete Legacy Paths

- [x] Delete `src/ui/components/ui`.
- [ ] Delete compatibility exports that only exist for old imports.
- [ ] Delete stale docs that describe removed UI paths.
- [ ] Split or delete giant UI islands:
  - [ ] `MarketplacePage.tsx`
    - [x] Extract marketplace constants, navigation state, profile helpers,
      shared catalog widgets, overseer template helpers, and auxiliary form
      rows into `features/app-pages/marketplace/*`.
    - [x] Split agent/profile catalog and scaffolds marketplace list into
      focused modules.
    - [x] Split overseer runtime/profile editor and scaffold profile editor
      into focused modules.
    - [ ] Replace remaining feature-local interactive controls with design
      primitives or documented host elements.
    - [x] Extract marketplace navigation/history dispatch into
      `marketplace/navigation.ts`.
    - [x] Extract scaffold/profile filter selectors into
      `marketplace/selectors.ts`.
    - [ ] Extract remaining page-shell state/actions into
      focused marketplace owner modules before marking the island complete.
  - [ ] `SettingsPage.tsx`
  - [ ] `ContextExplorerSurface.tsx`
  - [ ] `ContextExplorerSurface.helpers.tsx`
  - [ ] `ProjectsRail.tsx`
  - [x] `AppHeader.tsx`
  - [x] `CodexChatHistory.tsx`
  - [x] `ToolCallRow.tsx`
  - [ ] `ActionBoardSurface.tsx`
- [ ] Add a final `rg` gate for obsolete imports and raw bridge leakage.

Validation:

- [x] `src/ui/components/ui` does not exist.
- [x] Directory direct-child gate passes.
- [x] Typecheck passes.
- [x] Production build passes.
- [ ] Validation prompt streams with stable chat/tool/reasoning rows.
