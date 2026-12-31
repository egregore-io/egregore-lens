import { Component, type RefObject } from "react";
import { LaidOnce } from "@/ui/design/motion/laidOnce";
import { canMove, COMES_MS, GOES } from "@/ui/design/motion/movement";
import { moving } from "@/ui/design/motion/moving";

type Props = {
  within: RefObject<HTMLElement | null>;
  /** The tickets of each stage in their order. */
  stamp: string;
  /** Where a card was let go by hand: it comes from there, not from its old stage. */
  hand: { id: string; seq: number; x: number; y: number; when: number } | null;
};
type Place = { card: HTMLElement; box: DOMRect; stage: Element | null };
type Before = { cards: Map<string, Place>; stages: Map<string, string> };

const STAGE = ".board-stage";
const CARD = "[data-ticket]";
const HEAD = ":scope > .board-stage-head";
const FADES = 160;
/** So many at once are another view of the board and not something that happens on it. */
const TOO_MANY = 6;
/** Longer ago it was refused, and what moves the card now is something else. */
const HAND_MS = 4000;

/** Which stage each ticket is in, also of those that are not drawn. */
const stagesOf = (stamp: string) => new Map(stamp.split("\n").flatMap((line) => {
  const [stage, ...ids] = line.split(" ");
  return ids.map((id) => [id, stage] as const);
}));

/** A card goes to another stage: it glides over everything to its new place, whoever moved it, and the others
 * close the gap and make room. What is out of sight, or in a closed stage, goes into its head or comes from there. */
export class CardsMotion extends Component<Props> {
  private laid = new LaidOnce();
  private used = 0;

  componentWillUnmount() {
    this.laid.settle();
  }

  private look(): Map<string, Place> {
    const board = this.props.within.current;
    return new Map([...board?.querySelectorAll<HTMLElement>(CARD) ?? []].flatMap((card) => {
      const box = card.getBoundingClientRect();
      const stage = card.closest(STAGE);
      const seenIn = card.closest(".board-stage-cards")?.getBoundingClientRect();
      const seen = box.height > 0 && box.bottom > Math.max(0, seenIn?.top ?? 0) && box.top < Math.min(window.innerHeight, seenIn?.bottom ?? Infinity);
      return seen ? [[card.dataset.ticket!, { card, box, stage }] as const] : [];
    }));
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    if (was.stamp === this.props.stamp || !canMove(this.props.within.current)) return null;
    return { cards: this.look(), stages: stagesOf(was.stamp) };
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    const board = this.props.within.current;
    if (was.stamp === this.props.stamp || !board) return;
    this.laid.settle();
    const letGo = this.props.hand;
    const hand = letGo && letGo.seq !== this.used && performance.now() - letGo.when < HAND_MS ? letGo : null;
    if (!before) return;
    const stages = stagesOf(this.props.stamp);
    const moved = [...stages].filter(([id, stage]) => before.stages.has(id) && before.stages.get(id) !== stage).map(([id]) => id);
    const others = [...stages.keys()].filter((id) => !before.stages.has(id)).length + [...before.stages.keys()].filter((id) => !stages.has(id)).length;
    if (moved.length > TOO_MANY || others > TOO_MANY) return;
    const now = this.look();
    const headOf = (id: string, of: Map<string, string>) =>
      board.querySelector(`${STAGE}[data-stage="${CSS.escape(of.get(id) ?? "")}"]`)?.querySelector(HEAD)?.getBoundingClientRect() ?? null;
    const timing = { duration: COMES_MS, easing: GOES } as const;
    let last: Animation | null = null;
    for (const [id, { card, box }] of now) {
      const stood = before.cards.get(id);
      if (moved.includes(id)) continue;
      if (stood) last = this.laid.carry(card, [stood.box.left - box.left, stood.box.top - box.top], [0, 0], timing) ?? last;
      else if (!before.stages.has(id)) this.laid.moves.push(moving(card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADES, easing: GOES })));
    }
    for (const id of moved) {
      const [stood, stands] = [before.cards.get(id), now.get(id)];
      const shown = stands?.card ?? stood?.card;
      if (!shown) continue;
      const size = stands?.box ?? stood!.box;
      const middle = (box: DOMRect) => new DOMRect(box.left + box.width / 2 - size.width / 2, box.top + box.height / 2 - size.height / 2, size.width, size.height);
      const from = hand?.id === id ? middle(new DOMRect(hand.x, hand.y, 0, 0)) : stood?.box ?? headOf(id, before.stages) as DOMRect | null;
      const to = stands?.box ?? headOf(id, stages);
      if (!from || !to) continue;
      const [start, end] = [stood || hand?.id === id ? from : middle(from), stands ? to : middle(to)];
      last = this.fly(shown, stands?.card ?? null, start, end, size, Boolean(stood || hand?.id === id), timing);
    }
    if (hand && moved.includes(hand.id)) this.used = hand.seq;
    last ??= this.laid.moves.at(-1) ?? null;
    if (last) last.onfinish = () => this.laid.settle();
  }

  /** Over everything, because each stage cuts off what goes beyond it. The card itself waits unseen at its place. */
  private fly(shown: HTMLElement, card: HTMLElement | null, from: DOMRect, to: DOMRect, size: DOMRect, seen: boolean, timing: KeyframeAnimationOptions): Animation {
    const picture = shown.cloneNode(true) as HTMLElement;
    for (const element of [picture, ...picture.querySelectorAll("*")]) for (const name of ["id", "data-ticket", "aria-label"]) element.removeAttribute(name);
    picture.setAttribute("aria-hidden", "true");
    picture.inert = true;
    const layer = document.createElement("div");
    layer.className = "board-card-flies";
    Object.assign(layer.style, { left: `${to.left}px`, top: `${to.top}px`, width: `${size.width}px`, height: `${size.height}px` });
    layer.append(picture);
    this.props.within.current!.append(layer);
    this.laid.onSettle(() => layer.remove());
    if (card) this.laid.restyle(card, "visibility", "hidden");
    const move = moving(layer.animate([
      { translate: `${from.left - to.left}px ${from.top - to.top}px`, opacity: seen ? 1 : 0 }, { translate: "0px 0px", opacity: card ? 1 : 0 },
    ], { ...timing, fill: "both" }));
    this.laid.moves.push(move);
    return move;
  }

  render() {
    return null;
  }
}
