import { LensStoreError, type LensChangesPage, type LensReadResult, type LensStoreTransport } from "./transport";

// Positive waitMs means a cancellable wait in Electron when using the bridge.
const WAIT_MS = 5000;

const MOST_EVENTS = 1000;
const MOST_ANSWERS = 1000;

/**
 * One listener waits for changes, for every screen and command together. While it does and nothing has
 * changed, an answer stays right, so the same question is not asked again. A write, a change, a gap, another start
 * of Nexus or a lost feed ends that at once. Without the feed only questions of the same moment are asked together.
 * `follow` ends when Nexus does not answer twice.
 */
export function storeFeed(store: LensStoreTransport, live: () => unknown, signal?: AbortSignal) {
  const answers = new Map<string, Promise<LensReadResult>>();
  /** The newest state of the whole store that any answer showed. Only answers of this state are kept. */
  let seen = 0;
  let resume: (() => void) | undefined;
  const waiting = new Set<() => void>();
  let events: LensChangesPage["events"] = [];
  /** Where the feed is, or null without one. `from`: the events after this one are known. */
  let at: { bootEpoch: string; seq: number; from: number } | null = null;

  /** Whoever learns of a newer state first: what was answered or asked before it is older. */
  function advance(seq: number) {
    if (seq <= seen) return;
    seen = seq;
    answers.clear();
  }
  function wake() { for (const run of [...waiting]) run(); }
  function lost() {
    at = null;
    events = [];
    seen = 0;
    answers.clear();
    wake();
  }

  async function follow() {
    try {
      while (live()) {
        const ask = () => store.changes(at ? { afterSeq: at.seq, expectedBootEpoch: at.bootEpoch, waitMs: WAIT_MS } : { afterSeq: 0, waitMs: 0, limit: 1 }, signal);
        const page = await ask().catch(async error => {
          // Nexus can be silent for a moment. Nothing is kept from before, and it is asked once more.
          lost();
          if (!live() || !(error instanceof LensStoreError) || error.kind !== "unavailable") throw error;
          // Reconnect on the next interaction, without an idle retry loop.
          if (signal) await new Promise<void>(resolve => {
            const done = () => { resume = undefined; signal.removeEventListener("abort", done); resolve(); };
            resume = done;
            if (signal.aborted) done(); else signal.addEventListener("abort", done, { once: true });
          });
          if (!live()) throw error;
          return ask();
        });
        if (!at || page.gap || page.bootEpoch !== at.bootEpoch) {
          lost();
          at = { bootEpoch: page.bootEpoch, seq: page.latestSeq, from: page.latestSeq };
          advance(page.latestSeq);
          continue;
        }
        at.seq = Math.max(at.seq, page.nextSeq);
        advance(page.latestSeq);
        if (!page.events.length) continue;
        events = [...events, ...page.events];
        if (events.length > MOST_EVENTS) {
          events = events.slice(-MOST_EVENTS);
          at.from = events[0].seq - 1;
        }
        wake();
      }
    } finally {
      lost();
    }
  }

  const fed: LensStoreTransport = {
    ...store,
    read(request) {
      resume?.();
      const key = JSON.stringify(request);
      const known = answers.get(key);
      if (known) return known;
      if (answers.size >= MOST_ANSWERS) answers.clear();
      const page = store.read(request);
      answers.set(key, page);
      const forget = () => { if (answers.get(key) === page) answers.delete(key); };
      page.then(({ seq, bootEpoch }) => {
        if (!at) return forget();
        if (bootEpoch !== at.bootEpoch) return answers.clear();
        const own = answers.get(key) === page;
        advance(seq);
        if (own && seq === seen) answers.set(key, page); else forget();
      }, forget);
      return page;
    },
    async batch(request) {
      resume?.();
      answers.clear();
      // What was asked while the write was under way may not show it.
      try { return await store.batch(request); } finally { answers.clear(); }
    },
    /** Answers when something happened, however long that takes. */
    async changes(request, signal) {
      resume?.();
      const { subject, afterSeq, expectedBootEpoch, waitMs = 0, limit = 100 } = request;
      for (;;) {
        if (signal?.aborted) throw new LensStoreError("unavailable", "Nobody waits for these changes");
        const now = at;
        if (!now || !waitMs || afterSeq < now.from || (expectedBootEpoch !== undefined && expectedBootEpoch !== now.bootEpoch)) {
          const page = await store.changes(now && waitMs ? { ...request, waitMs: 0 } : request, signal);
          // It can be ahead of the feed, whose own answer is still on its way.
          if (page.bootEpoch === at?.bootEpoch) advance(page.latestSeq); else answers.clear();
          return page;
        }
        const found = events.filter(event => event.seq > afterSeq && (subject === undefined || event.subject === subject)).slice(0, limit);
        const last = found.at(-1);
        if (last) {
          return { gap: false, reason: null, events: found, nextSeq: last.seq, latestSeq: now.seq,
            currentRevision: subject === undefined ? 0 : last.revision, bootEpoch: now.bootEpoch };
        }
        await new Promise<void>(resolve => {
          const done = () => { waiting.delete(done); signal?.removeEventListener("abort", done); resolve(); };
          signal?.addEventListener("abort", done);
          waiting.add(done);
        });
      }
    },
  };
  return { store: fed, follow };
}
