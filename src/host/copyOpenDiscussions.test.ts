import { expect, it } from "vitest";
import { copyOpenDiscussions } from "./copyOpenDiscussions";
import type { LensRow, LensStoreTransport } from "../threads/storage/transport";

function setup() {
  const data: Record<string, LensRow[]> = {};
  let revision = 0;
  const state = () => ({ revision, bootEpoch: "a", seq: revision, elapsedMs: 0 });
  const store: Pick<LensStoreTransport, "read" | "batch"> = {
    async read({ table }) {
      return { ...state(), rows: structuredClone(data[table] ?? []), truncated: false };
    },
    async batch({ operations, expectedRevision, mutationId, subject }) {
      expect(expectedRevision).toBe(revision);
      const [op] = operations;
      if (op.op !== "insert" || !op.rows) throw Error("Unexpected write");
      (data[op.table] ??= []).push(...structuredClone(op.rows));
      revision++;
      return { ...state(), mutationId, subject, queueWaitMs: 0, committedAtMs: 1, operationChanges: [op.rows.length] };
    },
  };
  const controller = new AbortController();
  const snapshot = { version: 1, highWater: 50, tables: {
    comment_threads: [{ id: "t", state: "open", ref_number: 12, subject_kind: "file_mark", subject_key: "/a",
      created_at: 1, subject_json: JSON.stringify({ quote: "old quote" }) }],
    comment_entries: [{ id: "e", thread_id: "t", number: 1, body: " A\r\n", author_id: "x" }],
    comment_entry_recipients: [{ id: "r", entry_id: "e" }], comment_entry_receipts: [{ id: "d", entry_recipient_id: "r" }],
    comment_thread_recipients: [], comment_superseded_snapshots: [], file_comment_anchors: [], file_comment_baselines: [],
  } };
  return { input: { store, snapshot, signal: controller.signal, targetId: "target" }, data, state, controller };
}

it("preserves the entry, quote, historical evidence and high water with no dispatch work", async () => {
  const { input, data, state } = setup();
  expect(await copyOpenDiscussions(input)).toMatchObject({ discussions: 1, entries: 1, unplaced: [{ ref: "TH-12" }] });
  expect(data.comment_entries[0]).toMatchObject({ address: "TH-12:001", body: " A\r\n", author_id: "x" });
  expect(data.comment_entry_receipts).toEqual(input.snapshot.tables.comment_entry_receipts);
  expect(data.comment_dispatch_claims).toBeUndefined();
  expect(data.ref_counters[0].value).toBe(50);
  expect(JSON.parse(String(data.comment_threads[0].subject_json)).anchor).toBe("old quote");
  expect(data.file_comment_anchors[0].state).toBe("drifted");
  const before = state();
  await copyOpenDiscussions(input);
  expect(state()).toEqual(before);
});

it("stops issuing writes on abort and resumes only on the same destination", async () => {
  const { input, controller, state } = setup();
  await expect(copyOpenDiscussions({ ...input, progress: () => controller.abort() })).rejects.toThrow();
  expect(state().revision).toBe(1);
  const next = { ...input, signal: new AbortController().signal };
  await expect(copyOpenDiscussions({ ...next, targetId: "other" })).rejects.toThrow(/destination/);
  expect((await copyOpenDiscussions(next)).entries).toBe(1);
});

it.each(["body", "author_id", "number"])("refuses different %s on readback", async field => {
  const { input, data } = setup();
  await expect(copyOpenDiscussions({ ...input, progress: () => {
    if (data.comment_entries) data.comment_entries[0][field] = "changed";
  } })).rejects.toThrow(/comment_entries/);
});
