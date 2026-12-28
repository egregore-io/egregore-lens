import { Component, type RefObject } from "react";
import { LaidOnce } from "@/ui/design/motion/laidOnce";
import { canMove, COMES_MS, GOES, LANDS } from "@/ui/design/motion/movement";

/** So far below its place the card starts that comes. */
const RISES = 28;

type Props = {
  within: RefObject<HTMLElement | null>;
  /** The card for what waits is there. */
  waits: boolean;
  /** One card fills the room: then the others are not seen. */
  open: boolean;
};
type Before = Map<HTMLElement, DOMRect>;

const cardsIn = (room: HTMLElement) => [...room.children].filter((card): card is HTMLElement => card instanceof HTMLElement && "card" in card.dataset);

/** Something waits for the person, or nothing does any more: the cards glide to their other places, and the
 * card for it rises into the gap. Every card takes its new room at once; only its plate is seen to change. */
export class RoomMotion extends Component<Props> {
  private laid = new LaidOnce();

  componentWillUnmount() {
    this.laid.settle();
  }

  getSnapshotBeforeUpdate(was: Props): Before | null {
    const room = this.props.within.current;
    if (was.waits === this.props.waits || was.open || this.props.open || !canMove(room)) return null;
    return new Map(cardsIn(room).map((card) => [card, card.getBoundingClientRect()]));
  }

  componentDidUpdate(was: Props, _state: unknown, before: Before | null) {
    if (was.open !== this.props.open || before) this.laid.settle();
    const room = this.props.within.current;
    if (!before || !room) return;
    const stands = cardsIn(room).map((card) => [card, card.getBoundingClientRect()] as const);
    const glides = { duration: COMES_MS, easing: GOES } as const;
    for (const [card, box] of stands) {
      const stood = before.get(card);
      if (!box.width || !box.height) continue;
      if (!stood) {
        this.laid.moves.push(card.animate([{ translate: `0 ${RISES}px`, opacity: 0 }, { translate: "0 0", opacity: 1 }],
          { duration: COMES_MS, delay: 60, easing: LANDS, fill: "both" }));
        continue;
      }
      const [x, y] = [stood.left - box.left, stood.top - box.top];
      const plate = card.querySelector(":scope > .od-plate");
      const body = card.querySelector(":scope > .od-body");
      if (plate) this.laid.moves.push(plate.animate([
        { transform: `translate(${x}px, ${y}px) scale(${stood.width / box.width}, ${stood.height / box.height})` }, { transform: "none" },
      ], glides));
      if (body) this.laid.carry(body, [x, y], [0, 0], glides);
    }
    // What rises starts a little later, so it is also the last to arrive.
    const last = this.laid.moves.find((move) => move.effect?.getTiming().delay) ?? this.laid.moves.at(-1);
    if (last) last.onfinish = () => this.laid.settle();
    else this.laid.settle();
  }

  render() {
    return null;
  }
}
