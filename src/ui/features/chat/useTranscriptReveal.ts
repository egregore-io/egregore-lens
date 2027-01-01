import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isMovementActive, subscribeMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { chatStillFits, forgetChatStill, keepChatStill, keptChatStill, type KeptChatStill } from "./keptChatStills";
import { BOTTOM_ROUNDING_PX } from "./lens-copilot/components/chatScrollPhysics";

type Phase = "covered" | "revealing" | "shown";
/** A chat that is ready by then is shown at once: no skeleton for a moment, and nothing to fade. */
const SOON_MS = 150;
/** So long the still of a chat may stand in for rows that do not come. */
const STILL_LASTS_MS = 4000;
/** A little longer than the longest one: the corner button that becomes a chat. */
const LONGEST_GLIDE_MS = 420;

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

const plainPhase = (paintKey: string | undefined, ready: boolean, fallback: boolean): Phase =>
  paintKey !== undefined || (!ready && fallback) ? "covered" : "shown";

/** What the panel says about the still of its own chat. */
export type OwnStill = {
  /** Which chat, seen by whom. Null while that is not proven: no still is shown and none is kept. */
  key: string | null;
  /** Earlier messages can still come in. */
  more: boolean;
  /** The reader sent something meanwhile: the rows are wanted at once. */
  sent: boolean;
};

/** The rows are there, and reach as far as they did in the still. */
function reaches(view: HTMLElement, still: KeptChatStill, more: boolean): boolean {
  if (!view.querySelector("[data-reading-row]")) return false;
  if (!more) return true;
  return still.full ? view.scrollHeight > view.clientHeight
    : (view.firstElementChild?.getBoundingClientRect().height ?? 0) >= still.rowsHeight - 2;
}

/** One skeleton lifecycle for both hydration and a mounted, measuring transcript. */
export function useTranscriptReveal(
  chrome: RefObject<HTMLElement | null>, chatId: string, paintKey: string | undefined,
  ready: boolean, fallback: boolean, alreadyVisible: boolean, refreshPending = false, own?: OwnStill,
): { phase: Phase; soon: boolean; still: KeptChatStill | null } {
  // A committed refresh unlocks sampling without restarting the 600 ms deadline.
  const waiting = useRef(refreshPending);
  useLayoutEffect(() => { waiting.current = refreshPending; }, [refreshPending]);
  const now = useRef(own);
  useLayoutEffect(() => { now.current = own; });
  const [hidden, setHidden] = useState(false);
  const [state, setState] = useState(() => {
    const still = !alreadyVisible && own?.key ? keptChatStill(own.key) : null;
    return {
      chatId, view: own?.key, paintKey, ready, fallback, still,
      phase: (still ? "covered" : plainPhase(alreadyVisible ? undefined : paintKey, ready, fallback)) as Phase,
      since: performance.now(), waited: !ready,
    };
  });
  const changed = state.chatId !== chatId || state.paintKey !== paintKey;
  let { phase, still } = state;
  // Seen by somebody else, or no longer proven: the still goes before anything is painted.
  const stranger = still !== null && state.view !== own?.key;
  if (changed || stranger || state.ready !== ready || (!ready && state.fallback !== fallback)) {
    if (state.chatId !== chatId || stranger) still = null;
    phase = still ? "covered"
      : !changed && ready && phase === "covered" && paintKey === undefined ? "revealing" : plainPhase(paintKey, ready, fallback);
    const anew = changed && state.ready && ready;
    setState({ chatId, view: state.view, paintKey, ready, fallback, still, phase,
      since: anew ? performance.now() : state.since, waited: !anew && (state.waited || !ready) });
  }

  // The still goes, also when its rows never come: then the chat stands there as if there had been none.
  const leaveStill = useRef((_rowsStand: boolean) => {});
  leaveStill.current = rowsStand => {
    if (!state.still) return;
    if (own?.key) forgetChatStill(own.key);
    setState(old => old.still ? { ...old, still: null,
      phase: rowsStand && old.ready ? "shown" : plainPhase(old.paintKey, old.ready, old.fallback) } : old);
  };
  useLayoutEffect(() => {
    const panel = chrome.current?.parentElement;
    if (!still || !panel) return;
    if (!chatStillFits(still, panel)) return leaveStill.current(false);
    // Who scrolls wants the rows themselves, as soon as there are any.
    const moves = () => { if (panel.querySelector("[data-lens-copilot-messages] [data-reading-row]")) leaveStill.current(true); };
    const resized = () => leaveStill.current(false);
    const late = window.setTimeout(resized, STILL_LASTS_MS);
    panel.addEventListener("wheel", moves, { passive: true });
    panel.addEventListener("touchmove", moves, { passive: true });
    window.addEventListener("resize", resized, { passive: true });
    return () => {
      window.clearTimeout(late);
      panel.removeEventListener("wheel", moves);
      panel.removeEventListener("touchmove", moves);
      window.removeEventListener("resize", resized);
    };
  }, [chrome, still]);

  const sent = own?.sent === true;
  useLayoutEffect(() => { if (sent && still) leaveStill.current(true); }, [sent, still]);

  const complete = useRef(false);
  useLayoutEffect(() => { complete.current = ready && phase === "shown"; });
  // A panel that was seen as two different people may still hold rows of the first: it leaves no still.
  const seenBy = useRef<{ chatId: string; key: string | null; mixed: boolean }>({ chatId, key: null, mixed: false });
  useLayoutEffect(() => {
    const before = seenBy.current;
    const key = own?.key ?? null;
    if (before.chatId !== chatId) seenBy.current = { chatId, key, mixed: false };
    else if (key !== null && before.key !== null && key !== before.key) before.mixed = true;
    else before.key ??= key;
  });
  useLayoutEffect(() => {
    const panel = chrome.current?.parentElement;
    return () => {
      if (panel && now.current?.key) keepChatStill(now.current.key, panel, complete.current && !seenBy.current.mixed);
    };
  }, [chrome]);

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
      if (still) return leaveStill.current(true);
      setState(old => ({ ...old, phase: !old.waited && performance.now() - old.since < SOON_MS ? "shown" : "revealing" }));
    };
    const sample = () => {
      const view = panel?.querySelector<HTMLElement>("[data-lens-copilot-messages]");
      const comesIn = view && still && !reaches(view, still, now.current?.more === true);
      const next = view && !waiting.current && !comesIn ? geometry(view) : null;
      if (next !== null && next === previous) return reveal();
      previous = next;
      frame = window.requestAnimationFrame(sample);
    };
    const deadline = still ? undefined : window.setTimeout(reveal, 600);
    frame = window.requestAnimationFrame(sample);
    return () => {
      window.clearTimeout(deadline);
      window.cancelAnimationFrame(frame);
    };
  }, [chatId, chrome, hidden, paintKey, phase, ready, still]);
  return { phase, soon: !state.waited, still };
}

/**
 * Something already stands where the rows will be, so building them waits: for the first picture, and
 * until the list of the left rail has come in. Rows that were built once never go again.
 */
export function useRowsAfterGlide(ready: boolean, still: boolean, hurried: boolean): boolean {
  const [over, setOver] = useState(ready && !still);
  const built = useRef(over);
  if (ready && (over || hurried || (!still && !isMovementActive()))) built.current = true;
  useEffect(() => {
    if (over) return;
    let unsubscribe = () => {};
    let frame = window.requestAnimationFrame(() => {
      if (isMovementActive()) unsubscribe = subscribeMovementActive(active => { if (!active) end(); });
      else frame = window.requestAnimationFrame(end);
    });
    const longest = window.setTimeout(end, LONGEST_GLIDE_MS);
    function stop() {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(longest);
      unsubscribe();
    }
    function end() {
      stop();
      setOver(true);
    }
    return stop;
  }, [over]);
  return ready && built.current;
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
