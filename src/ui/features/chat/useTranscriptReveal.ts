import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { BOTTOM_ROUNDING_PX } from "./lens-copilot/components/chatScrollPhysics";

type Phase = "covered" | "revealing" | "shown";
/** A chat that is ready by then is shown at once: no skeleton for a moment, and nothing to fade. */
const SOON_MS = 150;

function geometry(view: HTMLElement): string | null {
  if (!view.clientHeight || view.hasAttribute("data-transcript-deferred") ||
      view.hasAttribute("data-transcript-restoring") ||
      view.querySelector("[data-virtual-unmeasured], [data-markdown-pending]")) return null;
  for (const image of view.querySelectorAll("img")) {
    if (!image.complete && !image.clientHeight) return null;
  }
  const { scrollHeight, scrollTop, clientHeight } = view;
  if (!view.hasAttribute("data-transcript-detached") && scrollHeight - scrollTop - clientHeight > BOTTOM_ROUNDING_PX) return null;
  const column = view.firstElementChild;
  return [scrollHeight, scrollTop, clientHeight, view.clientWidth, column?.childElementCount,
    column?.lastElementChild?.getBoundingClientRect().top].join("/");
}

/** One skeleton lifecycle for both hydration and a mounted, measuring transcript. */
export function useTranscriptReveal(
  chrome: RefObject<HTMLElement | null>, chatId: string, paintKey: string | undefined,
  ready: boolean, fallback: boolean, alreadyVisible: boolean, refreshPending = false,
): { phase: Phase; soon: boolean } {
  // A committed refresh unlocks sampling without restarting the 600 ms deadline.
  const waiting = useRef(refreshPending);
  useLayoutEffect(() => { waiting.current = refreshPending; }, [refreshPending]);
  const [hidden, setHidden] = useState(false);
  const [state, setState] = useState(() => ({
    chatId, paintKey, ready, fallback, phase: ((!alreadyVisible && paintKey !== undefined) || (!ready && fallback) ? "covered" : "shown") as Phase,
    since: performance.now(), waited: !ready,
  }));
  const changed = state.chatId !== chatId || state.paintKey !== paintKey;
  let phase = state.phase;
  if (changed || state.ready !== ready || (!ready && state.fallback !== fallback)) {
    phase = paintKey !== undefined || (!ready && fallback) ? "covered"
      : !changed && ready && phase === "covered" ? "revealing" : "shown";
    const anew = changed && state.ready && ready;
    setState({ chatId, paintKey, ready, fallback, phase,
      since: anew ? performance.now() : state.since, waited: !anew && (state.waited || !ready) });
  }

  useLayoutEffect(() => {
    const panel = chrome.current?.parentElement;
    if (!panel || paintKey === undefined) return;
    const observer = new ResizeObserver(() => {
      const gone = !panel.clientHeight || !panel.clientWidth;
      setHidden(gone);
      if (gone) setState(old => old.phase === "covered" ? old : { ...old, phase: "covered", since: performance.now(), waited: false });
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [chrome, paintKey]);

  useLayoutEffect(() => {
    if (!ready || phase === "shown" || (hidden && paintKey !== undefined)) return;
    if (phase === "revealing") {
      const timer = window.setTimeout(() => setState(old => ({ ...old, phase: "shown" })), 170);
      return () => window.clearTimeout(timer);
    }
    const panel = chrome.current?.parentElement;
    let frame = 0;
    let previous: string | null = null;
    const reveal = () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(deadline);
      setState(old => ({ ...old, phase: !old.waited && performance.now() - old.since < SOON_MS ? "shown" : "revealing" }));
    };
    const sample = () => {
      const view = panel?.querySelector<HTMLElement>("[data-lens-copilot-messages]");
      const next = view && !waiting.current ? geometry(view) : null;
      if (next !== null && next === previous) return reveal();
      previous = next;
      frame = window.requestAnimationFrame(sample);
    };
    const deadline = window.setTimeout(reveal, 600);
    frame = window.requestAnimationFrame(sample);
    return () => {
      window.clearTimeout(deadline);
      window.cancelAnimationFrame(frame);
    };
  }, [chatId, chrome, hidden, paintKey, phase, ready]);
  return { phase, soon: !state.waited };
}

/**
 * The ordinary skeleton has a short deadline, even for stale cached rows.
 * The desktop opening can still cover that panel while this visit refreshes
 * and the virtual list restores its reading position. Never defer loading or
 * change the panel's own reveal, even if the user dismisses the opening.
 */
export function useTranscriptOpening(
  chrome: RefObject<HTMLElement | null>, chatId: string, paintKey: string | undefined,
  hydrated: boolean, rowCount: number, tailKey: string | undefined,
) {
  useLayoutEffect(() => {
    const panel = chrome.current?.parentElement;
    const opening = panel?.ownerDocument.querySelector("[data-lens-opening]");
    if (!panel || !opening) return;
    let frame = 0;
    let previous: string | null = null;
    const ready = () => {
      delete panel.dataset.lensOpeningPending;
      panel.dataset.lensOpeningChat = "ready";
    };
    function sample() {
      if (!opening?.isConnected) return;
      const view = panel?.querySelector<HTMLElement>("[data-lens-copilot-messages]");
      const next = view ? geometry(view) : null;
      if (next !== null && previous === next) return ready();
      previous = next;
      frame = window.requestAnimationFrame(sample);
    }
    panel.dataset.lensOpeningPending = "";
    if (hydrated) {
      if (!rowCount) ready();
      else frame = window.requestAnimationFrame(sample);
    }
    return () => {
      window.cancelAnimationFrame(frame);
      delete panel.dataset.lensOpeningPending;
      delete panel.dataset.lensOpeningChat;
    };
  }, [chrome, chatId, paintKey, hydrated, rowCount, tailKey]);
}
