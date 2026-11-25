import type { CallbackFence } from "./fence";
import {
  EDITOR_LIMITS,
  type ContextContributedItem,
  type ContextContributionRequest,
  type ContributeContextItems,
  type EditorDocumentId,
  type EditorRange,
} from "./types";

function codePointLength(value: string): number {
  let count = 0;
  for (const _cp of value) count += 1;
  return count;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Computes the contribution window for `pointer` within `line`:
 * whole line when <= 2,000 units, otherwise <= 2,000 units around `pointer`
 * clamped inside `[line.from, line.to]`, never splitting a surrogate pair.
 */
export function computeContributionWindow(
  line: Readonly<{ from: number; to: number }>,
  pointer: number,
  readSlice: (range: EditorRange) => string,
): Readonly<{ from: number; to: number; text: string }> {
  const maxUnits = EDITOR_LIMITS.contributionWindowUnits;
  if (line.to - line.from <= maxUnits) {
    return Object.freeze({
      from: line.from,
      to: line.to,
      text: readSlice({ from: line.from, to: line.to }),
    });
  }

  const half = Math.floor(maxUnits / 2);
  let from = Math.max(line.from, pointer - half);
  let to = from + maxUnits;
  if (to > line.to) {
    to = line.to;
    from = Math.max(line.from, to - maxUnits);
  }

  let text = readSlice({ from, to });
  // Avoid starting on a low surrogate or ending on a high surrogate.
  if (text.length > 0 && isLowSurrogate(text.charCodeAt(0))) {
    from += 1;
    text = text.slice(1);
  }
  if (text.length > 0 && isHighSurrogate(text.charCodeAt(text.length - 1))) {
    to -= 1;
    text = text.slice(0, -1);
  }

  return Object.freeze({ from, to, text });
}

export type RunContextContributionOptions = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  selectionGeneration: number;
  pointer: number;
  line: Readonly<{ number: number; from: number; to: number }>;
  window: Readonly<{ from: number; to: number; text: string }>;
  wordHint: EditorRange | null;
  selection: EditorRange;
  readSlice(range: EditorRange): string;
  isStillCurrent(): boolean;
  contributor: ContributeContextItems;
  fence: CallbackFence;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}>;

function extractAndValidateCandidates(
  rawResult: unknown,
  line: Readonly<{ from: number; to: number }>,
  readSlice: (range: EditorRange) => string,
): readonly ContextContributedItem[] {
  if (!rawResult || typeof rawResult !== "object") return [];

  const valid: ContextContributedItem[] = [];
  const seenIds = new Set<string>();

  try {
    const rawLen = (rawResult as { length?: unknown }).length;
    if (typeof rawLen !== "number" || !Number.isFinite(rawLen) || rawLen <= 0) {
      return [];
    }
    const inspectCount = Math.min(Math.floor(rawLen), EDITOR_LIMITS.contributedCandidatesInspected);
    for (let i = 0; i < inspectCount; i += 1) {
      if (valid.length >= EDITOR_LIMITS.contributedItems) break;
      try {
        const entry = (rawResult as Record<number, unknown>)[i];
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const id = rec.id;
        const label = rec.label;
        const rawTarget = rec.target;
        const expectText = rec.expectText;
        if (!rawTarget || typeof rawTarget !== "object") continue;
        const targetObj = rawTarget as Record<string, unknown>;
        const from = targetObj.from;
        const to = targetObj.to;

        if (typeof id !== "string" || !EDITOR_LIMITS.markLayerName.test(id)) continue;
        if (seenIds.has(id)) continue;
        if (
          typeof label !== "string" ||
          label.trim().length === 0 ||
          codePointLength(label) > EDITOR_LIMITS.contributedLabel
        ) {
          continue;
        }
        if (
          typeof from !== "number" ||
          typeof to !== "number" ||
          !Number.isSafeInteger(from) ||
          !Number.isSafeInteger(to) ||
          from < line.from ||
          to < from ||
          to > line.to ||
          to - from > EDITOR_LIMITS.contributedTargetUnits
        ) {
          continue;
        }
        if (
          typeof expectText !== "string" ||
          expectText.length > EDITOR_LIMITS.contributedTargetUnits
        ) {
          continue;
        }
        const target: EditorRange = Object.freeze({ from, to });
        const actual = readSlice(target);
        if (actual !== expectText) continue;

        seenIds.add(id);
        valid.push(Object.freeze({ id, label, target, expectText }));
      } catch {
        // A throw while reading a candidate drops that candidate alone.
        continue;
      }
    }
  } catch {
    // A throw while reading the array drops the result.
    return [];
  }

  return Object.freeze(valid);
}

/**
 * Runs `contributeContextItems` with a 150ms monotonic deadline checked at all 4 points:
 * (1) immediately after sync return,
 * (2) after promise settlement (before reading candidates),
 * (3) after bounded candidate extraction/validation,
 * (4) immediately before adoption (with exact ownership re-check).
 */
export async function runContextContribution(
  options: RunContextContributionOptions,
): Promise<readonly ContextContributedItem[]> {
  const now = options.now ?? (() => performance.now());
  const scheduleTimeout = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimeout =
    options.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));

  const deadline = now() + EDITOR_LIMITS.contributionDeadlineMs;
  if (!options.isStillCurrent()) return [];

  const request: ContextContributionRequest = Object.freeze({
    documentId: options.documentId,
    version: options.version,
    selectionGeneration: options.selectionGeneration,
    pointer: options.pointer,
    line: Object.freeze({ ...options.line }),
    window: Object.freeze({ ...options.window }),
    wordHint: options.wordHint ? Object.freeze({ ...options.wordHint }) : null,
    selection: Object.freeze({ ...options.selection }),
  });

  const callResult = options.fence(
    "contributeContextItems",
    options.isStillCurrent,
    options.contributor,
    request,
  );
  if (callResult.outcome !== "called") return [];

  // Check 1: immediately after synchronous return.
  if (now() > deadline || !options.isStillCurrent()) {
    return [];
  }

  let resolved: unknown = callResult.value;
  if (resolved && typeof (resolved as PromiseLike<unknown>).then === "function") {
    let expired = false;
    let timerHandle: unknown = null;
    try {
      const remaining = Math.max(0, deadline - now());
      resolved = await new Promise<unknown>((resolvePromise) => {
        timerHandle = scheduleTimeout(() => {
          expired = true;
          resolvePromise(null);
        }, remaining);
        Promise.resolve(resolved).then(
          (val) => {
            if (timerHandle !== null) {
              cancelTimeout(timerHandle);
              timerHandle = null;
            }
            resolvePromise(expired ? null : val);
          },
          (err) => {
            if (timerHandle !== null) {
              cancelTimeout(timerHandle);
              timerHandle = null;
            }
            // Isolate rejection through fence reporting.
            options.fence("contributeContextItems", () => true, () => {
              throw err;
            });
            resolvePromise(null);
          },
        );
      });
    } finally {
      if (timerHandle !== null) {
        cancelTimeout(timerHandle);
      }
    }
    // Check 2: after promise settlement, BEFORE reading any candidate.
    if (expired || now() > deadline || !options.isStillCurrent()) {
      return [];
    }
  }

  // Contained, bounded extraction and validation (<= 32 inspected, <= 8 kept).
  const validated = extractAndValidateCandidates(resolved, options.line, options.readSlice);

  // Check 3: after bounded candidate extraction/validation.
  if (now() > deadline) {
    return [];
  }

  // Check 4: immediately before adoption (exact ownership + deadline).
  if (!options.isStillCurrent() || now() > deadline) {
    return [];
  }

  return validated;
}
