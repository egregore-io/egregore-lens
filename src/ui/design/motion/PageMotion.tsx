import { Component, createRef } from "react";
import { keepScrolled, LaidOnce } from "./laidOnce";
import { canMove, FADES_MS, GOES } from "./movement";

const PUSHES = 300;

type Props = {
  /** Which page it shows. */
  page: string;
  /** How deep that page lies. One deeper comes from the right, the way back from the left; on the same
   * level it is another view of the same thing and comes out of nothing where the old one was: two texts are never seen over each other. */
  depth?: number;
};
type Before = { box?: DOMRect; child: HTMLElement; scrolled?: () => void }[];

const wayOf = (was: Props, now: Props) => Math.sign((now.depth ?? 0) - (was.depth ?? 0));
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
    if (was.page === this.props.page) return null;
    // What a movement that is overtaken left here goes at once.
    this.laid.settle();
    if (!canMove(within)) return null;
    if (!wayOf(was, this.props)) return pagesIn(within).map((child) => ({ child }));
    return pagesIn(within).map((child) => ({ child, box: child.getBoundingClientRect(), scrolled: keepScrolled(child) }));
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const within = this.place.current?.parentElement ?? null;
    if (!before || !within) return;
    const stood = new Set(before.map(({ child }) => child));
    const fresh = pagesIn(within).filter((child) => !stood.has(child));
    if (!wayOf(was, this.props)) {
      for (const child of fresh) child.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADES_MS, easing: GOES });
      return;
    }
    const old = before.filter(({ child, box }) => !child.isConnected && box!.height > 0);
    if (!old.length || !fresh.length) return;
    const home = within.getBoundingClientRect();
    const way = wayOf(was, this.props);
    if (getComputedStyle(within).position === "static") this.laid.restyle(within, "position", "relative");
    // Cut at the sides only: what it holds may be longer than it.
    this.laid.restyle(within, "overflowX", "clip");
    const [left, top] = [home.left + within.clientLeft - within.scrollLeft, home.top + within.clientTop - within.scrollTop];
    for (const { child, box: stands, scrolled } of old) {
      const box = stands!;
      child.dataset.leaves = "";
      child.setAttribute("aria-hidden", "true");
      child.inert = true;
      Object.assign(child.style, {
        position: "absolute", boxSizing: "border-box", margin: "0", inset: "auto", left: `${box.left - left}px`, top: `${box.top - top}px`,
        width: `${box.width}px`, height: `${box.height}px`, pointerEvents: "none",
      });
      within.append(child);
      scrolled!();
      this.laid.onSettle(() => child.remove());
    }
    const timing = { duration: PUSHES, easing: GOES };
    for (const child of fresh) this.laid.carry(child, [way * home.width, 0], [0, 0], timing);
    for (const { child } of old) this.laid.carry(child, [0, 0], [-way * home.width, 0], timing);
    const last = this.laid.moves.at(-1);
    if (last) last.onfinish = () => this.laid.settle();
  }

  render() {
    return <span ref={this.place} hidden />;
  }
}
