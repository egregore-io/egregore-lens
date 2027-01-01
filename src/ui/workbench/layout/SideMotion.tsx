import { carryPictures, picturesIn, type Pictures } from "@/ui/design/motion/pictureMoves";
import { Component, type RefObject } from "react";
import { CLEAR, keepScrolled, LaidOnce, partsOf, type Places } from "@/ui/design/motion/laidOnce";
import { COMES_MS, GOES, GOES_MS, LANDS, SHIFTS, canMove, shiftsMs } from "@/ui/design/motion/movement";
import { firstPicture } from "@/ui/design/motion/moving";
import { edgeMoved, holdDrawing } from "./edgeMoves";
import { carryTabs, HEAD, headWays, sideStrip } from "./headMoves";

const CONTENT = ".lens-tiled-content";
const ROW = ".lens-tiled-content-row";
const MAIN = `${ROW} > .lens-tiled-main:not([hidden])`;
const mainOf = (content: HTMLElement) =>
  content.querySelector<HTMLElement>(`${MAIN}:not([data-behind-maximized])`) ?? content.querySelector<HTMLElement>(MAIN);
const LEAVING = `${ROW} > .lens-tiled-side[data-leaves]`;
/** Not the one a whole screen covers: that one lies there unseen, and the side beside the whole screen is another. */
const SIDE = `${ROW} > .lens-tiled-side:not([hidden], [data-narrow-overlay], [data-leaves], [data-behind-maximized])`;
/** A pane of the side that has the whole center. */
const LARGE = `${ROW} [data-in-place="large"]`;
const FOOT = ":scope > .lens-tiled-dock:not([data-leaves])";
const BAR = ":scope > .lens-shared-bar";
/** So far reaches the round corner of the center beside the gap. */
const CORNER = 12;
/** How round the outline of a pane is. */
const ROUND = 10;
/** Below the corner only the line of the edge: the light on the pane is another one there. */
const ONLY_CORNER = `polygon(0 calc(var(--lens-header-height) - 1px), 100% calc(var(--lens-header-height) - 1px), 100% 100%, calc(100% - 2px) 100%, calc(100% - 2px) calc(var(--lens-header-height) + ${CORNER}px), 0 calc(var(--lens-header-height) + ${CORNER}px))`;
/** The line of a pane at the end of the window: over the ground beyond it, it would be a second one. */
const LINE = 1;

type Props = {
  root: RefObject<HTMLElement | null>;
  /** The pane that stands in the right side, if the side has a place of its own. */
  side: string | null;
  /** What gives the side its width. */
  width: string;
  foot: string | null;
  /** What the center shows. Another page is another picture: nothing glides from one to the other. */
  page: string | null;
  /** The side has the whole center, which stands behind it as it was. */
  large?: boolean;
  /** One pane is large: the others are not seen. */
  covered: boolean;
};
type Edge = { node: HTMLElement; box: DOMRect; slipped: number; scrolled: () => void };
type Before = { row: DOMRect; main: DOMRect; parts: Places; pictures: Pictures; side: Edge | null; /** One that is just leaving comes back from where it is. */ leaving: number | null; /** The edge of one that grows is ahead of its page. */ front: number | null; page: Places; own: Pictures; foot: Edge | null; bar: SVGSVGElement | null; strip: { node: HTMLElement; box: DOMRect } | null };
type Now = { content: HTMLElement; row: HTMLElement; main: HTMLElement; side: HTMLElement | null; foot: HTMLElement | null; boxes: Record<"content" | "row" | "main", DOMRect> & { side: DOMRect | null; foot: DOMRect | null }; parts: Places; pictures: Pictures; own: Pictures; rowStands: boolean };
type Moved = "side" | "foot" | "width" | "large";

const place = (element: Element) => element.getBoundingClientRect();

function moved(was: Props, now: Props): Moved | null {
  if (was.covered || now.covered) return null;
  if (was.large || now.large) return !was.large !== !now.large && was.side && now.side ? "large" : null;
  if (!was.side !== !now.side) return "side";
  if (!was.foot !== !now.foot) return "foot";
  return was.page === now.page && now.side && was.side !== now.side && was.width !== now.width ? "width" : null;
}

/** A picture of the bar with names of its own for its gradients, or it would be drawn with those of the other one. */
function barPicture(bar: SVGSVGElement): SVGSVGElement {
  const picture = bar.cloneNode(true) as SVGSVGElement;
  // Taken in the middle of a movement it would be as hidden as the bar itself is then.
  picture.style.visibility = "";
  for (const element of picture.querySelectorAll("[id], [mask], [fill]")) {
    if (element.id) element.id += "-moves";
    for (const name of ["mask", "fill"]) {
      const value = element.getAttribute(name);
      if (value?.startsWith("url(")) element.setAttribute(name, value.replace(")", "-moves)"));
    }
  }
  return picture;
}

const outlines = (picture: SVGSVGElement, pane = "") => picture.querySelectorAll(`[data-pane-outline${pane}] > path`);

/** The outline with its far end further away; what is round there stays round. */
function stretched(d: string, by: number, axis: "x" | "y"): string {
  const at = axis === "x" ? 0 : 1;
  const points = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((point) => Number(point[at + 1]));
  const end = Math.max(...points) - ROUND - 0.5;
  return d.replace(/(-?[\d.]+) (-?[\d.]+)/g, (_all, x: string, y: string) => {
    const point = [Number(x), Number(y)];
    if (point[at] >= end) point[at] += by;
    return point.join(" ");
  });
}

/** The bar as it is now, with the center or the whole row still reaching as far as it did. Its lines
 * are as quiet as they were: the tabs they make room for have not come yet. */
function reaching(bar: SVGSVGElement, was: SVGElement | null, by: number, axis: "x" | "y"): SVGSVGElement {
  const picture = barPicture(bar);
  const quiet = was?.querySelector("linearGradient") ?? was;
  if (quiet) picture.querySelector("linearGradient")?.replaceChildren(...quiet.cloneNode(true).childNodes);
  if (axis === "x") for (const side of picture.querySelectorAll('[data-pane-outline="side"]')) side.remove();
  for (const outline of outlines(picture)) outline.setAttribute("d", stretched(outline.getAttribute("d") ?? "", by, axis));
  return picture;
}

/** Without the lines and the tabs: below the bar only the outline of a pane is seen, and the lines cost the most. */
function edgeOnly(bar: SVGSVGElement): SVGSVGElement {
  const picture = barPicture(bar);
  for (const lines of picture.querySelectorAll("g[mask], mask")) lines.remove();
  return picture;
}

/** Only the bar and the ground of the side, without a tab or an edge: it is seen beyond the end of a side that gets narrower. */
function plain(bar: SVGSVGElement): SVGSVGElement {
  const picture = barPicture(bar);
  for (const center of picture.querySelectorAll('[data-pane-outline="main"]')) center.remove();
  for (const [index, outline] of outlines(picture).entries()) {
    const points = [...(outline.getAttribute("d") ?? "").matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)]);
    // The light on a pane begins at its edge, and that edge is not here.
    if (index > 0 || !points.length) {
      outline.remove();
      continue;
    }
    const head = Number(picture.querySelector("mask")?.getAttribute("height") ?? 0);
    outline.setAttribute("d", `M0 ${head + 0.5}H${Math.max(...points.map(([x]) => x))}V${Math.max(...points.map(([, y]) => y))}H0Z`);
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
  private front: HTMLElement | null = null;
  private stages = new WeakMap<HTMLElement, HTMLElement>();
  /** Until everything stands, or the bar would measure the page once more than needed. */
  private drawsAgain = () => {};
  private pictureSeen = () => {};

  componentWillUnmount() {
    this.gone = true;
    this.drawsAgain();
    this.pictureSeen();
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
    const main = content && mainOf(content);
    const pulled = content?.dataset.sideMotion && !this.laid.moves.length;
    if (!what || !content || !row || !main || (pulled && what !== "large")) return null;
    if (!canMove(content)) {
      this.pictureSeen();
      this.pictureSeen = firstPicture();
      return null;
    }
    this.drawsAgain();
    this.drawsAgain = holdDrawing();
    const bar = row.querySelector<SVGSVGElement>(BAR);
    const strip = sideStrip(content.ownerDocument);
    return {
      row: place(row), main: place(main), parts: partsOf(main), pictures: picturesIn(main),
      // Behind a page that has the whole screen the side is still there, but nobody sees it.
      side: !was.side ? null : this.edge(content.querySelector<HTMLElement>(LARGE) ?? content.querySelector<HTMLElement>(SIDE), 0, !this.props.side),
      leaving: content.querySelector(LEAVING)?.getBoundingClientRect().left ?? null,
      front: this.front?.isConnected ? place(this.front).left : null,
      page: what === "large" && this.props.large ? partsOf(content.querySelector(SIDE)!) : new Map(),
      own: what === "large" ? picturesIn(content.querySelector(LARGE) ?? content.querySelector(SIDE)!) : new Map(),
      foot: this.edge(content.querySelector<HTMLElement>(FOOT), 1, !this.props.foot),
      bar: bar ? barPicture(bar) : null,
      strip: strip && !this.props.side && was.side ? { node: strip.cloneNode(true) as HTMLElement, box: place(strip) } : null,
    };
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const changed = (["side", "width", "foot", "page", "covered", "large"] as const).some((name) => was[name] !== this.props[name]);
    if (changed) this.turn += 1;
    if (changed && !before) this.drawsAgain();
    const what = moved(was, this.props);
    if (!before) {
      // Something else happens to these places: whatever still moves is at its end.
      if (was.side !== this.props.side || was.covered !== this.props.covered || was.page !== this.props.page || !was.large !== !this.props.large) this.laid.settle();
      return;
    }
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
      else if (now) this.moveSide(before, now, what!);
      if (!this.laid.moves.length) this.laid.settle();
    });
  }

  /** Everything at once and before anything is changed: each look after a change lays the page out again. */
  private measure(before: Before): Now | null {
    const content = this.content();
    const row = content?.querySelector<HTMLElement>(`:scope > ${ROW}`);
    const main = content && mainOf(content);
    if (!content || !row || !main) return null;
    const side = !this.props.side ? null : content.querySelector<HTMLElement>(LARGE) ?? content.querySelector<HTMLElement>(SIDE);
    const foot = content.querySelector<HTMLElement>(FOOT);
    return {
      content, row, main, side, foot,
      boxes: { content: place(content), row: place(row), main: place(main), side: side && place(side), foot: foot && place(foot) },
      // What belongs to another page is not there any more.
      parts: new Map([...before.parts.keys()].map((element) => [element, place(element)] as const).filter(([, stands]) => stands.width)),
      pictures: picturesIn(main), own: side ? picturesIn(side) : new Map(),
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

  /** Under everything the center as far as it reached: what it leaves is covered little by little. */
  private ground({ content, main, boxes: { content: at, row } }: Now, before: Before, by: number, axis: "x" | "y") {
    const ground = document.createElement("div");
    const own = content.querySelector<SVGSVGElement>(`:scope > ${ROW} > .lens-shared-bar`);
    if (own) {
      box(ground, row.left - at.left, row.top - at.top, row.width, row.height);
      ground.append(reaching(own, before.bar, by, axis));
      this.laid.restyle(own, "visibility", "hidden");
    } else {
      const look = getComputedStyle(main);
      box(ground, before.main.left - at.left, before.main.top - at.top, before.main.width, before.main.height);
      Object.assign(ground.style, { background: look.background, borderRadius: look.borderRadius, boxShadow: look.boxShadow });
    }
    this.add(content, ground, content.firstElementChild);
  }

  /** The center as it stood, tabs and all: a pane of the side goes over it. */
  private groundAsItWas({ content, boxes: { content: at } }: Now, { bar, row }: Before) {
    content.dataset.sideMotion = "growing";
    this.laid.onSettle(() => { delete content.dataset.sideMotion; });
    const own = content.querySelector<SVGSVGElement>(`:scope > ${ROW} > .lens-shared-bar`);
    if (!bar || !own) return;
    const ground = document.createElement("div");
    box(ground, row.left - at.left, row.top - at.top, row.width, row.height);
    ground.append(bar);
    this.laid.restyle(own, "visibility", "hidden");
    this.add(content, ground, content.firstElementChild);
  }

  /** A theme that draws the whole window itself has the stage there, and the work area has none of its own. */
  private themeWindow(): HTMLElement | null {
    const root = this.props.root.current!, { backgroundImage, backgroundColor } = getComputedStyle(root);
    return backgroundImage === "none" && CLEAR.test(backgroundColor) ? root.closest<HTMLElement>(".lens-app-shell") : null;
  }

  /** The plate of a side that gets narrower stands still where it will be, as far as the side reached; only the page goes over it. */
  private plateStands(piece: HTMLElement, side: HTMLElement, now: DOMRect, away: number) {
    const look = getComputedStyle(side, "::before"), stage = this.stages.get(piece);
    if (!stage || look.content === "none" || look.position !== "absolute") return false;
    const [top, left, right, bottom] = [look.top, look.left, look.right, look.bottom].map((edge) => parseFloat(edge) || 0) as [number, number, number, number];
    // A fold or a shadow at one edge is no plate.
    if (left > 0 || right > 0) return false;
    const stands = stage.getBoundingClientRect(), plate = document.createElement("div");
    box(plate, now.left + away + left - stands.left, now.top + top - stands.top, now.width - away - left - right, now.height - top - bottom);
    Object.assign(plate.style, { background: look.background, borderRadius: look.borderRadius, boxShadow: look.boxShadow });
    stage.append(plate);
    side.dataset.plateStands = "";
    this.laid.onSettle(() => { delete side.dataset.plateStands; });
    return true;
  }

  /** The stage as it is drawn behind everything, on something that moves over the page. */
  private stageOn(piece: HTMLElement, at: DOMRect) {
    const root = this.props.root.current!, shell = this.themeWindow();
    const stands = place(shell ?? root);
    const stage = document.createElement("div");
    box(stage, stands.left - at.left, stands.top - at.top, stands.width, stands.height);
    const drawn = shell && [...shell.children].find((child) => getComputedStyle(child).zIndex === "-1");
    if (drawn) stage.append(drawn.cloneNode(true));
    else stage.style.background = "var(--lens-stage-bg)";
    piece.style.overflow = "hidden";
    piece.prepend(stage);
    this.stages.set(piece, stage);
  }

  /** The piece goes and its stage stays: the light on it would wander along otherwise. */
  private carryPiece(piece: HTMLElement, from: readonly [number, number], to: readonly [number, number], timing: KeyframeAnimationOptions) {
    const stage = this.stages.get(piece);
    if (stage) this.laid.carry(stage, [-from[0], -from[1]], [-to[0], -to[1]], timing);
    return this.laid.carry(piece, from, to, timing);
  }

  /** A part of the row with the stage and the bar as they are drawn there. */
  private cut({ row, rowStands, boxes: { row: at } }: Now, from: number, to: number, bars: { bar: SVGSVGElement; by: number }[], under: Element | null): HTMLElement {
    const left = from - at.left;
    const cut = document.createElement("div");
    box(cut, left, 0, to - from, at.height);
    this.stageOn(cut, new DOMRect(from, at.top, to - from, at.height));
    if (!rowStands) cut.style.top = `${row.offsetTop}px`;
    this.add(row, cut, under?.parentElement === row ? under : null);
    for (const { bar, by } of bars) {
      const held = document.createElement("div");
      // The longer one stands still like the stage: going along, it would come out beyond the edge where the window does not end.
      const stage = by ? this.stages.get(cut)! : null;
      box(held, -left - (stage?.offsetLeft ?? 0), -(stage?.offsetTop ?? 0), at.width - (bars.length > 1 && !by ? LINE : 0), at.height);
      held.style.overflow = "hidden";
      held.append(bar);
      (stage ?? cut).append(held);
    }
    return cut;
  }

  /** The gap and all that lies right of it, which covers the center on its way, and before it the round corner
   * of the center: that one lies under the center's tools. */
  private pieces(all: Now, bars: { bar: SVGSVGElement; by: number }[], from: number, under: Element | null): HTMLElement[] {
    const last = bars.at(-1);
    // Over the whole center nothing of it is left beside the edge.
    const corner = last && from > all.boxes.row.left && this.cut(all, from - CORNER, from, [{ bar: edgeOnly(last.bar), by: last.by }], all.main);
    if (corner) corner.style.clipPath = ONLY_CORNER;
    return [
      ...(corner ? [corner] : []),
      this.cut(all, from, all.boxes.row.right + Math.max(0, ...bars.map(({ by }) => by)), bars, under),
    ];
  }

  /** The grounds of a page that end where the side ends, the outer ones first. What hangs out of the page is not seen. */
  private groundsOf(side: HTMLElement, now: DOMRect) {
    const grounds: { top: number; bottom: number; color: string }[] = [];
    for (const [element, box] of partsOf(side)) {
      if (Math.abs(box.right - now.right) > 2 || element instanceof SVGElement) continue;
      const { backgroundColor: color, visibility } = getComputedStyle(element);
      const page = grounds[0] ?? box;
      const [top, bottom] = [Math.max(box.top, page.top), Math.min(box.bottom, page.bottom)];
      if (bottom > top && visibility !== "hidden" && !CLEAR.test(color)) grounds.push({ top, bottom, color });
    }
    return grounds;
  }

  /** What stands in the head of a pane goes with the edge: it would cut through a tool otherwise. */
  private carryParts({ main, boxes, parts, pictures: now }: Now, before: Before, axis: "x" | "y", timing: KeyframeAnimationOptions, edge = timing) {
    const reached = Math.max(boxes.main.right, before.main.right);
    if (axis === "x") {
      // Beyond its new edge the center is still seen, until the side covers it.
      this.laid.restyle(main, "overflow", "visible");
      // Its tabs lie over its page, not over what covers them both.
      this.laid.restyle(main, "isolation", "isolate");
      if (reached - boxes.main.right >= 1) this.laid.reachFurther(main, parts, reached - boxes.main.right);
    }
    const pictures = axis === "x" ? carryPictures(this.laid, main, before.main, boxes.main, before.pictures, now, [boxes.main.left, boxes.main.left], edge) : [];
    for (const [element, away] of this.laid.partWays(boxes.main, main, before.parts, parts, axis, axis === "x", reached)) {
      if (pictures.some((picture) => picture.contains(element))) continue;
      if (axis === "y") this.laid.carry(element, [0, away], [0, 0], timing);
      else if (element.closest(HEAD)) {
        for (const [piece, by] of headWays(this.laid, element, before.parts, parts)) this.laid.carry(piece, [by, 0], [0, 0], edge);
      } else this.laid.carry(element, [away, 0], [0, 0], timing);
    }
  }

  private moveSide(before: Before, all: Now, what: Moved) {
    const { content, row, side, boxes: { side: now, main: { right: mainEnds }, row: at } } = all;
    const strip = sideStrip(content.ownerDocument);
    const [another, grows] = [what !== "side", what === "large" && Boolean(this.props.large)];
    const end = before.row.right;
    if (side && now) {
      const gap = Math.max(0, now.left - mainEnds);
      const away = (before.front ?? before.side?.box.left ?? before.leaving ?? end + gap) - now.left;
      // Another page brings another width: the edge, the words of the center and the new page go there together.
      const timing = what === "width" ? { duration: shiftsMs(away), easing: SHIFTS } : { duration: COMES_MS, easing: LANDS };
      const glide = what === "width" ? timing : { duration: COMES_MS, easing: GOES };
      // A page that is narrower than its side was: each of its grounds goes on to the edge of the window.
      const grounds = another && away < 0 ? this.groundsOf(side, now) : [];
      this.carryParts(all, before, "x", glide, timing);
      const own = row.querySelector<SVGSVGElement>(BAR);
      // Until a narrower side has arrived, its ground reaches to the edge of the window.
      const bars = own ? [...(away < 0 ? [{ bar: plain(own), by: -away }] : []), { bar: barPicture(own), by: 0 }] : [];
      const pieces = this.pieces(all, bars, grows ? now.left : mainEnds, side);
      const stands = another && !grows && away < 0 && this.themeWindow() && this.plateStands(pieces.at(-1)!, side, now, away);
      for (const { top, bottom, color } of stands ? [] : grounds) {
        const more = document.createElement("div"), stage = this.stages.get(pieces.at(-1)!)!, from = stage.getBoundingClientRect();
        // It stands still: going along, it would come out beyond the edge where the window does not end.
        box(more, now.right + away - from.left, top - from.top, -away, bottom - top);
        more.style.background = color;
        stage.append(more);
      }
      if (grows) this.groundAsItWas(all, before);
      else if (away > 0) this.ground(all, before, away, "x");
      // Another page stands there at once and goes with the edge: two texts are never seen over each other.
      if (strip && another) carryTabs(this.laid, strip, away, timing);
      else if (strip) this.laid.carry(strip, [away, 0], [0, 0], timing);
      this.front = grows ? pieces.at(-1)! : null;
      // Its ground reaches to the end of the window on the way, and so does its picture.
      if (what !== "side") {
        const from = new DOMRect(now.left + away, now.top, now.width - away, now.height);
        // One that grows stands where it will be and only its words go; every other one is pushed along as a whole.
        const drawn = carryPictures(this.laid, side, from, now, before.own, all.own, [grows ? now.left : from.left, now.left], timing);
        if (drawn.length) this.laid.restyle(side, "overflow", "visible");
      }
      // The same page in another width: its words set out from where they stood. Pushed along, they would start out of sight.
      const places: Places = new Map([...before.page.keys()].map((element) => [element, place(element)] as const).filter(([, box]) => box.width));
      const words = this.laid.partWays(now, side, before.page, places);
      for (const element of words.keys()) if (element.closest(".lens-picture")) words.delete(element);
      if (words.size) for (const [element, by] of words) this.laid.carry(element, [by, 0], [0, 0], timing);
      else this.laid.carry(side, [away, 0], [0, 0], timing);
      this.endsWith(pieces.map((piece) => this.carryPiece(piece, [away, 0], [0, 0], timing)).at(-1)!);
      // Both pages are laid out anew first: that time is not taken from the movement.
      if (what === "width") this.laid.startSeen();
      return;
    }
    this.carryParts(all, before, "x", { duration: COMES_MS, easing: GOES }, { duration: GOES_MS, easing: GOES });
    if (!before.side) return;
    const { node, box: was, slipped, scrolled } = before.side;
    const timing = { duration: GOES_MS, easing: GOES };
    const gap = Math.max(0, was.left - slipped - before.main.right);
    const away = end + gap + CORNER - was.left;
    if (!this.leaves(row, node, was, at, scrolled)) return this.endsWith(this.laid.moves.at(-1) ?? null);
    const pieces = this.pieces(all, before.bar ? [{ bar: before.bar, by: 0 }] : [], before.main.right, node);
    for (const piece of pieces) this.carryPiece(piece, [slipped, 0], [slipped + away, 0], timing);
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
    if (left) left.onfinish = () => { for (const gone of [...pieces, node]) gone.remove(); };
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
      this.ground(all, before, before.row.bottom - row.bottom, "y");
      const gap = Math.max(0, now.top - row.bottom);
      const away = (before.foot ? before.foot.box.top : at.bottom + gap) - now.top;
      const cover = document.createElement("div");
      box(cover, 0, now.top - gap - at.top, at.width, now.height + gap);
      this.stageOn(cover, new DOMRect(at.left, now.top - gap, at.width, now.height + gap));
      this.add(content, cover, foot);
      const timing = { duration: COMES_MS, easing: LANDS };
      this.carryPiece(cover, [0, away], [0, 0], timing);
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
