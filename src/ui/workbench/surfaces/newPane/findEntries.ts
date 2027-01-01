import type { PanePickerRow } from "@/ui/workbench/protocol/panePickerSource";
import type { WindowEntry } from "./windowEntry";

/** At most this many of a kind, until the person asks for all. */
const OF_A_KIND = 3;

export type Found =
  | Readonly<{ key: string; label: string; entry: WindowEntry; row: null }>
  | Readonly<{ key: string; label: string; entry: WindowEntry; row: PanePickerRow }>;

export type FoundKind = Readonly<{ id: string; title: string; seen: readonly Found[]; total: number }>;

/** The id of the group with the windows themselves. No owner has it. */
const WINDOWS = "windows";

/** What fits the text: windows first, then what each of them finds. Best first is what begins with the text. */
export function findEntries(
  text: string,
  entries: readonly WindowEntry[],
  ask: (entry: WindowEntry, text: string) => readonly PanePickerRow[],
  opened: ReadonlySet<string>,
): readonly FoundKind[] {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return [];
  const begins = (found: Found) => found.label.toLowerCase().startsWith(wanted);
  const kind = (id: string, title: string, all: readonly Found[]): FoundKind => {
    const best = [...all.filter(begins), ...all.filter((found) => !begins(found))];
    return { id, title, total: best.length, seen: opened.has(id) ? best : best.slice(0, OF_A_KIND) };
  };
  const windows = kind(WINDOWS, "Windows", entries
    .filter(({ title }) => title.toLowerCase().includes(wanted))
    .map((entry) => ({ key: `${WINDOWS}/${entry.id}`, label: entry.title, entry, row: null })));
  const others = entries.map((entry) => kind(entry.id, entry.title, ask(entry, wanted)
    .map((row) => ({ key: `${entry.id}/${row.id}`, label: row.label, entry, row }))));
  // The kind with something that begins with the text comes before one that only has it somewhere.
  const first = (found: FoundKind) => (found.seen[0] && begins(found.seen[0]) ? 0 : 1);
  return [windows, ...others.sort((a, b) => first(a) - first(b))].filter(({ total }) => total > 0);
}

/** Every row of one window, or those that fit the text. */
export function rowsOfEntry(text: string, entry: WindowEntry, ask: (entry: WindowEntry, text: string) => readonly PanePickerRow[]): readonly FoundKind[] {
  const seen = ask(entry, text.trim().toLowerCase()).map((row) => ({ key: `${entry.id}/${row.id}`, label: row.label, entry, row }));
  return seen.length ? [{ id: entry.id, title: entry.title, seen, total: seen.length }] : [];
}

/** The one Enter opens at first: what begins with the text, else the first. */
export function bestFound(text: string, all: readonly Found[]): number {
  const wanted = text.trim().toLowerCase();
  return Math.max(0, all.findIndex(({ label }) => label.toLowerCase().startsWith(wanted)));
}
