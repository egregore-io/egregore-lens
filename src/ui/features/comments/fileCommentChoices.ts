// What a person picked in the Files reader's rendered view (C40): each
// placement's own identity ("choice"), kept per file for this window, so a
// view switch within a visit (the margin unmounted for the source view and
// mounted again) keeps recoverable work while the panel stays. Nothing here
// is stored or sent; the oldest files' picks are retired.
//
// A choice moves only on proof from the unchanged lines around an edit
// (`lineMap`); a choice that loses that proof is lost for good: no later
// look proves it again from where it was.
import type { CommentFileBlockKind } from "@/ports/comments/CommentsPort";

export type Span = { start: number; end: number };

export type Choice = {
  id: string;
  /** Exact rows of one table, a whole section (a block, or a table in a quote or a list), or words in a block. */
  kind: "rows" | "section" | "words";
  /** The kind it is stored with: "table" for rows, else its section's. */
  stored: CommentFileBlockKind;
  /** A whole table inside a quote or a list. */
  inner?: boolean;
  start: number;
  end: number;
  /** The full source text of its lines when picked: its proof, never the (possibly cut) stored anchor. */
  evidence: string;
  /** Words: the anchor stored with them. */
  anchor?: string;
  quote?: string;
  /** The rows' table, by its source lines, where last proved. */
  table?: Span;
  /** Its lines are proved and its rendered structure is there now. */
  proved: boolean;
  /** Its proof was lost (its lines edited, or no single place for them): only a new pick brings it back. */
  lost?: boolean;
};

export type ChoiceStore = {
  readonly choices: Map<string, Choice>;
  /** The text the choices were last proved against. */
  provedOn: readonly string[] | null;
};

const FILES_KEPT = 32;
const PICKS_KEPT = 200;
const stores = new Map<string, ChoiceStore>();
let lastChoice = 0;

/** This window's picks for one file (the most recently used files are kept). */
export function choiceStore(path: string): ChoiceStore {
  const found = stores.get(path);
  if (found) {
    stores.delete(path);
    stores.set(path, found);
    return found;
  }
  const made: ChoiceStore = { choices: new Map(), provedOn: null };
  stores.set(path, made);
  while (stores.size > FILES_KEPT) stores.delete(stores.keys().next().value as string);
  return made;
}

/** Keep a new pick (the oldest picks of the file are retired). */
export function keepChoice(store: ChoiceStore, picked: Omit<Choice, "id">): Choice {
  const made: Choice = { ...picked, id: `choice-${++lastChoice}` };
  store.choices.set(made.id, made);
  while (store.choices.size > PICKS_KEPT) store.choices.delete(store.choices.keys().next().value as string);
  return made;
}

/** Retire every file's picks (a reader closed for good, or a test). */
export function forgetFileCommentChoices(): void {
  stores.clear();
}

/**
 * Where each line of `before` is in `after`, proved by the unchanged lines
 * at the start and at the end: a line in the unchanged run at the start
 * keeps its place, a line in the unchanged run at the end shifts by the
 * edit's size. A line in both runs (the edit could slide, as with an
 * inserted twin of its neighbour) is proved only when both put it in the
 * same place; a line in neither (inside the edit) has no place.
 */
export function lineMap(before: readonly string[], after: readonly string[]): (line: number) => number | null {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < before.length && tail < after.length
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return (line) => {
    const index = line - 1;
    const kept = index < head ? line : null;
    const shifted = index >= before.length - tail ? line + after.length - before.length : null;
    if (kept !== null && shifted !== null) return kept === shifted ? kept : null;
    return kept ?? shifted;
  };
}
