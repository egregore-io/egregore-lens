import { uiWarn } from "./uiLog";
import { layerName, modalLayers, unseenMenu } from "./windowLayers";

/** A drag that marks the page for as long as it runs. */
export type PageDrag = {
  name: "resize" | "floating" | "tab";
  active: () => boolean;
  /** Forgets the drag. Its own end may still come and must then do nothing. */
  clear: () => void;
  /** The browser moves it: a pointercancel starts it and other windows take part. */
  native?: boolean;
};

/** Longer than a menu needs to hand the page over to the dialog it opens. */
const SETTLE_MS = 150;
/** The longest a menu may take to go away before its rest is left behind. */
const CLOSING_MS = 1000;
/** These always hold something. Empty, they only take the presses (see pageClicks.css). */
const EMPTY_LAYERS = [".lens-overlay-band", ".lens-dialog-frame-overlay"]
  .map(layer => `${layer}:empty:not([data-left-behind])`).join(",");

/**
 * Gives the page its presses back when what took them is gone: a lock on the
 * body, a root that is still inert or hidden, a drag nobody ended, an empty
 * layer. It looks once after each event that can leave something behind, and
 * touches nothing while a menu, a dialog or a drag is really there.
 */
export function installPageClicks(windowKind: "main" | "popout", drags: readonly PageDrag[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pressed = false;
  const tell = (layer: string) => uiWarn("press", `freed layer=${layer} window=${windowKind}`);

  function endDrags(nativeToo: boolean) {
    for (const drag of drags) {
      if ((drag.native && !nativeToo) || !drag.active()) continue;
      drag.clear();
      tell(`drag-${drag.name}`);
    }
  }
  /** Asked to go once already: what is still there then holds nothing back. */
  const given = new WeakSet<Element>();

  /** Whether a menu or dialog really keeps the page. One that nobody can see is closed. */
  function held(): boolean {
    const layers = modalLayers().filter(layer => !given.has(layer));
    const closing = layers.filter(layer => layer.getAttribute("data-state") === "closed");
    if (layers.length === 0) return false;
    if (closing.length === layers.length) {
      for (const layer of closing) given.add(layer);
      timer = setTimeout(free, CLOSING_MS);
      return true;
    }
    // Nothing is placed or painted in a window that is itself not shown.
    if (document.visibilityState === "hidden") return true;
    const reasons = layers.filter(layer => !closing.includes(layer)).map(unseenMenu);
    if (reasons.some(reason => reason === null)) return true;
    for (const layer of layers) given.add(layer);
    tell(`menu-${reasons[0]}`);
    // To the menu this is a press beside it: it closes itself, with all it holds.
    document.dispatchEvent(new Event("pointerdown"));
    look();
    return true;
  }
  function free() {
    timer = undefined;
    if (!pressed) endDrags(false);
    if (drags.some(drag => drag.active()) || held()) return;
    if (document.body.style.pointerEvents === "none") {
      document.body.style.pointerEvents = "";
      tell("body-lock");
    }
    const root = document.getElementById("root");
    // A phone keeps the page hidden and locked until its styles are there (phoneBoot.ts).
    const starting = root?.style.visibility === "hidden";
    for (const name of ["inert", "aria-hidden"]) {
      if (starting || !root?.hasAttribute(name)) continue;
      root.removeAttribute(name);
      tell(`root-${name}`);
    }
    for (const layer of document.querySelectorAll<HTMLElement>(EMPTY_LAYERS)) {
      if (layer.closest("[hidden]")) continue;
      // React owns the element: it is let through, never taken out.
      layer.dataset.leftBehind = "";
      tell(`empty:${layerName(layer)}`);
    }
  }
  function look() {
    clearTimeout(timer);
    timer = setTimeout(free, SETTLE_MS);
  }
  const down = (event: PointerEvent) => {
    if (event.isPrimary === false || event.target === document) return;
    // No drag lives through a new press, wherever the old one was let go.
    endDrags(true);
    pressed = true;
    look();
  };
  const up = (event: PointerEvent) => {
    if (event.isPrimary === false) return;
    pressed = false;
    look();
  };
  const seen = new MutationObserver(look);
  seen.observe(document.body, { childList: true, attributes: true, attributeFilter: ["style"] });
  window.addEventListener("pointerdown", down, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  window.addEventListener("focus", look);
  return () => {
    clearTimeout(timer);
    seen.disconnect();
    window.removeEventListener("pointerdown", down, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
    window.removeEventListener("focus", look);
  };
}
