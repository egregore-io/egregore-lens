export type PanelDragOrientation = "horizontal" | "vertical";

export function setPanelDragActive(
  active: boolean,
  orientation: PanelDragOrientation,
) {
  if (active) {
    document.body.dataset.lensPanelDragging = orientation;
    document.documentElement.dataset.lensPanelDragActive = "true";
  } else {
    delete document.body.dataset.lensPanelDragging;
    delete document.documentElement.dataset.lensPanelDragActive;
  }
  window.dispatchEvent(
    new CustomEvent("lens-panel-drag-active", { detail: { active } }),
  );
}
