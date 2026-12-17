import { useSyncExternalStore } from "react";
import { createExtensionStorage, flushExtensionStorage, type ExtensionStorage } from "@/ui/extensions/host";

/**
 * T-1768: Action Board ticket view defaults, kept on this device like the
 * board's other view choices (extension storage, not the backend). A board
 * opened with no view or grouping of its own uses them; a board's own choice
 * (its route params) always wins.
 */
export type DefaultView = "list" | "kanban" | "calendar";
export type DefaultGrouping = "auto" | "flat" | "status" | "story" | "assignee" | "priority" | "type";

export interface TicketViewPrefs {
  defaultView: DefaultView;
  groupBy: DefaultGrouping;
  /** The toolbar's Archived view. */
  showArchived: boolean;
}

/** The board's own names (its toolbar and grouping control). */
export const VIEW_CHOICES: ReadonlyArray<{ id: DefaultView; label: string }> = [
  { id: "list", label: "List" },
  { id: "kanban", label: "Board" },
  { id: "calendar", label: "Calendar" },
];
export const GROUPING_CHOICES: ReadonlyArray<{ id: DefaultGrouping; label: string }> = [
  { id: "auto", label: "Automatic" },
  { id: "flat", label: "None" },
  { id: "status", label: "Status" },
  { id: "story", label: "Stories" },
  { id: "assignee", label: "Owner" },
  { id: "priority", label: "Priority" },
  { id: "type", label: "Type" },
];

export const DEFAULT_TICKET_VIEW_PREFS: TicketViewPrefs = { defaultView: "list", groupBy: "auto", showArchived: true };

const KEY = "ticket-view-prefs.v1";
// Made on first use: a host without storage (tests, previews) reads the defaults.
let made: ExtensionStorage | null | undefined;
function storage(): ExtensionStorage | null {
  if (made === undefined) {
    try {
      made = createExtensionStorage("action-board");
    } catch {
      made = null;
    }
  }
  return made;
}
let cachedRaw: string | null | undefined;
let cached: TicketViewPrefs = DEFAULT_TICKET_VIEW_PREFS;

function parse(raw: string | null): TicketViewPrefs {
  if (!raw) return DEFAULT_TICKET_VIEW_PREFS;
  try {
    const value = JSON.parse(raw) as Partial<TicketViewPrefs>;
    return {
      defaultView: VIEW_CHOICES.some(v => v.id === value.defaultView) ? value.defaultView! : DEFAULT_TICKET_VIEW_PREFS.defaultView,
      groupBy: GROUPING_CHOICES.some(g => g.id === value.groupBy) ? value.groupBy! : DEFAULT_TICKET_VIEW_PREFS.groupBy,
      showArchived: typeof value.showArchived === "boolean" ? value.showArchived : DEFAULT_TICKET_VIEW_PREFS.showArchived,
    };
  } catch {
    return DEFAULT_TICKET_VIEW_PREFS;
  }
}

export function readTicketViewPrefs(): TicketViewPrefs {
  let raw: string | null = null;
  try {
    raw = storage()?.readText(KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cached = parse(raw);
  }
  return cached;
}

/** Throws when the device refuses the write; callers say so. */
export function writeTicketViewPrefs(patch: Partial<TicketViewPrefs>): void {
  const store = storage();
  if (!store) throw new Error("This device cannot keep settings.");
  store.writeJson(KEY, { ...readTicketViewPrefs(), ...patch });
  try {
    flushExtensionStorage();
  } catch {
    // Committed later by the browser.
  }
}

function subscribe(listener: () => void): () => void {
  try {
    return storage()?.subscribe(KEY, listener) ?? (() => {});
  } catch {
    return () => {};
  }
}

export function useTicketViewPrefs(): TicketViewPrefs {
  return useSyncExternalStore(subscribe, readTicketViewPrefs, readTicketViewPrefs);
}
