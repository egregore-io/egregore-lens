// Above this many turns, mount only the visible window via @tanstack/react-virtual.
// Below it the flat render is cheaper than the virtualization overhead. Mirrors
// CopilotKit's CopilotChatMessageView (VIRTUALIZE_THRESHOLD = 50).
export const VIRTUALIZE_THRESHOLD = 50;

// bottom-up initial render window and scroll-up batching so
// chat opens paint the first screenful in a single commit, bottom-anchored,
// with zero per-message trickle and older history paged in on scroll-up.
export const INITIAL_BOTTOM_UP_TURNS = 20;
export const BOTTOM_UP_PAGE_STEP = 20;
export const SCREENFUL_BATCH_SIZE = 5;
export const SCREENFUL_OVERSCAN_RATIO = 1.35;

type TurnHeightSample = {
  kind: string;
  /** Many rows that are drawn as one line. */
  work?: unknown;
  /** Consecutive event rows collapsed into one EventLine. */
  events?: boolean;
  items?: ReadonlyArray<{
    kind: string;
    item?: unknown;
  }>;
};

export type EstimateTurnHeightOptions = {
  /** Versioned chats clamp long user messages to 12 lines until expanded. */
  clampLongUser?: boolean;
};

/**
 * How high one turn will be, about. The first screenful is counted with short
 * ones, so that it never has too few turns; a list that draws only a part needs
 * the whole height (`mostPx` without a limit).
 */
export function estimateTurnHeightPx(
  turn: TurnHeightSample,
  contentWidthPx: number,
  mostPx = 640,
  options?: EstimateTurnHeightOptions,
): number {
  if (turn.kind !== "turn" || !turn.items?.length) return 72;
  if (turn.work || turn.events) return 52;
  const charsPerLine = Math.max(32, Math.floor((Math.max(260, contentWidthPx) - 32) / 8.2));
  let total = 16; // turn gap/margin
  for (const entry of turn.items) {
    const raw = entry.item as
      | { role?: unknown; content?: unknown; renderKind?: unknown; calls?: readonly unknown[] }
      | undefined;
    if (entry.kind === "message") {
      if (raw?.renderKind === "provider_reasoning" || raw?.renderKind === "provider_reasoning_opaque") {
        total += 36;
        continue;
      }
      const content = typeof raw?.content === "string" ? raw.content : "";
      const rawLines = content ? content.split("\n") : [""];
      const isUser = raw?.role === "user";
      if (isUser && options?.clampLongUser && (content.length > 1800 || rawLines.length > 24)) {
        total += 28 + 12 * 24 + 28;
        continue;
      }
      let visualLines = 0;
      for (const line of rawLines) {
        visualLines += Math.max(1, Math.ceil(line.length / charsPerLine));
      }
      const baseChrome = isUser ? 28 : 34;
      const lineHeight = 24;
      const clampedLines = mostPx === 640 ? Math.min(visualLines, 24) : visualLines;
      total += baseChrome + clampedLines * lineHeight;
    } else if (entry.kind === "tool-call-group") {
      const count = Array.isArray(raw?.calls) ? raw.calls.length : 1;
      total += 44 + Math.min(count, 4) * 12;
    } else {
      total += 48;
    }
  }
  return Math.max(52, Math.min(total, mostPx));
}

/**
 * Measure the viewport height and pick enough newest turns (rounded up to a
 * batch of SCREENFUL_BATCH_SIZE = 5, capped at INITIAL_BOTTOM_UP_TURNS = 20)
 * to cover the first screenful plus overscan in ONE commit.
 * When layout height is unavailable (e.g. headless/jsdom tests), falls back to
 * INITIAL_BOTTOM_UP_TURNS.
 */
export function computeInitialScreenfulTurnCount(
  turns: readonly TurnHeightSample[],
  viewportHeightPx: number,
  contentWidthPx: number,
  options?: EstimateTurnHeightOptions,
): number {
  if (turns.length === 0) return INITIAL_BOTTOM_UP_TURNS;
  if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) {
    return INITIAL_BOTTOM_UP_TURNS;
  }
  const targetHeight = Math.max(320, viewportHeightPx) * SCREENFUL_OVERSCAN_RATIO;
  let accumulated = 0;
  let needed = 0;
  const maxInitial = Math.min(turns.length, INITIAL_BOTTOM_UP_TURNS);
  for (let i = turns.length - 1; i >= turns.length - maxInitial; i -= 1) {
    accumulated += estimateTurnHeightPx(turns[i]!, contentWidthPx, 640, options);
    needed += 1;
    if (accumulated >= targetHeight) break;
  }
  const batched = Math.ceil(needed / SCREENFUL_BATCH_SIZE) * SCREENFUL_BATCH_SIZE;
  return Math.max(
    Math.min(turns.length, SCREENFUL_BATCH_SIZE),
    Math.min(INITIAL_BOTTOM_UP_TURNS, batched),
  );
}

export function sliceBottomUpTurns<T>(
  turns: readonly T[],
  windowSize: number,
): {
  turns: readonly T[];
  hiddenBeforeCount: number;
  startIndex: number;
} {
  const limit = Math.max(1, Math.trunc(windowSize));
  if (turns.length <= limit) {
    return { turns, hiddenBeforeCount: 0, startIndex: 0 };
  }
  const startIndex = turns.length - limit;
  return {
    turns: turns.slice(startIndex),
    hiddenBeforeCount: startIndex,
    startIndex,
  };
}

/** Virtualize only once a real scroll element exists AND the turn count is large. */
export function shouldVirtualizeTurns(
  turnCount: number,
  scrollElement: HTMLElement | null,
): boolean {
  return scrollElement != null && turnCount > VIRTUALIZE_THRESHOLD;
}

/**
 * Turns safe to mount on the non-virtualized branch.
 *
 * On initial mount `scrollElement` is still null until the ref callback fires
 * synchronously during commit. When `turns.length > VIRTUALIZE_THRESHOLD`,
 * falling through to a flat render would synchronously mount every turn in the
 * transcript only to tear them all down on the immediate virtualized commit.
 * Returning an empty placeholder lets the scroll container attach first so
 * virtualization takes over before paint without freezing the main thread.
 */
export function flatTurnsToRender<T>(
  turns: readonly T[],
  scrollElement: HTMLElement | null,
): readonly T[] {
  if (scrollElement == null && turns.length > VIRTUALIZE_THRESHOLD) {
    return [];
  }
  return turns;
}

/** Scroll state follows the rendered chat projection, not just runtime session id. */
export function chatScrollThreadKey({
  chatId,
  sessionId,
}: {
  chatId: string;
  sessionId: string | null;
}): string {
  return sessionId ? `${sessionId}::${chatId}` : chatId;
}

/** True when the un-scrolled tail is within `thresholdPx` of the bottom. */
export function isNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  thresholdPx: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= thresholdPx;
}

/** Re-measure once after paint and once after renderer-driven layout settles. */
export function scheduleSettledLayoutMeasure(
  requestFrame: (callback: FrameRequestCallback) => number,
  cancelFrame: (handle: number) => void,
  measure: () => void,
): () => void {
  let secondFrame: number | null = null;
  const firstFrame = requestFrame(() => {
    measure();
    secondFrame = requestFrame(measure);
  });
  return () => {
    cancelFrame(firstFrame);
    if (secondFrame !== null) cancelFrame(secondFrame);
  };
}

/** Commit the DOM height of every mounted virtual row, bypassing stale estimates. */
export function measureRenderedVirtualRows(
  rows: Iterable<HTMLElement>,
  resizeItem: (index: number, size: number) => void,
): number {
  // Batch all geometry reads before committing virtualizer writes (zero read-write thrash).
  const batch: Array<{ index: number; size: number }> = [];
  for (const row of rows) {
    const index = Number(row.dataset.index);
    const size = row.getBoundingClientRect().height;
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(size) || size <= 0) {
      continue;
    }
    batch.push({ index, size });
  }
  for (const item of batch) {
    resizeItem(item.index, item.size);
  }
  return batch.length;
}
