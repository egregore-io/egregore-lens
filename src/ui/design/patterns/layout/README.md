# Layout Row Primitives

Use `ClickableRow` for row-like `<div>` activators that need button semantics:
`role="button"`, focus, and Enter/Space activation. Put activation in
`onPress`; child action buttons should stop propagation.

Use `ListItemRow` for the common icon + title + badge + subtitle + actions
composition. Keep feature-specific paint in CSS classes passed through its slot
class props instead of hand-assembling another row.

Use `AsyncListBoundary` for async list bodies with the common first-load,
empty, and ready-list split. Pass `loading`, `isEmpty`, and a skeleton/loading
fallback. Add an empty fallback when the ready-empty state should replace the
list; omit it for create-card grids that still render useful empty content. It
keeps existing list content visible during refreshes instead of replacing stale
rows with a loader.

Use `EmptyState` for reusable no-content copy: title, body, and optional action
children inside the shared quiet empty shell. Keep it context-free; derive any
runtime/session facts at the caller and pass plain copy or children into the
primitive.

Use `SectionHeaderCount` for section headings that pair a title with a trailing
count. Keep the feature's visual classes in the provided slot class props; the
primitive owns the repeated title/count structure, not one universal paint.

Use `LoadingPlaceholder` for text loading rows that are not skeleton lists:
inline "Loading…" copy, optional spinner, and existing feature layout classes.
Do not route loading copy through `EmptyState`; loading is transient busy state,
while empty means the async load completed with no content.

Use `SurfaceTitleBar` from `@/ui/workbench/layout` for workbench surface chrome:
drag-region/window titlebars, surface titles, title spacers, and action clusters.
Keep each frame's visual classes at the caller; the primitive owns the repeated
title/spacer/actions structure.
