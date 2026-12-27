// @vitest-environment node
// What is read out of memory is what the storage itself would answer, after every kind of write and whoever wrote it.
import { afterEach, expect, it, vi } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import type { LensReadRequest, LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import { readOnce } from "./readOnce";

afterEach(() => { vi.useRealTimers(); });
const entry = (number: number, more: object = {}) => ({ id: "e" + number, address: "TH-1:00" + number, thread_id: "t", number, kind: "note",
  author_type: "user", author_id: "user", author_label: number % 2 ? "É" : "z😀", source: "local_user", body: "Body " + number, created_at: 100 - number, ...more });
const counter = (name: string, value: number) => ({ name, value });
const QUESTIONS: LensReadRequest[] = [
  { subject: "a", table: "comment_entries" },
  { subject: "a", table: "comment_entries", columns: ["id", "number"], orderBy: [{ col: "created_at" }], limit: 2, offset: 1 },
  { subject: "a", table: "comment_entries", orderBy: [{ col: "author_label", dir: "desc" }, { col: "insertion_order", dir: "desc" }] },
  { subject: "a", table: "comment_entries", filter: [{ col: "id", op: "in", value: ["e3", "e1", "none"] }] },
  { subject: "a", table: "comment_entries", filter: [{ col: "number", op: "gt", value: 1 }, { col: "body", op: "ne", value: "Body 3" }] },
  { subject: "b", table: "comment_entries", filter: [{ col: "relay_message_id", op: "is_null" }, { col: "address", op: "like", value: "th-1:%" }], limit: 1 },
  { subject: "b", table: "ref_counters", orderBy: [{ col: "value", dir: "desc" }] },
  { subject: "b", table: "ref_counters", filter: [{ col: "name", op: "eq", value: "n2" }] },
];
const STEPS: LensWriteOp[][] = [
  [{ op: "insert", table: "comment_threads", row: { id: "t", ref_number: 1, subject_kind: "task", subject_version: 1, subject_key: "k", subject_json: "{}", created_at: 1 } },
    { op: "insert", table: "comment_entries", rows: [entry(1), entry(2), entry(3)] }],
  [{ op: "insert", table: "comment_entries", row: entry(4, { source: "relay", relay_provider_id: "p", relay_message_id: "m" }) }],
  [{ op: "upsert", table: "ref_counters", conflictColumns: ["name"], rows: [counter("n1", 1), counter("n2", 2)] }],
  [{ op: "upsert", table: "ref_counters", conflictColumns: ["name"], row: counter("n2", 7) }, { op: "insert", table: "ref_counters", row: counter("n3", 0) }],
  [{ op: "update", table: "ref_counters", filter: [{ col: "value", op: "lte", value: 1 }], set: { value: 9 } }],
  [{ op: "delete", table: "ref_counters", filter: [{ col: "name", op: "eq", value: "n1" }] }],
];

async function asked(store: LensStoreTransport) {
  return Promise.all(QUESTIONS.map(async question => {
    const { rows, truncated, revision, seq } = await store.read(question);
    return { rows, truncated, revision, seq };
  }));
}

it("answers as the storage does after inserts, changes and deletions, and reads each table once", async () => {
  const nexus = guardedStore();
  const client = nexus.client("operator");
  const plain = nexus.client("operator");
  const { store: memory } = readOnce(client);
  expect(await asked(memory)).toEqual(await asked(plain));
  let revision = 0;
  for (const operations of STEPS) {
    nexus.calls.length = 0;
    await memory.batch({ subject: "a", mutationId: "step" + revision, expectedRevision: revision++, operations });
    const own = await asked(memory);
    expect(nexus.calls.map(({ method }) => method)).toEqual(["batch"]);
    expect(own).toEqual(await asked(plain));
  }
});

it("notices what somebody else wrote, at the latest a second later, and with its next own write", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const nexus = guardedStore();
  const { store: memory } = readOnce(nexus.client("operator"));
  const other = nexus.client("operator");
  await asked(memory);
  await other.batch({ subject: "a", mutationId: "other", expectedRevision: 0, operations: STEPS[2] });
  vi.setSystemTime(Date.now() + 1001);
  expect(await asked(memory)).toEqual(await asked(other));
  await other.batch({ subject: "a", mutationId: "again", expectedRevision: 1, operations: STEPS[3] });
  await expect(memory.batch({ subject: "a", mutationId: "mine", expectedRevision: 1, operations: STEPS[4] })).rejects.toMatchObject({ kind: "stale_revision" });
  expect(await asked(memory)).toEqual(await asked(other));
});

it("keeps nothing of a write whose answer was lost", async () => {
  const nexus = guardedStore();
  const { store: memory } = readOnce(nexus.client("operator"));
  await asked(memory);
  nexus.next("batch", { after: () => { throw new TypeError("gone"); } });
  await expect(memory.batch({ subject: "a", mutationId: "lost", expectedRevision: 0, operations: STEPS[2] })).rejects.toThrow();
  expect(await asked(memory)).toEqual(await asked(nexus.client("operator")));
});

it("loses nothing when many read and write at the same moment", async () => {
  const nexus = guardedStore();
  const { store: memory } = readOnce(nexus.client("operator"));
  await Promise.all(Array.from({ length: 20 }, async (_, at) => {
    const reading = asked(memory);
    await memory.batch({ subject: "s" + at, mutationId: "m" + at, expectedRevision: 0, operations: [{ op: "insert", table: "ref_counters", row: counter("c" + at, at) }] });
    await reading;
  }));
  expect((await memory.read({ subject: "x", table: "ref_counters" })).rows).toHaveLength(20);
  expect(await asked(memory)).toEqual(await asked(nexus.client("operator")));
});
