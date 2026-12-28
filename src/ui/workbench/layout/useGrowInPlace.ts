import { useLayoutEffect, useRef, type RefObject } from "react";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";
import { drawAlong, edgeMoved } from "./edgeMoves";

export const GROW_MS = 280;
/** Soft settle on the compositor. */
export const GROW_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

/** The width a moving pane will have in the end, for what must give way before it. */
const MOTION_END = "--side-motion-end";

export const isCalm = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function standStill(content: HTMLElement | null) {
  if (!content) return;
  delete content.dataset.sideMotion;
  content.style.removeProperty(MOTION_END);
}

/**
 * Transitions a right-rail pane between its place and the whole centre.
 * Content lays out at its final size first, then only compositor properties
 * (transform/opacity) move while `beginMovement()` pauses background churn so
 * every frame stays well under 16 ms.
 */
export function useGrowInPlace(
  slot: RefObject<HTMLElement | null>,
  grows: boolean,
  large: boolean,
) {
  const motion = useRef<Animation | null>(null);
  const releaseMovement = useRef<(() => void) | null>(null);
  const stopDraw = useRef<(() => void) | null>(null);
  const was = useRef<boolean | null>(null);
  const centre = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const node = slot.current;
    const content = node?.closest<HTMLElement>(".lens-tiled-content");
    const side = node?.closest<HTMLElement>(".lens-tiled-side");
    const finishMovement = () => {
      stopDraw.current?.();
      stopDraw.current = null;
      releaseMovement.current?.();
      releaseMovement.current = null;
    };
    if (!node || !content || !side) {
      motion.current?.cancel();
      motion.current = null;
      finishMovement();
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
      finishMovement();
      standStill(content);
      if (grows && large) node.dataset.inPlace = "large";
      else delete node.dataset.inPlace;
      edgeMoved("place", "draw");
    };
    const pulled = content.dataset.sideMotion === "pulled";
    const now = node.getBoundingClientRect().width;
    node.style.width = "";
    if (
      before === null ||
      before === large ||
      !grows ||
      isCalm() ||
      typeof node.animate !== "function"
    ) {
      running?.cancel();
      settle();
      return;
    }
    const place = side.getBoundingClientRect().width;
    const all = content.clientWidth;
    const from = running || pulled ? now : large ? place : all;
    const to = large ? all : place;
    const delta = Math.abs(to - from);
    running?.cancel();
    if (delta < 1) {
      settle();
      return;
    }
    const direction = large ? "growing" : "shrinking";
    node.dataset.inPlace = direction;
    content.dataset.sideMotion = direction;
    content.style.setProperty(MOTION_END, `${Math.round(to)}px`);
    finishMovement();
    releaseMovement.current = beginMovement();
    // Content is already at its final width; move only transform + opacity on GPU.
    const shift = Math.round(Math.min(delta * 0.14, 48));
    const keyframes = large
      ? [
          { transform: `translateX(${shift}px)`, opacity: 0.72 },
          { transform: "translateX(0)", opacity: 1 },
        ]
      : [
          { transform: `translateX(-${shift}px)`, opacity: 0.82 },
          { transform: "translateX(0)", opacity: 1 },
        ];
    const next = node.animate(keyframes, { duration: GROW_MS, easing: GROW_EASING });
    motion.current = next;
    stopDraw.current = drawAlong();
    next.onfinish = () => {
      if (motion.current === next) settle();
    };
    next.oncancel = () => {
      if (motion.current === next) finishMovement();
    };
  }, [grows, large, slot]);

  useLayoutEffect(
    () => () => {
      motion.current?.cancel();
      motion.current = null;
      stopDraw.current?.();
      stopDraw.current = null;
      releaseMovement.current?.();
      releaseMovement.current = null;
      standStill(centre.current);
    },
    [],
  );
}
