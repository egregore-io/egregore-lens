---
date: 2026-06-05
status: draft
topic: Standalone implementation plan for the Lens surface tiling multiplexer
prototype: prototypes/window-multiplexing-prototype.html
---

# Surface Tiling Multiplexer Plan

## Purpose

This is the standalone implementation plan for replacing Lens pane-list
multiplexing with a real tiled surface multiplexer.

This plan is separate from `docs/migration/workbench-chat-rebuild`. The chat
migration can depend on this plan, but this plan is not a phase inside that
migration. Treat this folder as the source of truth for the tiling multiplexer.

## What We Are Building

Lens should have one permanent main workspace and optional side regions. The
main workspace can contain multiple tiled chat surfaces. The right pane can
contain multiple tiled utility surfaces such as Explorer and Context. The bottom
dock can contain terminal, events, token timeline, or extension consoles.

Closing a tile must collapse the split tree and let the sibling fill the freed
space. This is the defining behavior of the tiling multiplexer.

## Prototype Contract

The visual and behavioral reference is:

```text
prototypes/window-multiplexing-prototype.html
```

The prototype is not production code. It is the interaction contract:

- one `main` region exists forever,
- `main` cannot be closed,
- secondary main tiles can close,
- closing any closable tile collapses its parent split,
- the surviving sibling fills the available space,
- the right pane can tile Explorer and Context,
- Explorer owns file preview, tabs, file status, filter, and file tree,
- the file tree is inside Explorer, not a global pane,
- bottom dock is a drawer-like tileable region,
- floating panes are separate from tiled layout,
- native windows are containers, not the source of layout truth.

## Read Order

1. `01-requirements.md`
2. `02-domain-model.md`
3. `03-layout-port.md`
4. `04-renderer-and-surfaces.md`
5. `05-floating-and-native.md`
6. `06-implementation-phases.md`
7. `07-agent-workstreams.md`
8. `08-validation-matrix.md`
9. `09-removal-ledger.md`

## Non-Negotiable Outcomes

- The multiplexer is generic. It does not know about chat, Explorer, Context,
  or extension internals.
- Features contribute surfaces. They do not own structural layout behavior.
- The main region always exists.
- The main region always has at least one live chat surface.
- The right pane can close, restore, split, and fill correctly.
- The bottom dock can close, restore, split, and fill correctly.
- The file tree stays inside Explorer.
- Floating overlays and native windows do not mutate tile trees unless the user
  explicitly docks or moves a surface.
- Existing chat streaming must not become slower because of layout state.

## Final Acceptance

The plan is complete only when all of these are true:

- browser smoke tests prove split, close, fill, restore, resize, and maximize,
- unit tests prove reducer invariants,
- build passes,
- architecture checks pass,
- the prototype behaviors have app equivalents,
- old slot-array layout ownership is deleted or explicitly isolated as
  compatibility,
- no feature-specific behavior exists in the generic tiling renderer.
