// One intent per board gesture, and one dispatch (board feature successor,
// context). An intent is taken when a control is DISPLAYED or OPENED:
// the runtime installation (visit) it showed, the project scope, what it acts
// on, and whether it needed the scope's columns to be authoritative. Every
// board write from a UI gesture goes through `dispatchBoardGesture`, which
// refuses unless the intent's visit (and, where the surface says so, its
// scope) is still current and the target still writable, and only then runs
// the write, which acquires the writer. No control reacquires a writer at
// submit time. A gesture's refusal or late answer is shown only while its
// intent is current (`reportBoardGesture`): never on another visit.
import { lensRuntimeVisit } from "@/runtime";
import { columnsFor, columnsState } from "./actionColumns";
import { said } from "@/lib/boardWord";

export type BoardIntent = {
  /** The runtime installation the control showed. */
  readonly visit: number;
  /** The project scope ("" for no project). */
  readonly scope: string;
  /** What it acts on: an item id, a column id, a story id, or "" for the board itself. */
  readonly target: string;
  /** It needs the scope's columns to be authoritative when it is sent (column administration). */
  readonly columns: boolean;
};

/** A gesture that was not sent: silent when it belongs to a visit no longer shown. */
export class BoardGestureRefused extends Error {
  constructor(message: string, readonly silent: boolean) {
    super(message);
  }
}

export function captureBoardIntent(scope: string, target: string, columns = false): BoardIntent {
  return { visit: lensRuntimeVisit(), scope, target, columns };
}

/** Still the same visit and, when given, the scope the surface shows now. */
export function boardIntentCurrent(intent: BoardIntent, shownScope?: string): boolean {
  return intent.visit === lensRuntimeVisit() && (shownScope === undefined || shownScope === intent.scope);
}

/**
 * "Done" is a KIND (C37): the scope's column of the done kind, only from its
 * loaded columns. Null when the scope's columns are not read or it has none:
 * the caller refuses, before any side effect.
 */
export function doneColumnOf(scope: string): string | null {
  if (columnsState(scope) !== "loaded") return null;
  return columnsFor(scope).columns.find((column) => column.kind === "done")?.id ?? null;
}

export const NO_DONE_COLUMN = "This board has no column of the done kind (or its columns are not read yet): nothing was changed.";
/** The target of an opened control moved to another project since it opened. */
export const MOVED = "This task moved to another project since this was opened: nothing was changed. Open it again there.";
/** The target of an opened control is no longer on the board. */
export const GONE = "This task is no longer on the board: nothing was changed.";

/**
 * Run one board write for a gesture, only while its intent stands: the same
 * visit, the scope still shown (`shownScope`), the scope's columns still
 * authoritative when it needs them, and any `writable` check still true.
 * Then, and only then, `write` runs and acquires the writer.
 */
export function dispatchBoardGesture<T>(
  intent: BoardIntent,
  write: () => Promise<T>,
  options: {
    shownScope?: string;
    writable?: () => string | null;
    /**
     * The target's project scope NOW (`null`: it is gone), resolved at
     * dispatch against the opening intent: a ticket moved to another project
     * since the control opened is a stale target, refused.
     */
    currentScope?: () => string | null;
  } = {},
): Promise<T> {
  if (!boardIntentCurrent(intent, options.shownScope)) {
    return Promise.reject(new BoardGestureRefused("Lens moved on before this was sent: nothing was changed.", true));
  }
  if (intent.columns && columnsState(intent.scope) !== "loaded") {
    return Promise.reject(new BoardGestureRefused("This board's columns are not editable right now: nothing was changed.", false));
  }
  if (options.currentScope) {
    const now = options.currentScope();
    if (now === null) return Promise.reject(new BoardGestureRefused(GONE, false));
    if (now !== intent.scope) return Promise.reject(new BoardGestureRefused(MOVED, false));
  }
  const refusal = options.writable?.() ?? null;
  if (refusal) return Promise.reject(new BoardGestureRefused(refusal, false));
  try {
    return Promise.resolve(write());
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Show a gesture's outcome where it was made: its refusal (never a silent
 * one) only while the intent is still current, and nothing on another visit.
 */
export function reportBoardGesture(
  intent: BoardIntent,
  pending: Promise<unknown>,
  show: (message: string) => void,
  words: (error: unknown) => string,
): void {
  void pending.catch((error: unknown) => {
    if (error instanceof BoardGestureRefused && error.silent) return;
    if (!boardIntentCurrent(intent)) return;
    show(said(intent.scope, error instanceof BoardGestureRefused ? error.message : words(error)));
  });
}
