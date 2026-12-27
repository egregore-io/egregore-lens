import { uiWarn } from "./uiLog";
import { layerName } from "./windowLayers";

function suspectHit(target: Element) {
  // Chromium checks ancestor opacity too, without a computed style walk.
  if (target.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return "invisible";
  if (target === document.documentElement && getComputedStyle(document.body).pointerEvents === "none") {
    return "body-pointer-events-none";
  }
  if (!target.matches("div,section,aside")) return;
  const style = getComputedStyle(target);
  if (style.opacity === "0") return "invisible";
  // A backdrop may deliberately dismiss on click. Record the hit only.
  if ((style.position === "fixed" || style.position === "absolute") &&
      (style.backgroundColor === "rgba(0, 0, 0, 0)" || style.backgroundColor === "transparent") &&
      (!style.backgroundImage || style.backgroundImage === "none") &&
      (target.matches(".lens-overlay-band") || (!target.hasChildNodes() && target.clientWidth >= 48 && target.clientHeight >= 48))) {
    return "transparent-layer";
  }
}

const COVERS = 0.9;
const controls = "button, a, input, textarea, select, label, summary, [role='button'], [role='tab'], [role^='menuitem'], [role='option']";

/** A layer over the whole window that takes this press itself: no control and no dialog stands between. */
function coveringLayer(target: Element): Element | null {
  for (let node: Element | null = target; node && node !== document.body; node = node.parentElement) {
    if (node.matches(controls) || node.matches("[role='dialog'], [role='alertdialog'], [role='menu'], dialog")) return null;
    if (getComputedStyle(node).position !== "fixed") continue;
    const box = node.getBoundingClientRect();
    if (box.width >= innerWidth * COVERS && box.height >= innerHeight * COVERS) return node;
  }
  return null;
}

/** An inert part gives its presses to what lies behind it. */
function inertPart(target: Element, x: number, y: number): Element | undefined {
  return [...target.querySelectorAll("[inert]")].find(part => {
    const box = part.getBoundingClientRect();
    return x >= box.left && x < box.right && y >= box.top && y < box.bottom &&
      part.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
  });
}

/** While the system's file window is open, the browser gives this window no press and no key. */
function watchFileWindow(windowKind: string) {
  const tell = (state: string) => uiWarn("press", `file-window ${state} window=${windowKind}`);
  const seen = (event: Event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== "file") return;
    tell(event.type === "click" ? "opened" : "closed");
  };
  for (const name of ["click", "change", "cancel"]) window.addEventListener(name, seen, true);
  return () => { for (const name of ["click", "change", "cancel"]) window.removeEventListener(name, seen, true); };
}

export function installPressDiagnostics(windowKind: "main" | "popout", tabDragActive: () => boolean) {
  let previous = "";
  let last = 0;
  const down = (event: PointerEvent) => {
    if (!(event.target instanceof Element) || event.isPrimary === false) return;
    const flags = document.documentElement.dataset;
    const drag = flags.lensPanelDragActive === "true" ? "resize"
      : flags.lensFloatingDragActive === "true" ? "floating"
      : tabDragActive() ? "tab" : "none";
    let layer = event.target;
    let reason = suspectHit(event.target) ?? (drag !== "none" ? "drag-still-active" : null);
    if (!reason) {
      const covering = coveringLayer(event.target);
      const inert = covering ? undefined : inertPart(event.target, event.clientX, event.clientY);
      if (!covering && !inert) return;
      reason = covering ? "taken-by-layer" : "inert";
      layer = covering ?? inert!;
    }
    const message = `${reason} layer=${layerName(layer)} window=${windowKind} focus=${document.hasFocus()} drag=${drag}`;
    const now = performance.now();
    if (message === previous && now - last < 1000) return;
    previous = message;
    last = now;
    uiWarn("press", message);
  };
  window.addEventListener("pointerdown", down, { capture: true, passive: true });
  const stopFileWindow = watchFileWindow(windowKind);
  return () => {
    window.removeEventListener("pointerdown", down, true);
    stopFileWindow();
  };
}
