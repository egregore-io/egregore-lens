import { useSyncExternalStore } from "react";
import type { Appearance, ThemeTab } from "./projectAppearance";

export const designNames = { deco: "Obsidian Deco", starlight: "Obsidian Starlight" } as const;
export type ProjectDesign = keyof typeof designNames;

export function resolveDesign(value: Appearance, tab: ThemeTab | undefined, lens: ProjectDesign) {
  return (tab && value[tab].design) ?? value.defaults?.design ?? lens;
}

// Follow the theme that the host actually loaded, including fallback after a
// failed theme read. Observe once per window, regardless of the number of peeks.
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (!observer) {
    observer = new MutationObserver(() => listeners.forEach(update => update()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lens-theme"] });
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}
const read = (): ProjectDesign => document.documentElement.dataset.lensTheme === "obsidian-deco" ? "deco" : "starlight";
export function useLensDesign() {
  return useSyncExternalStore(subscribe, read, (): ProjectDesign => "starlight");
}
