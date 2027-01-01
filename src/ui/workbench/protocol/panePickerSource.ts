/**
 * What the owner of a window says about it on the page "New pane": its first
 * rows, a number for its tab, and what it finds for a typed text. It is asked
 * and listened to only while the page is on the screen.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatPaneBinding } from "./chatPaneBinding";
import type { PaneContextBinding } from "./paneContextBinding";

/** Where the page stands: the project of the pane beside it, null without one. */
export type PanePickerPlace = Readonly<{ projectId: string | null }>;

/** A window of the same owner, which the pane turns into. */
export type PanePickerTarget = Readonly<{
  surfaceId: string;
  title?: string;
  params?: Readonly<Record<string, string | number | boolean>>;
  chatBinding?: ChatPaneBinding;
  paneContextBinding?: PaneContextBinding;
}>;

export type PanePickerRow = Readonly<{
  /** Tells rows apart. It is never shown. */
  id: string;
  label: string;
  note?: string;
  /** Said at the end of the row: "3 new", "Working". */
  state?: string;
  tone?: "working" | "waiting" | "quiet";
  /** The seed of a face. Without it the sign of the window stands there. */
  face?: string;
  /** Asked when it is pressed. Null: it is gone, and nothing opens. */
  open(): PanePickerTarget | null;
}>;

export type PanePickerFacts = Readonly<{
  /** The first ones, in order. The page shows at most three. */
  rows: readonly PanePickerRow[];
  /** What is new or waits there; null or 0 shows nothing. */
  count?: number | null;
  /** The line that opens the whole window: "All 7 agents". */
  all?: string;
}>;

export type PanePickerSource = Readonly<{
  read(place: PanePickerPlace): PanePickerFacts;
  subscribe(place: PanePickerPlace, listener: () => void): () => void;
  /** Everything that fits the text, which is trimmed and in small letters. */
  find?(text: string, place: PanePickerPlace): readonly PanePickerRow[];
  /** The whole list stays on the page, and the pane turns into what is pressed there. `find` then gives every row for an empty text. */
  choosesOne?: boolean;
  /** The whole window, where it depends on the place. */
  window?(place: PanePickerPlace): PanePickerTarget;
}>;

export const NO_PANE_PICKER_FACTS: PanePickerFacts = Object.freeze({ rows: [] });

/** A source whose code comes only once the page asks for it. */
export function panePickerSourceFrom(load: () => Promise<PanePickerSource>): PanePickerSource {
  let loaded: PanePickerSource | null = null;
  return {
    read: (place) => loaded?.read(place) ?? NO_PANE_PICKER_FACTS,
    find: (text, place) => loaded?.find?.(text, place) ?? [],
    subscribe(place, listener) {
      let stop: (() => void) | null = null;
      let over = false;
      const start = (source: PanePickerSource) => {
        if (over) return;
        loaded = source;
        stop = source.subscribe(place, listener);
        listener();
      };
      if (loaded) start(loaded);
      else void load().then(start, (error: unknown) => console.error("[pane-picker] a source did not load", error));
      return () => { over = true; stop?.(); };
    },
  };
}

const sources = new Map<string, PanePickerSource>();
const listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };

/** `id`: the id of the pane picker contribution the source speaks for. */
export function registerPanePickerSource(id: string, source: PanePickerSource): () => void {
  sources.set(id, source);
  tell();
  return () => {
    if (sources.get(id) !== source) return;
    sources.delete(id);
    tell();
  };
}

/** One owner that fails leaves its folder without rows and the page as it is. */
export function askPanePickerSource<T>(id: string, ask: (source: PanePickerSource) => T, without: T): T {
  const source = sources.get(id);
  if (!source) return without;
  try {
    return ask(source);
  } catch (error) {
    console.error(`[pane-picker] ${id} could not be read`, error);
    return without;
  }
}

const shownPart = (facts: PanePickerFacts) => JSON.stringify([
  facts.count ?? 0, facts.all ?? "", facts.rows.map(({ id, label, note, state, tone, face }) => [id, label, note, state, tone, face]),
]);

/** What the owners of these entries say, for as long as the page is mounted. */
export function usePanePickerFacts(ids: readonly string[], projectId: string | null): ReadonlyMap<string, PanePickerFacts> {
  const key = JSON.stringify(ids);
  const place = useMemo<PanePickerPlace>(() => ({ projectId }), [projectId]);
  const readAll = () => new Map(ids.map((id) => [id, askPanePickerSource(id, (source) => source.read(place), NO_PANE_PICKER_FACTS)] as const));
  const [facts, setFacts] = useState<ReadonlyMap<string, PanePickerFacts>>(readAll);
  const latest = useRef(facts);
  useEffect(() => {
    const asked = JSON.parse(key) as string[];
    const stops = new Map<string, readonly [PanePickerSource, () => void]>();
    const changed = new Set<string>();
    let frame = 0;
    const read = () => {
      frame = 0;
      const next = new Map(latest.current);
      let differs = false;
      for (const id of changed) {
        const now = askPanePickerSource(id, (source) => source.read(place), NO_PANE_PICKER_FACTS);
        const before = next.get(id) ?? NO_PANE_PICKER_FACTS;
        if (now === before) continue;
        next.set(id, now);
        differs ||= shownPart(now) !== shownPart(before);
      }
      changed.clear();
      // Rows that look the same may lead elsewhere now, so they are kept either way.
      latest.current = next;
      if (differs) setFacts(next);
    };
    /** Many changes in a row are read once. */
    const again = (id: string) => {
      changed.add(id);
      frame ||= requestAnimationFrame(read);
    };
    const listen = () => {
      for (const id of asked) {
        const source = sources.get(id);
        if (stops.get(id)?.[0] === source) continue;
        stops.get(id)?.[1]();
        stops.delete(id);
        if (source) {
          const stop = askPanePickerSource(id, (given) => given.subscribe(place, () => again(id)), () => undefined);
          stops.set(id, [source, stop]);
        }
        again(id);
      }
    };
    listeners.add(listen);
    listen();
    return () => {
      listeners.delete(listen);
      if (frame) cancelAnimationFrame(frame);
      for (const [, stop] of stops.values()) stop();
    };
  }, [key, place]);
  return facts;
}
