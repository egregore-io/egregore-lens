import { moving } from "@/ui/design/motion/moving";
import { carryPictures, picturesIn, type Pictures } from "@/ui/design/motion/pictureMoves";
import { Component, type RefObject } from "react";
import { getRailShellState, onRailLeave, setRailMoving } from "@/stores/workbench/railShell";
import { drawAlong, edgeMoved } from "@/ui/workbench/layout/edgeMoves";
import { carryTabs, HEAD, headWays, sideStrip } from "@/ui/workbench/layout/headMoves";
import { LaidOnce, partsOf, type Places } from "@/ui/design/motion/laidOnce";

/** What the open rail and the strip both show: it travels from one place to the other. */
const TRAVELS = ".lens-rail-mark svg, .lens-rail-key, .nx-agent-ident-wrap, .lens-ws-utilities .lens-rl-row > svg, .lens-lr-icon > .lens-lr-mark, .lens-lr-new > svg, .lens-lr-settings > svg";
const ROOT = ".lens-tiled-root";
const RAIL = ".lens-tiled-rail";
const CONTENT = ".lens-tiled-content";
const SIDE = ".lens-tiled-side";
const PAGES = ".lens-tiled-main, .lens-tiled-side, .lens-tiled-dock";
const EASING = "cubic-bezier(0.3, 0.7, 0.1, 1)";
/** The edge, the words, and how long the words are alone before the edge sets out. */
const EDGE = 200;
const WORDS = 90;
const ALONE = 80;
/** Over a page the rail comes and goes in one piece. */
const OVERLAY = { duration: 460, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };
type Props = { folded: boolean; rail: RefObject<HTMLElement | null> };
type Before = { pictures: Map<Element, Pictures>; travels: Places; plates: Places; parts: Places; chosen: DOMRect | null; overlay: boolean };

const place = (element: Element) => element.getBoundingClientRect();
const seen = (element: Element) => element.getClientRects().length > 0;
const still = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
const travellers = (rail: Element) => [...rail.querySelectorAll(TRAVELS)].filter(seen);

/** Everything in the rail that does not travel, in the largest pieces. */
function words(rail: Element): Element[] {
  const found: Element[] = [];
  const walk = (parent: Element) => {
    for (const child of parent.children) {
      if (child.matches(TRAVELS)) continue;
      if (child.querySelector(TRAVELS)) walk(child);
      else if (seen(child)) found.push(child);
    }
  };
  walk(rail);
  return found;
}

/** Folding: the words go first, then the edges move, and last comes what stands in the new form.
 * Everything is laid out once, the way it will stay. Pictures of the plates draw the moving edges,
 * and what a page shows is carried from where it stood. */
export class FoldMotion extends Component<Props> {
  private pictures: HTMLElement[] = [];
  private laid = new LaidOnce();
  private fades: Animation[] = [];
  private pictureOf = new Map<Element, HTMLElement>();
  private chosen: HTMLElement | null = null;
  private longest = 0;
  private release: (() => void) | null = null;

  componentDidMount() {
    this.release = onRailLeave(() => this.leave());
  }

  componentWillUnmount() {
    this.release?.();
    this.settle();
    this.stopFades();
    setRailMoving(false);
  }

  private leave() {
    const rail = this.props.rail.current;
    // The words are not back yet: the edge turns round at once.
    if (!rail || typeof rail.animate !== "function" || still() || this.pictures.length) return null;
    const pieces = words(rail).map((element) => [element, getComputedStyle(element).opacity] as const);
    this.stopFades();
    this.fades = pieces.map(([element, opacity]) => element.animate([{ opacity }, { opacity: 0 }], { duration: WORDS, fill: "forwards" }));
    const fades = this.fades;
    return {
      ms: ALONE,
      back: () => {
        for (const fade of fades) {
          fade.reverse();
          fade.onfinish = () => { fade.cancel(); setRailMoving(false); };
        }
      },
    };
  }

  private stopFades() {
    for (const fade of this.fades) fade.cancel();
    this.fades = [];
  }

  /** Everything is at its place: the plates draw themselves again. */
  private settle() {
    this.laid.settle();
    for (const picture of this.pictures) picture.remove();
    for (const plate of this.pictureOf.keys()) plate.removeAttribute("data-plate-moves");
    this.pictures = [];
    this.pictureOf.clear();
    this.chosen = null;
  }

  getSnapshotBeforeUpdate(previous: Props): Before | null {
    const rail = this.props.rail.current;
    if (previous.folded === this.props.folded || !rail || typeof rail.animate !== "function" || still()) return null;
    const overlay = Boolean(getRailShellState().narrow);
    const travels = overlay ? [...rail.querySelectorAll(`${TRAVELS}, .lens-ws-bar-icon`)] : travellers(rail);
    const own = rail.closest(RAIL);
    const root = own?.parentElement;
    const plates = [...(own ? [own] : []), ...(overlay ? [] : root?.querySelectorAll(PAGES) ?? [])].filter(seen);
    const parts: Places = new Map();
    for (const plate of plates) if (plate !== own) partsOf(plate, parts);
    const chosen = this.chosen ?? rail.querySelector(".lens-ws-glide");
    return {
      overlay, parts,
      pictures: new Map(plates.flatMap((plate) => plate === own ? [] : [[plate, picturesIn(plate)] as const])),
      travels: new Map(travels.map((element) => [element, place(element)])),
      plates: new Map(plates.map((plate) => [plate, place(this.pictureOf.get(plate) ?? plate)])),
      chosen: chosen && seen(chosen) ? place(chosen) : null,
    };
  }

  componentDidUpdate(_props: Props, _state: unknown, before: Before | null) {
    const rail = this.props.rail.current;
    if (!before || !rail) return;
    this.settle();
    this.stopFades();
    if (before.overlay) this.layOver(rail, before);
    else this.fold(rail, before);
  }

  private carry(element: Element, from: number, to: number, timing: KeyframeAnimationOptions, down = 0) {
    this.laid.carry(element, [from, down], [to, 0], timing);
  }

  /** A page that gets narrower begins where it began, without being laid out in another width:
   * its plate reaches further to the left, and what it holds keeps clear of the room on the right. */
  private reachBack(plate: HTMLElement, far: number, width: number) {
    const content = plate.closest<HTMLElement>(CONTENT);
    if (content && content.style.overflow !== "visible") this.laid.restyle(content, "overflow", "visible");
    if (plate.matches(SIDE)) this.laid.restyle(plate, "flex", `0 0 ${width + far}px`);
    this.laid.restyle(plate, "marginLeft", `${-far}px`);
    for (const held of plate.children) if (held instanceof HTMLElement) this.laid.restyle(held, "marginRight", `${far}px`);
  }

  private fold(rail: HTMLElement, before: Before) {
    const own = rail.closest<HTMLElement>(RAIL);
    if (!own) return;
    setRailMoving(true);
    const way = Math.abs(place(own).width - (before.plates.get(own)?.width ?? 0));
    this.longest = Math.max(this.longest, way);
    const timing = { duration: this.longest ? Math.max(ALONE, (EDGE * way) / this.longest) : 0, easing: EASING };
    // The tabs of the side get the room they will have, or they would only follow when all is over.
    edgeMoved("place");
    const stands: Places = new Map([...before.plates.keys(), ...before.parts.keys()].map((element) => [element, place(element)]));
    const pictures = new Map([...before.pictures.keys()].map((plate) => [plate, picturesIn(plate)] as const));
    let edge: Animation | null = null;
    for (const [plate, from] of before.plates) {
      const to = stands.get(plate)!;
      if (plate === own) {
        edge = this.draw(plate, from, to, timing);
        continue;
      }
      const ways = this.laid.partWays(to, plate, before.parts, stands);
      this.draw(plate, from, to, timing);
      const far = Math.max(0, to.left - from.left);
      if (far >= 1) this.reachBack(plate as HTMLElement, far, to.width);
      // Its plate gets wider: it goes and what it holds stays, so its edge cuts without anything
      // being painted again. It gets narrower: what it holds goes along.
      const cut = Math.max(0, from.left - to.left);
      this.carry(plate, cut, far, timing);
      for (const held of plate.children) this.carry(held, -cut, 0, timing);
      const drawn = carryPictures(this.laid, plate as HTMLElement, from, to, before.pictures.get(plate)!, pictures.get(plate)!,
        [far ? from.left : to.left, to.left], timing);
      for (const [element, away] of ways) {
        if (drawn.some((picture) => picture.contains(element))) continue;
        for (const [piece, by] of element.closest(HEAD) ? headWays(this.laid, element, before.parts, stands) : [[element, away] as const]) {
          this.carry(piece, by + far, 0, timing);
        }
      }
      const strip = plate.matches(SIDE) ? sideStrip(plate.ownerDocument) : null;
      if (strip) carryTabs(this.laid, strip, from.left - to.left, timing);
    }
    const picture = this.pictureOf.get(own);
    if (picture) this.drawChosen(rail, picture, before.chosen, timing);
    const now = new Set(travellers(rail));
    for (const [element, from] of before.travels) {
      if (now.has(element)) {
        const to = place(element);
        this.carry(element, from.x - to.x, 0, timing, from.y - to.y);
      } else if (picture) this.fadeAway(element, from, picture);
    }
    const stop = drawAlong();
    this.laid.onSettle(() => { stop(); });
    // What only this form has comes last, and so do faces the other form had no place for.
    const late = [...words(rail), ...[...now].filter((element) => !before.travels.has(element))];
    this.fades = late.map((element) => element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: WORDS, delay: timing.duration, fill: "backwards" }));
    const last = this.fades.at(-1);
    if (last) last.onfinish = () => setRailMoving(false);
    if (edge) edge.onfinish = () => { this.settle(); edgeMoved("draw"); if (!last) setRailMoving(false); };
  }

  /** Draws a plate from its old edges to its new ones. */
  private draw(plate: Element, from: DOMRect, to: DOMRect, timing: KeyframeAnimationOptions): Animation {
    const { background, borderRadius, boxShadow } = getComputedStyle(plate);
    const rim = getComputedStyle(plate, "::after");
    // A copy of the plate itself would make the browser look at the style of the whole page again.
    const picture = document.createElement("div");
    const line = document.createElement("div");
    Object.assign(picture.style, { top: "0", left: "0", background, borderRadius, boxShadow });
    Object.assign(line.style, { position: "absolute", inset: "0", borderRadius, boxShadow: rim.boxShadow });
    picture.append(line);
    picture.setAttribute("data-plate-picture", "");
    picture.setAttribute("aria-hidden", "true");
    plate.closest(ROOT)?.prepend(picture);
    plate.setAttribute("data-plate-moves", "");
    const zero = place(picture);
    const at = (rect: DOMRect) => ({ left: `${rect.left - zero.left}px`, top: `${rect.top - zero.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    Object.assign(picture.style, at(to));
    this.pictures.push(picture);
    this.pictureOf.set(plate, picture);
    const edge = picture.animate([at(from), at(to)], timing);
    this.laid.moves.push(moving(edge));
    return edge;
  }

  /** The plate of the open row lies on the picture of the rail, so its end goes with the edge. */
  private drawChosen(rail: Element, picture: HTMLElement, from: DOMRect | null, timing: KeyframeAnimationOptions) {
    const row = rail.querySelector<HTMLElement>(".lens-ws-glide");
    if (!from || !row || !seen(row)) return;
    const to = place(row);
    const { background, borderRadius, boxShadow } = getComputedStyle(row);
    const drawn = document.createElement("i");
    const [box, top] = [place(rail.closest(RAIL)!), place(picture).top];
    Object.assign(drawn.style, { position: "absolute", left: `${to.left - box.left}px`, right: `${box.right - to.right}px`, top: `${to.top - top}px`, height: `${to.height}px`, background, borderRadius, boxShadow });
    picture.append(drawn);
    this.chosen = drawn;
    this.laid.moves.push(drawn.animate([{ top: `${from.top - top}px`, height: `${from.height}px` }, { top: `${to.top - top}px`, height: `${to.height}px` }], timing));
  }

  /** A face the new form has no place for leaves where it stood. */
  private fadeAway(element: Element, from: DOMRect, picture: HTMLElement) {
    const left = element.cloneNode(true) as HTMLElement;
    const box = place(picture);
    Object.assign(left.style, { position: "absolute", left: `${from.left - box.left}px`, top: `${from.top - box.top}px`, width: `${from.width}px`, height: `${from.height}px`, opacity: "0" });
    picture.append(left);
    this.laid.moves.push(left.animate([{ opacity: 1 }, { opacity: 0 }], { duration: WORDS }));
  }

  private layOver(rail: HTMLElement, before: Before) {
    for (const [element, from] of before.travels) {
      const to = place(element);
      if (from.width && to.width) this.laid.moves.push(element.animate([{ translate: `${from.x - to.x}px ${from.y - to.y}px` }, { translate: "none" }], OVERLAY));
    }
    const plate = rail.closest(RAIL);
    const was = plate && before.plates.get(plate);
    const grown = plate ? place(plate).width - (was?.width ?? 0) : 0;
    if (!plate || grown <= 0) return;
    // It grows away from the edge of the window that it stands on.
    const [right, left] = was && Math.abs(was.right - place(plate).right) < 2 ? [0, grown] : [grown, 0];
    const { borderRadius } = getComputedStyle(plate);
    this.laid.moves.push(plate.animate([{ clipPath: `inset(0 ${right}px 0 ${left}px round ${borderRadius})` }, { clipPath: `inset(0 0 0 0 round ${borderRadius})` }], OVERLAY));
  }

  render() {
    return null;
  }
}
