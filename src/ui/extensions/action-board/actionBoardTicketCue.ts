// The cue "this opened over there" (Operator approved mock-ups revision 3
// screen 12, revision 4 screens 21 to 23): an outline lifts off what was clicked
// and travels to where the ticket went (the rail's tab, or the pop-up), in
// under 300 ms. With reduced motion nothing travels. It listens to the one
// hook every open publishes (subscribeTicketOpenCue) and draws with the
// DOM only, once per window however many boards are mounted.
import { useEffect } from "react";
import { subscribeTicketOpenCue, type TicketOpenCue } from "./actionBoardTicketOpen";

export const CUE_MS = 280;

let users = 0;
let stop: (() => void) | null = null;

/** Keep the cue drawn while any board, widget or rail is mounted. */
export function useTicketOpenCue(): void {
  useEffect(() => {
    users += 1;
    if (users === 1) stop = subscribeTicketOpenCue(drawCue);
    return () => {
      users -= 1;
      if (users === 0) {
        stop?.();
        stop = null;
      }
    };
  }, []);
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function destinationOf(cue: TicketOpenCue): Element | null {
  const surface = cue.surfaceId ? document.querySelector(`[data-surface-id="${CSS.escape(cue.surfaceId)}"]`) : null;
  return surface ?? (cue.target === "rail" ? document.querySelector('[data-region="right"]') : null);
}

// The cue in flight: a second open cancels it (no two cues racing).
let current: { animation: Animation; ghost: HTMLElement } | null = null;
let pending = 0;

export function cancelCue(): void {
  cancelAnimationFrame(pending);
  pending = 0;
  current?.animation.cancel();
  current?.ghost.remove();
  current = null;
}

/**
 * Smooth at 60 fps with a long list on screen (hand check "the
 * animation is stuttering"): one element, sized once to the destination,
 * animates only transform and opacity, so the compositor runs it with no
 * layout or paint per frame. A filled shape, not a border, so the scale does
 * not thin its edges.
 */
export function drawCue(cue: TicketOpenCue): void {
  cancelCue();
  // The pop-up grows out of what was clicked by itself (useOutOf).
  if (cue.target === "popup") return;
  const from = cue.from;
  if (!from || !from.isConnected || reducedMotion() || typeof document.body.animate !== "function") return;
  const start = from.getBoundingClientRect();
  if (!start.width || !start.height) return;
  // The destination is drawn after this commit: measure it on the next frame.
  pending = requestAnimationFrame(() => {
    pending = 0;
    const target = destinationOf(cue);
    const rect = target?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    const end = { left: rect.left, top: rect.top, width: rect.width, height: Math.min(rect.height, window.innerHeight) };
    const ghost = document.createElement("div");
    ghost.className = "lens-ticket-cue";
    ghost.dataset.target = cue.target;
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.cssText = `left:${end.left}px;top:${end.top}px;width:${end.width}px;height:${end.height}px`;
    document.body.append(ghost);
    const from = `translate(${start.left - end.left}px, ${start.top - end.top}px) scale(${start.width / end.width}, ${start.height / end.height})`;
    const animation = ghost.animate(
      [{ transform: from, opacity: 0.9 }, { opacity: 0.55, offset: 0.6 }, { transform: "none", opacity: 0 }],
      { duration: CUE_MS, easing: "cubic-bezier(.2,.7,.2,1)", fill: "forwards" },
    );
    current = { animation, ghost };
    const remove = () => {
      ghost.remove();
      if (current?.ghost === ghost) current = null;
    };
    animation.onfinish = remove;
    animation.oncancel = remove;
  });
}
