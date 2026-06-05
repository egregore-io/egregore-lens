---
date: 2026-06-05
status: draft
topic: Generic renderer, surface registry, and feature integration
---

# 04 - Renderer And Surfaces

## Generic Renderer

The renderer mounts a `TileNode` recursively. It does not know feature details.

Required components:

```text
src/ui/workbench/layout/TiledRegion.tsx
src/ui/workbench/layout/TileFrame.tsx
src/ui/workbench/layout/SplitHandle.tsx
src/ui/workbench/layout/RegionFrame.tsx
src/ui/workbench/layout/MaximizedSurfaceLayer.tsx
```

`TiledRegion` responsibilities:

- render leaf and split nodes,
- wire split handles,
- route close/split/focus commands to `LayoutPort`,
- render generic tile chrome,
- enforce no local feature-specific close behavior.

`TileFrame` responsibilities:

- active state,
- title,
- close affordance when allowed,
- split actions,
- surface menu,
- locked indicator when close policy is `locked`.

`SplitHandle` responsibilities:

- pointer capture,
- ratio calculation,
- animation-frame throttling,
- no unrelated region recalculation.

## Surface Registry

Features contribute surfaces through a registry.

```ts
export type SurfaceContribution = {
  kind: SurfaceKind;
  title(input: SurfaceInstance): string;
  defaultRegion: RegionId;
  closePolicy(input: SurfaceInstance): SurfaceClosePolicy;
  render(input: SurfaceRenderInput): ReactNode;
  canMirror?: boolean;
};
```

Required registry files:

```text
src/ui/workbench/surfaces/surfaceRegistry.ts
src/ui/workbench/surfaces/defaultSurfaces.ts
src/ui/workbench/surfaces/SurfaceResolver.tsx
src/ui/workbench/surfaces/types.ts
```

Generic layout imports the resolver, not feature components.

## Chat Surface

Chat is the primary main-region surface.

Rules:

- each chat tile has a surface id,
- each chat tile binds to a session id or draft id,
- chat transcript virtualization remains inside chat,
- streaming state remains inside chat/session runtime,
- chat can request Explorer/file operations through ports,
- chat does not own file tree DOM or layout.

Validation:

- two chat surfaces render different sessions,
- streaming in one chat does not reorder the other,
- closing one chat collapses the tile tree,
- closing the final closable main chat leaves an empty chat.

## Explorer Surface

Explorer is one right-pane surface.

Explorer owns:

- file tabs,
- file preview,
- source/preview toggle,
- selected file status,
- line/token or file metadata status,
- filter input,
- file tree,
- file tree virtualization,
- preview/tree internal split.

Explorer does not become:

- a global region,
- a second right pane,
- a chat-owned panel,
- a tile tree managed by `LayoutPort`.

Validation:

- file tree stays inside Explorer when chat splits,
- closing Context makes Explorer fill right,
- closing and restoring right preserves Explorer state,
- file tree scroll remains usable.

## Context Surface

Context is a separate right-pane surface.

Rules:

- Context can tile next to Explorer,
- Context close does not mutate Explorer,
- Context can later float or open native through the same surface APIs.

## Bottom Surfaces

First-pass bottom surfaces:

- shell,
- events,
- token timeline,
- extension console.

Bottom surfaces must use the same registry and renderer as right surfaces.

## Settings And App Pages

Settings should not hijack the main architecture. It should register as a
surface or route that chooses a layout preset:

- left open,
- right closed by default,
- main hosts settings surface,
- bottom closed unless explicitly opened.

The same layout preset mechanism should apply to future app pages.

## Styling Rules

- Use Lens design tokens.
- Keep CSS sharded by feature and design concern.
- Do not hardcode black/gray values in new layout CSS.
- Do not use shadcn compatibility wrappers.
- Do not make the generic renderer depend on feature CSS.
- Use the current Obsidian Void theme as the default look.
