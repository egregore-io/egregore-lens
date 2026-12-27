// What a review command may be given. The window is not trusted: every rule is
// checked where the command runs. Geometry is in parts of the shown page.
import type { ReviewAnchor, ReviewRect, ReviewSuggestionKind, ReviewSuggestionStatus, ReviewTextEdit, ReviewVersionKind } from "../runtime/types/reviews";

export const MEDIA: Readonly<Record<string, string>> = {
  pdf: "application/pdf", html: "text/html", htm: "text/html", png: "image/png", apng: "image/apng", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml", avif: "image/avif", ico: "image/x-icon",
};
const MIB = 1024 * 1024;
export const MOST_EDITS = 512;
export const MOST_EDIT_BYTES = 512 * 1024;
export const MOST_DETAIL_BYTES = 512 * 1024;

export function mediaOf(path: string): { mime: string; mostBytes: number } {
  const mime = MEDIA[/\.([^./\\]+)$/.exec(path)?.[1].toLowerCase() ?? ""];
  if (!mime) throw new Error("Select a PDF, image or HTML file");
  return { mime, mostBytes: (mime === "application/pdf" ? 50 : 16) * MIB };
}

function whole(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100_000) throw new Error("Invalid " + what);
  return value;
}
export const versionNumber = (value: unknown) => whole(value, "review version");

function text(value: unknown, what: string, most: number, least = 0): string {
  if (typeof value !== "string" || /\p{Cs}/u.test(value)) throw new Error(`Invalid ${what}`);
  const length = Array.from(value).length;
  if (length < least || length > most) throw new Error(`The ${what} must have ${least} to ${most} characters`);
  return value;
}

/** `files`: it may consist of these alone. */
export function noteText(value: unknown, files = false): string {
  const body = text(value, "note", 8000);
  if (/\p{Cc}/u.test(body.replace(/[\n\t]/g, ""))) throw new Error("Invalid note");
  if (!body.trim() && !files) throw new Error("A note needs text");
  return body;
}

function rect(raw: unknown): ReviewRect {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new Error("Invalid review region");
  }
  const [x, y, width, height] = raw as ReviewRect;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.0000001 || y + height > 1.0000001) {
    throw new Error("Review region falls outside the page");
  }
  return [x, y, width, height];
}

const optional = (value: unknown, what: string, most: number, least = 0) => (value == null ? null : text(value, what, most, least));

export function place(raw: { page: unknown; rect: unknown; key?: unknown; quote?: unknown }) {
  return {
    page: whole(raw.page, "page"), rect: rect(raw.rect),
    key: optional(raw.key, "text key", 2048, 1), quote: optional(raw.quote, "quote", 8000),
  };
}

export function textEdits(raw: unknown): ReviewTextEdit[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MOST_EDITS) throw new Error(`Expected 1 to ${MOST_EDITS} text edits`);
  return raw.map((item: ReviewTextEdit) => {
    const at = place({ ...item.anchor, rect: [item.anchor?.x, item.anchor?.y, item.anchor?.width, item.anchor?.height] });
    const key = text(item.key, "text key", 2048, 1);
    if (whole(item.page, "page") !== at.page || (at.key !== null && at.key !== key)) {
      throw new Error("Text edit location does not match its anchor");
    }
    const [x, y, width, height] = at.rect;
    const anchor: ReviewAnchor = { page: at.page, x, y, width, height, key: at.key, quote: at.quote };
    return { key, page: at.page, before: text(item.before, "text", 16000), after: text(item.after, "text", 16000), anchor };
  });
}

function oneLine(value: unknown, what: string, most: number, least = 0): string {
  const line = text(value, what, most).trim();
  if (line.length < least || /\p{Cc}/u.test(line)) throw new Error("Invalid " + what);
  return line;
}

function oneOf<T extends string>(value: unknown, what: string, all: readonly T[]): T {
  if (!all.includes(value as T)) throw new Error(`Unsupported ${what}`);
  return value as T;
}
const VERSION_KINDS: readonly ReviewVersionKind[] = ["initial", "manual", "ai_accepted", "auto_before_send", "restore", "return"];
const SUGGESTION_KINDS: readonly ReviewSuggestionKind[] = ["text_replace", "text_insert", "highlight", "whiteout", "form_value", "note", "pdf_patch"];
export const suggestionStatus = (value: unknown) =>
  oneOf<ReviewSuggestionStatus>(value, "suggestion status", ["pending", "accepted", "rejected"]);
const sha256 = (value: unknown, what: string) => {
  const hash = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid " + what);
  return hash;
};

export type SaveInput = { author?: string; summary?: string; kind?: ReviewVersionKind; mergeWindowSec?: number;
  expectedSha256?: string; acceptedSuggestionIds?: readonly string[] };
export function savedVersion(raw: SaveInput) {
  const window = raw.mergeWindowSec ?? 120;
  if (typeof window !== "number" || !Number.isFinite(window) || window < 0) throw new Error("Invalid time for joining saves");
  const accepted = raw.acceptedSuggestionIds ?? [];
  if (!Array.isArray(accepted) || accepted.length > 512) throw new Error("At most 512 suggestions can be accepted at once");
  return {
    author: oneLine(raw.author ?? "You", "author", 120, 1), summary: oneLine(raw.summary ?? "Manual edit", "summary", 500),
    kind: oneOf(raw.kind ?? "manual", "review version kind", VERSION_KINDS), window,
    expected: raw.expectedSha256 === undefined ? null : sha256(raw.expectedSha256, "hash of the saved file"),
    accepted: [...new Set(accepted.map((id) => oneLine(id, "suggestion", 128)))].filter(Boolean),
  };
}

export type SuggestionInput = { threadId?: string | null; author: string; summary?: string; kind: ReviewSuggestionKind; page: number;
  rect?: { x: number; y: number; width: number; height: number } | null; beforeText?: string; afterText?: string; anchorKey?: string;
  payload?: Record<string, unknown>; baseHash?: string };
export function suggestion(raw: SuggestionInput) {
  const at = raw.rect == null ? null : rect([raw.rect.x, raw.rect.y, raw.rect.width, raw.rect.height]);
  const details = raw.payload ?? {};
  if (!details || typeof details !== "object" || Array.isArray(details)) throw new Error("The details of a suggestion must be an object");
  const payload = JSON.stringify(details);
  if (new TextEncoder().encode(payload).length > MOST_DETAIL_BYTES) {
    throw new Error("The details of this suggestion are larger than 512 KiB. It was not stored; send the changed file instead.");
  }
  return {
    threadId: raw.threadId == null ? null : oneLine(raw.threadId, "discussion", 128) || null,
    author: oneLine(raw.author, "author", 120, 1), summary: text(raw.summary ?? "", "summary", 1000),
    kind: oneOf(raw.kind, "suggestion kind", SUGGESTION_KINDS), page: whole(raw.page, "page"),
    rect: at && JSON.stringify({ x: at[0], y: at[1], width: at[2], height: at[3] }),
    before: text(raw.beforeText ?? "", "text", 16000), after: text(raw.afterText ?? "", "text", 16000),
    anchorKey: oneLine(raw.anchorKey ?? "", "anchor", 2048), payload,
    base: raw.baseHash === undefined ? null : sha256(raw.baseHash, "base version"),
  };
}

export type ReturnedFile = { bytes: Uint8Array; sha256: string; byteSize: number; mimeType: string };
export const hashOf = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const NOT_WHOLE = "The returned file did not arrive as it was sent, so it was not taken.";
/** The file as it came, taken once: what is checked is what is stored. Or the sentence why it is not taken. */
export async function returnedFile({ bytes, sha256: claimed, byteSize, mimeType }: ReturnedFile): Promise<ReturnedFile | string> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== byteSize || !byteSize) return NOT_WHOLE;
  if (byteSize > 16 * MIB) return "The returned file has more than 16 MiB, so it was not taken.";
  const own = bytes.slice();
  const hash = await hashOf(own);
  return hash === String(claimed).trim().toLowerCase() ? { bytes: own, sha256: hash, byteSize, mimeType } : NOT_WHOLE;
}

export function author(raw: { id: string; label: string } = { id: "user", label: "User" }) {
  return { id: oneLine(raw.id, "author", 128, 1), label: oneLine(raw.label, "author", 120, 1) };
}
