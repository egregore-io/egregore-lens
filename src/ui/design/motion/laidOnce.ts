/** What a movement needs that lays the page out once: where everything stood, how far each piece
 * of a page has to be carried from there, and a way to give back what was changed for it. */

import { afterFirstPicture, moving } from "./moving";

export type Places = Map<Element, DOMRect>;
export type Axis = "x" | "y";

/** What comes nearer than this to both ends of the page is the ground of the page and not a thing on it. */
const EDGE = 12;
/** Enough to find what stands where on any page, without reading a long one to its end. */
const MOST = 900;

const place = (element: Element) => element.getBoundingClientRect();
const along = (axis: Axis) => axis === "x"
  ? { start: (box: DOMRect) => box.left, size: (box: DOMRect) => box.width }
  : { start: (box: DOMRect) => box.top, size: (box: DOMRect) => box.height };

/** What stands in an element. Some hold others without a box of their own: those are looked through. */
function heldBy(element: Element): Element[] {
  return [...element.children].flatMap((child) =>
    child.childElementCount && !child.getClientRects().length && getComputedStyle(child).display === "contents" ? heldBy(child) : [child]);
}

/** Where the parts of a page stand, the outer ones first; only what is on screen. */
export function partsOf(plate: Element, into: Places = new Map()): Places {
  const { top, bottom } = place(plate);
  const queue = heldBy(plate);
  for (let at = 0; at < queue.length && into.size < MOST; at += 1) {
    const rect = place(queue[at]);
    if (!rect.width || rect.bottom < top || rect.top > bottom) continue;
    into.set(queue[at], rect);
    if (!(queue[at] instanceof SVGElement)) queue.push(...heldBy(queue[at]));
  }
  return into;
}

/** A colour that is not seen. */
export const CLEAR = /^(transparent|rgba\(0, 0, 0, 0\)|)$/;
/** It has an edge or a ground of its own, or a mark beside its words: what stands in it may not leave it behind. */
function isDrawn(element: Element): boolean {
  const look = getComputedStyle(element);
  return look.display === "list-item" || !CLEAR.test(look.backgroundColor) || /gradient|url/.test(look.backgroundImage) ||
    (look.boxShadow !== "none" && look.boxShadow !== "") ||
    ([["Left", look.borderLeftColor], ["Right", look.borderRightColor]] as const).some(([side, color]) =>
      parseFloat(look[`border${side}Width`]) > 0 && look[`border${side}Style`] !== "none" && !CLEAR.test(color));
}

/** What draws or cuts for all it holds: a table draws the lines between its rows itself, and a small box shows only so much.
 * Looked into, each piece would be held back by another way at its end, and a row would come apart. */
function holdsTogether(element: Element, height: number, page: number): boolean {
  const { display, overflowX } = getComputedStyle(element);
  if (display === "table") return true;
  if (overflowX === "visible" || overflowX === "" || height > 2 * page) return false;
  // One as tall as the page is opened, unless it leaves something out.
  return height <= 0.9 * page || element.scrollWidth > element.clientWidth + 1;
}

type Room = { left: number; right: number };
const within = (room: Room, box: DOMRect): Room => ({ left: Math.max(room.left, box.left), right: Math.min(room.right, box.right) });

type Restyled = "marginLeft" | "marginRight" | "flex" | "overflow" | "overflowX" | "visibility" | "position" | "contain" | "isolation" | "width" | "paddingRight" | "zIndex";

export class LaidOnce {
  readonly moves: Animation[] = [];
  private undo: (() => void)[] = [];
  /** How much further than its place something reaches for so long. */
  private further = new Map<Element, number>();

  /** Undone together with everything else, the last change first. */
  onSettle(back: () => void) {
    this.undo.unshift(back);
  }

  restyle(element: HTMLElement | SVGElement, name: Restyled, value: string) {
    const was = element.style[name];
    element.style[name] = value;
    this.onSettle(() => { element.style[name] = was; });
  }

  carry(element: Element, from: readonly [x: number, y: number], to: readonly [x: number, y: number], timing: KeyframeAnimationOptions): Animation | null {
    if (Math.abs(from[0]) + Math.abs(from[1]) + Math.abs(to[0]) + Math.abs(to[1]) < 0.5) return null;
    const move = element.animate(
      [{ translate: `${from[0]}px ${from[1]}px` }, { translate: `${to[0]}px ${to[1]}px` }],
      // Also before its turn has come: until then it is seen where it stood.
      { ...timing, composite: "add", fill: "both" },
    );
    this.moves.push(moving(move));
    return move;
  }

  /** Whatever moves waits at its beginning until the page has been painted there once: laying it out takes time,
   * and that time would be missing from the movement. */
  startSeen() {
    const waits = [...this.moves];
    for (const move of waits) move.pause();
    this.onSettle(afterFirstPicture(() => { for (const move of waits) move.play(); }));
  }

  /** Everything is at its place. */
  settle() {
    for (const move of this.moves) move.cancel();
    this.moves.length = 0;
    for (const back of this.undo) back();
    this.undo = [];
    this.further.clear();
  }

  /** `box` is where the plate stands now: measuring here again would lay the page out again.
   * How far from its new place each piece of a page stood. What keeps its size is a piece, and so is
   * what stands side by side and would move at different speeds: nothing may cross anything.
   * Until something covers it a page can be seen further than it reaches, up to `seenTo`.
   * Held, a piece starts no further away than what surrounds it shows: it is never cut off. */
  partWays(box: DOMRect, plate: Element, parts: Places, stands: Places, axis: Axis = "x", held = false, seenTo = box.right): Map<Element, number> {
    const ways = new Map<Element, number>();
    const { start, size } = along(axis);
    const across = along(axis === "x" ? "y" : "x");
    const away = (element: Element) => start(parts.get(element)!) - start(stands.get(element)!);
    const tall = box.height;
    const look = (parent: Element, room: Room) => {
      const stood = stands.get(parent);
      if (axis === "x" && stood && this.makeRoom(parent, stood.height > 0.9 * tall)) {
        room = within(room, new DOMRect(stood.left, stood.top, stood.width + (this.further.get(parent) ?? 0), stood.height));
      }
      for (const element of heldBy(parent)) {
        const [from, to] = [parts.get(element), stands.get(element)];
        if (!from || !to) continue;
        const inner = heldBy(element).filter((child) => parts.has(child) && stands.has(child));
        const flow = inner.filter((child) => !/absolute|fixed/.test(getComputedStyle(child).position));
        const beside = flow.some((one, at) => flow.slice(at + 1).some((other) => {
          const [a, b] = [stands.get(one)!, stands.get(other)!];
          return across.start(a) < across.start(b) + across.size(b) - 2 && across.start(b) < across.start(a) + across.size(a) - 2 &&
            Math.abs(away(one) - away(other)) >= 1;
        }));
        // A long page is carried by what is seen of it: as one piece all of it would be painted.
        const says = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
        const whole = says || (Math.abs(size(from) - size(to)) < 1 && to.height <= 2 * tall) ||
          (axis === "x" && to.width < box.width - 2 * EDGE && ((to.height <= tall && isDrawn(element)) || (Math.abs(away(element)) >= 1 && holdsTogether(element, to.height, tall))));
        if (inner.length && !whole && !beside) look(element, room);
        else ways.set(element, held ? Math.min(Math.max(away(element), Math.min(0, room.left - to.left)), Math.max(0, room.right - to.right)) : away(element));
      }
    };
    look(plate, { left: box.left, right: seenTo });
    return ways;
  }

  /** A page that scrolls cuts off at its own end. It reaches further to the right for so long, and what it holds keeps
   * clear of that room: nothing in it gets another place or another width. */
  reachFurther(plate: Element, stands: Places, by: number) {
    const end = place(plate).right;
    for (const [element, box] of stands) {
      if (!(element instanceof HTMLElement) || Math.abs(box.right - end) > 2 || element.scrollHeight <= element.clientHeight + 1) continue;
      const { overflowY, paddingRight, marginRight, position } = getComputedStyle(element);
      if (!/auto|scroll/.test(overflowY) || /absolute|fixed/.test(position)) continue;
      this.restyle(element, "paddingRight", `${(parseFloat(paddingRight) || 0) + by}px`);
      this.restyle(element, "marginRight", `${(parseFloat(marginRight) || 0) - by}px`);
      this.further.set(element, by);
    }
  }

  /** What is carried past the end of a scrolling place would give it a bar and push the rest up, and
   * past the end of a frame as tall as the page it would be cut off; the plate cuts well enough. */
  private makeRoom(parent: Element, tall: boolean): boolean {
    if (!(parent instanceof HTMLElement)) return false;
    const { overflowX: overflow, overflowY, contain } = getComputedStyle(parent);
    if (/paint|content|strict/.test(contain)) this.restyle(parent, "contain", "layout style");
    if (/auto|scroll/.test(overflow) && !(tall && parent.scrollHeight <= parent.clientHeight + 1 && parent.scrollWidth <= parent.clientWidth + 1)) this.restyle(parent, "overflowX", "hidden");
    // It could scroll and has nothing to: then it has no place to forget either.
    else if (/auto|scroll/.test(overflowY) && tall && parent.scrollHeight <= parent.clientHeight + 1) {
      this.restyle(parent, "overflow", "visible");
      return false;
    }
    // Without its bar a page that scrolls would forget where it was.
    else if (/auto|scroll/.test(overflowY)) return true;
    else if (/hidden|clip/.test(overflow) && tall) {
      this.restyle(parent, "overflow", "visible");
      return false;
    }
    return overflow !== "visible";
  }
}

/** A scrolled place forgets where it was as soon as it is taken out of the page. */
export function keepScrolled(root: Element): () => void {
  const held: [Element, number, number][] = [];
  for (const element of root.querySelectorAll("*")) {
    if (element.scrollTop || element.scrollLeft) held.push([element, element.scrollTop, element.scrollLeft]);
  }
  return () => { for (const [element, top, left] of held) { element.scrollTop = top; element.scrollLeft = left; } };
}
