import { useSyncExternalStore } from "react";
import type { PanePickerContribution } from "@/ui/workbench/protocol/panePickerContribution";

/** What the person wants on the page "New pane", for every project and every window of Lens. */
export const CHOSEN_WINDOWS_KEY = "lens.new-pane.windows";

type Entry = Pick<PanePickerContribution, "id" | "order" | "atFirst">;

const listeners = new Set<() => void>();
/** Holds for this window when the device does not keep it. */
let unsaved: string | null | undefined;

function readText(): string | null {
  if (unsaved !== undefined) return unsaved;
  try {
    return window.localStorage.getItem(CHOSEN_WINDOWS_KEY);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const elsewhere = (event: StorageEvent) => {
    if (event.key === CHOSEN_WINDOWS_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", elsewhere);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", elsewhere);
  };
}

let parsedText: string | null = null;
let parsed: readonly string[] | null = null;

/** Null: the person never chose. The same list until something changed. */
export function readChosenWindows(): readonly string[] | null {
  const text = readText();
  if (text === parsedText) return parsed;
  parsedText = text;
  parsed = null;
  try {
    const value: unknown = text === null ? null : JSON.parse(text);
    if (Array.isArray(value)) parsed = [...new Set(value.filter((id): id is string => typeof id === "string" && id !== ""))];
  } catch {
    // Not readable: as if the person never chose.
  }
  return parsed;
}

export function chooseWindows(ids: readonly string[] | null): void {
  const text = ids === null ? null : JSON.stringify(ids);
  try {
    if (text === null) window.localStorage.removeItem(CHOSEN_WINDOWS_KEY);
    else window.localStorage.setItem(CHOSEN_WINDOWS_KEY, text);
    unsaved = undefined;
  } catch {
    unsaved = text;
  }
  for (const listener of [...listeners]) listener();
}

export const useChosenWindows = () => useSyncExternalStore(subscribe, readChosenWindows, () => null);

/** Puts the windows there are into the order of the person. A chosen one that is gone is left out. */
export function arrangeWindows<E extends Entry>(entries: readonly E[], chosen: readonly string[] | null): { shown: readonly E[]; rest: readonly E[] } {
  const ordered = [...entries].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
  if (chosen === null) {
    return { shown: ordered.filter((entry) => entry.atFirst !== false), rest: ordered.filter((entry) => entry.atFirst === false) };
  }
  const known = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    shown: chosen.flatMap((id) => known.get(id) ?? []),
    rest: ordered.filter((entry) => !chosen.includes(entry.id)),
  };
}

/** Moves a window to the place of another one. Those that are gone keep theirs. */
export function moveWindow(ids: readonly string[], moved: string, to: string): readonly string[] {
  const from = ids.indexOf(moved);
  const place = ids.indexOf(to);
  if (from < 0 || place < 0 || from === place) return ids;
  const next = ids.filter((id) => id !== moved);
  next.splice(place, 0, moved);
  return next;
}
