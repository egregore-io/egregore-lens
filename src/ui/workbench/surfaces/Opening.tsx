import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CameraArt, type CameraHandle } from "./CameraArt";
import { type DesktopOpening, REPLAY_OPENING } from "./firstChatIntro";
import { readThemingRecord } from "@/lib/themingStore";
import { openingSoundOn, playOpeningSound } from "./openingSound";
import { longestWait, openingTiming, settleLimit, settleTime, shortTiming } from "./openingTiming";

const motionQuery = "(prefers-reduced-motion: reduce)";
const useShortReturn = false;
const slowFrameMs = 30;

type Play = NonNullable<DesktopOpening> | "replay";

function visible(element: HTMLElement) {
  return !element.closest("[hidden], [inert]") && element.getClientRects().length > 0 &&
    (element.checkVisibility?.({ visibilityProperty: true }) ?? true);
}

// The owners of the content declare readiness. A tiled root by itself
// can be painted several frames before its lazy children even mount.
const anyVisible = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).some(visible);

// What stands beside the page keeps its place and fills it later: nobody waits for it.
const besides = ".lens-tiled-side, .lens-tiled-dock";
const beside = (node: Node) => Boolean((node instanceof Element ? node : node.parentElement)?.closest(besides));

function workspaceReady() {
  if (!anyVisible("[data-lens-opening-ready], [data-lens-opening-pane]") ||
      Array.from(document.querySelectorAll<HTMLElement>("[data-lens-opening-pending]")).some(part => !beside(part) && visible(part))) return false;
  for (const section of document.querySelectorAll<HTMLElement>("[data-lens-opening-agents]")) {
    if (visible(section) && !section.querySelector("[data-lens-opening-roster]")) return false;
  }
  return true;
}

/** From the first moment of the window until its first screen is complete, there is only this. */
export function OpeningHost({ initial }: { initial: DesktopOpening }) {
  const [play, setPlay] = useState<Play | null>(initial);
  useEffect(() => {
    function replay() {
      if (!window.matchMedia(motionQuery).matches) setPlay("replay");
    }
    window.addEventListener(REPLAY_OPENING, replay);
    return () => window.removeEventListener(REPLAY_OPENING, replay);
  }, []);
  return play && createPortal(<Opening key={play} play={play} finish={setPlay} />, document.body);
}

/** The mark of the rail is away while it moves over the page. */
const railMark = (away: boolean) => document.querySelectorAll(".lens-rail-mark").forEach((mark) => mark.toggleAttribute("data-mark-away", away));

function Opening({ play, finish }: { play: Play; finish: (value: null) => void }) {
  const later = play === "later";
  const art = useRef<CameraHandle>(null);
  const overlay = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const media = window.matchMedia(motionQuery);
    let raf = 0;
    let stopped = false;
    let lean = false;
    const short = later && useShortReturn;
    const timing = short ? shortTiming : openingTiming;
    // Where the picture waits while the page is not ready.
    const waitAt = short ? timing.shutter - .001 : openingTiming.wait;
    // With reduced motion, or without the opening, one still picture covers the loading.
    const quiet = play !== "replay" && !readThemingRecord().appearance.openingAnimation;
    let still = media.matches || quiet;
    let hurry = false;
    let changed = true;
    let changedAt = 0;
    let readyAt: number | null = null;
    // Parts that come in late are seen here, also those that nobody declared.
    const parts = new MutationObserver(changes => { changed ||= changes.some(change => !beside(change.target)); });
    parts.observe(document.body, { childList: true, subtree: true, characterData: true });
    // Every part is there, and nothing more has come in for a moment.
    function complete(elapsed: number) {
      if (changed) changedAt = elapsed;
      changed = false;
      if (!workspaceReady()) readyAt = null;
      // It is painted once before it counts.
      else if (readyAt === null) readyAt = elapsed;
      else return elapsed - changedAt >= settleTime || elapsed - readyAt >= settleLimit;
      return false;
    }
    let released = play === "replay";
    let holding = false;
    let resized = false;
    function resize() {
      resized = true;
      if (released) measureTarget();
    }
    let mark: DOMRect | null = null;
    let moving = false;
    function measureTarget() {
      if (play === "replay") return;
      const target = document.querySelector(later ? ".lens-rail-mark svg" :
        "[data-lens-opening-ready] [data-lens-opening-mark]");
      const rect = target?.getBoundingClientRect();
      mark = rect?.width && rect.height && rect.right > 0 && rect.left < window.innerWidth &&
        rect.bottom > 0 && rect.top < window.innerHeight ? rect : null;
    }
    let hold = 0;
    const start = performance.now();
    let last = start;
    const sound = short || still || !openingSoundOn() ? null : playOpeningSound(start);
    function skip(ended = false) {
      if (stopped) return;
      stopped = true;
      if (later) railMark(false);
      cancelAnimationFrame(raf);
      parts.disconnect();
      finish(null);
      if (ended === true) sound?.end();
      else sound?.stop();
    }
    function frame(now: number) {
      if (stopped || !art.current) return skip();
      const elapsed = Math.max(0, (now - start) / 1000);
      if (elapsed - hold < timing.shutter && now - last > slowFrameMs) lean = true;
      last = now;
      try {
        if (!released) {
          // A broken page is shown at once, and a missing part is not waited for for ever.
          const ready = elapsed >= longestWait || anyVisible("[data-lens-opening-failed]") || complete(elapsed);
          // Keep checking right up to the shutter in case a tab is replaced.
          if (ready && (elapsed >= waitAt || still || hurry)) {
            if (still || hurry) return skip();
            released = true;
            if (holding) hold = elapsed - waitAt;
            sound?.release(hold);
            overlay.current?.removeAttribute("data-waiting");
            measureTarget();
          }
          if (!released && (elapsed >= waitAt || still)) {
            if (!holding || resized) {
              sound?.hold();
              if (!quiet) overlay.current?.setAttribute("data-waiting", "true");
              // Paint the pieces once. CSS owns their breathing while startup
              // work can keep this thread busy.
              art.current.draw(waitAt, lean, null, short ? 0 : undefined, true, later);
              holding = true;
              resized = false;
            }
            raf = requestAnimationFrame(frame);
            return;
          }
        }
        const seconds = Math.max(holding ? waitAt : 0, elapsed - hold);
        if (seconds >= timing.end) return skip(true);
        if (!moving && seconds >= timing.transition) {
          moving = true;
          measureTarget();
          if (later && overlay.current) overlay.current.style.pointerEvents = "none";
          overlay.current?.setAttribute("data-moving", "true");
          if (later) railMark(true);
        }
        art.current.draw(seconds, lean, mark, short ? hold : undefined, false, later);
      } catch {
        // A missing canvas or graphics context must never block the workbench.
        return skip();
      }
      raf = requestAnimationFrame(frame);
    }
    if (released) sound?.release(0);
    window.addEventListener("resize", resize);
    // First boot keeps focus in the composer, but input belongs to the
    // opening through the final frame. Do not let it activate the page.
    function consume(event: Event) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    // Who is in a hurry gets the page as soon as it is complete, and not a half one.
    function press() {
      hurry = true;
      if (released) skip();
    }
    const input = play === "first" ? consume : press;
    const events = play === "first"
      ? ["pointerdown", "pointerup", "click", "dblclick", "contextmenu", "keydown", "keyup", "beforeinput"]
      : ["pointerdown", "keydown"];
    for (const event of events) window.addEventListener(event, input, true);
    function calm() {
      if (!media.matches) return;
      if (released) return skip();
      still = true;
      sound?.stop();
    }
    media.addEventListener("change", calm);
    frame(start);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      parts.disconnect();
      media.removeEventListener("change", calm);
      window.removeEventListener("resize", resize);
      for (const event of events) window.removeEventListener(event, input, true);
      sound?.stop();
    };
  }, [finish, later, play]);
  return <div ref={overlay} data-lens-opening={play} style={{ position: "fixed", inset: 0, zIndex: 2147483647, overflow: "hidden" }}>
    <CameraArt ref={art} />
  </div>;
}
