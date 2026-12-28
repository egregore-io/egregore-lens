export type PanelDragOrientation = "horizontal" | "vertical";

const WINDOW_RESIZE_SETTLE_MS = 120;

let panelDragActiveCount = 0;
let floatingDragActiveCount = 0;
let movementActiveCount = 0;
let windowResizeActive = false;
let windowResizeTimer: ReturnType<typeof setTimeout> | null = null;
let windowResizeInstalled = false;
let visibilityCleanupInstalled = false;
let lastNotifiedMovementActive = false;
let settleRafId: number | null = null;
const listeners = new Set<(active: boolean) => void>();
const layoutResizeListeners = new Set<(active: boolean) => void>();
const movementListeners = new Set<(active: boolean) => void>();
const activeMovements = new Set<object>();

function notifyMovementListenersIfChanged() {
  const active = isMovementActive();
  if (active === lastNotifiedMovementActive) return;
  lastNotifiedMovementActive = active;
  for (const listener of [...movementListeners]) {
    listener(active);
  }
}

function onDocumentVisibilityChange() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    clearMovements();
  }
}

function ensureVisibilityCleanupListener() {
  if (visibilityCleanupInstalled || typeof document === "undefined") return;
  visibilityCleanupInstalled = true;
  document.addEventListener("visibilitychange", onDocumentVisibilityChange);
}

function cancelScheduledSettle() {
  if (settleRafId !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(settleRafId);
    settleRafId = null;
  }
}

function scheduleLayoutResizeSettle() {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    notifyLayoutResizeListeners();
    return;
  }
  cancelScheduledSettle();
  // Defer ResizeObserver catch-up out of the synchronous pointerup task so
  // releasing a drag paints the final width first without a 33-111ms stall.
  // Drain one subscriber per frame so multiple chat panes never pile up.
  const queue = [...layoutResizeListeners];
  const drain = () => {
    settleRafId = null;
    if (isLayoutResizeActive()) return;
    const next = queue.shift();
    if (next && layoutResizeListeners.has(next)) next(false);
    if (queue.length > 0 && !isLayoutResizeActive()) {
      settleRafId = window.requestAnimationFrame(drain);
    } else if (!isLayoutResizeActive()) {
      notifyMovementListenersIfChanged();
    }
  };
  settleRafId = window.requestAnimationFrame(drain);
}

function notifyPanelDragListeners() {
  const active = panelDragActiveCount > 0;
  for (const listener of [...listeners]) {
    listener(active);
  }
}

function notifyLayoutResizeListeners() {
  const active = isLayoutResizeActive();
  for (const listener of [...layoutResizeListeners]) {
    listener(active);
  }
  notifyMovementListenersIfChanged();
}

function onWindowResize() {
  const wasActive = isLayoutResizeActive();
  windowResizeActive = true;
  if (windowResizeTimer !== null) clearTimeout(windowResizeTimer);
  windowResizeTimer = setTimeout(() => {
    windowResizeTimer = null;
    if (!windowResizeActive) return;
    windowResizeActive = false;
    if (!isLayoutResizeActive()) notifyLayoutResizeListeners();
  }, WINDOW_RESIZE_SETTLE_MS);
  if (!wasActive) notifyLayoutResizeListeners();
}

function ensureWindowResizeListener() {
  if (windowResizeInstalled || typeof window === "undefined") return;
  windowResizeInstalled = true;
  window.addEventListener("resize", onWindowResize, { passive: true });
}

export function isPanelDragActive(): boolean {
  return panelDragActiveCount > 0;
}

export function isWindowResizeActive(): boolean {
  return windowResizeActive;
}

/** True while a panel/pane edge drag OR a window resize (until 120ms idle) is active. */
export function isLayoutResizeActive(): boolean {
  return panelDragActiveCount > 0 || windowResizeActive;
}

/** True while a layout resize (edge drag or window resize) OR a UI movement runs.
 * Does NOT widen `isLayoutResizeActive()`, so `canMove()` keeps movements enabled. */
export function isMovementActive(): boolean {
  return isLayoutResizeActive() || movementActiveCount > 0;
}

/** Register an in-flight UI movement (e.g. a tab/page/stack animation) and
 * return an idempotent release callback to call from `animation.finished`,
 * cancel, or unmount. */
export function beginMovement(): () => void {
  ensureVisibilityCleanupListener();
  const token = {};
  activeMovements.add(token);
  movementActiveCount = activeMovements.size;
  notifyMovementListenersIfChanged();
  return () => {
    if (!activeMovements.delete(token)) return;
    movementActiveCount = activeMovements.size;
    notifyMovementListenersIfChanged();
  };
}

/** Forgets every tracked movement, for a hidden window or cancelled transition. */
export function clearMovements() {
  if (activeMovements.size === 0) return;
  activeMovements.clear();
  movementActiveCount = 0;
  notifyMovementListenersIfChanged();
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

export function subscribeLayoutResizeActive(
  listener: (active: boolean) => void,
): () => void {
  ensureWindowResizeListener();
  layoutResizeListeners.add(listener);
  return () => {
    layoutResizeListeners.delete(listener);
  };
}

export function subscribeMovementActive(
  listener: (active: boolean) => void,
): () => void {
  ensureWindowResizeListener();
  ensureVisibilityCleanupListener();
  movementListeners.add(listener);
  return () => {
    movementListeners.delete(listener);
  };
}

export function clearWindowResize() {
  if (windowResizeTimer !== null) {
    clearTimeout(windowResizeTimer);
    windowResizeTimer = null;
  }
  if (!windowResizeActive) return;
  windowResizeActive = false;
  if (!isLayoutResizeActive()) notifyLayoutResizeListeners();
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
    cancelScheduledSettle();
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
  if (isLayoutResizeActive()) {
    notifyLayoutResizeListeners();
  } else {
    scheduleLayoutResizeSettle();
  }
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
