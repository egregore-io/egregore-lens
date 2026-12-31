import { Component, type RefObject } from "react";
import { canMove, COMES_MS, GOES, LANDS } from "./movement";
import { moving } from "./moving";

const LEAVES = 140;

type Props = {
  /** What holds the tabs, one beside the other. */
  within: RefObject<HTMLElement | null>;
  /** Which tabs there are. Nothing is measured before that changes. */
  stamp: string;
  /** What stands right after them. */
  after?: string;
  /** What is drawn around the tabs goes along until this is called back. */
  along?: (cuts: Map<Element, () => readonly [left: number, right: number]>) => () => void;
};
type Stood = { left: number; box: DOMRect; piece: HTMLElement };
type Before = { tabs: Map<Element, Stood>; after: number | null };

/** A tab that opens drops into its bar, one that closes goes up out of it, and the others glide aside or together. */
export class TabMotion extends Component<Props> {
  private glides: Animation[] = [];

  componentWillUnmount() {
    this.settle();
  }

  private tabs(): HTMLElement[] {
    return [...this.props.within.current?.children ?? []].filter((tab): tab is HTMLElement => tab instanceof HTMLElement && !("leaves" in tab.dataset));
  }

  private after() {
    const { within, after } = this.props;
    return after ? within.current?.parentElement?.querySelector<HTMLElement>(`:scope > ${after}`) ?? null : null;
  }

  private look(): Before {
    // The bar itself can have another place: what counts is where in it they stand.
    const start = this.props.within.current!.getBoundingClientRect().left;
    const after = this.after();
    return {
      tabs: new Map(this.tabs().map((piece) => {
        const box = piece.getBoundingClientRect();
        return [piece, { piece, box, left: box.left - start }];
      })),
      after: after ? after.getBoundingClientRect().left - start : null,
    };
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    // One that is carried by hand finds its place by itself.
    if (was.stamp === this.props.stamp || !canMove(this.props.within.current) || document.querySelector(".lens-tab-in-hand")) return null;
    return this.look();
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const strip = this.props.within.current;
    if (was.stamp !== this.props.stamp) this.settle();
    if (!before?.tabs.size || !strip) return;
    const now = this.look();
    const comes = [...now.tabs.keys()].filter((tab) => !before.tabs.has(tab));
    const gone = [...before.tabs.values()].filter(({ piece }) => !piece.isConnected);
    // Another tab in the place of one, or other tabs altogether, simply stand there.
    if (!now.tabs.size || (comes.length && gone.length)) return;
    // A bar that has to scroll to its open tab moves them all already.
    const scrolls = strip.scrollWidth > strip.clientWidth + 1;
    const ways = new Map<Element, number>();
    const glide = (piece: Element, by: number) => {
      if (scrolls || Math.abs(by) < 1) return;
      ways.set(piece, by);
      this.glides.push(moving(piece.animate([{ translate: `${by}px 0` }, { translate: "0 0" }], { duration: COMES_MS, easing: GOES, composite: "add" })));
    };
    for (const [tab, { left }] of now.tabs) {
      const stood = before.tabs.get(tab);
      if (stood) glide(tab, stood.left - left);
    }
    const after = this.after();
    if (after && before.after !== null && now.after !== null) glide(after, before.after - now.after);
    // Its neighbours are still on their way: seen is only what they leave free.
    const order = [...now.tabs].map(([piece, { left, box }]) => ({ piece: piece as Element, left, right: left + box.width, stood: before.tabs.get(piece)?.left }));
    if (after && now.after !== null) order.push({ piece: after, left: now.after, right: now.after, stood: before.after ?? undefined });
    const cut = (piece: Element, from: readonly [left: number, right: number], to: readonly [left: number, right: number]) => {
      if (![...from, ...to].some((side) => side > 0)) return;
      const inset = ([left, right]: readonly [number, number]) => ({ clipPath: `inset(-40px ${right}px -40px ${left}px)` });
      piece.animate([inset(from), inset(to)], { duration: COMES_MS, easing: GOES, fill: "forwards" });
    };
    const cuts = new Map<Element, () => readonly [number, number]>();
    for (const tab of comes) {
      tab.animate([{ opacity: 0, translate: "0 -30px" }, { opacity: 1, translate: "0 0" }], { duration: COMES_MS, easing: LANDS });
      const at = order.findIndex(({ piece }) => piece === tab);
      const [one, prior, next] = [order[at], order[at - 1], order[at + 1]];
      const over = [
        prior ? Math.max(0, prior.right + (ways.get(prior.piece) ?? 0) - one.left) : 0,
        next ? Math.max(0, one.right - next.left - (ways.get(next.piece) ?? 0)) : 0,
      ] as const;
      cut(tab, over, [0, 0]);
      const first = this.glides[0];
      cuts.set(tab, () => {
        const left = 1 - (first?.effect?.getComputedTiming().progress ?? 1);
        return [over[0] * left, over[1] * left];
      });
    }
    for (const { piece, box, left } of gone) {
      const next = order.find(({ stood }) => stood !== undefined && stood > left);
      const prior = order.findLast(({ stood }) => stood !== undefined && stood < left);
      const beside = prior ? Math.max(0, prior.right - left) : 0;
      const right = next ? Math.min(box.width, Math.max(0, left + box.width - next.left)) : 0;
      cut(this.leaves(strip, piece, left, box), [beside, 0], [beside, ways.size ? right : 0]);
    }
    if (!this.glides.length) return;
    Object.assign(strip.style, { overflowX: "visible", overflowY: "clip" });
    this.stopDrawing = this.props.along?.(cuts) ?? this.stopDrawing;
    const first = this.glides[0];
    // Called off from outside it is over too. An end that is told late says nothing about the next movement.
    first.onfinish = first.oncancel = () => { if (this.glides[0] === first) this.settle(); };
  }

  private stopDrawing = () => {};

  private settle() {
    for (const glide of this.glides) glide.cancel();
    const strip = this.props.within.current;
    strip?.querySelectorAll(":scope > [data-leaves]").forEach((picture) => picture.remove());
    if (this.glides.length) strip?.style.removeProperty("overflow");
    this.glides = [];
    this.stopDrawing();
    this.stopDrawing = () => {};
  }

  /** A picture of it that looks as it did, but is no tab any more for those who count them. */
  private leaves(strip: HTMLElement, piece: HTMLElement, left: number, box: DOMRect): HTMLElement {
    const picture = piece.cloneNode(true) as HTMLElement;
    for (const element of [picture, ...picture.querySelectorAll("*")]) {
      for (const name of ["id", "title", "data-drag-tab", "data-surface-tab", "data-pane-tab-id", "data-frame-shortcut-owner", "data-whole-screen-docked-chat", "data-whole-screen-own-tab"]) element.removeAttribute(name);
    }
    picture.dataset.leaves = "";
    picture.setAttribute("aria-hidden", "true");
    picture.inert = true;
    const top = box.top - strip.getBoundingClientRect().top;
    Object.assign(picture.style, { position: "absolute", left: `${left + strip.scrollLeft}px`, top: `${top}px`, width: `${box.width}px`, minWidth: "0", maxWidth: "none", height: `${box.height}px`, margin: "0", pointerEvents: "none" });
    if (getComputedStyle(strip).position === "static") strip.style.position = "relative";
    strip.append(picture);
    const move = picture.animate([{ opacity: 1, translate: "0 0" }, { opacity: 0, translate: "0 -14px" }], { duration: LEAVES, easing: GOES, fill: "forwards" });
    move.onfinish = move.oncancel = () => {
      picture.remove();
      if (!strip.querySelector(":scope > [data-leaves]")) strip.style.position = "";
    };
    return picture;
  }

  render() {
    return null;
  }
}
