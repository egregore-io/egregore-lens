import { useMemo, useRef, type MouseEvent, type PointerEvent } from "react";

/** T-1750: release after this much upward travel opens the switcher. */
export const SWITCHER_OPEN_TRAVEL = 32;
/** The header sits at the top, so the sheet rises faster than the finger. */
export const SWITCHER_RISE = 6;
/** Movement before a press becomes a swipe; less stays a tap. */
const START_SLOP = 6;
/** An upward flick (px per ms) opens the switcher before the full travel. */
const FLICK_SPEED = 0.5;
const FLICK_MIN_TRAVEL = 8;
/** A pause before release is not a flick. */
const FLICK_WINDOW = 100;

export function opensSwitcher(travel: number, velocity: number): boolean {
  return travel >= SWITCHER_OPEN_TRAVEL || (travel >= FLICK_MIN_TRAVEL && velocity >= FLICK_SPEED);
}

export type HeaderSwipeFollow = {
  /** A swipe up started on the header. */
  start(): void;
  /** Upward travel in px, never negative. */
  move(travel: number): void;
  /** Released (`open`) or cancelled / too short (springs back). */
  end(open: boolean): void;
};

export type HeaderSwipe = {
  onPointerDown(event: PointerEvent<HTMLElement>): void;
  onPointerMove(event: PointerEvent<HTMLElement>): void;
  onPointerUp(event: PointerEvent<HTMLElement>): void;
  onPointerCancel(event: PointerEvent<HTMLElement>): void;
  onClickCapture(event: MouseEvent<HTMLElement>): void;
};

type Drag = { pointer: number; x: number; y: number; lastY: number; lastAt: number; speed: number; active: boolean };

/** A swipe up that starts on the header and only there. The chat's own scroll
 * never starts it, and a sideways or downward move leaves the press alone. */
export function useHeaderSwipe(follow: HeaderSwipeFollow): HeaderSwipe {
  const drag = useRef<Drag>();
  const swallowClick = useRef(false);
  const latest = useRef(follow);
  latest.current = follow;
  // Handlers read refs only, so one object serves every render.
  return useMemo<HeaderSwipe>(() => ({
    onPointerDown(event) {
      if (event.button !== 0 || event.isPrimary === false) return;
      swallowClick.current = false;
      const now = performance.now();
      drag.current = {
        pointer: event.pointerId, x: event.clientX, y: event.clientY,
        lastY: event.clientY, lastAt: now, speed: 0, active: false,
      };
    },
    onPointerMove(event) {
      const start = drag.current;
      if (!start || start.pointer !== event.pointerId) return;
      const up = start.y - event.clientY;
      const across = Math.abs(event.clientX - start.x);
      if (!start.active) {
        if (Math.max(Math.abs(up), across) < START_SLOP) return;
        if (up <= 0 || across > up) {
          drag.current = undefined;
          return;
        }
        start.active = true;
        swallowClick.current = true;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        latest.current.start();
      }
      const now = performance.now();
      const elapsed = now - start.lastAt;
      if (elapsed > 0) start.speed = (start.lastY - event.clientY) / elapsed;
      start.lastY = event.clientY;
      start.lastAt = now;
      latest.current.move(Math.max(0, up));
    },
    onPointerUp(event) {
      const start = drag.current;
      if (!start || start.pointer !== event.pointerId) return;
      drag.current = undefined;
      if (!start.active) return;
      const speed = performance.now() - start.lastAt > FLICK_WINDOW ? 0 : start.speed;
      latest.current.end(opensSwitcher(Math.max(0, start.y - event.clientY), speed));
    },
    onPointerCancel() {
      const start = drag.current;
      drag.current = undefined;
      if (start?.active) latest.current.end(false);
    },
    onClickCapture(event) {
      // The click that ends a swipe is not a tap.
      if (!swallowClick.current) return;
      swallowClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  }), []);
}
