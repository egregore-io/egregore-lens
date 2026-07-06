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
