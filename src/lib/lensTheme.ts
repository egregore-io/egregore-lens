import { useSyncExternalStore } from "react";
import type { ChatDetail } from "./appearance";

// Follow the theme that the host actually loaded, including fallback after a
// failed theme read. Observe once per window, regardless of how many ask.
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (!observer) {
    observer = new MutationObserver(() => listeners.forEach(update => update()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lens-theme", "data-chat-detail", "data-chat-senders", "data-moving-backgrounds"] });
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

/** Detailed when Appearance says so, else Sleek. */
export function useChatDetail(): ChatDetail {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.chatDetail === "detailed" ? "detailed" : "sleek", () => "sleek");
}

/** False when Appearance leaves out the faces beside a chat. */
export function useChatSenders(): boolean {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.chatSenders !== "false", () => true);
}

/** True while the window wears Obsidian Deco. */
export function useDecoTheme(): boolean {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.lensTheme === "obsidian-deco", () => false);
}

/** False when Appearance keeps the drawings behind a page still. Reduced motion is asked separately. */
export function useMovingBackgrounds(): boolean {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.movingBackgrounds !== "false", () => true);
}
