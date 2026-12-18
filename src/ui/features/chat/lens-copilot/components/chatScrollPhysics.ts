// Smooth momentum scrolling and eased programmatic follow for chat transcripts.
// Coordinates time constants and easing with the Lens phone motion spec:
//   - Momentum decay: exponential tau = 245ms, capped at 900ms
//   - Edge travel settle: max 17px, damping 0.24, exponential tau = 69ms
//   - Programmatic jump / new-message glide: 260ms cubic ease-out 1 - (1 - t)^3
//   - Streaming bottom follow: exponential chase tau = 55ms
//   - Respects prefers-reduced-motion: reduce (native scroll + instant jumps)

export const MOMENTUM_TAU_MS = 245;
export const MOMENTUM_MAX_MS = 900;
export const MOMENTUM_STOP_PX_PER_MS = 0.02;
export const MOMENTUM_MAX_VELOCITY_PX_PER_MS = 3.2;
export const EDGE_TRAVEL_MAX_PX = 17;
export const EDGE_DAMPING_FACTOR = 0.24;
export const EDGE_SETTLE_TAU_MS = 69;
export const PROGRAMMATIC_SCROLL_DURATION_MS = 260;
export const STREAM_FOLLOW_TAU_MS = 55;

export function prefersReducedMotion(): boolean {
  // In non-browser test environments without matchMedia (jsdom), land
  // programmatic scrolls synchronously so layout assertions stay deterministic.
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Cubic ease-out matching cubic-bezier(0.2, 0.75, 0.22, 1): starts responsive
 * and settles gently without a hard stop.
 */
export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) ** 3;
}

/**
 * Distinguish discrete desktop mouse-wheel notches from continuous trackpad
 * pixel streams. Trackpad streams already carry OS-native momentum and must
 * pass straight through to the compositor with zero lag or double-inertia.
 */
export function isDiscreteWheelEvent(
  event: Pick<WheelEvent, "deltaMode" | "deltaY" | "ctrlKey">,
  lastWheelTs: number,
  nowTs: number,
): boolean {
  if (event.ctrlKey || event.deltaY === 0) return false;
  if (event.deltaMode !== 0) return true;
  const absY = Math.abs(event.deltaY);
  if (absY < 40) return false;
  const gapMs = nowTs - lastWheelTs;
  // Standard Linux/Windows mouse wheels emit integer notch deltas (100/120px)
  // or coarse steps spaced >= 28ms apart.
  return gapMs >= 28 || Number.isInteger(absY / 40) || Number.isInteger(absY / 50);
}

export type ChatScrollMode = "instant" | "smooth" | "stream";

export type ChatScrollController = {
  onWheel(event: WheelEvent): boolean;
  scrollToBottom(mode: ChatScrollMode): void;
  cancel(): void;
  isProgrammaticActive(): boolean;
  dispose(): void;
};

export function createChatScrollController({
  scrollEl,
  contentEl,
  onSyncScrollTop,
  onUserDetach,
  onUserWheelScroll,
  reducedMotion = prefersReducedMotion,
}: {
  scrollEl: HTMLElement;
  contentEl: () => HTMLElement | null;
  onSyncScrollTop: (scrollTop: number) => void;
  onUserDetach: () => void;
  onUserWheelScroll?: (scrollTop: number, deltaPx: number) => void;
  reducedMotion?: () => boolean;
}): ChatScrollController {
  let momentumRaf: number | null = null;
  let programmaticRaf: number | null = null;
  let velocityPxPerMs = 0;
  let bouncePx = 0;
  let lastWheelTs = -Infinity;
  let disposed = false;

  const setBounceTransform = (px: number) => {
    const inner = contentEl();
    if (!inner) return;
    if (Math.abs(px) < 0.15) {
      if (inner.style.transform) inner.style.transform = "";
      return;
    }
    inner.style.transform = `translate3d(0, ${px.toFixed(2)}px, 0)`;
  };

  const cancelMomentum = () => {
    if (momentumRaf !== null) {
      window.cancelAnimationFrame(momentumRaf);
      momentumRaf = null;
    }
    velocityPxPerMs = 0;
    if (bouncePx !== 0) {
      bouncePx = 0;
      setBounceTransform(0);
    }
  };

  const cancelProgrammatic = () => {
    if (programmaticRaf !== null) {
      window.cancelAnimationFrame(programmaticRaf);
      programmaticRaf = null;
    }
  };

  const cancel = () => {
    cancelMomentum();
    cancelProgrammatic();
  };

  const maxScrollTop = () => Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);

  const applyWheelStep = (deltaPx: number) => {
    const oldTop = scrollEl.scrollTop;
    const limit = maxScrollTop();
    const nextTop = Math.max(0, Math.min(limit, oldTop + deltaPx));
    scrollEl.scrollTop = nextTop;
    onUserWheelScroll?.(scrollEl.scrollTop, deltaPx);
    const consumed = scrollEl.scrollTop - oldTop;
    const leftover = deltaPx - consumed;
    if (Math.abs(leftover) > 0.5 && (scrollEl.scrollTop <= 0 || scrollEl.scrollTop >= limit - 1)) {
      bouncePx = Math.max(
        -EDGE_TRAVEL_MAX_PX,
        Math.min(EDGE_TRAVEL_MAX_PX, bouncePx - leftover * EDGE_DAMPING_FACTOR),
      );
      setBounceTransform(bouncePx);
    } else if (bouncePx !== 0) {
      bouncePx = 0;
      setBounceTransform(0);
    }
  };

  const startCoast = () => {
    if (momentumRaf !== null) window.cancelAnimationFrame(momentumRaf);
    const startTs = performance.now();
    let lastTs = startTs;
    const step = (now: number) => {
      if (disposed) {
        momentumRaf = null;
        return;
      }
      const dt = Math.max(0, Math.min(32, now - lastTs));
      lastTs = now;
      const elapsed = now - startTs;
      if (elapsed < MOMENTUM_MAX_MS && Math.abs(velocityPxPerMs) > MOMENTUM_STOP_PX_PER_MS) {
        applyWheelStep(velocityPxPerMs * dt);
        velocityPxPerMs *= Math.exp(-dt / MOMENTUM_TAU_MS);
        if (Math.abs(bouncePx) > 0.2) {
          velocityPxPerMs = 0;
        }
      } else if (Math.abs(bouncePx) > 0.2) {
        bouncePx *= Math.exp(-dt / EDGE_SETTLE_TAU_MS);
        setBounceTransform(bouncePx);
      } else {
        bouncePx = 0;
        velocityPxPerMs = 0;
        setBounceTransform(0);
        momentumRaf = null;
        return;
      }
      momentumRaf = window.requestAnimationFrame(step);
    };
    momentumRaf = window.requestAnimationFrame(step);
  };

  const onWheel = (event: WheelEvent): boolean => {
    cancelProgrammatic();
    const now = performance.now();
    const discrete = isDiscreteWheelEvent(event, lastWheelTs, now);
    lastWheelTs = now;
    if (event.deltaY < 0 && scrollEl.scrollTop > 0) {
      onUserDetach();
    }
    if (reducedMotion() || !discrete || scrollEl.clientHeight <= 0) {
      cancelMomentum();
      return false;
    }
    const lineScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scrollEl.clientHeight * 0.85 : 1;
    const rawDelta = event.deltaY * lineScale;
    // If the user reverses direction mid-coast, drop opposite momentum immediately.
    if (velocityPxPerMs !== 0 && Math.sign(rawDelta) !== Math.sign(velocityPxPerMs)) {
      velocityPxPerMs = 0;
    }
    event.preventDefault();
    // Apply a small immediate impulse (22%) on frame 0 so the wheel feels
    // instantly responsive, and carry the rest as weighty exponential decay.
    const immediateImpulse = rawDelta * 0.22;
    applyWheelStep(immediateImpulse);
    const addedVelocity = (rawDelta * 0.78) / MOMENTUM_TAU_MS;
    velocityPxPerMs = Math.max(
      -MOMENTUM_MAX_VELOCITY_PX_PER_MS,
      Math.min(MOMENTUM_MAX_VELOCITY_PX_PER_MS, velocityPxPerMs + addedVelocity),
    );
    startCoast();
    return true;
  };

  const scrollToBottom = (mode: ChatScrollMode) => {
    if (disposed) return;
    if (mode === "instant" || reducedMotion() || scrollEl.clientHeight <= 0) {
      cancelProgrammatic();
      scrollEl.scrollTop = scrollEl.scrollHeight;
      onSyncScrollTop(scrollEl.scrollTop);
      return;
    }
    const target = maxScrollTop();
    const start = scrollEl.scrollTop;
    const distance = target - start;
    if (Math.abs(distance) <= 1.5) {
      cancelProgrammatic();
      scrollEl.scrollTop = scrollEl.scrollHeight;
      onSyncScrollTop(scrollEl.scrollTop);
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
        const liveTarget = maxScrollTop();
        const remaining = liveTarget - scrollEl.scrollTop;
        if (Math.abs(remaining) <= 1.25) {
          scrollEl.scrollTop = scrollEl.scrollHeight;
          onSyncScrollTop(scrollEl.scrollTop);
          programmaticRaf = null;
          return;
        }
        const alpha = 1 - Math.exp(-dt / STREAM_FOLLOW_TAU_MS);
        scrollEl.scrollTop = scrollEl.scrollTop + remaining * alpha;
        onSyncScrollTop(scrollEl.scrollTop);
        programmaticRaf = window.requestAnimationFrame(step);
      };
      programmaticRaf = window.requestAnimationFrame(step);
      return;
    }

    // Smooth programmatic glide (Jump to latest / new message arriving):
    // 260ms cubic ease-out tracking the live bottom target.
    cancelProgrammatic();
    const startTs = performance.now();
    const originTop = scrollEl.scrollTop;
    const step = (now: number) => {
      if (disposed) {
        programmaticRaf = null;
        return;
      }
      const progress = Math.max(0, Math.min(1, (now - startTs) / PROGRAMMATIC_SCROLL_DURATION_MS));
      const liveTarget = maxScrollTop();
      const eased = easeOutCubic(progress);
      scrollEl.scrollTop = originTop + (liveTarget - originTop) * eased;
      onSyncScrollTop(scrollEl.scrollTop);
      if (progress >= 1) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
        onSyncScrollTop(scrollEl.scrollTop);
        programmaticRaf = null;
        return;
      }
      programmaticRaf = window.requestAnimationFrame(step);
    };
    programmaticRaf = window.requestAnimationFrame(step);
  };

  return {
    onWheel,
    scrollToBottom,
    cancel,
    isProgrammaticActive: () => programmaticRaf !== null,
    dispose: () => {
      disposed = true;
      cancel();
    },
  };
}
