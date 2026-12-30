// The pages at the foot of the left rail: which stand there, in which order, and what is suggested. Only rules, no state.
import type { ComponentType } from "react";

export type RailPage = Readonly<{
  /** Stays the same while the plugin is away, so its place is kept. */
  id: string;
  label: string;
  Icon: ComponentType<{ className?: string }>;
  /** What stands there, or null while it is not known or there is nothing to count. */
  count?: number | null;
  /** Something there waits for the person. */
  waiting?: boolean;
  /** The open window belongs to it. */
  current: boolean;
  open(): void;
  /** Kept in the folded rail, also when it has no place in the open one. Left out: that cannot be chosen for it. */
  folded?: Readonly<{ kept: boolean; toggle(): void }>;
}>;

export const MOST_PAGES = 8;
export const DAYS_COUNTED = 30;
/** A swap is only suggested for a page opened this often, and twice as often as the other. */
const OFTEN = 8;
const DAY = 86_400_000;

/** By page, then by day: how often it was opened by hand. */
export type Opened = Readonly<Record<string, Readonly<Record<string, number>>>>;
export type Rests = Readonly<Record<string, number>>;

export const dayOf = (now: number) => Math.floor(now / DAY);

export function usesOf(opened: Opened, id: string, now: number): number {
  const since = dayOf(now) - DAYS_COUNTED;
  let sum = 0;
  for (const [day, count] of Object.entries(opened[id] ?? {})) if (Number(day) > since) sum += count;
  return sum;
}

/** One more press, and what is older than the days counted goes. */
export function countOpened(opened: Opened, id: string, now: number): Opened {
  const today = dayOf(now);
  const next: Record<string, Record<string, number>> = {};
  for (const [page, days] of Object.entries(opened)) {
    const kept = Object.entries(days).filter(([day]) => Number(day) > today - DAYS_COUNTED);
    if (kept.length) next[page] = Object.fromEntries(kept);
  }
  next[id] = { ...next[id], [today]: (next[id]?.[today] ?? 0) + 1 };
  return next;
}

/** Those the person chose and that exist now, at most eight. */
export function pagesInRail(chosen: readonly string[], pages: readonly RailPage[]): RailPage[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  return [...new Set(chosen)].flatMap((id) => byId.get(id) ?? []).slice(0, MOST_PAGES);
}

export function byUse(pages: readonly RailPage[], uses: (id: string) => number): RailPage[] {
  return [...pages].sort((a, b) => uses(b.id) - uses(a.id) || a.label.localeCompare(b.label));
}

export const pairKey = (outside: string, inside: string) => `${outside}|${inside}`;

export type Suggestion = Readonly<{ outside: RailPage; inside: RailPage; outsideUses: number; insideUses: number }>;

/** At most one: the page outside the rail that is opened most, for the one inside that is opened least. */
export function suggestSwap(inside: readonly RailPage[], outside: readonly RailPage[], uses: (id: string) => number, rests: Rests, now: number): Suggestion | null {
  const often = byUse(outside, uses)[0];
  const seldom = byUse(inside, uses).at(-1);
  if (!often || !seldom) return null;
  const [outsideUses, insideUses] = [uses(often.id), uses(seldom.id)];
  if (outsideUses < OFTEN || outsideUses < insideUses * 2) return null;
  if ((rests[pairKey(often.id, seldom.id)] ?? 0) > now) return null;
  return { outside: often, inside: seldom, outsideUses, insideUses };
}

export const restUntil = (now: number) => now + DAYS_COUNTED * DAY;

/** A page dragged onto the place of another one. Null: nothing changes. */
export function placePage(inside: readonly string[], page: string, onto: string): { pages: string[]; how: "moved" | "replaced" | "added" } | null {
  const at = inside.indexOf(onto);
  if (at < 0 || page === onto) return null;
  if (inside.includes(page)) {
    const pages = inside.filter((id) => id !== page);
    pages.splice(at, 0, page);
    return { pages, how: "moved" };
  }
  if (inside.length >= MOST_PAGES) return { pages: inside.map((id) => (id === onto ? page : id)), how: "replaced" };
  const pages = [...inside];
  pages.splice(at, 0, page);
  return { pages, how: "added" };
}

/** What changes in the rail, carried over to the whole choice: a plugin that is away keeps its place. */
export function keepAbsent(chosen: readonly string[], shown: readonly string[], next: readonly string[]): string[] {
  const away = chosen.filter((id) => !shown.includes(id) && !next.includes(id));
  return [...next, ...away];
}
