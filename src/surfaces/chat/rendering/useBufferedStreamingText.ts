import { useEffect, useRef, useState } from "react";

const SLOW_UPDATE_GAP_MS = 140;
const DISPLAY_TICK_MS = 34;
const INITIAL_FAST_DELAY_MS = 42;
const MAX_BUFFER_LAG_MS = 140;
const WORDS_PER_TICK = 5;
const LARGE_BACKLOG_CHARS = 900;

function nowMs() {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function wordCount(value: string): number {
  return value.trim().match(/\S+/g)?.length ?? 0;
}

function nextChunkLength(value: string): number {
  if (value.length <= 1) return value.length;
  if (value.length > LARGE_BACKLOG_CHARS) {
    return Math.max(160, Math.ceil(value.length / 3));
  }

  let words = 0;
  let lastBoundary = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (/\s/.test(char)) {
      if (index > 0 && !/\s/.test(value[index - 1] ?? "")) {
        words += 1;
        lastBoundary = index + 1;
        if (char === "\n" || words >= WORDS_PER_TICK) {
          return lastBoundary;
        }
      }
    }
  }
  return value.length;
}

export function useBufferedStreamingText(raw: string): string {
  const [displayed, setDisplayed] = useState(raw);
  const displayedRef = useRef(raw);
  const targetRef = useRef(raw);
  const timerRef = useRef<number | null>(null);
  const lastRawAtRef = useRef<number | null>(null);
  const bufferStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    displayedRef.current = displayed;
  }, [displayed]);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current == null) return;
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };

    const flushTo = (value: string) => {
      clearTimer();
      targetRef.current = value;
      displayedRef.current = value;
      bufferStartedAtRef.current = null;
      setDisplayed(value);
    };

    if (!raw || raw.length < displayedRef.current.length) {
      lastRawAtRef.current = raw ? nowMs() : null;
      flushTo(raw);
      return;
    }

    const now = nowMs();
    const lastRawAt = lastRawAtRef.current;
    const slowUpdate =
      lastRawAt == null || now - lastRawAt > SLOW_UPDATE_GAP_MS;
    lastRawAtRef.current = now;
    targetRef.current = raw;

    const pending = raw.slice(displayedRef.current.length);
    if (!pending) return;

    if (slowUpdate) {
      flushTo(raw);
      return;
    }

    if (bufferStartedAtRef.current == null) {
      bufferStartedAtRef.current = now;
    }

    const pump = () => {
      timerRef.current = null;
      const target = targetRef.current;
      const current = displayedRef.current;
      if (!target || target.length <= current.length) return;

      const backlog = target.slice(current.length);
      const elapsed = nowMs() - (bufferStartedAtRef.current ?? nowMs());
      const chunkLength =
        elapsed >= MAX_BUFFER_LAG_MS || wordCount(backlog) <= WORDS_PER_TICK
          ? backlog.length
          : nextChunkLength(backlog);
      const next = current + backlog.slice(0, chunkLength);
      displayedRef.current = next;
      setDisplayed(next);

      if (next.length < target.length) {
        timerRef.current = window.setTimeout(pump, DISPLAY_TICK_MS);
      } else {
        bufferStartedAtRef.current = null;
      }
    };

    if (timerRef.current == null) {
      timerRef.current = window.setTimeout(pump, INITIAL_FAST_DELAY_MS);
    }
  }, [raw]);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return displayed;
}
