import { expect, it, vi } from "vitest";
import { discussionLookup } from "./lookup";
import type { LensRow, LensStoreTransport } from "./storage/transport";

function fixture() {
  const tables: Record<string, LensRow[]> = {
    comment_threads: [{ id: "t", ref_number: 12, subject_kind: "task", subject_key: "task", project_id: "old",
      subject_version: 1, subject_json: JSON.stringify({ kind: "task", taskId: "task", v: 1 }),
      title: null, state: "open", created_at: 1, closed_at: null }],
    comment_entries: ["TH-12:001", "TH-12:001:001", "TH-12:002"].map((address, index) => ({
      id: "e" + index, thread_id: "t", number: index + 1, address, kind: "note", body: "hello", created_at: 1,
      author_type: "user", author_id: "u", author_label: "User", source: "local_user", relay_provider_id: null,
      relay_message_id: null, reply_to_entry_id: null, reply_capability_id: null, metadata_json: null,
    })),
    comment_entry_attachments: [],
    comment_entry_recipients: [{ id: "s", entry_id: "e1" }],
  };
  const state = { generation: 1, bootEpoch: "b" };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, filter, limit }) => ({
    rows: tables[table].filter(row => filter?.every(f => f.op === "in" ?
      (f.value as unknown[]).includes(row[f.col]) : row[f.col] === f.value)).reverse().slice(0, limit),
    truncated: false, revision: 2, seq: 3, elapsedMs: 0, bootEpoch: state.bootEpoch,
  }));
  const assertCurrent = vi.fn(async () => {});
  const resolve = vi.fn(async () => ({ kind: "task" as const, key: "task", projectId: "new",
    subject: "ticket-task", subjectRef: "T-63", assertCurrent }));
  const lookup = discussionLookup({ read, changes: vi.fn(), batch: vi.fn(), receipt: vi.fn() },
    { generation: () => state.generation, resolve });
  return { lookup, state, assertCurrent, resolve, tables };
}

it("resolves a cold jump by address, stable ID or delivery under the current ticket", async () => {
  const { lookup } = fixture();
  for (const query of [{ ref: "TH-12:001:001" }, { ref: "T-63/TH-12:001:001" }, { entryId: "e1" }, { snapshotId: "s" }]) {
    await expect(lookup(query)).resolves.toMatchObject({ thread: { id: "t", entry_count: 3 },
      entry: { id: "e1", number: 2, address: "TH-12:001:001" } });
  }
  for (const query of [{ ref: "TH-12" }, { threadId: "t" }]) {
    await expect(lookup(query)).resolves.toMatchObject({ thread: { id: "t" }, entry: null });
  }
});

it("never substitutes the root or another ticket for a missing or malformed address", async () => {
  const { lookup } = fixture();
  for (const ref of ["TH-12:03", "TH-12:fff", "T-1/TH-12:001", "D-63/TH-12", "TH-13"]) {
    await expect(lookup({ ref })).rejects.toThrow();
  }
});

it("fences source changes, deleted owners and revocation before returning a destination", async () => {
  const { lookup, state, resolve, assertCurrent } = fixture();
  resolve.mockRejectedValueOnce(new Error("deleted"));
  await expect(lookup({ ref: "TH-12" })).rejects.toThrow("deleted");
  assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error("revoked"));
  await expect(lookup({ ref: "TH-12" })).rejects.toThrow("revoked");
  assertCurrent.mockImplementationOnce(async () => { state.bootEpoch = "new"; });
  await expect(lookup({ ref: "TH-12" })).rejects.toMatchObject({ kind: "wrong_boot" });
  state.generation++;
  await expect(lookup({ ref: "TH-12" })).rejects.toMatchObject({ kind: "conflict" });
});

it("accepts all 32 levels even when the address exceeds the ID length limit", async () => {
  const { tables, lookup } = fixture();
  const address = "TH-12" + ":001".repeat(32);
  tables.comment_entries[1].address = address;
  await expect(lookup({ ref: address })).resolves.toMatchObject({ entry: { id: "e1", address } });
});
