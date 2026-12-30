import { useEffect, useRef, useState, type RefObject } from "react";
import { wantsStill } from "../playing";
import type { WiresHandle } from "./Wires";

/** How far the sheets are apart before they spread. */
export const TIGHT = 34;
/** Milliseconds: the stack rests, spreads, and the two screens rise out of it and turn to the reader. */
const REST = 450, SPREADS = 1000, WAITS = 350, TURNS = 2200, LATER = 160;
/** `lie`: how the sheets lie meanwhile. `dark`: only the stack can be seen. `stands`: which screen already shows what is in it. */
export type Phase = Readonly<{ lie: "tight" | "spread" | "whole"; dark: boolean; stands: readonly [boolean, boolean] }>;
const FIRST: Phase = { lie: "tight", dark: true, stands: [false, false] };

type Refs = Readonly<{ stage: RefObject<HTMLElement | null>; chat: RefObject<HTMLElement | null>; terminal: RefObject<HTMLElement | null>; wires: RefObject<WiresHandle | null> }>;
/** The two screens are the outermost sheets first. The stack spreads, they rise out of it and become what stands beside it. */
export function useOpening(opening: boolean, scale: number, sheet: readonly [number, number], gap: number, small: number, { stage, chat, terminal, wires }: Refs, done: () => void): Phase | null {
  const [phase, setPhase] = useState<Phase>(FIRST), size = useRef({ scale, sheet, gap, small }), ready = scale > 0, ended = useRef(done);
  size.current = { scale, sheet, gap, small }; ended.current = done;
  useEffect(() => {
    if (!opening || !ready) return;
    const screens = [chat.current, terminal.current], root = stage.current, space = root?.querySelector(".kbo-space");
    if (!root || !space || screens.some(screen => !screen?.animate) || wantsStill()) { ended.current(); return; }
    setPhase(FIRST);
    const origin = root.getBoundingClientRect(), area = space.getBoundingClientRect(), goals = screens.map(screen => screen!.getBoundingClientRect()), count = root.querySelectorAll(".kbo-plate").length;
    const { scale: whole, sheet: [wide, high], gap: spread } = size.current, k = whole * size.current.small, w = wide * k, h = high * k, x = area.left - origin.left + (area.width - w) / 2, middle = area.top - origin.top + area.height / 2;
    const lies = (side: number, gap: number): Keyframe => ({ transform: `translate(${x}px, ${middle + side * ((count - 1) / 2 + 1) * gap * .819 * k - h / 2}px) rotateX(55deg) rotateZ(-23deg)`, width: `${w}px`, height: `${h}px`, borderRadius: `${24 * k}px` });
    const stands = (goal: DOMRect): Keyframe => ({ transform: `translate(${goal.left - origin.left}px, ${goal.top - origin.top}px) rotateX(0deg) rotateZ(0deg)`, width: `${goal.width}px`, height: `${goal.height}px`, borderRadius: "20px" });
    const moves = screens.map((screen, index) => {
      const side = index ? 1 : -1, all = REST + SPREADS + WAITS + TURNS + index * LATER, at = (ms: number) => ms / all;
      screen!.setAttribute("data-sheet", "");
      return screen!.animate([{ ...lies(side, TIGHT), offset: 0 }, { ...lies(side, TIGHT), offset: at(REST), easing: "cubic-bezier(.3,0,.1,1)" }, { ...lies(side, spread), offset: at(REST + SPREADS) }, { ...lies(side, spread), offset: at(REST + SPREADS + WAITS + index * LATER), easing: "cubic-bezier(.45,0,.1,1)" }, { ...stands(goals[index]), offset: 1 }], { duration: all, fill: "forwards" });
    });
    const later = [
      setTimeout(() => setPhase(now => ({ ...now, lie: "spread" })), REST),
      setTimeout(() => setPhase(now => ({ ...now, lie: "whole" })), REST + SPREADS + 500),
      setTimeout(() => { setPhase(now => ({ ...now, dark: false })); wires.current?.follow(1400); }, REST + SPREADS + WAITS + TURNS * .62),
      ...[0, 1].map(index => setTimeout(() => setPhase(now => ({ ...now, stands: index ? [now.stands[0], true] : [true, now.stands[1]] })), REST + SPREADS + WAITS + index * LATER + TURNS * .5)),
    ];
    let on = true;
    void moves[1].finished.then(() => { if (on) ended.current(); }, () => {});
    // Any press or key ends it.
    const end = (event: Event) => { if (!(event instanceof KeyboardEvent && event.key === "Tab")) ended.current(); };
    document.addEventListener("pointerdown", end, true); document.addEventListener("keydown", end, true);
    return () => {
      on = false; later.forEach(clearTimeout); moves.forEach(move => move.cancel()); screens.forEach(screen => screen!.removeAttribute("data-sheet"));
      document.removeEventListener("pointerdown", end, true); document.removeEventListener("keydown", end, true);
    };
  }, [opening, ready, stage, chat, terminal, wires]);
  return opening ? phase : null;
}
const SEEN = "lens.knowledge.overview-opened";
export const openingSeen = (): boolean => { try { return localStorage.getItem(SEEN) !== null; } catch { return true; } };
export const rememberOpening = () => { try { localStorage.setItem(SEEN, "1"); } catch { /* Then it plays again next time. */ } };
