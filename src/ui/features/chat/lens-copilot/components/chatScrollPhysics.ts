// Eased moves of a chat that Lens makes itself: the glide to the end and the
// chase of a growing answer. The reader's own scrolling belongs to the browser.
// With prefers-reduced-motion every move is a jump.

export const PROGRAMMATIC_SCROLL_DURATION_MS = 260;
export const STREAM_FOLLOW_TAU_MS = 55;
/** Subpixel/fractional-DPI rounding tolerance when deciding whether a scroller is at the bottom. */
export const BOTTOM_ROUNDING_PX = 4;

export function prefersReducedMotion(): boolean {
  // In non-browser test environments without matchMedia (jsdom), land
  // programmatic scrolls synchronously so layout assertions stay deterministic.
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Starts at once and settles gently. */
export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) ** 3;
}

export type ChatScrollMode = "instant" | "smooth" | "stream";

export type ChatScrollController = {
  scrollToBottom(mode: ChatScrollMode): void;
  cancel(): void;
  isProgrammaticActive(): boolean;
  dispose(): void;
};

export function createChatScrollController({
  scrollEl,
  onSyncScrollTop,
  reducedMotion = prefersReducedMotion,
}: {
  scrollEl: HTMLElement;
  onSyncScrollTop: (scrollTop: number) => void;
  reducedMotion?: () => boolean;
}): ChatScrollController {
  let programmaticRaf: number | null = null;
  let disposed = false;

  const cancelProgrammatic = () => {
    if (programmaticRaf !== null) {
      window.cancelAnimationFrame(programmaticRaf);
      programmaticRaf = null;
    }
  };

  const scrollToBottom = (mode: ChatScrollMode) => {
    if (disposed) return;
    const height = scrollEl.scrollHeight;
    const viewport = scrollEl.clientHeight;
    const target = Math.max(0, height - viewport);
    if (mode === "instant" || reducedMotion() || viewport <= 0) {
      cancelProgrammatic();
      scrollEl.scrollTop = height;
      onSyncScrollTop(target);
      return;
    }
    const start = scrollEl.scrollTop;
    const distance = target - start;
    if (Math.abs(distance) <= 1.5) {
      cancelProgrammatic();
      scrollEl.scrollTop = height;
      onSyncScrollTop(target);
      return;
    }

    if (mode === "stream") {
      // Smooth exponential chase while streaming content grows: never restarts
      // from zero on each token and settles without stair-step jumps.
      if (programmaticRaf !== null) return;
      let lastTs = performance.now();
      const step = (now: number) => {
        if (disposed) {
          programmaticRaf = null;
          return;
        }
        const dt = Math.max(0, Math.min(32, now - lastTs));
        lastTs = now;
        const liveHeight = scrollEl.scrollHeight;
        const liveTarget = Math.max(0, liveHeight - scrollEl.clientHeight);
        const currentTop = scrollEl.scrollTop;
        const remaining = liveTarget - currentTop;
        if (Math.abs(remaining) <= 1.25) {
          scrollEl.scrollTop = liveHeight;
          onSyncScrollTop(liveTarget);
          programmaticRaf = null;
          return;
        }
        const alpha = 1 - Math.exp(-dt / STREAM_FOLLOW_TAU_MS);
        const nextTop = Math.min(liveTarget, Math.max(0, currentTop + remaining * alpha));
        scrollEl.scrollTop = nextTop;
        onSyncScrollTop(nextTop);
        programmaticRaf = window.requestAnimationFrame(step);
      };
      programmaticRaf = window.requestAnimationFrame(step);
      return;
    }

    // Smooth programmatic glide (Jump to latest / new message arriving):
    // 260ms cubic ease-out tracking the live bottom target.
    cancelProgrammatic();
    const startTs = performance.now();
    const originTop = start;
    const step = (now: number) => {
      if (disposed) {
        programmaticRaf = null;
        return;
      }
      const progress = Math.max(0, Math.min(1, (now - startTs) / PROGRAMMATIC_SCROLL_DURATION_MS));
      const liveHeight = scrollEl.scrollHeight;
      const liveTarget = Math.max(0, liveHeight - scrollEl.clientHeight);
      if (progress >= 1) {
        scrollEl.scrollTop = liveHeight;
        onSyncScrollTop(liveTarget);
        programmaticRaf = null;
        return;
      }
      const eased = easeOutCubic(progress);
      const nextTop = Math.min(liveTarget, Math.max(0, originTop + (liveTarget - originTop) * eased));
      scrollEl.scrollTop = nextTop;
      onSyncScrollTop(nextTop);
      programmaticRaf = window.requestAnimationFrame(step);
    };
    programmaticRaf = window.requestAnimationFrame(step);
  };

  return {
    scrollToBottom,
    cancel: cancelProgrammatic,
    isProgrammaticActive: () => programmaticRaf !== null,
    dispose: () => {
      disposed = true;
      cancelProgrammatic();
    },
  };
}
