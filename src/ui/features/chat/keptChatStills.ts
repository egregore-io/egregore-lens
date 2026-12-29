import { takeChatStill, type ChatStill } from "./TranscriptStill";
import { LAYOUT_SURFACE_CLOSED_EVENT } from "@/stores/workbench/layout/surfaceReveal";

/** How a chat looked when one went from it to another page. In this window only, and never saved. */
export type KeptChatStill = ChatStill & {
  /** The tab it stood in. */
  tab: string | null;
  width: number;
  height: number;
  look: string;
  /** Its messages were longer than the view. */
  full: boolean;
  rowsHeight: number;
};

const MOST = 3;
const LASTS_MS = 10 * 60_000;
const kept = new Map<string, KeptChatStill & { ends: ReturnType<typeof setTimeout> }>();
/** Tabs that were closed while their chat was still drawn. It leaves the page a moment later. */
const closed = new Set<string>();

export const chatStillKey = (chatId: string, seenAs: string) => JSON.stringify([chatId, seenAs]);

/** Theme, light, version of the chat and size of the text. */
function lookNow(): string {
  const root = document.documentElement;
  const { lensTheme, theme, chatDetail, chatSenders, density } = root.dataset;
  return JSON.stringify([lensTheme, theme, chatDetail, chatSenders, density, getComputedStyle(root).fontSize]);
}

const tabOf = (chat: HTMLElement) =>
  chat.closest<HTMLElement>("[data-surface-frame][data-surface-id]")?.dataset.surfaceId ?? null;

export function forgetChatStill(key: string) {
  clearTimeout(kept.get(key)?.ends);
  kept.delete(key);
}

export function forgetChatStills() {
  for (const key of [...kept.keys()]) forgetChatStill(key);
}

/** Called while the chat is still in the page. What was not `complete` leaves the still of before as it is. */
export function keepChatStill(key: string, chat: HTMLElement, complete: boolean) {
  const tab = tabOf(chat);
  if (tab !== null && closed.delete(tab)) return forgetChatStill(key);
  if (!complete || !chat.clientWidth || !chat.clientHeight) return;
  forgetChatStill(key);
  const list = chat.querySelector<HTMLElement>("[data-lens-copilot-messages]");
  if (!list?.querySelector("[data-reading-row]")) return;
  const { messages, over, scrollTop } = takeChatStill(chat);
  kept.set(key, {
    messages, over, scrollTop, caret: null, tab, look: lookNow(),
    width: chat.clientWidth, height: chat.clientHeight, full: list.scrollHeight > list.clientHeight,
    rowsHeight: list.firstElementChild?.getBoundingClientRect().height ?? 0,
    ends: setTimeout(() => forgetChatStill(key), LASTS_MS),
  });
  for (const oldest of kept.keys()) {
    if (kept.size <= MOST) break;
    forgetChatStill(oldest);
  }
}

export function keptChatStill(key: string): KeptChatStill | null {
  return kept.get(key) ?? null;
}

/** It only stands in for its chat in the same tab, with the same look and at the same size. */
export function chatStillFits(still: KeptChatStill, chat: HTMLElement): boolean {
  return still.tab === tabOf(chat) && still.look === lookNow() &&
    still.width === chat.clientWidth && still.height === chat.clientHeight;
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", forgetChatStills, { passive: true });
  window.addEventListener("lens:appearance-changed", forgetChatStills);
  window.addEventListener(LAYOUT_SURFACE_CLOSED_EVENT, event => {
    const tab = (event as CustomEvent<{ surface?: { id?: string } }>).detail?.surface?.id;
    if (!tab) return;
    for (const [key, still] of [...kept]) if (still.tab === tab) forgetChatStill(key);
    for (const chat of document.querySelectorAll<HTMLElement>("[data-surface-frame] .lens-chat-shell-root")) {
      if (tabOf(chat) === tab) closed.add(tab);
    }
  });
}
