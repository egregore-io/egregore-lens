// Above this many turns, mount only the visible window via @tanstack/react-virtual.
// Below it the flat render is cheaper than the virtualization overhead. Mirrors
// CopilotKit's CopilotChatMessageView (VIRTUALIZE_THRESHOLD = 50).
export const VIRTUALIZE_THRESHOLD = 50;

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
  let measured = 0;
  for (const row of rows) {
    const index = Number(row.dataset.index);
    const size = row.getBoundingClientRect().height;
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(size) || size <= 0) {
      continue;
    }
    resizeItem(index, size);
    measured += 1;
  }
  return measured;
}
