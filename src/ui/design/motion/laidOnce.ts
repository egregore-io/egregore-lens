/** What a movement needs that lays the page out once: where everything stood, how far each piece
 * of a page has to be carried from there, and a way to give back what was changed for it. */

import { moving } from "./moving";

export type Places = Map<Element, DOMRect>;
export type Axis = "x" | "y";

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

type Room = { left: number; right: number };
const within = (room: Room, box: DOMRect): Room => ({ left: Math.max(room.left, box.left), right: Math.min(room.right, box.right) });

type Restyled = "marginLeft" | "marginRight" | "flex" | "overflow" | "overflowX" | "visibility" | "position" | "contain";

export class LaidOnce {
  readonly moves: Animation[] = [];
  private undo: (() => void)[] = [];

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

  /** Everything is at its place. */
  settle() {
    for (const move of this.moves) move.cancel();
    this.moves.length = 0;
    for (const back of this.undo) back();
    this.undo = [];
  }

  /** `box` is where the plate stands now: measuring here again would lay the page out again.
   * How far from its new place each piece of a page stood. What keeps its size is a piece, and so is
   * what stands side by side and would move at different speeds: nothing may cross anything.
   * Held, a piece starts no further away than what surrounds it shows: it is never cut off. */
  partWays(box: DOMRect, plate: Element, parts: Places, stands: Places, axis: Axis = "x", held = false): Map<Element, number> {
    const ways = new Map<Element, number>();
    const { start, size } = along(axis);
    const across = along(axis === "x" ? "y" : "x");
    const away = (element: Element) => start(parts.get(element)!) - start(stands.get(element)!);
    const tall = box.height;
    const look = (parent: Element, room: Room) => {
      const stood = stands.get(parent);
      if (axis === "x" && stood && this.makeRoom(parent, stood.height > 0.9 * tall)) room = within(room, stood);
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
        const whole = says || (Math.abs(size(from) - size(to)) < 1 && to.height <= 2 * tall);
        if (inner.length && !whole && !beside) look(element, room);
        else ways.set(element, held ? Math.min(Math.max(away(element), Math.min(0, room.left - to.left)), Math.max(0, room.right - to.right)) : away(element));
      }
    };
    look(plate, within({ left: -Infinity, right: Infinity }, box));
    return ways;
  }

  /** What is carried past the end of a scrolling place would give it a bar and push the rest up, and
   * past the end of a frame as tall as the page it would be cut off; the plate cuts well enough. */
  private makeRoom(parent: Element, tall: boolean): boolean {
    if (!(parent instanceof HTMLElement)) return false;
    const { overflowX: overflow, overflowY, contain } = getComputedStyle(parent);
    if (/paint|content|strict/.test(contain)) this.restyle(parent, "contain", "layout style");
    if (/auto|scroll/.test(overflow)) this.restyle(parent, "overflowX", "hidden");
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
