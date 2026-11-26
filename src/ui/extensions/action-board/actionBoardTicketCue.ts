// The cue "this opened over there" (Earl approved 2026-11-25, mock-ups v3
// screen 12, v4 screens 21 to 23): an outline lifts off what was clicked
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
  if (cue.target === "popup") return document.querySelector(".lens-ticket-popup");
  const surface = cue.surfaceId ? document.querySelector(`[data-surface-id="${CSS.escape(cue.surfaceId)}"]`) : null;
  return surface ?? (cue.target === "rail" ? document.querySelector('[data-region="right"]') : null);
}

export function drawCue(cue: TicketOpenCue): void {
  const from = cue.from;
  if (!from || !from.isConnected || reducedMotion() || typeof document.body.animate !== "function") return;
  const start = from.getBoundingClientRect();
  if (!start.width || !start.height) return;
  // The destination is drawn after this commit: measure it on the next frames.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const target = destinationOf(cue);
    const end = target?.getBoundingClientRect();
    if (!end || !end.width || !end.height) return;
    const ghost = document.createElement("div");
    ghost.className = "lens-ticket-cue";
    ghost.dataset.target = cue.target;
    ghost.setAttribute("aria-hidden", "true");
    document.body.append(ghost);
    const box = (rect: DOMRect | DOMRectReadOnly) => ({
      left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${Math.min(rect.height, window.innerHeight)}px`,
    });
    const animation = ghost.animate(
      [{ ...box(start), opacity: 0.9 }, { opacity: 0.6, offset: 0.6 }, { ...box(end), opacity: 0 }],
      { duration: CUE_MS, easing: "cubic-bezier(.2,.7,.2,1)", fill: "forwards" },
    );
    const remove = () => ghost.remove();
    animation.onfinish = remove;
    animation.oncancel = remove;
  }));
}
