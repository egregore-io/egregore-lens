/**
 * (story 4): a tab moving to another OS window keeps where it was scrolled. The tab's
 * main scroller (its tallest scrollable area: a chat's transcript, a document) is read on
 * the way out; on arrival the same scroller is put back once the tab has drawn its
 * content (a transcript loads after mount), at the bottom if it was at the bottom.
 */
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";

export type TabScroll = { top: number; atBottom: boolean };

const SETTLE_MS = 2000;

function tabElement(surfaceId: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(`[data-surface-id="${CSS.escape(surfaceId)}"]`);
}

/** The tab's main scroller: its tallest element that scrolls vertically. */
export function mainScroller(root: HTMLElement): HTMLElement | null {
  let best: HTMLElement | null = null;
  for (const element of [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))]) {
    if (element.scrollHeight <= element.clientHeight + 1) continue;
    const overflow = getComputedStyle(element).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    if (!best || element.scrollHeight > best.scrollHeight) best = element;
  }
  return best;
}

export function readTabScroll(surfaceId: string): TabScroll | undefined {
  const root = tabElement(surfaceId);
  const scroller = root ? mainScroller(root) : null;
  // Session chats carry an exact message anchor across windows. A later
  // pixel restore would overwrite it when the receiving window is narrower.
  if (!scroller || scroller.hasAttribute("data-chat-reading-anchor")) return undefined;
  const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
  return { top: Math.round(scroller.scrollTop), atBottom };
}

/** Put the scroll back once the arrived tab has content tall enough (or give up). */
export function restoreTabScroll(surfaceId: string, scroll: TabScroll): void {
  if (typeof window === "undefined") return;
  const started = Date.now();
  const attempt = () => {
    const root = tabElement(surfaceId);
    const scroller = root ? mainScroller(root) : null;
    if (scroller) {
      const target = scroll.atBottom ? scroller.scrollHeight : scroll.top;
      if (scroll.atBottom || scroller.scrollHeight - scroller.clientHeight >= scroll.top) {
        scroller.scrollTop = target;
        return;
      }
    }
    if (Date.now() - started < SETTLE_MS) window.requestAnimationFrame(attempt);
  };
  window.requestAnimationFrame(attempt);
}

registerTabStateCarrier({
  id: "scroll",
  export: (surface) => readTabScroll(surface.id),
  import(surface, value) {
    if (!value || typeof value !== "object") return;
    const { top, atBottom } = value as Partial<TabScroll>;
    if (typeof top !== "number" || !Number.isFinite(top)) return;
    restoreTabScroll(surface.id, { top: Math.max(0, top), atBottom: atBottom === true });
  },
  release: () => undefined,
});
