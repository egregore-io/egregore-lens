// What a person picked in the Files reader's rendered view (C40): each
// placement's own identity ("choice"). The picks of one reader's visit of a
// file live in one store, carried by that reader's focus (its host's state,
// above the view switch), so the margin being unmounted for the source view
// and mounted again keeps recoverable work, two readers of the same file
// never share or retire each other's picks, and the store ends with the
// visit (the reader closed, another file opened, or the focus dropped).
// Nothing here is stored or sent.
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
  /** Whole-file revision at the explicit list-item pick. */
  contentHash?: string;
  /** A whole table inside a quote or a list. */
  inner?: boolean;
  /** A list item or an inner paragraph (a part of its block). */
  part?: boolean;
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

/** One reader's picks of one file, for one visit. */
export type ChoiceStore = {
  readonly choices: Map<string, Choice>;
  /** The text the choices were last proved against. */
  provedOn: readonly string[] | null;
  /** The comments owner the panel first used them with; another owner retires them. */
  owner?: unknown;
};

let lastChoice = 0;

export function newChoiceStore(): ChoiceStore {
  return { choices: new Map(), provedOn: null };
}

/** Keep a new pick in this visit's store. */
export function keepChoice(store: ChoiceStore, picked: Omit<Choice, "id">): Choice {
  const made: Choice = { ...picked, id: `choice-${++lastChoice}` };
  store.choices.set(made.id, made);
  return made;
}

/**
 * Where each line of `before` is in `after`, proved by the unchanged lines
 * at the start and at the end. An edit between them can often be placed in
 * more than one way (an inserted or removed twin of a neighbouring line), so
 * both placements are taken: the longest unchanged start with what is left
 * of the end, and the longest unchanged end with what is left of the start.
 * A line has a place only when both put it in the same one; a line either
 * puts inside the edit has none. So one surviving twin proves neither
 * original, and an inserted twin proves no line beside it.
 */
export function lineMap(before: readonly string[], after: readonly string[]): (line: number) => number | null {
  const shortest = Math.min(before.length, after.length);
  let head = 0;
  while (head < shortest && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shortest && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const placed = (start: number, end: number) => (line: number): number | null => {
    const index = line - 1;
    if (index < start) return line;
    if (index >= before.length - end) return line + after.length - before.length;
    return null;
  };
  const byStart = placed(head, Math.min(tail, shortest - head));
  const byEnd = placed(Math.min(head, shortest - tail), tail);
  return (line) => {
    const first = byStart(line);
    return first !== null && first === byEnd(line) ? first : null;
  };
}
