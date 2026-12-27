// The opt-in suite keeps the old fixture's fault injection and calls log.
// Storage, revisions, receipts, schema installation and change reads use the worker.
import { setImmediate } from "node:timers/promises";
import { onTestFinished, vi } from "vitest";
import { pluginStore } from "@/host/pluginStore";
import type { CommentEntry } from "@/runtime/types/comments";
import { childAddress } from "@/threads/entryAddress";
import { LensStoreError, type LensRow, type LensStoreTransport } from "@/threads/storage/transport";
import { realWorker } from "./realWorker";

type Method = keyof LensStoreTransport;
type Plan = { before?(): unknown; after?(): unknown; refused?(error: unknown): void };

export function refusal(kind: string, message: string, data: LensRow = {}) {
  return new LensStoreError(kind, message, { ...data, kind });
}

export function guardedStore() {
  const worker = realWorker();
  const lifetime = new AbortController();
  let notify: (position: number | null) => void = () => {};
  // Some suites inspect empty tables before making any async call. Complete
  // the initial declaration before handing them the fixture.
  const inFlight = new Set<Promise<unknown>>();
  const ready = pluginStore(async (method, args) => {
    if (method === "tables") return worker.inspect(method, args);
    const call = worker.invoke(method, args);
    inFlight.add(call);
    try { return await call; } finally { inFlight.delete(call); }
  }, lifetime.signal, listener => {
    notify = listener;
    return () => { notify = () => {}; };
  });
  onTestFinished(async () => {
    lifetime.abort();
    try { await ready; } finally { worker.close(); }
  });
  const calls: { caller: string; method: Method; params: LensRow }[] = [];
  const plans: (Plan & { method: Method })[] = [];

  function client(caller: string): LensStoreTransport {
    async function run<T>(method: Method, params: LensRow, call: (store: LensStoreTransport) => Promise<T>) {
      calls.push({ caller, method, params: JSON.parse(JSON.stringify(params)) });
      const index = plans.findIndex(plan => plan.method === method);
      const plan = index < 0 ? undefined : plans.splice(index, 1)[0];
      await plan?.before?.();
      const value = await call(await ready).catch(error => {
        plan?.refused?.(error instanceof LensStoreError ? refusal(error.kind, error.message, error.data) : error);
        throw error;
      });
      // A virtual clock jumps over the real child process. Let work already
      // queued by a commit finish before that clock advances the UI debounce.
      if (method === "batch" && vi.isFakeTimers()) {
        await setImmediate();
        while (inFlight.size) {
          await Promise.allSettled(inFlight);
          await setImmediate();
        }
      }
      await plan?.after?.();
      return value;
    }
    return {
      batch: p => run("batch", p, store => store.batch(p)),
      read: p => run("read", p, store => store.read(p)),
      receipt: mutationId => run("receipt", { mutationId }, store => store.receipt(mutationId)),
      changes: (p, signal) => run("changes", p, store => store.changes(p, signal)),
    };
  }

  function rows(table: string) {
    const all: LensRow[] = [];
    for (;;) {
      const page = worker.inspect("read", { table, subject: "fixture", offset: all.length, orderBy: [{ col: "insertion_order" }] });
      all.push(...page.rows as LensRow[]);
      if (!page.truncated) return all;
    }
  }

  return {
    client, rows, calls,
    next(method: Method, plan: Plan) { plans.push({ method, ...plan }); },
    restart() { worker.restart(); notify(null); },
    // The worker retains receipts indefinitely. Simulate losing the stream
    // rather than deleting durable history to force a gap.
    forget() { notify(null); },
    // One external relay fixture, injected through the worker as another process.
    storeEntry(threadId: string, entry: CommentEntry) {
      const thread = rows("comment_threads").find(row => row.id === threadId);
      if (!thread || entry.source !== "relay") throw new Error("Expected a relay on a known thread");
      const subject = JSON.stringify(["lens.action-board", thread.subject_kind, 1, thread.subject_key]);
      const page = worker.inspect("read", { subject, table: "comment_entries", filter: [{ col: "thread_id", op: "eq", value: threadId }] });
      const entries = page.rows as LensRow[];
      const address = childAddress("TH-" + thread.ref_number, entries.filter(e => String(e.address).split(":").length === 2).length + 1);
      const answer = worker.inspect("batch", { subject, expectedRevision: page.revision, mutationId: crypto.randomUUID(),
        operation: "comments.agent_reply", operations: [{ op: "insert", table: "comment_entries", row: {
          id: crypto.randomUUID().replace(/-/g, ""), thread_id: threadId, number: entries.length + 1, address,
          kind: entry.kind, body: entry.body, created_at: Date.now() / 1000, source: entry.source,
          author_type: entry.author.type, author_id: entry.author.id, author_label: entry.author.label,
          relay_provider_id: entry.relay?.provider_id, relay_message_id: entry.relay?.message_id,
        } }] });
      notify(Number(answer.savedPosition));
    },
  };
}
