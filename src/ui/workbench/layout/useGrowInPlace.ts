import { useLayoutEffect, useRef, type RefObject } from "react";

export const GROW_MS = 520;
/** Soft at both ends. */
export const GROW_EASING = "cubic-bezier(0.4, 0.02, 0.22, 1)";

/** The width a moving pane will have in the end, for what must give way before it. */
const MOTION_END = "--side-motion-end";

export const isCalm = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function standStill(content: HTMLElement | null) {
  if (!content) return;
  delete content.dataset.sideMotion;
  content.style.removeProperty(MOTION_END);
}

/**
 * Moves a right-rail pane between its place and the whole centre. The pane is
 * the same mounted element all the way: only its width changes, so it lays
 * itself out for every width on the way. Turning round starts from where it is.
 */
export function useGrowInPlace(slot: RefObject<HTMLElement | null>, grows: boolean, large: boolean) {
  const motion = useRef<Animation | null>(null);
  const was = useRef<boolean | null>(null);
  // The centre it moves in. It outlives the pane, which can come later and go first.
  const centre = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const node = slot.current;
    const content = node?.closest<HTMLElement>(".lens-tiled-content");
    const side = node?.closest<HTMLElement>(".lens-tiled-side");
    if (!node || !content || !side) {
      motion.current?.cancel();
      motion.current = null;
      was.current = null;
      standStill(centre.current);
      return;
    }
    centre.current = content;
    const before = was.current;
    was.current = grows ? large : null;
    const running = motion.current;
    motion.current = null;
    const settle = () => {
      motion.current = null;
      standStill(content);
      if (grows && large) node.dataset.inPlace = "large";
      else delete node.dataset.inPlace;
    };
    // Let go of its edge, it goes on from the width it was pulled to.
    const pulled = content.dataset.sideMotion === "pulled";
    const now = node.getBoundingClientRect().width;
    node.style.width = "";
    if (before === null || before === large || !grows || isCalm() || typeof node.animate !== "function") {
      running?.cancel();
      settle();
      return;
    }
    const place = side.getBoundingClientRect().width;
    const all = content.clientWidth;
    const from = running || pulled ? now : large ? place : all;
    const to = large ? all : place;
    running?.cancel();
    if (Math.abs(from - to) < 1) {
      settle();
      return;
    }
    const direction = large ? "growing" : "shrinking";
    node.dataset.inPlace = direction;
    content.dataset.sideMotion = direction;
    content.style.setProperty(MOTION_END, `${Math.round(to)}px`);
    const next = node.animate(
      [{ width: `${from}px` }, { width: `${to}px` }],
      { duration: GROW_MS, easing: GROW_EASING },
    );
    motion.current = next;
    next.onfinish = () => { if (motion.current === next) settle(); };
  }, [grows, large, slot]);
  useLayoutEffect(() => () => {
    motion.current?.cancel();
    motion.current = null;
    standStill(centre.current);
  }, []);
}
