const flushers = new Set<() => void>();
let listening = false;

function handlePagehide(): void {
  const snapshot = [...flushers];
  for (const flush of snapshot) {
    if (!flushers.has(flush)) continue;
    try {
      flush();
    } catch {
      // A throwing flusher never blocks its siblings (L7a/L9).
    }
  }
}

export function registerPagehideFlush(flush: () => void): () => void {
  flushers.add(flush);
  if (!listening && typeof window !== "undefined") {
    window.addEventListener("pagehide", handlePagehide);
    listening = true;
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    flushers.delete(flush);
    if (flushers.size === 0 && listening && typeof window !== "undefined") {
      window.removeEventListener("pagehide", handlePagehide);
      listening = false;
    }
  };
}

export function livePagehideFlushCount(): number {
  return flushers.size;
}
