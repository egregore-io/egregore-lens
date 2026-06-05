---
date: 2026-06-05
status: draft
topic: Requirements for the Lens surface tiling multiplexer
---

# 01 - Requirements

## User Intent

The current Lens workbench has too much behavior scattered across pane chrome,
feature components, window state, and one-off UI experiments. We want a cleaner
architecture like Parallax: one shell, explicit regions, generic layout
behavior, and feature surfaces mounted by contribution.

The multiplexer is primarily for chat. It must also support utility surfaces in
the right pane and dock surfaces in the bottom region.

## Regions

| Region | Required | Tileable | Closeable | First-pass role |
| --- | --- | --- | --- | --- |
| `left` | no | no | yes | navigation, sessions, app actions |
| `main` | yes | yes | no | chat and workspace surfaces |
| `right` | no | yes | yes | Explorer, Context, notes, extension panels |
| `bottom` | no | yes | yes | shell, events, token timeline, logs |

## Main Region Rules

- `main` is the only permanent region.
- `main` cannot be closed by UI, reducer, port, extension, or persisted state.
- `main` always contains at least one chat surface.
- The root main chat cannot be closed directly.
- Secondary chat tiles can close.
- Closing the final closable main tile leaves or creates an empty chat surface.
- Main tiling is chat-first. Other surface types may be allowed later, but the
  first implementation should not depend on that.

## Right Region Rules

- `right` is optional.
- `right` can contain a tile tree.
- Default right surfaces are Explorer and Context.
- Explorer is one surface. Preview, tabs, status, filter, and file tree are all
  inside Explorer.
- Closing Context makes Explorer fill the right pane.
- Closing Explorer makes Context fill the right pane.
- Closing the last right tile closes the right region.
- Closing the right region preserves the previous right tile tree for restore.

## Bottom Region Rules

- `bottom` is optional.
- `bottom` can contain a tile tree.
- First-pass bottom surfaces are shell, events, token timeline, and extension
  console.
- Closing a bottom tile collapses the split tree.
- Closing the final bottom tile closes the bottom region.
- Closing the bottom region preserves the previous bottom tree for restore.

## Left Region Rules

- `left` remains a rail/navigation region in the first pass.
- It participates in the same region capability model.
- It can close, collapse, restore, and resize.
- It does not need a tile tree in the first pass.

## Split And Close Rules

- Tile trees are binary in the first pass.
- Split sizes are ratios, not pixels.
- Closing a leaf replaces the parent split with the surviving sibling.
- Closing a region hides the region without mutating `main`.
- Restoring a region restores its last tile tree when possible.
- Resize must update only the active split or region, not recalculate the whole
  workbench.

## Maximize Rules

- Maximize is a layout mode, not a browser fullscreen command.
- Maximizing a right-pane surface should occupy the workbench area to the right
  of the left rail when the left rail is open.
- If the left rail is closed, maximized content can use the full app width.
- Maximized right-pane mode may replace the normal right header with the
  surface tab strip, but it must not show stale duplicate chrome.
- Restore returns to the exact previous tile tree, active surface, and split
  sizes.

## Extension Rules

- Extensions contribute surfaces through a registry.
- Extensions can request open, split, dock, float, or native window commands.
- Extensions cannot directly mutate region DOM.
- Extensions cannot expose `closeRegion("main")`.
- Extension surfaces are resolved the same way native Lens surfaces are
  resolved.

## Performance Rules

- Dragging split handles must not recompute unrelated regions.
- The file tree must be virtualized.
- Chat transcript virtualization remains owned by the chat surface.
- Streaming text must not be persisted into layout state.
- Layout state must remain small: ids, tree shape, sizes, active surface ids,
  and region modes only.
