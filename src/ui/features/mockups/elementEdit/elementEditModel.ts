// T-1773: edit an element on the fly in the Mock-ups design (edit-element-v1, every open question
// at the mock-up's default, Operator 2026-12-17). Pure: the change set, undo/redo/revert, the plain
// words each change is said in, and the per-board draft that survives the pane closing.
// The page itself only previews changes (electron/mockupEditEngine.cjs); Lens writes the file.

export type Swatch = { name: string; value: string; token: string | null };

/** What the inspector shows of the selected element (measured in the page by the engine). */
export type ElementInfo = {
  selector: string;
  key: string | null;
  tag: string;
  name: string;
  quote: string;
  size: [number, number];
  /** Page fractions, as note picks report them. */
  rect: [number, number, number, number];
  crumbs: { name: string; selector: string }[];
  parent: string | null;
  firstChild: string | null;
  /** The element's editable text; null when it has none of its own (a group). */
  text: string | null;
  /** Icons beside the text that stay when it changes. */
  icons: number;
  children: string[];
  childCount: number;
  fontSize: number;
  width: { mode: "auto" | "fill" | "fixed"; px: number };
  height: { mode: "auto" | "fill" | "fixed"; px: number };
  color: { value: string; token: string | null };
  fill: { value: string; token: string | null };
  padding: [number, number, number, number];
  margin: [number, number, number, number];
  gap: number | null;
  group: boolean;
  index: number;
  siblings: number;
  parentName: string;
  palette: { fills: Swatch[]; texts: Swatch[]; sizes: number[] };
};

/** A size that is set in pixels (Width and Height: Auto, Fill, Fixed). */
export const FIXED = "fixed" as const;

export type EditKind = "text" | "style" | "remove" | "duplicate" | "move";
export type EditSection = "text" | "size" | "colour" | "spacing" | "arrange";
export type StyleMap = Record<string, string>;

export type EditOp = {
  id: string;
  kind: EditKind;
  selector: string;
  key: string | null;
  quote: string;
  section: EditSection;
  /** What the engine applies. */
  text?: string;
  set?: StyleMap;
  dir?: -1 | 1;
  /** What the change set records. */
  before: string | StyleMap | null;
  after: string | StyleMap | null;
  /** "“Services” heading", "Sync now button". */
  what: string;
  /** "Text changed to “Connected services”", "Space between 8 → 12 px". */
  how: string;
  /** One plain sentence for the owner. */
  instruction: string;
  /** The message's short form after the element's name: "change the text from “A” to “B”". */
  step?: string;
  /** Option 9: the view the change was made in ("desktop 1360", "phone 390"). */
  viewport: string;
  /** Edited from a docked note. */
  note?: { number: number; text: string; threadId: string };
  /** Same element, same property: a later step replaces this one (typing, stepping). */
  merge?: string;
  /** A style change's values in words ("Field grey", "8 px"). */
  labels?: { before: string; after: string };
};

export type EditDraft = { ops: EditOp[]; undone: EditOp[] };
export const emptyDraft: EditDraft = { ops: [], undone: [] };

let serial = 0;
export const newOpId = () => `e${Date.now().toString(36)}${(serial += 1).toString(36)}`;

/** A new change. Typing in Text or stepping one value merges into the change it continues. */
export function addChange(draft: EditDraft, op: EditOp): EditDraft {
  const last = draft.ops.at(-1);
  if (last && op.merge && last.merge === op.merge && last.selector === op.selector) {
    const merged: EditOp = {
      ...op, id: last.id, before: last.before, note: op.note ?? last.note,
      ...(op.labels ? { labels: { before: last.labels?.before ?? op.labels.before, after: op.labels.after } } : {}),
    };
    const words = describe(merged);
    const same = JSON.stringify(merged.before) === JSON.stringify(merged.after);
    return { ops: same ? draft.ops.slice(0, -1) : [...draft.ops.slice(0, -1), { ...merged, ...words }], undone: [] };
  }
  return { ops: [...draft.ops, op], undone: [] };
}

/** Undo the newest change: it stays listed, crossed out, until a new change is made. */
export function undo(draft: EditDraft): EditDraft {
  const last = draft.ops.at(-1);
  return last ? { ops: draft.ops.slice(0, -1), undone: [...draft.undone, last] } : draft;
}

export function redo(draft: EditDraft): EditDraft {
  const last = draft.undone.at(-1);
  return last ? { ops: [...draft.ops, last], undone: draft.undone.slice(0, -1) } : draft;
}

/** Revert one change on its own; the others stay. */
export function revert(draft: EditDraft, id: string): EditDraft {
  return { ops: draft.ops.filter((op) => op.id !== id), undone: draft.undone };
}

/** Revert every change one section of one element made (the section's "Changed ↶"). */
export function revertSection(draft: EditDraft, selector: string, section: EditSection): EditDraft {
  return { ops: draft.ops.filter((op) => !(op.selector === selector && op.section === section)), undone: draft.undone };
}

export function changedSections(draft: EditDraft, selector: string | null): Set<EditSection> {
  return new Set(selector ? draft.ops.filter((op) => op.selector === selector).map((op) => op.section) : []);
}

/** The operations the page applies, in order (engine shape only). */
export function engineOps(draft: EditDraft) {
  return draft.ops.map((op) => ({
    id: op.id, kind: op.kind, selector: op.selector,
    ...(op.kind === "text" ? { text: op.text ?? "" } : {}),
    ...(op.kind === "style" ? { set: op.set ?? {} } : {}),
    ...(op.kind === "move" ? { dir: op.dir ?? 1 } : {}),
  }));
}

/** Numbered markers on the board: one per change still on the page. */
export function changeMarks(draft: EditDraft): { n: number; selector: string }[] {
  return draft.ops.flatMap((op, i) => (op.kind === "remove" ? [] : [{ n: i + 1, selector: op.selector }]));
}

// ---- plain words -------------------------------------------------------------------------------

const KIND_WORDS: Record<string, string> = {
  h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
  button: "button", a: "link", p: "text", span: "text", label: "label", li: "item", img: "image",
  input: "field", select: "menu", textarea: "field", section: "section", nav: "navigation", header: "header",
  footer: "footer", small: "text", b: "text", strong: "text", em: "text", td: "cell", th: "cell",
};

export function listJoin(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const quoted = (s: string) => `“${s.length > 40 ? `${s.slice(0, 39)}…` : s}”`;

/** How a change names its element: "“Services” heading", "Sync now button", "Sync now and Configure". */
export function elementWhat(info: Pick<ElementInfo, "tag" | "name" | "text" | "group" | "children">): string {
  if (info.group && info.children.length >= 2 && info.children.length <= 3) return listJoin(info.children);
  const kind = KIND_WORDS[info.tag];
  if (info.text !== null && kind === "heading") return `${quoted(info.name)} heading`;
  if (kind && !info.name.toLowerCase().endsWith(kind)) return `${info.name} ${kind}`;
  return info.name;
}

const PROP_WORDS: Record<string, string> = {
  "font-size": "Font size", width: "Width", height: "Height", color: "Text colour", "background-color": "Fill",
  padding: "Padding", margin: "Margin", gap: "Space between",
};

/** The plain words for a change, from its kind and values. */
export function describe(op: Pick<EditOp, "kind" | "what" | "before" | "after" | "dir" | "merge" | "labels">) {
  const what = op.what;
  // "the “Services” heading", but "Sync now and Configure" (a group named by its items).
  const the = what.includes(" and ") ? what : `the ${what}`;
  if (op.kind === "text") {
    const from = quoted(String(op.before ?? ""));
    const to = quoted(String(op.after ?? ""));
    return {
      how: `Text changed to ${to}`,
      instruction: `Change the text of ${the} from ${from} to ${to}.`,
      step: `change the text from ${from} to ${to}`,
    };
  }
  if (op.kind === "remove") return { how: "Removed", instruction: `Remove ${the}.`, step: "remove it" };
  if (op.kind === "duplicate") return { how: "Duplicated", instruction: `Duplicate ${the}, the copy right after it.`, step: "duplicate it, the copy right after it" };
  if (op.kind === "move") {
    const way = op.dir === -1 ? "up" : "down";
    return { how: `Moved ${way}`, instruction: `Move ${the} ${way} one place among its siblings.`, step: `move it ${way} one place among its siblings` };
  }
  const prop = op.merge?.split(":")[1] ?? "";
  const word = PROP_WORDS[prop] ?? prop;
  const before = op.labels?.before ?? "";
  const after = op.labels?.after ?? "";
  if (prop === "gap") {
    const between = what.includes(" and ") ? `the space between ${what}` : `the space between the items of ${the}`;
    return { how: `${word} ${before} → ${after}`, instruction: `Change ${between} from ${before} to ${after}.`,
      step: `change the space between them from ${before} to ${after}` };
  }
  const lower = word.toLowerCase();
  return {
    how: `${word} ${before} → ${after}`,
    instruction: `Change the ${lower} of ${the} from ${before} to ${after}.`,
    step: `change the ${lower} from ${before} to ${after}`,
  };
}

// ---- building a change from the inspector -----------------------------------------------------

export type ChangeContext = { viewport: string; note?: EditOp["note"] };

const base = (info: ElementInfo, ctx: ChangeContext, section: EditSection) => ({
  id: newOpId(),
  selector: info.selector,
  key: info.key,
  quote: info.quote,
  section,
  what: elementWhat(info),
  viewport: ctx.viewport,
  ...(ctx.note ? { note: ctx.note } : {}),
});

export function textChange(info: ElementInfo, text: string, ctx: ChangeContext): EditOp {
  const op = { ...base(info, ctx, "text"), kind: "text" as const, text, before: info.text ?? "", after: text, merge: "text:text" };
  return { ...op, ...describe(op) };
}

/**
 * A style change of one property (padding and margin set their four sides together).
 * `labels` say the values in words ("Field grey", "8 px").
 */
export function styleChange(
  info: ElementInfo,
  prop: string,
  set: StyleMap,
  before: StyleMap,
  labels: { before: string; after: string },
  ctx: ChangeContext,
  section: EditSection,
): EditOp {
  const op = { ...base(info, ctx, section), kind: "style" as const, set, before, after: { ...set }, merge: `style:${prop}`, labels };
  return { ...op, ...describe(op) };
}

export function arrangeChange(info: ElementInfo, kind: "remove" | "duplicate" | "move", ctx: ChangeContext, dir?: -1 | 1): EditOp {
  const op = {
    ...base(info, ctx, "arrange"),
    kind,
    ...(kind === "move" ? { dir } : {}),
    before: kind === "move" ? String(info.index) : null,
    after: kind === "move" ? String(info.index + (dir ?? 1)) : null,
  };
  return { ...op, ...describe(op) };
}

// ---- sizes, steps and colours ------------------------------------------------------------------

export const SPACING_STEPS = [0, 4, 8, 12, 16, 24, 32] as const;

/** The next step up or down from a value (values between steps land on the nearest step that way). */
export function stepFrom(value: number, delta: 1 | -1, steps: readonly number[] = SPACING_STEPS): number {
  const list = [...steps].sort((a, b) => a - b);
  if (delta > 0) return list.find((s) => s > value + 0.01) ?? list.at(-1)!;
  return [...list].reverse().find((s) => s < value - 0.01) ?? list[0]!;
}

export const px = (n: number) => `${Math.round(n * 100) / 100}px`;
export const pxWords = (n: number) => `${Math.round(n * 10) / 10}`;

/** "9 · 13" (vertical · horizontal) when the sides pair up, else the four sides. */
export function sidesWords(sides: readonly number[]): string {
  const [t, r, b, l] = sides.map((n) => Math.round(n * 10) / 10);
  if (t === b && r === l) return t === r ? `${t}` : `${t} · ${r}`;
  return `${t} ${r} ${b} ${l}`;
}

export const LENS_SWATCHES = [
  { name: "Good", token: "--lens-good" },
  { name: "Warning", token: "--lens-warning" },
  { name: "Danger", token: "--lens-danger" },
  { name: "Accent", token: "--lens-accent" },
] as const;

/** A page variable in words: "--jira-primary" reads "Jira primary". */
export function swatchName(swatch: Pick<Swatch, "token" | "value" | "name">): string {
  if (!swatch.token) return swatch.value === "transparent" ? "None" : swatch.value;
  const lens = LENS_SWATCHES.find((s) => s.token === swatch.token);
  if (lens) return lens.name;
  const words = swatch.token.replace(/^--/, "").replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : swatch.value;
}

/** The CSS value a swatch sets: the page's own variable, a Lens token with its value as fallback, or the colour. */
export function swatchValue(swatch: Swatch, lens: boolean): string {
  if (!swatch.token) return swatch.value;
  return lens ? `var(${swatch.token}, ${swatch.value})` : `var(${swatch.token})`;
}

// ---- the per-board draft (option 6): survives the pane closing, this session only ---------------

export type BoardDraft = EditDraft & { note?: EditOp["note"] | null };
const drafts = new Map<string, BoardDraft>();
const listeners = new Set<() => void>();

export function readDraft(path: string): BoardDraft {
  return drafts.get(path) ?? emptyDraft;
}

export function writeDraft(path: string, draft: BoardDraft): void {
  if (!draft.ops.length && !draft.undone.length) drafts.delete(path);
  else drafts.set(path, draft);
  for (const listener of listeners) listener();
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only. */
export function clearDrafts(): void {
  drafts.clear();
}

// ---- the inspect report from the phone's frame (the desktop one is checked in Electron) -----------

const str = (v: unknown, n: number): string | null => (typeof v === "string" && v.length <= n ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1_000_000 ? v : null);
const colour = (c: unknown): { value: string; token: string | null } | null => {
  if (!c || typeof c !== "object") return null;
  const { value, token } = c as { value?: unknown; token?: unknown };
  const v = str(value, 16);
  if (!v || !/^(#[0-9a-f]{6}([0-9a-f]{2})?|transparent)$/i.test(v)) return null;
  const t = token === null || token === undefined ? null : str(token, 80);
  if (t !== null && !/^--[A-Za-z0-9_-]+$/.test(t)) return null;
  return { value: v, token: t };
};
const swatches = (list: unknown): Swatch[] =>
  Array.isArray(list) ? list.slice(0, 12).map(colour).filter((c): c is NonNullable<typeof c> => Boolean(c))
    .map((c) => ({ name: c.token ?? c.value, ...c })) : [];

/** Bound what a page may report about an element; a malformed report is refused (undefined). */
export function sanitizeInspect(raw: unknown): ElementInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const info = raw as Record<string, unknown>;
  const selector = str(info.selector, 2000);
  const tag = str(info.tag, 40);
  const name = str(info.name, 80);
  if (!selector || !tag || name === null) return undefined;
  const four = (a: unknown) => (Array.isArray(a) && a.length === 4 && a.every((n) => num(n) !== null) ? (a.slice() as [number, number, number, number]) : null);
  const rect = four(info.rect);
  if (!rect || !rect.every((n) => n >= 0 && n <= 1)) return undefined;
  const size = Array.isArray(info.size) && info.size.length === 2 && info.size.every((n) => num(n) !== null) ? (info.size.slice() as [number, number]) : [0, 0] as [number, number];
  const mode = (m: unknown): ElementInfo["width"] => {
    const v = m as { mode?: unknown; px?: unknown } | null;
    return v && (v.mode === "auto" || v.mode === "fill" || v.mode === "fixed") && num(v.px) !== null
      ? { mode: v.mode, px: v.px as number } : { mode: "auto", px: 0 };
  };
  const key = str(info.key, 1420);
  const palette = (info.palette && typeof info.palette === "object" ? info.palette : {}) as Record<string, unknown>;
  return {
    selector,
    key: key && /^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(key) ? key : null,
    tag,
    name,
    quote: str(info.quote, 280) ?? "",
    size,
    rect,
    crumbs: Array.isArray(info.crumbs) ? info.crumbs.slice(0, 12).filter((c) => str(c?.name, 80) !== null && str(c?.selector, 2000))
      .map((c) => ({ name: c.name as string, selector: c.selector as string })) : [],
    parent: str(info.parent, 2000),
    firstChild: str(info.firstChild, 2000),
    text: str(info.text, 4000),
    icons: num(info.icons) ?? 0,
    children: Array.isArray(info.children) ? info.children.slice(0, 6).filter((c): c is string => str(c, 80) !== null) : [],
    childCount: num(info.childCount) ?? 0,
    fontSize: num(info.fontSize) ?? 0,
    width: mode(info.width),
    height: mode(info.height),
    color: colour(info.color) ?? { value: "transparent", token: null },
    fill: colour(info.fill) ?? { value: "transparent", token: null },
    padding: four(info.padding) ?? [0, 0, 0, 0],
    margin: four(info.margin) ?? [0, 0, 0, 0],
    gap: num(info.gap),
    group: info.group === true,
    index: num(info.index) ?? 0,
    siblings: num(info.siblings) ?? 1,
    parentName: str(info.parentName, 80) ?? "",
    palette: {
      fills: swatches(palette.fills),
      texts: swatches(palette.texts),
      sizes: Array.isArray(palette.sizes) ? palette.sizes.filter((n): n is number => num(n) !== null && (n as number) > 0 && (n as number) < 400).slice(0, 8) : [],
    },
  };
}
