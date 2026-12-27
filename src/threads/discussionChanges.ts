import { LensStoreError, type LensStoreTransport } from "./storage/transport";

// Construct once per authenticated visit. A signal invalidates summaries only.
// Each reader must resolve its own current owners before returning any rows.
export function discussionChanges(store: Pick<LensStoreTransport, "changes">, generation: () => number | null) {
  const visit = generation();
  const listeners = new Set<() => void>();
  const current = () => visit !== null && generation() === visit;
  let run = 0;
  let waiting = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function invalidate() {
    for (const listener of [...listeners]) {
      if (!current()) return;
      if (listeners.has(listener)) listener();
    }
  }

  async function watch(id: number, retry = 0) {
    const active = () => id === run && current() && listeners.size > 0;
    let afterSeq = 0;
    let expectedBootEpoch: string | undefined;
    while (active()) {
      try {
        const page = await store.changes(expectedBootEpoch === undefined
          ? { afterSeq: 0, waitMs: 0, limit: 1 }
          : { afterSeq, expectedBootEpoch, waitMs: 5000, limit: 1 }, waiting.signal);
        if (!active()) return;
        const refresh = page.gap || page.bootEpoch !== expectedBootEpoch || page.events.length > 0;
        // One invalidation covers the entire snapshot, even across a retention gap.
        afterSeq = page.latestSeq;
        expectedBootEpoch = page.bootEpoch;
        retry = 0;
        if (refresh) invalidate();
      } catch (error) {
        if (!active()) return;
        if (!retry) invalidate();
        if (!active() || (error instanceof LensStoreError && [
          "unauthorized", "forbidden", "not_found", "unsupported", "invalid_params", "conflict",
        ].includes(error.kind))) return;
        const delay = Math.min(30_000, 2000 * 2 ** retry);
        timer = setTimeout(() => void watch(id, retry + 1), delay);
        return;
      }
    }
  }

  return function subscribe(invalidateCards: () => void) {
    const listener = () => {
      try { void Promise.resolve(invalidateCards()).catch(() => {}); }
      catch { /* One unavailable view cannot stop the shared watch. */ }
    };
    if (!current()) throw new LensStoreError("conflict", "Lens source changed");
    listeners.add(listener);
    if (listeners.size === 1) void watch(++run);
    else listener();
    return () => {
      if (listeners.delete(listener) && !listeners.size) {
        run++;
        waiting.abort();
        waiting = new AbortController();
        clearTimeout(timer);
      }
    };
  };
}
