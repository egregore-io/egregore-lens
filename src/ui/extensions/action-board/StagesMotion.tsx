import { moving } from "@/ui/design/motion/moving";
import { Component, type RefObject } from "react";
import { keepScrolled, LaidOnce } from "@/ui/design/motion/laidOnce";
import { canMove, COMES_MS, GOES } from "@/ui/design/motion/movement";

type Props = {
  within: RefObject<HTMLElement | null>;
  /** The stages in their order, and which of them are open. Empty while the board has not been measured: it comes to rest without a movement. */
  stamp: string;
  /** Draws the ribbon again. It is asked for every picture while the stages move, and not after. */
  ribbon: RefObject<(() => void) | null>;
};
type Stood = { box: DOMRect; cards: HTMLElement | null; at: DOMRect | null; scrolled: () => void };
type Before = Map<HTMLElement, Stood>;

const stagesIn = (board: HTMLElement) => [...board.children].filter((one): one is HTMLElement =>
  one instanceof HTMLElement && (one.classList.contains("board-stage") || one.classList.contains("board-stage-add")));
const cardsOf = (stage: HTMLElement) => stage.querySelector<HTMLElement>(":scope > .board-stage-cards");
const NAMES = 180;
const UNCUT = "inset(0 0px 0 0)";
const cutTo = (away: number) => `inset(0 ${Math.max(0, away)}px 0 0)`;

/** A stage opens or closes: all of them take their new width at once and glide there. What closes is folded
 * towards its name, what opens is uncovered from it, and the ribbon goes along with the stages. */
export class StagesMotion extends Component<Props> {
  private laid = new LaidOnce();
  private widths = new Map<Element, { was: number; move: Animation }>();
  private frame = 0;

  componentWillUnmount() {
    this.rest();
  }

  /** How wide a stage is seen to be right now. */
  widthOf(stage: Element, width: number): number {
    const going = this.widths.get(stage);
    const progress = going?.move.effect?.getComputedTiming().progress;
    return going && typeof progress === "number" ? going.was + (width - going.was) * progress : width;
  }

  private rest() {
    cancelAnimationFrame(this.frame);
    this.widths.clear();
    this.laid.settle();
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const board = this.props.within.current;
    if (!was.stamp || was.stamp === this.props.stamp || !canMove(board)) return null;
    return new Map(stagesIn(board).map((stage) => {
      const cards = cardsOf(stage);
      return [stage, { box: stage.getBoundingClientRect(), cards, at: cards?.getBoundingClientRect() ?? null, scrolled: cards ? keepScrolled(cards) : () => {} }];
    }));
  }

  componentDidUpdate(_was: Props, _state: unknown, before: Before | null) {
    const board = this.props.within.current;
    if (!before || !board) return;
    this.rest();
    const stands = stagesIn(board).map((stage) => [stage, stage.getBoundingClientRect(), before.get(stage)] as const);
    const timing = { duration: COMES_MS, easing: GOES, fill: "both" } as const;
    for (const [stage, box, stood] of stands) {
      if (!stood) continue;
      this.laid.carry(stage, [stood.box.left - box.left, 0], [0, 0], timing);
      if (Math.abs(stood.box.width - box.width) < 1) continue;
      const cards = cardsOf(stage);
      let move: Animation | null = null;
      if (cards && !stood.cards) {
        move = cards.animate([{ clipPath: cutTo(box.width - stood.box.width), opacity: 0.2 }, { clipPath: UNCUT, opacity: 1 }], timing);
      } else if (!cards && stood.cards && stood.at) {
        move = this.foldAway(stage, box, stood.cards, stood.at, stood.box, stood.scrolled, timing);
      } else if (cards && box.width > stood.box.width) {
        move = cards.animate([{ clipPath: cutTo(box.width - stood.box.width) }, { clipPath: UNCUT }], timing);
      } else {
        move = stage.animate([{ opacity: 1 }, { opacity: 1 }], timing);
      }
      this.laid.moves.push(moving(move));
      this.widths.set(stage, { was: stood.box.width, move });
    }
    const last = this.laid.moves.at(-1);
    if (!last) return;
    last.onfinish = () => {
      this.rest();
      this.props.ribbon.current?.();
    };
    const follow = () => {
      this.props.ribbon.current?.();
      this.frame = requestAnimationFrame(follow);
    };
    follow();
  }

  private foldAway(stage: HTMLElement, box: DOMRect, cards: HTMLElement, at: DOMRect, stood: DOMRect, scrolled: () => void, timing: KeyframeAnimationOptions): Animation {
    cards.setAttribute("aria-hidden", "true");
    cards.inert = true;
    Object.assign(cards.style, {
      position: "absolute", left: `${at.left - stood.left}px`, top: `${at.top - stood.top}px`, width: `${at.width}px`, height: `${at.height}px`, pointerEvents: "none",
    });
    stage.append(cards);
    scrolled();
    this.laid.onSettle(() => cards.remove());
    // Its name comes at once; the cards that were there are gone in a moment.
    const head = stage.querySelector(":scope > .board-stage-head");
    if (head) this.laid.moves.push(head.animate([{ opacity: 0 }, { opacity: 1 }], { duration: NAMES, easing: GOES }));
    return cards.animate([{ clipPath: UNCUT, opacity: 1 }, { opacity: 0, offset: 0.6 }, { clipPath: cutTo(at.width - box.width), opacity: 0 }], timing);
  }

  render() {
    return null;
  }
}
