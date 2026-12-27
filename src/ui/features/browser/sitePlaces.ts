// Pinned and last visited sites. They stay on this computer, in this profile's
// own storage, and the person can clear them.
import { useSyncExternalStore } from "react";
import { isAllowedBrowserUrl } from "./browserSurfaceState";
import { isSearchPage } from "./searchEngine";

export type Site = Readonly<{ url: string; title: string }>;
export type VisitedSite = Site & Readonly<{ at: number }>;
export type SitePlaces = Readonly<{ pinned: readonly Site[]; visited: readonly VisitedSite[] }>;

const KEY = "lens.browser.places";
const MOST_VISITED = 60;
const MOST_PINNED = 40;
const LONGEST_URL = 2_000;
const LONGEST_TITLE = 160;
/** An address with one of these in it may open an account by itself: never kept. */
const SECRET_NAME = /(?:^|[_.-])(?:token|code|key|apikey|secret|password|passwd|pwd|pass|sig|signature|auth|session|sessionid|sid|jwt|ticket|otp|credential|credentials|state|nonce)(?:$|[_.-])/i;
const EMPTY: SitePlaces = { pinned: [], visited: [] };
const listeners = new Set<() => void>();
let shown: { raw: string | null; places: SitePlaces } = { raw: null, places: EMPTY };

function isSite(value: unknown): value is Site {
  const site = value as Partial<Site> | null;
  return typeof site?.url === "string" && typeof site.title === "string" && isAllowedBrowserUrl(site.url);
}

function readPlaces(): SitePlaces {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    // Storage is optional: these lists are only shortcuts.
  }
  if (raw === shown.raw) return shown.places;
  let places = EMPTY;
  try {
    const kept = JSON.parse(raw ?? "{}") as { pinned?: unknown; visited?: unknown } | null;
    const list = (value: unknown) => (Array.isArray(value) ? value.filter(isSite) : []);
    places = {
      pinned: list(kept?.pinned).slice(0, MOST_PINNED),
      visited: (list(kept?.visited) as VisitedSite[]).filter(({ at }) => Number.isFinite(at)).slice(0, MOST_VISITED),
    };
  } catch {
    // An unreadable record is an empty one.
  }
  shown = { raw, places };
  return places;
}

function write(change: Partial<SitePlaces>) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ ...readPlaces(), ...change }));
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

/** `accountId` and `id_token` name their parts alike. */
const parts = (name: string) => name.replace(/([a-z\d])([A-Z])/g, "$1_$2");

/** The address as it may be kept, or null: no name and password, no part after "#", nothing secret. */
export function keptAddress(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if ([...url.searchParams.keys()].some((name) => SECRET_NAME.test(parts(name)))) return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.href.length <= LONGEST_URL ? url.href : null;
  } catch {
    return null;
  }
}

const asSite = (url: string, title: string): Site => ({ url, title: title.trim().slice(0, LONGEST_TITLE) || new URL(url).host });

/** The page was shown: it leads the visited sites. */
export function rememberSite(address: string, title: string, at = Date.now()) {
  const url = keptAddress(address);
  if (!url || isSearchPage(url)) return;
  const { visited } = readPlaces();
  write({ visited: [{ ...asSite(url, title), at }, ...visited.filter((site) => site.url !== url)].slice(0, MOST_VISITED) });
}

/** The page got its name, or another one; it keeps its place in the list. */
export function nameSite(address: string, title: string) {
  const url = keptAddress(address);
  const { visited, pinned } = readPlaces();
  const named = <T extends Site>(sites: readonly T[]) => sites.map((site) => (site.url === url ? { ...site, ...asSite(url, title) } : site));
  if (url && [...visited, ...pinned].some((site) => site.url === url && site.title !== asSite(url, title).title)) {
    write({ visited: named(visited), pinned: named(pinned) });
  }
}

export function forgetSite(url: string) {
  write({ visited: readPlaces().visited.filter((site) => site.url !== url) });
}

export function clearVisitedSites() {
  write({ visited: [] });
}

export function isPinnedSite(places: SitePlaces, address: string): boolean {
  const url = keptAddress(address);
  return url !== null && places.pinned.some((site) => site.url === url);
}

/** Pins the site or takes the pin away. False when this address cannot be kept. */
export function togglePinnedSite(address: string, title: string): boolean {
  const url = keptAddress(address);
  if (!url) return false;
  const { pinned } = readPlaces();
  const rest = pinned.filter((site) => site.url !== url);
  write({ pinned: rest.length < pinned.length ? rest : [...pinned, asSite(url, title)].slice(-MOST_PINNED) });
  return true;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useSitePlaces(): SitePlaces {
  return useSyncExternalStore(subscribe, readPlaces, () => EMPTY);
}
