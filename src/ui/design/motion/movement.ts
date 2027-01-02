/** The shared movements that need numbers from the page. Everything else is CSS on the
 * same tokens. Only place, scale and opacity move: a page is laid out once. */

import { isLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { afterFirstPicture, moving } from "./moving";

export const LANDS = "cubic-bezier(0.16, 1, 0.3, 1)";
export const GOES = "cubic-bezier(0.2, 0, 0, 1)";

/** Goes a little too far and settles. */
export const WEIGHT = "cubic-bezier(0.3, 1.45, 0.5, 1)";
/** Something that slides in from an edge, and out again. */
export const COMES_MS = 240;
export const GOES_MS = 180;
/** A page that takes the place of another one. */
export const FADES_MS = 120;
/** An edge that goes from one place to another: it starts and ends calmly, and a longer way takes more time. */
export const SHIFTS = "cubic-bezier(0.4, 0, 0.1, 1)";
export const shiftsMs = (way: number) => Math.round(Math.min(380, 240 + Math.abs(way) * 0.25));

const GROW = 260;
const SHRINK = 170;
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

/** So far around a window its shadow is seen, or something that reaches over its edge. */
const SHADOW = 80;

/** What stands on a plate that takes another size: seen from the first picture on, and never beyond the plate.
 * `from` is where the plate was. Use the timing of the plate. */
export function staysOnPlate(words: Element | null | undefined, from: DOMRect, timing: KeyframeAnimationOptions): Animation | undefined {
  if (!words) return;
  const at = words.getBoundingClientRect();
  const cut = [from.top - at.top, at.right - from.right, at.bottom - from.bottom, from.left - at.left];
  // It gets smaller: nothing has to wait for the plate, and what reaches over its edge is seen all the way.
  if (cut.every((side) => side <= 1)) return;
  const inset = (ends: boolean) => `inset(${cut.map((side) => `${side <= 1 ? -SHADOW : ends ? 0 : side}px`).join(" ")})`;
  return words.animate([{ clipPath: inset(false) }, { clipPath: inset(true) }], timing);
}

/** A window grows out of what was pressed. It is cut to the size it has on its way: its words stand there from the
 * first picture on, as large as they stay, and nothing of the page is seen through it. */
export function growsOutOf(element: HTMLElement | null, source: Element | null | undefined, behind?: HTMLElement | null): void {
  if (!canMove(element)) return;
  behind?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GROW, easing: GOES });
  const at = element.getBoundingClientRect();
  if (!at.width || !at.height) return;
  const from = seenAt(source);
  if (!from) {
    moving(element.animate([{ translate: "0px 10px" }, { translate: "0px 0px" }], { duration: 200, easing: LANDS, composite: "add" }));
    return;
  }
  const cut = [0, Math.max(0, at.width - from.width), Math.max(0, at.height - from.height), 0].map((side) => `${side}px`).join(" ");
  const round = getComputedStyle(element).borderRadius || "0px";
  const timing = { duration: GROW, easing: LANDS };
  const way = moving(element.animate([{ translate: `${from.left - at.left}px ${from.top - at.top}px` }, { translate: "0px 0px" }], { ...timing, composite: "add" }));
  // Its corners stay round until it has nearly its size; only then its shadow comes.
  const shape = element.animate([
    { clipPath: `inset(${cut} round ${round})` },
    { clipPath: `inset(0px 0px 0px 0px round ${round})`, offset: 0.92 },
    { clipPath: `inset(${`-${SHADOW}px `.repeat(4)}round ${round})` },
  ], timing);
  // Drawing it for the first time takes long, and that time would be missing from its way: it sets off once it is seen.
  for (const move of [way, shape]) move.pause();
  afterFirstPicture(() => { for (const move of [way, shape]) move.play(); });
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

const below = (box: DOMRect) => `0 ${Math.ceil(window.innerHeight - box.top)}px`;

/** A sheet that rises from the lower edge, over what steps back behind it. */
export function comesFromBelow(element: HTMLElement | null, behind?: HTMLElement | null): void {
  if (!canMove(element)) return;
  const timing = { duration: COMES_MS, easing: LANDS };
  behind?.animate([{ opacity: 0 }, { opacity: 1 }], timing);
  moving(element.animate([{ translate: below(element.getBoundingClientRect()) }, { translate: "0 0" }], timing));
}

/** Called while it still stands there: it goes down from where it is, also when a finger has pulled it half way. */
export function leavesDownwards(element: HTMLElement | null, behind?: HTMLElement | null): void {
  if (!canMove(element) || !element.isConnected) return;
  if (behind?.isConnected) {
    const veil = plateOf(behind, behind.getBoundingClientRect());
    veil.animate([{ opacity: 1 }, { opacity: 0 }], { duration: GOES_MS, easing: GOES, fill: "forwards" }).onfinish = () => veil.remove();
  }
  leaves(element, element.getBoundingClientRect(), below, { maxHeight: "none", transform: "none" });
}

/** Another page of the phone: the next one comes from the right, the one before from the left. */
export function comesAsPage(element: HTMLElement | null, back: boolean): void {
  if (!canMove(element)) return;
  moving(element.animate([{ translate: back ? "-22% 0" : "36% 0", opacity: 0 }, { opacity: 1, offset: 0.6 }, { translate: "0 0", opacity: 1 }], { duration: COMES_MS, easing: LANDS }));
}

/** Called while a drawer still stands there: it goes over its edge from where it is. Only its plate is seen leaving,
 * and nothing at all when another drawer took its place in the same step. */
export function drawerLeaves(element: HTMLElement | null, side: "left" | "right", stays: () => boolean): void {
  if (!canMove(element) || !element.isConnected) return;
  const box = element.getBoundingClientRect();
  if (!box.width) return;
  const plate = plateOf(element, box);
  queueMicrotask(() => {
    if (stays()) return plate.remove();
    const away = side === "left" ? -Math.ceil(box.right) : Math.ceil(window.innerWidth - box.left);
    plate.animate([{ translate: "0 0" }, { translate: `${away}px 0` }], { duration: GOES_MS, easing: GOES, fill: "forwards" }).onfinish = () => plate.remove();
  });
}

/** What was taken out of the page leaves as a picture of itself. */
export function leavesToTheRight(element: Element, box: DOMRect): void {
  if (element instanceof HTMLElement) leaves(element, box, past);
}

function leaves(element: HTMLElement, box: DOMRect, to: (box: DOMRect) => string, look: Partial<CSSStyleDeclaration> = {}): void {
  const picture = element.cloneNode(true) as HTMLElement;
  if (!canMove(picture)) return;
  picture.setAttribute("aria-hidden", "true");
  picture.inert = true;
  Object.assign(picture.style, {
    position: "fixed", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    margin: "0", zIndex: "var(--lens-z-floating, 90)", pointerEvents: "none", ...look,
  });
  document.body.append(picture);
  picture.animate([{ translate: "0 0" }, { translate: to(box) }], { duration: GOES_MS, easing: GOES, fill: "forwards" }).onfinish = () => picture.remove();
}

/** The page a sheet lies on: it cuts the sheet off at its edge. */
const pageOf = (sheet: HTMLElement) => {
  const page = sheet.offsetParent;
  return { page, box: page?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight) };
};

/** The picture of a sheet on its way out, by the page it leaves. */
const leaving = new WeakMap<Element, HTMLElement>();

export function sheetComes(sheet: HTMLElement): void {
  const { page, box } = pageOf(sheet);
  const old = page && leaving.get(page);
  const oldAt = old?.isConnected ? old.getBoundingClientRect().left : box.right;
  // One sheet at a time: opened again before it was gone, it turns round where it is.
  old?.parentElement?.remove();
  if (!canMove(sheet)) return;
  const away = Math.ceil(Math.min(oldAt, box.right) - sheet.getBoundingClientRect().left);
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
    leaving.set(host, picture);
    const inside = [picture, ...picture.querySelectorAll("*")];
    for (const [index, top] of scrolled) inside[index]!.scrollTop = top;
    picture.animate([{ translate: "0 0" }, { translate: `${Math.ceil(box.right - at.left)}px 0` }], { duration: GOES_MS, easing: GOES, fill: "forwards" })
      .onfinish = () => frame.remove();
  });
}
