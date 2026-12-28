/** The shared movements that need numbers from the page. Everything else is CSS on the
 * same tokens. Only place, scale and opacity move: a page is laid out once. */

import { isLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { moving } from "./moving";

export const LANDS = "cubic-bezier(0.16, 1, 0.3, 1)";
export const GOES = "cubic-bezier(0.2, 0, 0, 1)";

/** Something that slides in from an edge, and out again. */
export const COMES_MS = 240;
export const GOES_MS = 180;

const GROW = 260;
const SHRINK = 170;
const CONTENT_WAITS = 100;
const CONTENT = 140;
const GLIDE = 220;

/** While an edge is dragged or the window changes its size nothing else moves: it simply stands where it belongs. */
export function canMove(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && !isLayoutResizeActive() && typeof element.animate === "function" &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Where something comes from, if one can still see it there. */
function seenAt(source: Element | null | undefined): DOMRect | null {
  if (!source?.isConnected) return null;
  const box = source.getBoundingClientRect();
  const inWindow = box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
    box.top < window.innerHeight && box.left < window.innerWidth;
  return inWindow ? box : null;
}

const toBox = (from: DOMRect, at: DOMRect) =>
  `translate(${from.left - at.left}px, ${from.top - at.top}px) scale(${from.width / at.width}, ${from.height / at.height})`;

/** A window grows out of what was pressed. Its words come when it has nearly its size, so they are never squeezed. */
export function growsOutOf(element: HTMLElement | null, source: Element | null | undefined): void {
  if (!canMove(element)) return;
  const at = element.getBoundingClientRect();
  if (!at.width || !at.height) return;
  const from = seenAt(source);
  if (!from) {
    element.animate([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration: 200, easing: LANDS });
    return;
  }
  moving(element.animate([
    { transformOrigin: "0 0", transform: toBox(from, at), opacity: 0.3 },
    { opacity: 1, offset: 0.3 },
    { transformOrigin: "0 0", transform: "none", opacity: 1 },
  ], { duration: GROW, easing: LANDS }));
  for (const child of element.children) {
    if (canMove(child)) child.animate([{ opacity: 0 }, { opacity: 1 }], { duration: CONTENT, delay: CONTENT_WAITS, easing: GOES, fill: "backwards" });
  }
}

/** Its empty plate, laid over the page where the element stands. It takes no press and holds nothing up. */
function plateOf(element: HTMLElement, box: DOMRect): HTMLElement {
  const look = getComputedStyle(element);
  const plate = document.createElement("div");
  plate.setAttribute("aria-hidden", "true");
  Object.assign(plate.style, {
    position: "fixed", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    zIndex: "var(--lens-z-modal)", pointerEvents: "none", boxSizing: "border-box",
    background: look.background, border: look.border, borderRadius: look.borderRadius,
  });
  document.body.append(plate);
  return plate;
}

/** The way back. The window itself is already gone and the page is free; only its plate returns. */
export function goesBackInto(element: HTMLElement | null, source: Element | null | undefined, behind?: HTMLElement | null): void {
  if (!canMove(element) || !element.isConnected) return;
  const at = element.getBoundingClientRect();
  if (!at.width || !at.height) return;
  if (behind?.isConnected) {
    const veil = plateOf(behind, behind.getBoundingClientRect());
    veil.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SHRINK, easing: GOES, fill: "forwards" }).onfinish = () => veil.remove();
  }
  const plate = plateOf(element, at);
  const into = seenAt(source);
  const away = into
    ? [{ transformOrigin: "0 0", transform: "none", opacity: 1 }, { opacity: 0.9, offset: 0.7 }, { transformOrigin: "0 0", transform: toBox(into, at), opacity: 0 }]
    : [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(6px)" }];
  plate.animate(away, { duration: into ? SHRINK : 120, easing: GOES, fill: "forwards" }).onfinish = () => plate.remove();
}

export function glidesFrom(element: Element, before: DOMRect): void {
  if (!canMove(element)) return;
  const now = element.getBoundingClientRect();
  const x = before.left - now.left;
  const y = before.top - now.top;
  if (Math.abs(x) + Math.abs(y) < 1) return;
  moving(element.animate([{ translate: `${x}px ${y}px` }, { translate: "0 0" }], { duration: GLIDE, easing: GOES }));
}

const past = (box: DOMRect) => `${Math.ceil(window.innerWidth - box.left)}px 0`;

export function comesFromTheRight(element: Element): void {
  if (!canMove(element)) return;
  moving(element.animate([{ translate: past(element.getBoundingClientRect()) }, { translate: "0 0" }], { duration: COMES_MS, easing: LANDS }));
}

/** What was taken out of the page leaves as a picture of itself. */
export function leavesToTheRight(element: Element, box: DOMRect): void {
  if (!(element instanceof HTMLElement)) return;
  const picture = element.cloneNode(true) as HTMLElement;
  if (!canMove(picture)) return;
  picture.setAttribute("aria-hidden", "true");
  picture.inert = true;
  Object.assign(picture.style, {
    position: "fixed", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    margin: "0", zIndex: "var(--lens-z-toast, 70)", pointerEvents: "none",
  });
  document.body.append(picture);
  picture.animate([{ translate: "0 0" }, { translate: past(box) }], { duration: GOES_MS, easing: GOES, fill: "forwards" }).onfinish = () => picture.remove();
}

/** The page a sheet lies on: it cuts the sheet off at its edge. */
const pageOf = (sheet: HTMLElement) => {
  const page = sheet.offsetParent;
  return { page, box: page?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight) };
};

export function sheetComes(sheet: HTMLElement): void {
  if (!canMove(sheet)) return;
  const away = Math.ceil(pageOf(sheet).box.right - sheet.getBoundingClientRect().left);
  if (away > 0) moving(sheet.animate([{ translate: `${away}px 0` }, { translate: "0 0" }], { duration: COMES_MS, easing: LANDS }));
}

/** Called while the sheet still stands there. It leaves as a picture, unless its whole page goes. */
export function sheetLeaves(sheet: HTMLElement): void {
  if (!canMove(sheet)) return;
  // What it stands in can go together with it, like a veil: then the page behind that holds the picture.
  const own = pageOf(sheet);
  const veil = own.page instanceof HTMLElement && own.page.childElementCount === 1 ? own.page : null;
  const behind = veil && pageOf(veil);
  const at = sheet.getBoundingClientRect();
  const picture = sheet.cloneNode(true) as HTMLElement;
  const scrolled = [sheet, ...sheet.querySelectorAll("*")].map((element, index) => [index, element.scrollTop] as const).filter(([, top]) => top);
  const layer = getComputedStyle(sheet).zIndex;
  const sheetHome = sheet.parentElement;
  queueMicrotask(() => {
    const { page, box } = behind && !veil.isConnected ? behind : own;
    const host = page ?? sheetHome;
    if (!host?.isConnected || !host.getClientRects().length || !box.width) return;
    const frame = document.createElement("div");
    frame.setAttribute("aria-hidden", "true");
    frame.inert = true;
    const inHost = page ? { left: -page.clientLeft + page.scrollLeft, top: -page.clientTop + page.scrollTop } : { left: 0, top: 0 };
    Object.assign(frame.style, {
      position: page ? "absolute" : "fixed", left: `${inHost.left}px`, top: `${inHost.top}px`, width: `${box.width}px`, height: `${box.height}px`,
      overflow: "hidden", pointerEvents: "none", zIndex: layer,
    });
    Object.assign(picture.style, {
      position: "absolute", inset: "auto", left: `${at.left - box.left}px`, top: `${at.top - box.top}px`, width: `${at.width}px`, height: `${at.height}px`,
      boxSizing: "border-box", margin: "0", animation: "none",
    });
    frame.append(picture);
    host.append(frame);
    const inside = [picture, ...picture.querySelectorAll("*")];
    for (const [index, top] of scrolled) inside[index]!.scrollTop = top;
    picture.animate([{ translate: "0 0" }, { translate: `${Math.ceil(box.right - at.left)}px 0` }], { duration: GOES_MS, easing: GOES, fill: "forwards" })
      .onfinish = () => frame.remove();
  });
}
