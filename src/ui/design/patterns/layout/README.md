# Layout Row Primitives

Use `ClickableRow` for row-like `<div>` activators that need button semantics:
`role="button"`, focus, and Enter/Space activation. Put activation in
`onPress`; child action buttons should stop propagation.

Use `ListItemRow` for the common icon + title + badge + subtitle + actions
composition. Keep feature-specific paint in CSS classes passed through its slot
class props instead of hand-assembling another row.
