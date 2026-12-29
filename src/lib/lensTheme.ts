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

/** The pictures a theme draws with. Layouts never ask for this: every theme has the same screens. */
export type LookFamily = "deco" | "starlight";

/** Whose pictures the window wears: Starlight has its own, every other theme draws with Deco's. */
export function useLookFamily(): LookFamily {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.lensTheme === "obsidian-starlight" ? "starlight" : "deco", () => "deco");
}

/** False when Appearance keeps the drawings behind a page still. Reduced motion is asked separately. */
export function useMovingBackgrounds(): boolean {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.movingBackgrounds !== "false", () => true);
}
