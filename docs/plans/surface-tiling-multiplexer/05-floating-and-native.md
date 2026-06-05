---
date: 2026-06-05
status: draft
topic: Floating overlays and native windows for tiled surfaces
---

# 05 - Floating And Native

## Rule

Floating overlays and native windows are not tile trees. They are containers
that reference surfaces or panes.

## Floating Overlay

```ts
export type FloatingOverlay = {
  id: string;
  ref:
    | { type: "surface"; surfaceId: string }
    | { type: "pane"; paneId: string };
  bounds: WindowBounds;
  state: "normal" | "minimized" | "maximized" | "snapped";
  zIndex: number;
};
```

Floating rules:

- floating overlays are rendered by `FloatingWindowLayer`,
- floating overlays do not live in `RegionLayout.tree`,
- closing a floating overlay closes only the overlay,
- closing a floating overlay does not delete the tiled surface unless the user
  explicitly asks to detach and close,
- docking a floating overlay inserts or moves a surface through `LayoutPort`,
- focus and z-index are overlay concerns, not tile-tree concerns.

## Native Surface Windows

Native windows are OS containers. They can host a surface resolver or a future
layout subtree.

First-pass API:

```ts
openNativeSurfaceWindow({
  surfaceId,
  title,
  bounds,
}): Promise<NativeWindowId>
```

First-pass rules:

- native window opens a surface through the same resolver,
- native window does not become layout truth,
- native window close does not mutate tiled layout unless explicitly configured,
- existing native pane windows remain during migration.

Future rules:

- native windows may host their own `WorkbenchLayoutState`,
- native windows may host a subtree,
- docking from native window back to the main workbench must go through
  `LayoutPort`.

## Compatibility Boundary

Existing `WindowPort` APIs can remain temporarily:

- `floatPane`,
- native pane popout,
- overlay bounds persistence.

They must be marked compatibility and removed after:

- floating overlay API exists,
- native surface window API exists,
- all old callers migrate,
- browser and Electron/Tauri smoke tests pass.
