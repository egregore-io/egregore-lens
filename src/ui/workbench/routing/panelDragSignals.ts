export type PanelDragOrientation = "horizontal" | "vertical";

let panelDragActiveCount = 0;
let floatingDragActiveCount = 0;
const listeners = new Set<(active: boolean) => void>();

function notifyPanelDragListeners() {
  const active = panelDragActiveCount > 0;
  for (const listener of [...listeners]) {
    listener(active);
  }
}

export function isPanelDragActive(): boolean {
  return panelDragActiveCount > 0;
}

export function isAnySurfaceDragActive(): boolean {
  return panelDragActiveCount > 0 || floatingDragActiveCount > 0;
}

export function subscribePanelDragActive(
  listener: (active: boolean) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forgets every panel drag, for one whose end never came. */
export function clearPanelDrags() {
  if (panelDragActiveCount === 0) return;
  panelDragActiveCount = 1;
  setPanelDragActive(false, "vertical");
}

export function isFloatingDragActive(): boolean {
  return floatingDragActiveCount > 0;
}

export function clearFloatingDrags() {
  if (floatingDragActiveCount === 0) return;
  floatingDragActiveCount = 1;
  setFloatingDragActive(false);
}

export function setPanelDragActive(
  active: boolean,
  orientation: PanelDragOrientation,
) {
  if (active) {
    panelDragActiveCount += 1;
    document.body.dataset.lensPanelDragging = orientation;
    document.documentElement.dataset.lensPanelDragActive = "true";
  } else {
    panelDragActiveCount = Math.max(0, panelDragActiveCount - 1);
    if (panelDragActiveCount === 0) {
      delete document.body.dataset.lensPanelDragging;
      delete document.documentElement.dataset.lensPanelDragActive;
    }
  }
  window.dispatchEvent(
    new CustomEvent("lens-panel-drag-active", {
      detail: { active: panelDragActiveCount > 0 },
    }),
  );
  notifyPanelDragListeners();
}

export function setFloatingDragActive(active: boolean) {
  if (active) {
    floatingDragActiveCount += 1;
    document.documentElement.dataset.lensFloatingDragActive = "true";
  } else {
    floatingDragActiveCount = Math.max(0, floatingDragActiveCount - 1);
    if (floatingDragActiveCount === 0) {
      delete document.documentElement.dataset.lensFloatingDragActive;
    }
  }
}
