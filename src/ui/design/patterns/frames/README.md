# Frame Primitives

Use `ModalDialog` for modal overlays and panel-only dialogs. It owns the shared
`lens-modal-overlay` + `lens-modal-panel` shell, `role="dialog"`,
`aria-modal`, optional titlebar/close control, body slot, footer slot, and form
panel support. Keep feature-specific sizing and paint in class props instead of
hand-assembling another overlay/panel pair.

Use `ConfirmDialog` for destructive or blocking confirmation flows. It composes
`ModalDialog`; pass feature class props when a surface needs existing visual
treatment, but keep cancel/confirm semantics centralized there.
