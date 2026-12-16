/**
 * C36 surface header descriptor — host validation and the registration gate.
 * Contract: docs/contracts/surface-header-descriptor.md.
 *
 * A descriptor is untrusted provider data. The host reads each field once,
 * copies it into a frozen plain object and enforces the exact bounds; anything
 * over-bound, malformed, unknown or carrying extra fields is ABSENT (`null`),
 * so the header falls back to today's rendering.
 */
import type {
  ExtensionSurfaceContribution,
  SurfaceHeaderDescriptor,
  SurfaceHeaderGlyphId,
  SurfaceHeaderStatusTone,
} from "@/ports";
import { validatePresentationMark } from "@/ui/workbench/chrome/header/PresentationMark";

export const SURFACE_HEADER_BOUNDS = Object.freeze({
  title: 120,
  subtitle: 80,
  statusLabel: 40,
  seed: 256,
  aggregateBytes: 1024,
});

const GLYPH_IDS = {
  agent: true,
  chat: true,
  thread: true,
  terminal: true,
  file: true,
  folder: true,
  web: true,
} as const satisfies Record<SurfaceHeaderGlyphId, true>;

/** The closed host allowlist of leading glyph ids. */
export const SURFACE_HEADER_GLYPH_IDS = Object.freeze(
  Object.keys(GLYPH_IDS) as SurfaceHeaderGlyphId[],
);

const TONES: ReadonlySet<string> = new Set<SurfaceHeaderStatusTone>([
  "neutral",
  "positive",
  "warning",
  "danger",
]);

const DESCRIPTOR_FIELDS = new Set(["title", "subtitle", "subtitleMark", "leading", "status", "tabStatus"]);
const LEADING_FIELDS = new Set(["kind", "id", "seed"]);
const GLYPH_FIELDS = new Set(["kind", "id"]);
const AVATAR_FIELDS = new Set(["kind", "seed"]);
const STATUS_FIELDS = new Set(["tone", "label"]);

// Unicode category Cc (C0, DEL, C1), as the other host text bounds.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;

class Absent extends Error {}

function absent(): never {
  throw new Absent();
}

/** Plain object (or null-prototype object) with only `allowed` own keys. */
function readRecord(value: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) absent();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) absent();
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) absent();
    // Read once; a throwing getter makes the descriptor absent.
    out[key] = (value as Record<string, unknown>)[key];
  }
  return out;
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") absent();
  const text = value.replace(CONTROL_GLOBAL, "").trim();
  const length = codePoints(text);
  if (length === 0 || length > max) absent();
  return text;
}

function opaqueSeed(value: unknown): string {
  if (typeof value !== "string" || CONTROL.test(value)) absent();
  const length = codePoints(value);
  if (length === 0 || length > SURFACE_HEADER_BOUNDS.seed) absent();
  return value;
}

function onlyFields(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) if (!allowed.has(key)) absent();
}

function readLeading(value: unknown): NonNullable<SurfaceHeaderDescriptor["leading"]> {
  const record = readRecord(value, LEADING_FIELDS);
  if (record.kind === "glyph") {
    onlyFields(record, GLYPH_FIELDS);
    const id = record.id;
    if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(GLYPH_IDS, id)) absent();
    return Object.freeze({ kind: "glyph", id: id as SurfaceHeaderGlyphId });
  }
  if (record.kind === "avatar") {
    onlyFields(record, AVATAR_FIELDS);
    return Object.freeze({ kind: "avatar", seed: opaqueSeed(record.seed) });
  }
  return absent();
}

function readStatus(value: unknown): NonNullable<SurfaceHeaderDescriptor["status"]> {
  const record = readRecord(value, STATUS_FIELDS);
  const tone = record.tone;
  if (typeof tone !== "string" || !TONES.has(tone)) absent();
  return Object.freeze({
    tone: tone as SurfaceHeaderStatusTone,
    label: plainText(record.label, SURFACE_HEADER_BOUNDS.statusLabel),
  });
}

/**
 * The validated, frozen descriptor, or `null` when the raw value is absent,
 * over-bound or malformed. `undefined` field values count as omitted.
 */
export function validateSurfaceHeaderDescriptor(raw: unknown): SurfaceHeaderDescriptor | null {
  try {
    const record = readRecord(raw, DESCRIPTOR_FIELDS);
    const out: {
      title?: string;
      subtitle?: string;
      subtitleMark?: NonNullable<SurfaceHeaderDescriptor["subtitleMark"]>;
      leading?: NonNullable<SurfaceHeaderDescriptor["leading"]>;
      status?: NonNullable<SurfaceHeaderDescriptor["status"]>;
      tabStatus?: NonNullable<SurfaceHeaderDescriptor["tabStatus"]>;
    } = {};
    if (record.title !== undefined) out.title = plainText(record.title, SURFACE_HEADER_BOUNDS.title);
    if (record.subtitle !== undefined) {
      out.subtitle = plainText(record.subtitle, SURFACE_HEADER_BOUNDS.subtitle);
    }
    if (record.subtitleMark !== undefined) {
      // Amendment 1: a malformed mark is dropped ON ITS OWN; the subtitle
      // text (its fallback) and the rest of the descriptor are kept.
      const mark = validatePresentationMark(record.subtitleMark);
      if (mark) out.subtitleMark = mark;
    }
    if (record.leading !== undefined) out.leading = readLeading(record.leading);
    if (record.status !== undefined) out.status = readStatus(record.status);
    if (record.tabStatus !== undefined) out.tabStatus = readStatus(record.tabStatus);
    const bytes = new TextEncoder().encode(JSON.stringify(out)).length;
    if (bytes > SURFACE_HEADER_BOUNDS.aggregateBytes) return null;
    return Object.freeze(out);
  } catch {
    // Absent, a throwing getter or proxy trap: all mean "no descriptor".
    return null;
  }
}

/** Structural equality of two validated descriptors (stable references). */
export function sameSurfaceHeaderDescriptor(
  a: SurfaceHeaderDescriptor | null,
  b: SurfaceHeaderDescriptor | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Registration gate (C36): a surface supplies the descriptor factory exactly
 * when it declares `header: "descriptor"`, and never together with an
 * explicit `HeaderControls` title seat. Called by the extension host's surface
 * registry for bundled and manifest surfaces alike; throws at registration.
 */
export function assertSurfaceHeaderDeclaration(
  extensionId: string,
  contribution: Pick<
    ExtensionSurfaceContribution,
    "id" | "header" | "headerFactory" | "HeaderControls"
  >,
): void {
  // Each field is read exactly once (a bundled contribution may use getters).
  const id = contribution.id;
  const header = contribution.header;
  const headerFactory = contribution.headerFactory;
  const HeaderControls = contribution.HeaderControls;
  const where = `[surface-header] ${extensionId} surface "${id}"`;
  const declared = header !== undefined;
  if (declared && header !== "descriptor") {
    throw new Error(`${where}: header must be "descriptor" (got ${JSON.stringify(header)}).`);
  }
  if (declared && typeof headerFactory !== "function") {
    throw new Error(
      `${where} declares header "descriptor" but supplies no headerFactory. ` +
        `Add headerFactory or remove header.`,
    );
  }
  if (!declared && headerFactory !== undefined) {
    throw new Error(
      `${where} supplies a headerFactory without declaring header "descriptor". ` +
        `Declare header: "descriptor" or remove headerFactory.`,
    );
  }
  if (declared && HeaderControls) {
    throw new Error(
      `${where} declares both an explicit HeaderControls title seat and a header descriptor. ` +
        `Keep one: HeaderControls replaces the whole title seat; the descriptor fills the generated one.`,
    );
  }
}
