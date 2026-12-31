import { moving } from "./moving";
import { Component, type RefObject } from "react";
import { CLEAR, keepScrolled, LaidOnce } from "./laidOnce";
import { canMove, GOES, LANDS } from "./movement";

const GLIDES = 180;
const FOLLOWS = 28;
const FADES = 120;
const CLOSES_AFTER = 90;
const RISES = 200;
const SHRINKS = 220;
/** It rises when the others have nearly made room. */
const RISES_AFTER = 70;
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
  /** One that goes was answered: it fades, and the others close the gap when it is nearly gone. */
  fades?: boolean;
  /** A list of what happened, and at which end the newest stands. Only what comes there is new: the others make room
   * and it rises into it. The first ones, and older ones that are read later, simply stand there. */
  news?: "first" | "last" | "any";
  /** Where one goes that leaves: it shrinks into the word that counts it from now on. */
  into?: (piece: HTMLElement) => Element | null | undefined;
  /** What stands below the list goes along with its end. */
  pushes?: boolean;
  /** Which list it is. Another one simply stands there. */
  list?: string;
  /** The pieces, where they are not simply all that `within` holds. */
  pieces?(within: HTMLElement): Iterable<Element>;
  /** The same thing in another place can be drawn by another element: this says which thing it is. */
  nameOf?(piece: HTMLElement): string | undefined;
};
type Stood = { box: DOMRect; host: Element | null; name: string | undefined; scrolled: () => void };
type Before = { stood: Map<HTMLElement, Stood>; home: DOMRect; around: HTMLElement | null; below: [HTMLElement, DOMRect][] };
type Run = { top: number; height: number };

const isPiece = (child: Element): child is HTMLElement => child instanceof HTMLElement && !("leaves" in child.dataset);
const seen = (box: DOMRect) => box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
/** What crosses others on its way lies on a ground for so long: no words run over other words. */
const PLATE = "var(--lens-surface-raised)";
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
  private turn = 0;

  componentWillUnmount() {
    this.turn += 1;
    this.laid.settle();
  }

  private pieces(): HTMLElement[] {
    const within = this.props.within.current;
    return within ? [...(this.props.pieces?.(within) ?? within.children)].filter(isPiece) : [];
  }

  private below(within: HTMLElement): HTMLElement[] {
    const all = [...within.parentElement?.children ?? []];
    return all.slice(all.indexOf(within) + 1).filter(isPiece);
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const within = this.props.within.current;
    if (was.stamp === this.props.stamp || was.list !== this.props.list || was.still || this.props.still || !canMove(within)) return null;
    return {
      home: within.getBoundingClientRect(), around: within.parentElement,
      below: this.props.pushes ? this.below(within).map((one) => [one, one.getBoundingClientRect()]) : [],
      stood: new Map(this.pieces().map((piece) => [piece, {
        box: piece.getBoundingClientRect(), host: piece.parentElement, name: this.props.nameOf?.(piece), scrolled: keepScrolled(piece),
      }])),
    };
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const within = this.props.within.current;
    if (was.list !== this.props.list) this.laid.settle();
    if (!before) return;
    if (this.props.into) this.shrinks(before);
    if (!within) {
      this.laid.settle();
      const last = this.follow(before);
      if (last) last.onfinish = () => this.laid.settle();
      return;
    }
    this.laid.settle();
    this.turn += 1;
    if (!this.props.news) return this.play(within, before);
    // A list that keeps its newest in sight scrolls there in this same step: what counts is where everything stands then.
    const turn = this.turn;
    queueMicrotask(() => { if (turn === this.turn) this.play(within, before); });
  }

  /** What came is at the end where the newest stand, beyond all that was there. */
  private onlyNews(pieces: readonly { piece: HTMLElement }[], before: Before): boolean {
    const known = pieces.map(({ piece }, at) => before.stood.has(piece) ? at : -1).filter((at) => at >= 0);
    const { news } = this.props;
    return known.length > 0 && pieces.every(({ piece }, at) => before.stood.has(piece) ||
      (news !== "last" && at < known[0]!) || (news !== "first" && at > known.at(-1)!));
  }

  private play(within: HTMLElement, before: Before) {
    const pieces = this.pieces().map((piece) => ({ piece, box: piece.getBoundingClientRect(), name: this.props.nameOf?.(piece) }));
    if (this.props.news && !this.onlyNews(pieces, before)) return;
    const home = within.getBoundingClientRect();
    // The page around the list can have moved as a whole: that is somebody else's movement.
    const shift = home.top - before.home.top;
    const ways = pieces.flatMap(({ piece, box, name }) => {
      const was = before.stood.get(piece) ?? [...before.stood.values()].find((one) => name !== undefined && one.name === name);
      return was && (seen(was.box) || seen(box)) ? [{ piece, was: was.box.top - before.home.top, is: box.top - home.top }] : [];
    });
    const crosses = (piece: HTMLElement) => {
      const own = ways.find((way) => way.piece === piece);
      if (!own) return false;
      return ways.some((way) => {
        if ((way.was - own.was) * (way.is - own.is) >= 0) return false;
        // The one that goes further passes over the other; of two that change places, the one that goes up.
        const more = Math.abs(own.is - own.was) - Math.abs(way.is - way.was);
        return more >= 1 || (more > -1 && own.is < own.was);
      });
    };
    const byName = new Map([...before.stood.values()].flatMap((one) => one.name === undefined ? [] : [[one.name, one] as const]));
    const here = new Set(pieces.map(({ name }) => name));
    const coming: { piece: HTMLElement; box: DOMRect }[] = [];
    // What falls off the far end of a list of news is simply not there any more.
    const leaving = this.props.news || this.props.into ? [] : [...before.stood].filter(([piece, { box, name }]) =>
      !piece.isConnected && seen(box) && (name === undefined || !here.has(name)));
    // One that goes to another group leaves a gap there too.
    const gone = pieces.some(({ piece, name }) => !before.stood.has(piece) && name !== undefined && byName.has(name) && byName.get(name)!.host !== piece.parentElement);
    // Where something opens or closes, all that stands below closes the gap together. One after the other
    // is for rows that change their places among themselves.
    const wave = this.props.wave && !leaving.length && !gone &&
      pieces.every(({ piece, name }) => before.stood.has(piece) || (name !== undefined && byName.has(name)));
    // Up, the first row goes first; down, the last one: none runs into the next.
    const [ups, downs] = [ways.filter(({ was, is }) => was - is > 1), ways.filter(({ was, is }) => is - was > 1)];
    const turns = new Map([...ups, ...downs.reverse()].map(({ piece }, at) => [piece, at]));
    let turn = 0;
    const plates: HTMLElement[] = [];
    let latest = 0;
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
      if (crosses(piece)) {
        // Also what holds it: a group can keep its rows below those of the next one.
        for (let one: HTMLElement | null = piece; one && one !== within; one = one.parentElement) {
          if (getComputedStyle(one).position === "static") this.laid.restyle(one, "position", "relative");
          this.laid.restyle(one, "zIndex", "1");
        }
        plates.push(piece);
      }
      const delay = wave ? Math.min(turns.get(piece) ?? turn, WAVE_AT_MOST) * FOLLOWS : this.props.fades && leaving.length ? CLOSES_AFTER : 0;
      const move = this.laid.carry(piece, [0, away], [0, 0], { duration: GLIDES, delay, easing: GOES });
      if (move && delay >= latest) [last, latest] = [move, delay];
      turn += 1;
    }
    const runs = runsOf(coming.map(({ box }) => box));
    for (const { piece, box } of coming) last = this.props.news ? this.rises(piece) : this.uncover(piece, box, runs.get(box)!, false);
    const ends = runsOf(leaving.map(([, { box }]) => box));
    for (const [piece, stood] of leaving) {
      const move = this.goes(within, piece, stood, shift, ends.get(stood.box)!);
      if (!this.props.fades || !last) last = move;
    }
    last = this.follow(before) ?? last;
    const all = GLIDES + (wave ? Math.min(turn - 1, WAVE_AT_MOST) * FOLLOWS : 0);
    for (const piece of plates) {
      const ground = document.createElement("span");
      ground.setAttribute("aria-hidden", "true");
      // Behind its words and before its own ground: it is raised, so what lies below zero stays inside it.
      Object.assign(ground.style, { position: "absolute", inset: "0", zIndex: "-1", borderRadius: "inherit", background: PLATE, pointerEvents: "none" });
      piece.append(ground);
      this.laid.onSettle(() => ground.remove());
      this.laid.moves.push(moving(ground.animate([{ opacity: 1 }, { opacity: 1, offset: 0.8 }, { opacity: 0 }], { duration: all, fill: "forwards" })));
    }
    if (last) last.onfinish = () => this.laid.settle();
    else this.laid.settle();
  }

  private follow({ below }: Before): Animation | null {
    let last: Animation | null = null;
    for (const [one, box] of below) {
      if (one.isConnected) last = this.laid.carry(one, [0, box.top - one.getBoundingClientRect().top], [0, 0], { duration: GLIDES, easing: GOES }) ?? last;
    }
    return last;
  }

  /** It has left the list, and perhaps the list is gone with it: a picture of it goes. */
  private shrinks({ stood, around }: Before) {
    if (!around?.isConnected) return;
    for (const [piece, { box }] of stood) {
      if (piece.isConnected || !seen(box)) continue;
      const word = this.props.into?.(piece)?.getBoundingClientRect();
      if (!word?.width) continue;
      piece.setAttribute("aria-hidden", "true");
      piece.inert = true;
      Object.assign(piece.style, { position: "fixed", boxSizing: "border-box", margin: "0", zIndex: "2", left: "0px", top: "0px", width: `${box.width}px`, height: `${box.height}px`, pointerEvents: "none" });
      around.append(piece);
      // Something around it can have moved the place that fixed things are counted from.
      const zero = piece.getBoundingClientRect();
      Object.assign(piece.style, { left: `${box.left - zero.left}px`, top: `${box.top - zero.top}px` });
      // No words are seen through it.
      if (CLEAR.test(getComputedStyle(piece).backgroundColor)) piece.style.background = PLATE;
      piece.style.outline = "1px solid var(--lens-border-strong)";
      const small = Math.min(0.5, word.height / box.height);
      const move = piece.animate([
        { transformOrigin: "0 0", transform: "none", opacity: 1 }, { opacity: 1, offset: 0.7 },
        { transformOrigin: "0 0", transform: `translate(${word.left - box.left}px, ${word.top - box.top}px) scale(${small})`, opacity: 0 },
      ], { duration: SHRINKS, easing: GOES, fill: "forwards" });
      move.onfinish = move.oncancel = () => piece.remove();
    }
  }

  private rises(piece: HTMLElement): Animation {
    const move = piece.animate([{ opacity: 0, translate: "0 10px" }, { opacity: 1, translate: "0 0" }], { duration: RISES, delay: RISES_AFTER, easing: LANDS, fill: "backwards" });
    this.laid.moves.push(moving(move));
    return move;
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
    if (this.props.fades) {
      const move = piece.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADES, easing: GOES, fill: "forwards" });
      this.laid.moves.push(moving(move));
      return move;
    }
    return this.uncover(piece, box, run, true);
  }

  render() {
    return null;
  }
}
