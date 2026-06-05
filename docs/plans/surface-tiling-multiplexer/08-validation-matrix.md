---
date: 2026-06-05
status: draft
topic: Validation matrix for the tiling multiplexer
---

# 08 - Validation Matrix

## Static Checks

- [ ] No generic layout renderer imports feature components.
- [ ] No feature component owns workbench split handles.
- [ ] No public API exposes `closeRegion("main")`.
- [ ] No new hardcoded layout colors outside foundation tokens.
- [ ] No layout state persists stream text, tool output, or file contents.

## Reducer Tests

- [ ] `main` always exists.
- [ ] `main.tree` is never `null`.
- [ ] root main chat cannot close.
- [ ] secondary main tile closes and sibling fills.
- [ ] final closable main tile creates or leaves empty chat.
- [ ] right final tile closes right region.
- [ ] bottom final tile closes bottom region.
- [ ] restore right returns previous tree.
- [ ] restore bottom returns previous tree.
- [ ] split ratios normalize.

## Browser Smoke

Run at 1440, 1280, 1024, and 768 widths.

Main:

- [ ] default layout has one main chat,
- [ ] split main right,
- [ ] split secondary down,
- [ ] close secondary,
- [ ] sibling fills,
- [ ] close remaining secondary,
- [ ] root chat fills main,
- [ ] no horizontal overflow.

Right:

- [ ] Explorer and Context render,
- [ ] Explorer owns file tree,
- [ ] close Context,
- [ ] Explorer fills right,
- [ ] restore Context,
- [ ] close Explorer,
- [ ] Context fills right,
- [ ] close final right tile,
- [ ] main fills width,
- [ ] restore right.

Bottom:

- [ ] open bottom,
- [ ] split bottom,
- [ ] close one bottom tile,
- [ ] sibling fills,
- [ ] close final bottom tile,
- [ ] main/right fill height,
- [ ] restore bottom.

Floating and native:

- [ ] open floating surface,
- [ ] close floating surface,
- [ ] tiled layout unchanged,
- [ ] dock floating surface,
- [ ] tile tree updates through `LayoutPort`,
- [ ] open native surface window.

Maximize:

- [ ] maximize right surface while left is open,
- [ ] maximized surface stops at left border,
- [ ] maximize right surface while left is closed,
- [ ] maximized surface uses full width,
- [ ] restore returns previous tree and active surface.

## Performance

- [ ] split dragging stays responsive,
- [ ] dragging one split does not rerender unrelated chat transcript,
- [ ] file tree scroll remains usable,
- [ ] file tree is virtualized,
- [ ] chat transcript virtualization remains intact.

## Build Gates

- [ ] `npm run build`.
- [ ] `npm run check:ui-architecture`.
- [ ] relevant unit tests.
- [ ] browser smoke script.
