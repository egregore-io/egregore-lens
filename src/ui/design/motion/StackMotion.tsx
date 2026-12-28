import { moving } from "./moving";
import { Component, type RefObject } from "react";
import { keepScrolled, LaidOnce } from "./laidOnce";
import { canMove, GOES } from "./movement";

const GLIDES = 180;
const FOLLOWS = 28;
/** More of them would still be on their way when somebody wants to press one. */
const WAVE_AT_MOST = 8;

type Props = {
  /** What holds the pieces, one under the other. */
  within: RefObject<HTMLElement | null>;
  /** Changes when a piece comes, goes or changes its place. Nothing is measured before that. */
  stamp: string;
  /** The rows follow each other from top to bottom instead of all at once. */
  wave?: boolean;
  /** The first picture of another list is not a change of this one. */
  still?: boolean;
  /** A piece can take another height: it is uncovered down to its new end. */
  grows?: boolean;
  /** Which list it is. Another one simply stands there. */
  list?: string;
  /** The pieces, where they are not simply all that `within` holds. */
  pieces?(within: HTMLElement): Iterable<Element>;
  /** The same thing in another place can be drawn by another element: this says which thing it is. */
  nameOf?(piece: HTMLElement): string | undefined;
};
type Stood = { box: DOMRect; host: Element | null; name: string | undefined; scrolled: () => void };
type Before = { stood: Map<HTMLElement, Stood>; home: DOMRect };
type Run = { top: number; height: number };

const isPiece = (child: Element): child is HTMLElement => child instanceof HTMLElement && !("leaves" in child.dataset);
const seen = (box: DOMRect) => box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
/** Pieces this near to each other come or go as one. */
const NEAR = 12;

/** Neighbours that come or go together are one sheet with one edge, not a blind of many. */
function runsOf(boxes: readonly DOMRect[]): Map<DOMRect, Run> {
  const runs = new Map<DOMRect, Run>();
  let run: Run | null = null;
  for (const box of [...boxes].sort((a, b) => a.top - b.top)) {
    if (!run || box.top - (run.top + run.height) > NEAR) run = { top: box.top, height: box.height };
    else run.height = Math.max(run.height, box.bottom - run.top);
    runs.set(box, run);
  }
  return runs;
}

/** From outside the window something starts at its edge, not from far away. */
const nearestStart = (away: number, now: DOMRect) =>
  away > 0 ? Math.min(away, Math.max(0, window.innerHeight - now.top)) : Math.max(away, Math.min(0, -now.bottom));

/** Pieces that stand under each other glide to their new place. One that comes is uncovered from its top,
 * one that goes is covered again, and what stands below goes along. Everything is laid out once. */
export class StackMotion extends Component<Props> {
  private laid = new LaidOnce();

  componentWillUnmount() {
    this.laid.settle();
  }

  private pieces(): HTMLElement[] {
    const within = this.props.within.current;
    return within ? [...(this.props.pieces?.(within) ?? within.children)].filter(isPiece) : [];
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const within = this.props.within.current;
    if (was.stamp === this.props.stamp || was.list !== this.props.list || was.still || this.props.still || !canMove(within)) return null;
    return {
      home: within.getBoundingClientRect(),
      stood: new Map(this.pieces().map((piece) => [piece, {
        box: piece.getBoundingClientRect(), host: piece.parentElement, name: this.props.nameOf?.(piece), scrolled: keepScrolled(piece),
      }])),
    };
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const within = this.props.within.current;
    if (was.list !== this.props.list) this.laid.settle();
    if (!before || !within) return;
    this.laid.settle();
    const pieces = this.pieces().map((piece) => ({ piece, box: piece.getBoundingClientRect(), name: this.props.nameOf?.(piece) }));
    const home = within.getBoundingClientRect();
    // The page around the list can have moved as a whole: that is somebody else's movement.
    const shift = home.top - before.home.top;
    const byName = new Map([...before.stood.values()].flatMap((one) => one.name === undefined ? [] : [[one.name, one] as const]));
    const here = new Set(pieces.map(({ name }) => name));
    const coming: { piece: HTMLElement; box: DOMRect }[] = [];
    const leaving = [...before.stood].filter(([piece, { box, name }]) =>
      !piece.isConnected && seen(box) && (name === undefined || !here.has(name)));
    // Where something opens or closes, all that stands below closes the gap together. One after the other
    // is for rows that change their places among themselves.
    const wave = this.props.wave && !leaving.length &&
      pieces.every(({ piece, name }) => before.stood.has(piece) || (name !== undefined && byName.has(name)));
    let turn = 0;
    let last: Animation | null = null;
    for (const { piece, box, name } of pieces) {
      const stood = before.stood.get(piece) ?? (name === undefined ? undefined : byName.get(name));
      if (!stood) {
        if (seen(box)) coming.push({ piece, box });
        continue;
      }
      if (!(seen(box) || seen(stood.box))) continue;
      const more = box.height - stood.box.height;
      if (this.props.grows && more > 1) {
        const move = piece.animate([{ clipPath: `inset(0 0 ${more}px 0)` }, { clipPath: "inset(0 0 0px 0)" }], { duration: GLIDES, easing: GOES, fill: "both" });
        this.laid.moves.push(moving(move));
        last = move;
      }
      const way = stood.box.top - box.top + shift;
      const away = seen(stood.box) ? way : nearestStart(way, box);
      if (Math.abs(away) < 1) continue;
      const delay = wave ? Math.min(turn, WAVE_AT_MOST) * FOLLOWS : 0;
      last = this.laid.carry(piece, [0, away], [0, 0], { duration: GLIDES, delay, easing: GOES }) ?? last;
      turn += 1;
    }
    const runs = runsOf(coming.map(({ box }) => box));
    for (const { piece, box } of coming) last = this.uncover(piece, box, runs.get(box)!, false) ?? last;
    const ends = runsOf(leaving.map(([, { box }]) => box));
    for (const [piece, stood] of leaving) last = this.goes(within, piece, stood, shift, ends.get(stood.box)!) ?? last;
    // The rows of a wave end after everything else.
    const ending = wave && turn > 1 ? this.laid.moves[turn - 1] : last;
    if (ending) ending.onfinish = () => this.laid.settle();
    else this.laid.settle();
  }

  private uncover(piece: HTMLElement, box: DOMRect, run: Run, back: boolean): Animation {
    const shut = { clipPath: "inset(0 0 100% 0)", opacity: 0.2 };
    const open = { clipPath: "inset(0 0 0% 0)", opacity: 1 };
    const [from, to] = [(box.top - run.top) / run.height, (box.bottom - run.top) / run.height].map((at) => Math.min(1, Math.max(0, at)));
    // The edge of the whole sheet runs down, or up again; each piece is cut where that edge is.
    const down: Keyframe[] = [shut, ...(from > 0 ? [{ ...shut, offset: from }] : []), ...(to < 1 ? [{ ...open, offset: to }] : []), open];
    const up = down.map((frame) => typeof frame.offset === "number" ? { ...frame, offset: 1 - frame.offset } : frame).reverse();
    const move = piece.animate(back ? up : down, { duration: GLIDES, easing: GOES, fill: "both" });
    this.laid.moves.push(moving(move));
    return move;
  }

  private goes(within: HTMLElement, piece: HTMLElement, { box, host, scrolled }: Stood, shift: number, run: Run): Animation {
    // Where it stood it still looks like itself; if that is gone too, the list holds it.
    const holder = host instanceof HTMLElement && host.isConnected ? host : within;
    if (getComputedStyle(holder).position === "static") this.laid.restyle(holder, "position", "relative");
    const home = holder.getBoundingClientRect();
    piece.dataset.leaves = "";
    piece.setAttribute("aria-hidden", "true");
    piece.inert = true;
    Object.assign(piece.style, {
      position: "absolute", boxSizing: "border-box", margin: "0", inset: "auto", transform: "none",
      left: `${box.left - home.left - holder.clientLeft + holder.scrollLeft}px`, top: `${box.top + shift - home.top - holder.clientTop + holder.scrollTop}px`,
      width: `${box.width}px`, height: `${box.height}px`,
    });
    holder.append(piece);
    this.laid.onSettle(() => piece.remove());
    scrolled();
    return this.uncover(piece, box, run, true);
  }

  render() {
    return null;
  }
}
