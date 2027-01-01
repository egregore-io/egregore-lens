import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { holdFeedback } from "@/ui/design/utils/phonePeek";

/** So long a finger rests before it is a hold. */
export const HOLD_MS = 420;
/** Further than this before that and it was no hold. */
const SLOP = 14;

/** Pulled away to the left or upwards: letting go then calls it off. */
export function pulledAway(dx: number, dy: number): boolean {
  return dx < -60 || dy < -90;
}

export type PhoneHold = {
  /** The hold begins; the finger still lies there. */
  start(): void;
  /** Where the finger is now, and whether letting go would call it off. */
  move?(away: boolean, dx: number, dy: number): void;
  /** Let go. `kept` is false when it was pulled away, or the system took the finger. */
  end(kept: boolean): void;
};

type Press = { id: number; x: number; y: number; held: boolean; away: boolean };

/** A tap stays a tap. A finger that rests holds until it is lifted, and can call it off by pulling away. */
export function usePhoneHold(hold: PhoneHold | undefined) {
  const latest = useRef(hold);
  latest.current = hold;
  const press = useRef<Press>();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const swallow = useRef(false);

  const finish = (kept: boolean) => {
    clearTimeout(timer.current);
    const was = press.current;
    press.current = undefined;
    if (was?.held) latest.current?.end(kept && !was.away);
  };
  // What is held can lose its key: the page goes, or somebody else takes the turn.
  useEffect(() => () => finish(false), []);
  if (!hold) return {};
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      swallow.current = false;
      if (event.button !== 0 || event.isPrimary === false || press.current) return;
      const { currentTarget: from, pointerId: id, clientX: x, clientY: y } = event;
      const now: Press = { id, x, y, held: false, away: false };
      press.current = now;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (press.current !== now || !from.isConnected) return;
        now.held = true;
        swallow.current = true;
        from.setPointerCapture?.(id);
        holdFeedback();
        latest.current?.start();
      }, HOLD_MS);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const now = press.current;
      if (!now || now.id !== event.pointerId) return;
      const dx = event.clientX - now.x;
      const dy = event.clientY - now.y;
      if (!now.held) {
        if (Math.hypot(dx, dy) > SLOP) finish(false);
        return;
      }
      now.away = pulledAway(dx, dy);
      latest.current?.move?.(now.away, dx, dy);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      if (press.current?.id === event.pointerId) finish(true);
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (press.current?.id === event.pointerId) finish(false);
    },
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (press.current?.id === event.pointerId && press.current.held) finish(false);
    },
    // The click that ends a hold is no tap, and a held key has no menu.
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (!swallow.current) return;
      swallow.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu(event: MouseEvent<HTMLElement>) { event.preventDefault(); },
  };
}
