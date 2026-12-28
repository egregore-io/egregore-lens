import { moving } from "@/ui/design/motion/moving";
import { Component, type RefObject } from "react";
import { keepScrolled, LaidOnce, partsOf, type Places } from "@/ui/design/motion/laidOnce";
import { COMES_MS, GOES, GOES_MS, LANDS, canMove } from "@/ui/design/motion/movement";
import { edgeMoved, holdDrawing } from "./edgeMoves";

const CONTENT = ".lens-tiled-content";
const ROW = ".lens-tiled-content-row";
const MAIN = `${ROW} > .lens-tiled-main:not([hidden])`;
const SIDE = `${ROW} > .lens-tiled-side:not([hidden], [data-narrow-overlay], [data-leaves])`;
const FOOT = ":scope > .lens-tiled-dock:not([data-leaves])";
const BAR = ":scope > .lens-shared-bar";
const STRIP = ".lens-header-side-slot";
const TABS = ".lens-header-side-tab-area";
/** Another width: the edge goes almost at once, and what stands in the side fades over. */
const EDGE_MS = 90;
const FADE = { duration: 160, delay: 50, easing: GOES, fill: "backwards" } as const;
/** So far reaches the round corner of the center beside the gap. */
const CORNER = 12;

type Props = {
  root: RefObject<HTMLElement | null>;
  /** The pane that stands in the right side, if the side has a place of its own. */
  side: string | null;
  /** What gives the side its width. */
  width: string;
  foot: string | null;
  /** What the center shows. Another page is another picture: nothing glides from one to the other. */
  page: string | null;
  /** One pane is large: the others are not seen. */
  covered: boolean;
};
type Edge = { node: HTMLElement; box: DOMRect; slipped: number; scrolled: () => void };
type Before = { row: DOMRect; main: DOMRect; parts: Places; side: Edge | null; foot: Edge | null; bar: SVGSVGElement | null; strip: { node: HTMLElement; box: DOMRect } | null };
type Now = { content: HTMLElement; row: HTMLElement; main: HTMLElement; side: HTMLElement | null; foot: HTMLElement | null; boxes: Record<"content" | "row" | "main", DOMRect> & { side: DOMRect | null; foot: DOMRect | null }; parts: Places; rowStands: boolean };
type Moved = "side" | "foot" | "width";

const place = (element: Element) => element.getBoundingClientRect();

function moved(was: Props, now: Props): Moved | null {
  if (was.covered || now.covered) return null;
  if (!was.side !== !now.side) return "side";
  if (!was.foot !== !now.foot) return "foot";
  return was.page === now.page && now.side && was.side !== now.side && was.width !== now.width ? "width" : null;
}

/** A picture of the bar with names of its own for its gradients, or it would be drawn with those of the other one. */
function barPicture(bar: SVGSVGElement): SVGSVGElement {
  const picture = bar.cloneNode(true) as SVGSVGElement;
  for (const element of picture.querySelectorAll("[id], [mask], [fill]")) {
    if (element.id) element.id += "-moves";
    for (const name of ["mask", "fill"]) {
      const value = element.getAttribute(name);
      if (value?.startsWith("url(")) element.setAttribute(name, value.replace(")", "-moves)"));
    }
  }
  return picture;
}

function box(element: HTMLElement, left: number, top: number, width: number, height: number) {
  Object.assign(element.style, { position: "absolute", left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, pointerEvents: "none" });
}

/** The right side slides in from the right and the drawer at the foot from below. Everything is laid out
 * once, the way it will stay; the center's words are carried from where they stood. */
export class SideMotion extends Component<Props> {
  private laid = new LaidOnce();
  private gone = false;
  /** Counts what happened to these places: a movement that waits is only for the last one. */
  private turn = 0;
  /** Until everything stands, or the bar would measure the page once more than needed. */
  private drawsAgain = () => {};

  componentWillUnmount() {
    this.gone = true;
    this.drawsAgain();
    this.laid.settle();
  }

  private content = () => this.props.root.current?.querySelector<HTMLElement>(`:scope > ${CONTENT}`) ?? null;

  private edge(node: HTMLElement | null, axis: 0 | 1, leaves: boolean): Edge | null {
    if (!node) return null;
    const slipped = Number.parseFloat(getComputedStyle(node).translate?.split(" ")[axis] ?? "") || 0;
    return { node, box: place(node), slipped, scrolled: leaves ? keepScrolled(node) : () => {} };
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const what = moved(was, this.props);
    const content = this.content();
    const row = content?.querySelector<HTMLElement>(ROW);
    const main = content?.querySelector<HTMLElement>(MAIN);
    if (!what || !content || !row || !main || !canMove(content) || content.dataset.sideMotion) return null;
    this.drawsAgain();
    this.drawsAgain = holdDrawing();
    const bar = row.querySelector<SVGSVGElement>(BAR);
    const strip = this.props.root.current?.ownerDocument.querySelector<HTMLElement>(STRIP);
    return {
      row: place(row), main: place(main), parts: partsOf(main),
      side: this.edge(content.querySelector<HTMLElement>(SIDE), 0, !this.props.side),
      foot: this.edge(content.querySelector<HTMLElement>(FOOT), 1, !this.props.foot),
      bar: bar ? barPicture(bar) : null,
      strip: strip && !this.props.side && was.side ? { node: strip.cloneNode(true) as HTMLElement, box: place(strip) } : null,
    };
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const changed = (["side", "width", "foot", "page", "covered"] as const).some((name) => was[name] !== this.props[name]);
    if (changed) this.turn += 1;
    if (changed && !before) this.drawsAgain();
    if (!before) {
      // Something else happens to these places: whatever still moves is at its end.
      if (was.covered !== this.props.covered || was.page !== this.props.page) this.laid.settle();
      return;
    }
    const what = moved(was, this.props)!;
    this.laid.settle();
    // The bar draws itself anew in this same step, right after React is done; then everything is measured.
    const turn = this.turn;
    queueMicrotask(() => {
      if (this.gone || turn !== this.turn) return;
      this.drawsAgain();
      edgeMoved("place");
      const now = this.measure(before);
      edgeMoved("draw");
      this.laid.onSettle(holdDrawing());
      if (now && what === "foot") this.moveFoot(before, now);
      else if (now) this.moveSide(before, now, what === "width");
      if (!this.laid.moves.length) this.laid.settle();
    });
  }

  /** Everything at once and before anything is changed: each look after a change lays the page out again. */
  private measure(before: Before): Now | null {
    const content = this.content();
    const row = content?.querySelector<HTMLElement>(`:scope > ${ROW}`);
    const main = content?.querySelector<HTMLElement>(MAIN);
    if (!content || !row || !main) return null;
    const side = content.querySelector<HTMLElement>(SIDE);
    const foot = content.querySelector<HTMLElement>(FOOT);
    return {
      content, row, main, side, foot,
      boxes: { content: place(content), row: place(row), main: place(main), side: side && place(side), foot: foot && place(foot) },
      parts: new Map([...before.parts.keys()].map((element) => [element, place(element)])),
      rowStands: getComputedStyle(row).position !== "static",
    };
  }

  /** The last one to arrive gives the places back. */
  private endsWith(move: Animation | null) {
    if (move) move.onfinish = () => this.laid.settle();
    else this.laid.settle();
  }

  private add(parent: HTMLElement, element: HTMLElement, before: Element | null = null) {
    element.setAttribute("aria-hidden", "true");
    parent.insertBefore(element, before);
    this.laid.onSettle(() => element.remove());
  }

  /** What was there before the movement, under everything: the center with its old edge. */
  private ground({ content, main, boxes: { content: at } }: Now, before: Before) {
    const ground = document.createElement("div");
    const { row } = before;
    if (before.bar) {
      box(ground, row.left - at.left, row.top - at.top, row.width, row.height);
      ground.append(before.bar);
      const own = content.querySelector<SVGSVGElement>(`:scope > ${ROW} > .lens-shared-bar`);
      if (own) this.laid.restyle(own, "visibility", "hidden");
    } else {
      const look = getComputedStyle(main);
      box(ground, before.main.left - at.left, before.main.top - at.top, before.main.width, before.main.height);
      Object.assign(ground.style, { background: look.background, borderRadius: look.borderRadius, boxShadow: look.boxShadow });
    }
    this.add(content, ground, content.firstElementChild);
  }

  /** The gap and all that lies right of it, as one piece that covers the center on its way. */
  private piece({ row, rowStands, boxes: { row: at } }: Now, bar: SVGSVGElement | null, from: number, under: Element | null): HTMLElement {
    const left = from - (bar ? CORNER : 0) - at.left;
    const piece = document.createElement("div");
    box(piece, left, 0, at.width - left, at.height);
    Object.assign(piece.style, { overflow: "hidden", background: "var(--lens-stage-bg)" });
    if (!rowStands) piece.style.top = `${row.offsetTop}px`;
    if (bar) {
      const held = document.createElement("div");
      box(held, -left, 0, at.width, at.height);
      held.append(bar);
      piece.append(held);
    }
    this.add(row, piece, under);
    return piece;
  }

  private carryParts({ main, boxes, parts }: Now, before: Before, axis: "x" | "y", timing: KeyframeAnimationOptions) {
    for (const [element, away] of this.laid.partWays(boxes.main, main, before.parts, parts, axis, axis === "x")) {
      this.laid.carry(element, axis === "x" ? [away, 0] : [0, away], [0, 0], timing);
    }
  }

  private moveSide(before: Before, all: Now, fades: boolean) {
    const { content, row, side, boxes: { side: now, main: { right: mainEnds }, row: at } } = all;
    const strip = content.ownerDocument.querySelector<HTMLElement>(STRIP);
    const glide = { duration: fades ? EDGE_MS : COMES_MS, easing: GOES };
    const end = before.row.right;
    this.carryParts(all, before, "x", glide);
    if (side && now) {
      const gap = Math.max(0, now.left - mainEnds);
      const away = (before.side ? before.side.box.left : end + gap) - now.left;
      const timing = fades ? glide : { duration: COMES_MS, easing: LANDS };
      const own = row.querySelector<SVGSVGElement>(BAR);
      const piece = this.piece(all, own ? barPicture(own) : null, mainEnds, side);
      this.ground(all, before);
      const arrives = this.laid.carry(piece, [away, 0], [0, 0], timing);
      if (fades) {
        const tabs = strip?.querySelector(TABS);
        if (tabs) this.laid.carry(tabs, [away, 0], [0, 0], timing);
        const shown = side.animate([{ opacity: 0 }, { opacity: 1 }], FADE);
        this.laid.moves.push(moving(shown));
        this.endsWith(shown);
        return;
      }
      this.laid.carry(side, [away, 0], [0, 0], timing);
      if (strip) this.laid.carry(strip, [away, 0], [0, 0], timing);
      this.endsWith(arrives);
      return;
    }
    if (!before.side) return;
    const { node, box: was, slipped, scrolled } = before.side;
    const timing = { duration: GOES_MS, easing: GOES };
    const gap = Math.max(0, was.left - slipped - before.main.right);
    const away = end + gap + CORNER - was.left;
    if (!this.leaves(row, node, was, at, scrolled)) return;
    const piece = this.piece(all, before.bar, before.main.right, null);
    this.laid.carry(piece, [slipped, 0], [slipped + away, 0], timing);
    const left = this.laid.carry(node, [0, 0], [away, 0], timing);
    if (before.strip && strip?.parentElement) {
      const { node: tabs, box: stood } = before.strip;
      tabs.style.cssText += ";position:fixed;flex:none;margin:0;min-width:0";
      Object.assign(tabs.style, { left: `${stood.left}px`, top: `${stood.top}px`, width: `${stood.width}px`, height: `${stood.height}px`, pointerEvents: "none" });
      tabs.inert = true;
      this.add(strip.parentElement, tabs);
      this.laid.carry(tabs, [0, 0], [away, 0], timing);
    }
    // The words glide a little longer than the side needs to be gone.
    if (left) left.onfinish = () => { piece.remove(); node.remove(); };
    this.endsWith(this.laid.moves.find((move) => (move.effect?.getTiming().duration ?? 0) === COMES_MS) ?? left);
  }

  /** What React took out of the page is shown until it has left. */
  private leaves(parent: HTMLElement, node: HTMLElement, was: DOMRect, at: DOMRect, scrolled: () => void) {
    // It is still in use somewhere: then it is React's and nothing here may touch it.
    if (node.isConnected) return false;
    node.dataset.leaves = "";
    node.removeAttribute("data-region");
    node.inert = true;
    box(node, was.left - at.left, was.top - at.top, was.width, was.height);
    Object.assign(node.style, { flex: "none", minWidth: "0", maxWidth: "none" });
    this.add(parent, node);
    scrolled();
    return true;
  }

  private moveFoot(before: Before, all: Now) {
    const { content, foot, boxes: { content: at, foot: now, row } } = all;
    this.carryParts(all, before, "y", { duration: COMES_MS, easing: GOES });
    if (foot && now) {
      this.ground(all, before);
      const gap = Math.max(0, now.top - row.bottom);
      const away = (before.foot ? before.foot.box.top : at.bottom + gap) - now.top;
      const cover = document.createElement("div");
      box(cover, 0, now.top - gap - at.top, at.width, now.height + gap);
      cover.style.background = "var(--lens-stage-bg)";
      this.add(content, cover, foot);
      const timing = { duration: COMES_MS, easing: LANDS };
      this.laid.carry(cover, [0, away], [0, 0], timing);
      this.endsWith(this.laid.carry(foot, [0, away], [0, 0], timing));
      return;
    }
    if (!before.foot) return;
    const { node, box: was, scrolled } = before.foot;
    if (!this.leaves(content, node, was, at, scrolled)) return;
    const left = this.laid.carry(node, [0, 0], [0, at.bottom - was.top + CORNER], { duration: GOES_MS, easing: GOES });
    if (left) left.onfinish = () => node.remove();
    this.endsWith(this.laid.moves.find((move) => (move.effect?.getTiming().duration ?? 0) === COMES_MS) ?? left);
  }

  render() {
    return null;
  }
}
