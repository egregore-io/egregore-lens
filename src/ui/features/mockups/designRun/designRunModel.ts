// (C47 R): the design run model the interface draws. Pure: no React, no runtime.
// The backend validates the manifest (lens/domains/design_runs/manifest.py); this file only
// derives labels, selection, layout and compare pairs from a manifest it was given.

export type DesignRunState = { id: string; label: string };
export type DesignRunScreen = { id: string; label: string; icon?: string; states: DesignRunState[] };
export type DesignRunViewport = { id: string; kind: "desktop" | "phone"; width: number; height: number };
export type DesignRunDirection = {
  id: string;
  letter: string;
  name: string;
  from?: { revision: string; reviewVersions?: Record<string, number> } | null;
};
export type DesignRunBoard = { screen: string; state: string; viewport: string; entry: string };
export type DesignRunRevision = {
  id: string;
  label: string;
  direction: string;
  title: string;
  parent: string | null;
  references?: string[];
  files: Record<string, string>;
  boards: DesignRunBoard[];
  publishedAt?: string;
  /** a saved edit of the revision `of` (a folder's `<stem>-edit-N.html`). */
  edit?: { of: string | null; number: number; changes?: number; by?: string };
};
export type DesignRunSelection = { revision: string; screen: string; state: string; viewport: string };
export type DesignRunManifest = {
  schema: "lens.design-run";
  version: 1;
  generation: number;
  id: string;
  title: string;
  ticket?: string | null;
  screens: DesignRunScreen[];
  viewports: DesignRunViewport[];
  directions: DesignRunDirection[];
  revisions: DesignRunRevision[];
  order: string[];
  default: DesignRunSelection;
};

export const RUN_MANIFEST = "design-run.json";

export function runRevision(run: DesignRunManifest, id: string): DesignRunRevision | undefined {
  return run.revisions.find((rev) => rev.id === id);
}

export function runDirection(run: DesignRunManifest, rev: DesignRunRevision): DesignRunDirection {
  return run.directions.find((d) => d.id === rev.direction)!;
}

/** Revisions in the manifest's deterministic display order. */
export function orderedRevisions(run: DesignRunManifest): DesignRunRevision[] {
  return run.order.map((id) => runRevision(run, id)).filter((rev): rev is DesignRunRevision => Boolean(rev));
}

export function directionRevisions(run: DesignRunManifest, direction: string): DesignRunRevision[] {
  return orderedRevisions(run).filter((rev) => rev.direction === direction);
}

/** The first revision of its direction: its board label is the direction's name (A1 Horizon, C1 Signals). */
export function isDirectionRoot(run: DesignRunManifest, rev: DesignRunRevision): boolean {
  return directionRevisions(run, rev.direction)[0]?.id === rev.id;
}

/** The board label: direction name for a direction's first revision, else the revision title. */
export function boardTitle(run: DesignRunManifest, rev: DesignRunRevision): string {
  if (rev.edit) return `${rev.edit.of ? `${runRevision(run, rev.edit.of)?.label ?? ""} ` : ""}edit ${rev.edit.number}`;
  return isDirectionRoot(run, rev) ? runDirection(run, rev).name : rev.title;
}

/** the chip a revision shows: its label, or "e1" for an edit (it sits under its version). */
export function revisionChip(rev: DesignRunRevision): string {
  return rev.edit ? `e${rev.edit.number}` : rev.label;
}

/** Revision select option: "A1 · Horizon" for a lone unbranched direction, else "C2 · Agent cards". */
export function revisionOptionLabel(run: DesignRunManifest, rev: DesignRunRevision): string {
  const direction = runDirection(run, rev);
  const lone = directionRevisions(run, direction.id).length === 1 && !direction.from;
  return `${rev.label} · ${lone ? direction.name : rev.title}`;
}

export function boardFor(rev: DesignRunRevision, sel: Pick<DesignRunSelection, "screen" | "state" | "viewport">) {
  return rev.boards.find((b) => b.screen === sel.screen && b.state === sel.state && b.viewport === sel.viewport);
}

export function selectionIsValid(run: DesignRunManifest, sel: Partial<DesignRunSelection> | null | undefined): sel is DesignRunSelection {
  if (!sel?.revision || !sel.screen || !sel.state || !sel.viewport) return false;
  const rev = runRevision(run, sel.revision);
  return Boolean(rev && boardFor(rev, sel as DesignRunSelection));
}

export type SelectionSource = "target" | "last" | "default";
export type ResolvedSelection = {
  selection: DesignRunSelection;
  source: SelectionSource;
  /** An exact target the run does not have: offer recovery, never switch silently. */
  missingTarget: Partial<DesignRunSelection> | null;
};

/**
 * The selection rule (plan 3.1): an exact target wins, then a valid last selection for this pane
 * and run, then the published default. A missing explicit target is reported, not replaced:
 * the caller shows recovery while the default stays only a suggestion.
 */
export function resolveSelection(
  run: DesignRunManifest,
  target: Partial<DesignRunSelection> | null | undefined,
  last: Partial<DesignRunSelection> | null | undefined,
): ResolvedSelection {
  // A link's review version is checked by the view against the board's versions, not here.
  const { version: _version, ...board } = (target ?? {}) as Partial<DesignRunSelection> & { version?: number };
  if (target && Object.values(board).some(Boolean)) {
    const base = selectionIsValid(run, last) ? last : run.default;
    const completed = { ...base, ...stripEmpty(board) } as DesignRunSelection;
    if (board.screen && board.screen !== base.screen && !board.state) {
      completed.state = run.screens.find((s) => s.id === board.screen)?.states[0]?.id ?? completed.state;
    }
    if (board.revision && !board.screen) {
      // A revision link keeps the screen in view when that revision has it.
      const rev = runRevision(run, board.revision);
      if (rev && !boardFor(rev, completed)) Object.assign(completed, rev.boards[0]);
    }
    if (selectionIsValid(run, completed)) return { selection: completed, source: "target", missingTarget: null };
    return { selection: run.default, source: "default", missingTarget: target };
  }
  if (selectionIsValid(run, last)) return { selection: last, source: "last", missingTarget: null };
  return { selection: run.default, source: "default", missingTarget: null };
}

function stripEmpty<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== "")) as Partial<T>;
}

/** Move to a revision, keeping screen, state and viewport when it has that board (else its first board). */
export function selectRevision(run: DesignRunManifest, sel: DesignRunSelection, revision: string): DesignRunSelection {
  const rev = runRevision(run, revision);
  if (!rev) return sel;
  const next = { ...sel, revision };
  if (boardFor(rev, next)) return next;
  const sameScreen = rev.boards.find((b) => b.screen === sel.screen && b.viewport === sel.viewport) ??
    rev.boards.find((b) => b.screen === sel.screen) ?? rev.boards[0]!;
  return { revision, screen: sameScreen.screen, state: sameScreen.state, viewport: sameScreen.viewport };
}

/** Change screen, state or viewport on the selected revision (the first state of a new screen). */
export function selectBoard(run: DesignRunManifest, sel: DesignRunSelection, change: Partial<Omit<DesignRunSelection, "revision">>): DesignRunSelection {
  const screen = change.screen ?? sel.screen;
  const state = change.state ?? (change.screen && change.screen !== sel.screen
    ? run.screens.find((s) => s.id === screen)?.states[0]?.id ?? sel.state
    : sel.state);
  return { ...sel, screen, state, viewport: change.viewport ?? sel.viewport };
}

/** Lineage parent: the revision's own parent (a branch's parent lives in another direction). */
export function revisionParent(run: DesignRunManifest, rev: DesignRunRevision): string | null {
  return rev.parent ?? runDirection(run, rev).from?.revision ?? null;
}

/** 's single and compare boards: fit width, two side by side from 630 px, capped at natural size. */
export function structuredBoardWidth(paneWidth: number, board: { width: number }, opts: { compact: boolean; two: boolean; zoom: number }) {
  return Math.round(Math.min(board.width, (paneWidth - (opts.compact ? 24 : 46) - (opts.two ? 24 : 0)) / (opts.two ? 2 : 1)) * opts.zoom);
}

export type CompareSide = { revision: string; board: DesignRunBoard | null };

/** Compare matches screen, state and viewport by ID; a missing counterpart is reported, not substituted. */
export function comparePair(run: DesignRunManifest, sel: DesignRunSelection, other: string): { left: CompareSide; right: CompareSide } {
  const side = (revision: string): CompareSide => {
    const rev = runRevision(run, revision);
    return { revision, board: rev ? boardFor(rev, sel) ?? null : null };
  };
  return { left: side(other), right: side(sel.revision) };
}

/** setRev: the other compare side never equals the selected revision. */
export function compareOther(run: DesignRunManifest, selected: string, other: string | null): string {
  const order = orderedRevisions(run).map((r) => r.id);
  if (other && other !== selected && order.includes(other)) return other;
  const parent = runRevision(run, selected);
  const p = parent ? revisionParent(run, parent) : null;
  if (p && order.includes(p)) return p;
  const index = order.indexOf(selected);
  return order[index > 0 ? index - 1 : 1] ?? selected;
}

/** A run link: `<run>/design-run.json`, optionally `#rev=c3&screen=agents&state=empty&viewport=phone&version=2`. */
export type RunLink = { manifestPath: string; target: Partial<DesignRunSelection> & { version?: number } };

export function parseRunLink(path: string): RunLink | null {
  const match = /^(.*[\\/])?design-run\.json(?:#(.*))?$/.exec(path);
  if (!match) return null;
  const manifestPath = (match[1] ?? "") + RUN_MANIFEST;
  const params = new URLSearchParams(match[2] ?? "");
  const target: RunLink["target"] = {};
  const rev = params.get("rev");
  if (rev) target.revision = rev;
  for (const key of ["screen", "state", "viewport"] as const) {
    const value = params.get(key);
    if (value) target[key] = value;
  }
  const version = Number(params.get("version"));
  if (Number.isInteger(version) && version > 0) target.version = version;
  return { manifestPath, target };
}

export function runLink(manifestPath: string, sel?: Partial<DesignRunSelection> & { version?: number }): string {
  const base = manifestPath.replace(/#.*$/, "");
  if (!sel) return base;
  const params = new URLSearchParams();
  if (sel.revision) params.set("rev", sel.revision);
  for (const key of ["screen", "state", "viewport"] as const) if (sel[key]) params.set(key, sel[key]!);
  if (sel.version) params.set("version", String(sel.version));
  const query = params.toString();
  return query ? `${base}#${query}` : base;
}

/** The next free direction letter for a branch (D after A, B and C). */
export function nextDirectionLetter(run: DesignRunManifest): string {
  const used = new Set(run.directions.map((d) => d.letter));
  for (let i = 0; i < 26 * 27; i += 1) {
    const letter = i < 26 ? String.fromCharCode(65 + i) : String.fromCharCode(64 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
    if (!used.has(letter)) return letter;
  }
  throw new Error("This mock-up has no free direction letters.");
}

/**
 * What an approval of this revision covers (6.1): exactly its boards. Screens it lacks, and the
 * states or viewports a covered screen lacks, are named so the sheet never claims more.
 */
export function revisionCoverage(run: DesignRunManifest, rev: DesignRunRevision) {
  const has = (screen: string, state: string, viewport: string) =>
    rev.boards.some((b) => b.screen === screen && b.state === state && b.viewport === viewport);
  const screens = run.screens.filter((s) => rev.boards.some((b) => b.screen === s.id));
  const viewports = run.viewports.filter((v) => rev.boards.some((b) => b.viewport === v.id));
  const gaps: string[] = run.screens.filter((s) => !screens.includes(s)).map((s) => s.label);
  for (const s of screens) {
    for (const state of s.states) {
      const missing = run.viewports.filter((v) => !has(s.id, state.id, v.id));
      if (!missing.length) continue;
      const name = s.states.length > 1 ? `${s.label} · ${state.label}` : s.label;
      gaps.push(missing.length === run.viewports.length ? name : `${name} on ${missing.map((v) => v.kind).join(" and ")}`);
    }
  }
  const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
  const count = (n: number) => words[n] ?? String(n);
  const plural = (n: number) => `screen${n === 1 ? "" : "s"}`;
  // The sheet's sentence: "Approve all three screens of this revision …" or "Approve all two screens in C3 (Agents, Accounts) …".
  const sheetText = screens.length === run.screens.length
    ? `all ${count(screens.length)} ${plural(screens.length)} of this revision`
    : `all ${count(screens.length)} ${plural(screens.length)} in ${rev.label} (${screens.map((s) => s.label).join(", ")})`;
  // The notice: "All three screens" or "Two of three screens".
  const screensText = screens.length === run.screens.length
    ? `All ${count(screens.length)} ${plural(screens.length)}`
    : `${count(screens.length).replace(/^\w/, (c) => c.toUpperCase())} of ${count(run.screens.length)} screens`;
  const sizes = viewports.length === run.viewports.length
    ? (viewports.length === 2 ? "both sizes" : "its size")
    : `${viewports.map((v) => v.kind).join(" and ")} size only`;
  const sizesShort = viewports.map((v) => v.kind).join(" and ");
  return { screens, viewports, gaps, sheetText, screensText, sizes, sizesShort, complete: gaps.length === 0 };
}
