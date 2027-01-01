// What the person arranged in the left rail. It stays on this computer. One copy per window; another window's change arrives as a storage event.
import { useSyncExternalStore } from "react";
import { countOpened, pairKey, restUntil, type Opened, type Rests } from "./railPages";

const KEY = "lens.left-rail.v1";
const BEFORE = { dock: "lens.workspace-rail.v1", pinned: "lens.pinned-extensions" } as const;

export type LeftRailPreferences = Readonly<{
  /** The drawer of the pages shows their names. */
  drawerOpen: boolean;
  /** Where a theme names the pages at the edge of the window: only their signs. */
  signsOnly: boolean;
  /** The pages in the rail, in their order. */
  pages: readonly string[];
  opened: Opened;
  /** Pairs that are not suggested again before this moment. */
  rests: Rests;
  /** What was put into the Workspace or taken out of it; the rest is as it comes. */
  sections: Readonly<Record<string, boolean>>;
  /** Groups of the Workspace that are folded. */
  folded: readonly string[];
  /** How far the Workspace was scrolled. */
  place: number;
}>;

export const PAGE = {
  agents: "extension:lens.nexus:nexus-agents",
  jobs: "extension:lens.nexus:nexus-jobs",
  board: "extension:lens.action-board:action-board",
  projects: "extension:lens.projects:projects-dashboard",
  files: "files",
  browser: "browser",
  plugins: "plugins",
  libraries: "libraries",
  chat: "chat",
} as const;

/** What the icons of the rail before this one were called. */
const FROM_DOCK: Readonly<Record<string, string>> = {
  "lens.action-board": PAGE.board,
  "lens.projects": PAGE.projects,
  files: PAGE.files,
  plugins: PAGE.plugins,
};
/** These always stood in the old rail or belong to every start, so they need no choice of the person. */
const ALWAYS = [PAGE.agents, PAGE.jobs];
const FIRST = [PAGE.board, PAGE.projects, PAGE.files];
/** The page of all plugins stood in the bar unasked; here it waits behind More. */
const NOT_CARRIED = new Set<string>([PAGE.plugins, "extension:lens.nexus:nexus"]);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

function read(key: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** The first start of this rail: what was chosen in the one before it comes along. That one's settings stay as they are. */
export function takeOver(dock: unknown, pinned: unknown): Pick<LeftRailPreferences, "pages" | "sections"> {
  const old = (dock ?? {}) as Record<string, { visible?: unknown; hidden?: unknown } | undefined>;
  const tabs = strings(old.tabs?.visible).flatMap((id) => FROM_DOCK[id] ?? []);
  const gone = new Set(strings(old.tabs?.hidden).flatMap((id) => FROM_DOCK[id] ?? []));
  const pages = [
    ...ALWAYS,
    ...tabs.filter((id) => FIRST.includes(id as never)),
    ...FIRST.filter((id) => !tabs.includes(id) && !gone.has(id)),
    ...strings(pinned).filter((id) => !NOT_CARRIED.has(id)),
  ];
  const sections: Record<string, boolean> = {};
  const set = (id: string, on: boolean) => {
    if (id === "agents") sections.pinned = sections.rest = on;
    else sections[id] = on;
  };
  for (const id of strings(old.sections?.visible)) set(id, true);
  // Channels stand in the Workspace with all other chats. The list that held them before is gone, so they start in sight.
  for (const id of strings(old.sections?.hidden)) if (id !== "channels") set(id, false);
  return { pages: [...new Set(pages)], sections };
}

const fresh = (): LeftRailPreferences => ({
  drawerOpen: false, signsOnly: false, opened: {}, rests: {}, folded: [], place: 0,
  ...takeOver(read(BEFORE.dock), read(BEFORE.pinned)),
});

function numbers(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).filter(([, count]) => typeof count === "number" && Number.isFinite(count))) as Record<string, number>;
}

function load(): LeftRailPreferences {
  const saved = read(KEY) as (Partial<LeftRailPreferences> & { version?: number }) | null;
  if (!saved || typeof saved !== "object" || saved.version !== 1) return fresh();
  const opened = Object.fromEntries(Object.entries(saved.opened ?? {}).map(([id, days]) => [id, numbers(days)]));
  const sections = Object.fromEntries(Object.entries(saved.sections ?? {}).filter(([, on]) => typeof on === "boolean"));
  return {
    drawerOpen: saved.drawerOpen === true,
    signsOnly: saved.signsOnly === true,
    pages: Array.isArray(saved.pages) ? strings(saved.pages) : fresh().pages,
    opened, sections,
    rests: numbers(saved.rests),
    folded: strings(saved.folded),
    place: typeof saved.place === "number" && saved.place > 0 ? saved.place : 0,
  };
}

let current: LeftRailPreferences | null = null;
const listeners = new Set<() => void>();

export function getLeftRail(): LeftRailPreferences {
  return (current ??= load());
}

function onStorage(event: StorageEvent) {
  if (event.key !== KEY && event.key !== null) return;
  current = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

function change(patch: Partial<LeftRailPreferences>, silent = false) {
  current = { ...getLeftRail(), ...patch };
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ version: 1, ...current }));
  } catch {
    // It holds until the window closes.
  }
  if (!silent) for (const listener of listeners) listener();
}

export const useLeftRail = () => useSyncExternalStore(subscribe, getLeftRail, getLeftRail);

export const setDrawerOpen = (drawerOpen: boolean) => change({ drawerOpen });
export const setSignsOnly = (signsOnly: boolean) => change({ signsOnly });
export const setPages = (pages: readonly string[]) => change({ pages: [...pages] });
/** Puts one page at the end of the rail, or takes it out. */
export const setPageInRail = (id: string, on: boolean) => {
  const others = getLeftRail().pages.filter((page) => page !== id);
  change({ pages: on ? [...others, id] : others });
};
export const countPress = (id: string, now = Date.now()) => change({ opened: countOpened(getLeftRail().opened, id, now) });
export const restPair = (outside: string, inside: string, now = Date.now()) => {
  const rests = Object.fromEntries(Object.entries(getLeftRail().rests).filter(([, until]) => until > now));
  change({ rests: { ...rests, [pairKey(outside, inside)]: restUntil(now) } });
};
export const setSection = (id: string, on: boolean) => change({ sections: { ...getLeftRail().sections, [id]: on } });
export const toggleFolded = (id: string) => {
  const { folded } = getLeftRail();
  change({ folded: folded.includes(id) ? folded.filter((other) => other !== id) : [...folded, id] });
};
/** Nobody draws from it: it is read once, when the rail comes. */
export const keepPlace = (place: number) => {
  if (Math.round(place) !== getLeftRail().place) change({ place: Math.round(place) }, true);
};

export function resetLeftRailForTests() {
  current = null;
}
