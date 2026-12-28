import { Component, type RefObject } from "react";
import { keepScrolled, LaidOnce, partsOf, type Places } from "./laidOnce";
import { canMove, COMES_MS, GOES, GOES_MS, LANDS } from "./movement";

type Props = {
  /** What holds the column and all that stands beside it. */
  within: RefObject<HTMLElement | null>;
  /** Finds the column among the children of `within`. */
  column: string;
  open: boolean;
  /** The end of the page it stands at. */
  at?: "left" | "right";
  /** Now it stands in another way, over the page for instance: that is not a movement of a column. */
  still?: boolean;
};
type Before = { parts: Map<Element, Places>; column: HTMLElement | null; box: DOMRect | null; scrolled: () => void };

/** A column at the end of a page slides in and out. What stands beside it is laid out once
 * and glides to its new place. Put it beside or in the element that holds the column. */
export class ColumnMotion extends Component<Props> {
  private laid = new LaidOnce();

  componentWillUnmount() {
    this.laid.settle();
  }

  private column = () => [...(this.props.within.current?.children ?? [])]
    .find((child): child is HTMLElement => child instanceof HTMLElement && child.matches(this.props.column) && !("leaves" in child.dataset)) ?? null;

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const within = this.props.within.current;
    if (was.open === this.props.open || was.still || this.props.still || !canMove(within)) return null;
    const column = this.column();
    const beside = [...within.children].filter((child) => child !== column && !(child instanceof HTMLElement && "leaves" in child.dataset));
    return {
      parts: new Map(beside.map((child) => [child, partsOf(child)])),
      column, box: column?.getBoundingClientRect() ?? null,
      scrolled: column && was.open ? keepScrolled(column) : () => {},
    };
  }

  componentDidUpdate(_was: Props, _state: unknown, before: Before | null) {
    const within = this.props.within.current;
    if (!before || !within) return;
    this.laid.settle();
    const at = within.getBoundingClientRect();
    const column = this.column();
    const stands = [...before.parts].map(([child, parts]) =>
      [child, child.getBoundingClientRect(), parts, new Map([...parts.keys()].map((element) => [element, element.getBoundingClientRect()]))] as const);
    const columnNow = column?.getBoundingClientRect();
    let last: Animation | null = null;
    // Where the column takes the whole place, nothing is beside it that could glide.
    for (const [child, box, parts, now] of stands) {
      if (!box.width) continue;
      for (const [element, away] of this.laid.partWays(box, child, parts, now, "x", true)) {
        last = this.laid.carry(element, [away, 0], [0, 0], { duration: COMES_MS, easing: GOES }) ?? last;
      }
    }
    this.laid.restyle(within, "overflowX", "hidden");
    if (column && columnNow && this.props.open) {
      const now = columnNow;
      const stood = before.box?.width && before.column === column ? before.box : null;
      const from = stood ? stood.left - now.left : this.props.at === "left" ? at.left - now.right : at.right - now.left;
      last = this.laid.carry(column, [from, 0], [0, 0], { duration: COMES_MS, easing: LANDS }) ?? last;
    } else if (!this.props.open && before.column && before.box?.width && !(columnNow && columnNow.width > 1)) {
      last = this.leaves(within, before.column, before.box, at, before.scrolled) ?? last;
    }
    if (last) last.onfinish = () => this.laid.settle();
    else this.laid.settle();
  }

  /** What was taken out of the page is shown until it has left. */
  private leaves(within: HTMLElement, column: HTMLElement, was: DOMRect, at: DOMRect, scrolled: () => void) {
    if (getComputedStyle(within).position === "static") this.laid.restyle(within, "position", "relative");
    const stays = column.isConnected;
    const style = column.style.cssText;
    if (!stays) {
      column.dataset.leaves = "";
      column.setAttribute("aria-hidden", "true");
      column.inert = true;
    }
    Object.assign(column.style, {
      position: "absolute", boxSizing: "border-box", margin: "0", inset: "auto", flex: "none",
      left: `${was.left - at.left - within.clientLeft}px`, top: `${was.top - at.top - within.clientTop + within.scrollTop}px`,
      width: `${was.width}px`, height: `${was.height}px`, animation: "none",
    });
    const gone = () => { if (stays) column.style.cssText = style; else column.remove(); };
    if (!stays) within.append(column);
    this.laid.onSettle(gone);
    scrolled();
    const away = this.props.at === "left" ? at.left - was.right : at.right - was.left;
    const move = this.laid.carry(column, [0, 0], [away, 0], { duration: GOES_MS, easing: GOES });
    if (move) move.onfinish = gone;
    return this.laid.moves.find((one) => one !== move) ? null : move;
  }

  render() {
    return null;
  }
}
