import { Component, createRef } from "react";
import { keepScrolled, LaidOnce } from "./laidOnce";
import { canMove, GOES } from "./movement";
import { moving } from "./moving";

const PUSHES = 260;
const FADES = 140;

type Props = {
  /** Which page it shows. */
  page: string;
  /** How deep that page lies. One deeper comes from the right, the way back from the left; on the same
   * level it is another view of the same thing, and fades over. */
  depth?: number;
};
type Before = { box: DOMRect; child: HTMLElement; scrolled: () => void }[];

const pagesIn = (within: HTMLElement) => [...within.children].filter((child): child is HTMLElement => child instanceof HTMLElement && !("leaves" in child.dataset));

/** One page takes the place of another, among the things that stand beside this in the same element. The new one is there at once and is laid out once; the old one is
 * only still seen while it goes. The parts of both need keys of their own, or they are the same page. */
export class PageMotion extends Component<Props> {
  private laid = new LaidOnce();
  private place = createRef<HTMLSpanElement>();

  componentWillUnmount() {
    this.laid.settle();
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const within = this.place.current?.parentElement ?? null;
    if (was.page === this.props.page || !canMove(within)) return null;
    // What a movement that is overtaken left here goes at once.
    this.laid.settle();
    return pagesIn(within).map((child) => ({ child, box: child.getBoundingClientRect(), scrolled: keepScrolled(child) }));
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const within = this.place.current?.parentElement ?? null;
    if (!before || !within) return;
    const stood = new Set(before.map(({ child }) => child));
    const old = before.filter(({ child, box }) => !child.isConnected && box.height > 0);
    const fresh = pagesIn(within).filter((child) => !stood.has(child));
    if (!old.length || !fresh.length) return;
    const home = within.getBoundingClientRect();
    const way = Math.sign((this.props.depth ?? 0) - (was.depth ?? 0));
    if (getComputedStyle(within).position === "static") this.laid.restyle(within, "position", "relative");
    // Cut at the sides only: what it holds may be longer than it.
    this.laid.restyle(within, "overflowX", "clip");
    const [left, top] = [home.left + within.clientLeft - within.scrollLeft, home.top + within.clientTop - within.scrollTop];
    for (const { child, box, scrolled } of old) {
      child.dataset.leaves = "";
      child.setAttribute("aria-hidden", "true");
      child.inert = true;
      Object.assign(child.style, {
        position: "absolute", boxSizing: "border-box", margin: "0", inset: "auto", left: `${box.left - left}px`, top: `${box.top - top}px`,
        width: `${box.width}px`, height: `${box.height}px`, pointerEvents: "none",
      });
      within.append(child);
      scrolled();
      this.laid.onSettle(() => child.remove());
    }
    if (way) {
      const timing = { duration: PUSHES, easing: GOES };
      for (const child of fresh) this.laid.carry(child, [way * home.width, 0], [0, 0], timing);
      for (const { child } of old) this.laid.carry(child, [0, 0], [-way * home.width, 0], timing);
    } else {
      const timing = { duration: FADES, easing: GOES, fill: "both" } as const;
      for (const child of fresh) this.laid.moves.push(moving(child.animate([{ opacity: 0 }, { opacity: 1 }], timing)));
      for (const { child } of old) this.laid.moves.push(moving(child.animate([{ opacity: 1 }, { opacity: 0 }], timing)));
    }
    const last = this.laid.moves.at(-1);
    if (last) last.onfinish = () => this.laid.settle();
  }

  render() {
    return <span ref={this.place} hidden />;
  }
}
