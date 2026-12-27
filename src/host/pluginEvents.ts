import { LensStoreError, type LensChangeEvent, type LensStoreTransport } from "@/threads/storage/transport";

/** Null means that the stream resumed or its last position is uncertain. */
export type Subscribe = (onPosition: (position: number | null) => void) => () => void;

const stopped = () => new LensStoreError("unavailable", "Nobody waits for these changes");

/** Keep the wait in Electron. The worker only sees immediate catch-up requests. */
export function pluginEvents(raw: LensStoreTransport, signal: AbortSignal, subscribe?: Subscribe): LensStoreTransport {
  const waiting = new Set<() => void>();
  let head: { seq: number; boot: string } | undefined;
  let generation = 0;
  let own: LensChangeEvent | undefined;

  function wake() {
    for (const run of waiting) run();
    waiting.clear();
  }

  function notice(position: number | null, boot?: string) {
    if (signal.aborted || (head && position === head.seq && (!boot || head.boot === boot))) return;
    generation++;
    own = undefined;
    head = undefined;
    wake();
  }

  // Subscribe before the first read. A notice racing a reply invalidates that
  // reply as evidence of the current head, even if nobody is waiting yet.
  if (!signal.aborted) {
    const leave = subscribe?.(notice);
    if (signal.aborted) leave?.();
    else signal.addEventListener("abort", () => { wake(); leave?.(); }, { once: true });
  }

  function wait(until: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        waiting.delete(done);
        until.removeEventListener("abort", done);
        if (until.aborted) reject(stopped());
        else resolve();
      };
      waiting.add(done);
      until.addEventListener("abort", done, { once: true });
    });
  }

  // A socket request might have left before cancellation. Detach its reader
  // immediately, and never let its late response change this visit's cursor.
  function ask<T>(pending: Promise<T>, until: AbortSignal) {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(stopped());
      if (until.aborted) abort();
      else until.addEventListener("abort", abort, { once: true });
      pending.then(resolve, reject).finally(() => until.removeEventListener("abort", abort));
    });
  }

  function checkConnection(error: unknown): never {
    // A failed read can be the first word of a restart while the feed sleeps.
    if (error instanceof LensStoreError && ["conflict", "plugin_required", "forbidden", "unauthorized"].includes(error.kind)) notice(null);
    throw error;
  }

  return {
    async read(request) {
      if (signal.aborted) throw stopped();
      const page = await raw.read(request).catch(checkConnection);
      if (head && (head.boot !== page.bootEpoch || page.seq > head.seq)) notice(page.seq, page.bootEpoch);
      return page;
    },
    async receipt(key) {
      if (signal.aborted) throw stopped();
      const page = await raw.receipt(key).catch(checkConnection);
      if (head && (head.boot !== page.bootEpoch || (page.found && page.receipt.seq > head.seq))) {
        notice(page.receipt?.seq ?? null, page.bootEpoch);
      }
      return page;
    },
    async batch(request) {
      if (signal.aborted) throw stopped();
      try {
        const result = await raw.batch(request);
        const { seq, revision, subject, mutationId, committedAtMs, bootEpoch } = result;
        if (head && head.boot === bootEpoch && seq === head.seq + 1 &&
            (!("savedPosition" in result) || result.savedPosition === seq)) {
          generation++;
          head = { seq, boot: bootEpoch };
          own = { seq, revision, subject, mutationId, committedAtMs, operation: request.operation ?? "batch" };
          wake();
        } else notice(seq, bootEpoch);
        return result;
      } catch (error) {
        // A lost response can hide a successful commit.
        notice(null);
        throw error;
      }
    },
    async changes(request, reader) {
      const until = reader ? AbortSignal.any([signal, reader]) : signal;
      const blocking = (request.waitMs ?? 0) > 0;
      for (;;) {
        if (until.aborted) throw stopped();
        if (blocking && own && head && own.seq === head.seq && request.afterSeq === head.seq - 1 &&
            (request.subject === undefined || request.subject === own.subject) &&
            (!request.expectedBootEpoch || request.expectedBootEpoch === head.boot)) {
          return { events: [own], gap: false, reason: null, latestSeq: head.seq, nextSeq: head.seq,
            currentRevision: own.revision, bootEpoch: head.boot };
        }
        if (blocking && head && request.afterSeq === head.seq &&
            (request.expectedBootEpoch === undefined || request.expectedBootEpoch === head.boot)) {
          await wait(until);
          continue;
        }
        const asked = generation;
        const page = await ask(raw.changes(blocking ? { ...request, waitMs: 0 } : request, until), until);
        if (until.aborted) throw stopped();
        if (generation === asked && (head?.seq !== page.latestSeq || head.boot !== page.bootEpoch)) {
          generation++;
          own = undefined;
          head = { seq: page.latestSeq, boot: page.bootEpoch };
          wake();
        }
        if (!blocking || page.gap || page.events.length || page.nextSeq !== request.afterSeq ||
            (request.expectedBootEpoch !== undefined && request.expectedBootEpoch !== page.bootEpoch)) return page;
      }
    },
  };
}
