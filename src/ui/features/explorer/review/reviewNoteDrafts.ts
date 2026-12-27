import { useMemo } from "react";
import { unsentShelf } from "@/lib/unsentText";
import { useLensRuntimeOptional } from "@/runtime";
import type { ReviewNoteDraft, ReviewNoteDraftStore } from "./reviewDraftContext";

/** Notes on pins being written, on this computer until they are saved or cleared. They are never saved from here. */
const written = unsentShelf<ReviewNoteDraft>("note:");
/** A file's notes belong to the Lens they are written in; every view of the file writes the same ones. */
const stores = new WeakMap<object, Map<string, ReviewNoteDraftStore>>();
const NO_RUNTIME = {};

const isNew = (key: string) => key.startsWith("draft-");
/** The words of the one new note that has no place in the list yet. */
const newWords = ({ composerTexts }: ReviewNoteDraft) => Object.entries(composerTexts).filter(([key]) => isNew(key)).map(([, text]) => text);

/** Nothing written is dropped: two texts for one place stand there one after the other. */
function together(now: ReviewNoteDraft | null, before: ReviewNoteDraft): ReviewNoteDraft {
  if (!now) return before;
  const join = (texts: readonly string[]) => [...new Set(texts.filter((text) => text.trim()))].join("\n\n");
  const composerTexts: Record<string, string> = {};
  for (const key of new Set([...Object.keys(now.composerTexts), ...Object.keys(before.composerTexts)])) {
    if (!isNew(key)) composerTexts[key] = join([now.composerTexts[key] ?? "", before.composerTexts[key] ?? ""]);
  }
  const words = join([...newWords(now), ...newWords(before)]);
  if (words) composerTexts["draft-1"] = words;
  const left = [...now.left ?? [], ...before.left ?? []]
    .filter((one, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(one)) === index);
  return { draft: now.draft ?? before.draft, composerTexts, ...(left.length ? { left } : {}) };
}

function createStore(path: string): ReviewNoteDraftStore {
  let value: ReviewNoteDraft | null = null;
  const listeners = new Set<(restored: ReviewNoteDraft) => void>();
  const set = (next: ReviewNoteDraft | null) => {
    value = next;
    // A pin that is only placed has nothing to lose.
    written.keep(path, next && (next.left?.length || Object.values(next.composerTexts).some((text) => text.trim())) ? next : null);
  };
  written.restore(path, (before) => {
    const restored = together(value, before);
    set(restored);
    for (const listener of listeners) listener(restored);
  });
  return {
    get: () => value,
    set,
    onRestored(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export function reviewNoteDrafts(runtime: object | null, path: string): ReviewNoteDraftStore {
  const lens = runtime ?? NO_RUNTIME;
  let files = stores.get(lens);
  if (!files) stores.set(lens, files = new Map());
  let store = files.get(path);
  if (!store) files.set(path, store = createStore(path));
  return store;
}

export function useReviewNoteDrafts(path: string | null | undefined): ReviewNoteDraftStore | null {
  const runtime = useLensRuntimeOptional();
  return useMemo(() => path ? reviewNoteDrafts(runtime, path) : null, [runtime, path]);
}
