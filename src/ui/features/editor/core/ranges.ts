import type { ChangeDesc, EditorState, Text } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { serializeRange, toSeparator } from "./serialize";
import {
  EDITOR_LIMITS,
  type C39AnchorResult,
  type C39FileRange,
  type EditorDocumentId,
  type EditorRange,
  type FrozenAnchor,
  type ReplaceRangeRequest,
  type ReplaceRangeResult,
  type TrackedRange,
  type TrackRangeResult,
} from "./types";

/** Converts 1-based status-bar cursor column to 0-based C39 UTF-16 column. */
export function lensCursorColumnToC39(column: number): number {
  return column - 1;
}

export function splitsSurrogatePair(doc: Text, pos: number): boolean {
  if (pos <= 0 || pos >= doc.length) return false;
  const line = doc.lineAt(pos);
  const offset = pos - line.from;
  if (offset <= 0 || offset >= line.text.length) return false;
  const prev = line.text.charCodeAt(offset - 1);
  const next = line.text.charCodeAt(offset);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

export function isValidEditorRange(doc: Text, range: EditorRange): boolean {
  if (
    !range ||
    typeof range !== "object" ||
    !Number.isSafeInteger(range.from) ||
    !Number.isSafeInteger(range.to) ||
    range.from < 0 ||
    range.to < range.from ||
    range.to > doc.length
  ) {
    return false;
  }
  return !splitsSurrogatePair(doc, range.from) && !splitsSurrogatePair(doc, range.to);
}

export function toFileRange(doc: Text, range: EditorRange): C39FileRange {
  if (!isValidEditorRange(doc, range)) {
    throw new RangeError(
      `Invalid editor range { from: ${range?.from}, to: ${range?.to} } for document length ${doc.length}.`,
    );
  }
  const startLine = doc.lineAt(range.from);
  const endLine = doc.lineAt(range.to);
  return Object.freeze({
    startLine: startLine.number,
    endLine: endLine.number,
    startColumn: range.from - startLine.from,
    endColumn: range.to - endLine.from,
  });
}

export function fromFileRange(doc: Text, fileRange: C39FileRange): EditorRange | null {
  if (!fileRange || typeof fileRange !== "object") return null;
  const { startLine, endLine, startColumn, endColumn } = fileRange;
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > doc.lines
  ) {
    return null;
  }
  const hasStartCol = startColumn !== undefined;
  const hasEndCol = endColumn !== undefined;
  if (hasStartCol !== hasEndCol) return null;

  const sLine = doc.line(startLine);
  const eLine = doc.line(endLine);

  let from: number;
  let to: number;
  if (hasStartCol && hasEndCol) {
    if (
      !Number.isSafeInteger(startColumn) ||
      !Number.isSafeInteger(endColumn) ||
      startColumn < 0 ||
      endColumn < 0 ||
      startColumn > sLine.length ||
      endColumn > eLine.length
    ) {
      return null;
    }
    from = sLine.from + startColumn;
    to = eLine.from + endColumn;
  } else {
    from = sLine.from;
    to = eLine.to;
  }

  if (to < from || splitsSurrogatePair(doc, from) || splitsSurrogatePair(doc, to)) {
    return null;
  }
  return Object.freeze({ from, to });
}

export function toC39Anchor(anchor: FrozenAnchor): C39AnchorResult {
  const quote = anchor.quote.replace(/\r\n|\r/g, "\n");
  if (quote.trim().length === 0) {
    return Object.freeze({ status: "refused", reason: "empty-quote" });
  }
  if (quote.length > EDITOR_LIMITS.quoteUnits) {
    return Object.freeze({ status: "refused", reason: "too-long" });
  }
  const before = anchor.before.replace(/\r\n|\r/g, "\n");
  const after = anchor.after.replace(/\r\n|\r/g, "\n");
  return Object.freeze({
    status: "ok",
    anchor: Object.freeze({
      ...anchor,
      quote,
      before,
      after,
    }),
  });
}

// --- Module-private WeakMap binding TrackedRange handles to issuing documents ---

type TrackedRangeRecord = {
  readonly documentId: EditorDocumentId;
  from: number;
  to: number;
  status: "live" | "deleted" | "released" | "disposed";
};

const trackedRangeOwners = new WeakMap<object, TrackedRangeRecord>();

export type TrackedRangeManager = Readonly<{
  track(range: EditorRange): TrackRangeResult;
  mapChanges(changes: ChangeDesc): void;
  replaceRange(request: ReplaceRangeRequest): ReplaceRangeResult;
  disposeAll(): void;
}>;

export type TrackedRangeHost = Readonly<{
  documentId: EditorDocumentId;
  isAlive(): boolean;
  isDisposingOrDisposed(): boolean;
  isReadOnly(): boolean;
  currentState(): EditorState;
  version(): number;
  savedInfo(): Readonly<{ version: number | null; revision: string | null }>;
  slice(range: EditorRange): string;
  dispatchReplace(spec: {
    from: number;
    to: number;
    insert: string;
    selection: "map" | "inserted" | "after";
  }): { version: number; range: EditorRange };
}>;

function adjustContextStart(doc: Text, pos: number): number {
  let clamped = Math.max(0, pos);
  if (splitsSurrogatePair(doc, clamped)) {
    clamped += 1;
  }
  return clamped;
}

function adjustContextEnd(doc: Text, pos: number): number {
  let clamped = Math.min(doc.length, pos);
  if (splitsSurrogatePair(doc, clamped)) {
    clamped -= 1;
  }
  return clamped;
}

type InspectedTarget =
  | Readonly<{ kind: "range"; from: number; to: number }>
  | Readonly<{ kind: "stale-deleted" }>
  | Readonly<{ kind: "invalid" }>;

function inspectReplaceTarget(
  documentId: EditorDocumentId,
  target: unknown,
): InspectedTarget {
  if (!target || typeof target !== "object") {
    return { kind: "invalid" };
  }

  // Classify via module-private WeakMap before reading any property of `target`.
  const owned = trackedRangeOwners.get(target);
  if (owned) {
    if (owned.documentId !== documentId || owned.status === "released" || owned.status === "disposed") {
      return { kind: "invalid" };
    }
    if (owned.status === "deleted") {
      return { kind: "stale-deleted" };
    }
    return { kind: "range", from: owned.from, to: owned.to };
  }

  // Contained inspection of a plain record target.
  try {
    const proto = Object.getPrototypeOf(target);
    if (proto !== Object.prototype && proto !== null) {
      return { kind: "invalid" };
    }
    const keys = Reflect.ownKeys(target);
    let fromVal: unknown = undefined;
    let toVal: unknown = undefined;
    for (const key of keys) {
      if (key === "current") {
        return { kind: "invalid" };
      }
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (!desc) continue;
      if ("get" in desc && desc.get !== undefined) return { kind: "invalid" };
      if ("set" in desc && desc.set !== undefined) return { kind: "invalid" };
      if (key === "from") fromVal = desc.value;
      if (key === "to") toVal = desc.value;
    }
    if (
      typeof fromVal !== "number" ||
      typeof toVal !== "number" ||
      !Number.isSafeInteger(fromVal) ||
      !Number.isSafeInteger(toVal)
    ) {
      return { kind: "invalid" };
    }
    return { kind: "range", from: fromVal, to: toVal };
  } catch {
    return { kind: "invalid" };
  }
}

export function createTrackedRangeManager(host: TrackedRangeHost): TrackedRangeManager {
  const liveRecords = new Set<TrackedRangeRecord>();

  function mapChanges(changes: ChangeDesc): void {
    for (const rec of liveRecords) {
      if (rec.status !== "live") continue;
      // Insertions exactly at an edge fall outside the tracked range:
      // from maps with assoc +1 (stays right of insertion at from),
      // to maps with assoc -1 (stays left of insertion at to).
      const nextFrom = changes.mapPos(rec.from, 1);
      const nextTo = changes.mapPos(rec.to, -1);
      if (nextTo <= nextFrom) {
        rec.from = nextFrom;
        rec.to = nextFrom;
        rec.status = "deleted";
        liveRecords.delete(rec);
      } else {
        rec.from = nextFrom;
        rec.to = nextTo;
      }
    }
  }

  function track(range: EditorRange): TrackRangeResult {
    if (!host.isAlive()) {
      return Object.freeze({ status: "disposed" });
    }
    const doc = host.currentState().doc;
    if (!isValidEditorRange(doc, range) || range.from === range.to) {
      return Object.freeze({ status: "invalid" });
    }
    if (liveRecords.size >= EDITOR_LIMITS.trackedRangesPerDocument) {
      return Object.freeze({ status: "limit" });
    }

    const record: TrackedRangeRecord = {
      documentId: host.documentId,
      from: range.from,
      to: range.to,
      status: "live",
    };
    liveRecords.add(record);

    const handle = {
      current() {
        if (!host.isAlive() || record.status === "disposed") {
          return Object.freeze({ status: "disposed" as const });
        }
        if (record.status === "released") {
          return Object.freeze({ status: "released" as const });
        }
        if (record.status === "deleted") {
          return Object.freeze({ status: "deleted" as const });
        }
        const r = Object.freeze({ from: record.from, to: record.to });
        return Object.freeze({
          status: "live" as const,
          version: host.version(),
          range: r,
          text: host.slice(r),
        });
      },

      freeze() {
        if (!host.isAlive() || record.status === "disposed") {
          return Object.freeze({ status: "disposed" as const });
        }
        if (record.status === "released") {
          return Object.freeze({ status: "released" as const });
        }
        if (record.status === "deleted") {
          return Object.freeze({ status: "deleted" as const });
        }
        const currentVersion = host.version();
        const saved = host.savedInfo();
        if (saved.version === null || saved.version !== currentVersion || saved.revision === null) {
          return Object.freeze({
            status: "unsaved" as const,
            version: currentVersion,
            savedVersion: saved.version,
          });
        }
        if (record.to - record.from > EDITOR_LIMITS.quoteUnits) {
          return Object.freeze({ status: "too-long" as const });
        }
        const st = host.currentState();
        const docNow = st.doc;
        const r = Object.freeze({ from: record.from, to: record.to });
        const beforeFrom = adjustContextStart(docNow, record.from - EDITOR_LIMITS.contextUnits);
        const afterTo = adjustContextEnd(docNow, record.to + EDITOR_LIMITS.contextUnits);

        const anchor: FrozenAnchor = Object.freeze({
          documentId: host.documentId,
          version: currentVersion,
          revision: saved.revision,
          range: r,
          fileRange: toFileRange(docNow, r),
          quote: host.slice(r),
          before: host.slice({ from: beforeFrom, to: record.from }),
          after: host.slice({ from: record.to, to: afterTo }),
        });

        // Tracking stops at freeze.
        record.status = "released";
        liveRecords.delete(record);
        return anchor;
      },

      release() {
        if (record.status === "live") {
          record.status = "released";
          liveRecords.delete(record);
        }
      },
    } as unknown as TrackedRange;

    trackedRangeOwners.set(handle, record);
    return Object.freeze({ status: "ok", range: handle });
  }

  function replaceRange(request: ReplaceRangeRequest): ReplaceRangeResult {
    // Step 1: disposed or disposing
    if (host.isDisposingOrDisposed()) {
      return Object.freeze({ status: "refused", reason: "disposed" });
    }
    // Step 2: malformed request
    if (
      !request ||
      typeof request !== "object" ||
      typeof request.expectText !== "string" ||
      typeof request.insert !== "string"
    ) {
      return Object.freeze({ status: "refused", reason: "invalid" });
    }
    const { expectText, expectVersion, insert, selection = "map" } = request;
    if (
      expectVersion !== undefined &&
      (typeof expectVersion !== "number" || !Number.isSafeInteger(expectVersion) || expectVersion < 0)
    ) {
      return Object.freeze({ status: "refused", reason: "invalid" });
    }
    if (selection !== "map" && selection !== "inserted" && selection !== "after") {
      return Object.freeze({ status: "refused", reason: "invalid" });
    }

    // Step 3: contained target classification
    const target = inspectReplaceTarget(host.documentId, request.target);
    if (target.kind === "invalid") {
      return Object.freeze({ status: "refused", reason: "invalid" });
    }
    if (target.kind === "stale-deleted") {
      return Object.freeze({ status: "stale", reason: "range-deleted" });
    }

    // Step 4: lifetime re-check after inspection
    if (host.isDisposingOrDisposed()) {
      return Object.freeze({ status: "refused", reason: "disposed" });
    }

    // Step 5: invalid or surrogate-splitting range against current state
    const st = host.currentState();
    const range: EditorRange = { from: target.from, to: target.to };
    if (!isValidEditorRange(st.doc, range)) {
      return Object.freeze({ status: "refused", reason: "invalid" });
    }

    // Step 6: insert over 1,048,576 units
    if (insert.length > EDITOR_LIMITS.replaceInsertUnits) {
      return Object.freeze({ status: "refused", reason: "too-large" });
    }

    // Step 7: read-only (including mixed documents)
    if (host.isReadOnly()) {
      return Object.freeze({ status: "refused", reason: "read-only" });
    }

    // Step 8: expectVersion mismatch
    if (expectVersion !== undefined && expectVersion !== host.version()) {
      return Object.freeze({ status: "stale", reason: "version-mismatch" });
    }

    // Step 9: serialized slice !== expectText
    const currentSlice = serializeRange(st, range);
    if (currentSlice !== expectText) {
      return Object.freeze({ status: "stale", reason: "text-mismatch" });
    }

    // Step 10: apply with normalized breaks & single undo step
    const normalizedInsert = toSeparator(insert, st.lineBreak);
    const applied = host.dispatchReplace({
      from: range.from,
      to: range.to,
      insert: normalizedInsert,
      selection,
    });
    return Object.freeze({
      status: "applied",
      version: applied.version,
      range: applied.range,
    });
  }

  function disposeAll(): void {
    for (const rec of liveRecords) {
      rec.status = "disposed";
    }
    liveRecords.clear();
  }

  return Object.freeze({
    track,
    mapChanges,
    replaceRange,
    disposeAll,
  });
}

export { isolateHistory };
