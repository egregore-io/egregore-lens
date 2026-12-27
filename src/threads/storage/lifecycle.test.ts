import { expect, it, vi } from "vitest";
import { prepareTerminalClose, terminalState } from "./lifecycle";
import type { LensStoreTransport } from "./transport";

const owner = {
  kind: "task", key: "ticket", subjectRef: "T-7", projectId: "p", subject: "s", assertCurrent: async () => {},
} as const;
const intent = { mutationId: "finish", nowMs: 12500 };
function fixture() {
  const read = vi.fn<LensStoreTransport["read"]>().mockResolvedValue({
    rows: [{ id: "a" }, { id: "b" }], seq: 7, revision: 6, bootEpoch: "b", elapsedMs: 1, truncated: false,
  });
  return { read, batch: vi.fn() };
}

it("uses the owner's resolved column kind even for custom status names", () => {
  expect(terminalState(owner, "done")).toEqual({ closedReason: "ticket done", subjectClosed: "T-7 is done: reopen it to start a discussion" });
  expect(terminalState(owner, "dropped").closedReason).toBe("ticket cancelled");
  expect(terminalState(owner, "review").closedReason).toBeNull();
  expect(() => terminalState(owner, "shipped")).toThrow();
  expect(() => terminalState(owner, "withdrawn")).toThrow();
  const decision = { ...owner, kind: "decision", subjectRef: "D-6" } as const;
  expect(terminalState(decision, "decided")).toEqual({ closedReason: "decision decided", subjectClosed: null });
  expect(terminalState(decision, "withdrawn").subjectClosed).toContain("D-6 is withdrawn");
});

it("closes exactly the scoped open discussions and revokes their pending replies together", async () => {
  const store = fixture();
  const close = await prepareTerminalClose(store, owner, "done", intent);
  expect(store.read.mock.calls[0][0].filter).toEqual(expect.arrayContaining([
    { col: "subject_kind", op: "eq", value: "task" }, { col: "subject_key", op: "eq", value: "ticket" },
    { col: "subject_version", op: "eq", value: 1 }, { col: "state", op: "eq", value: "open" },
  ]));
  expect(store.read.mock.calls[0][0].filter?.some(field => field.col === "project_id")).toBe(false);
  expect(await close()).toEqual(["a", "b"]);
  expect(store.batch.mock.calls[0][0]).toMatchObject({ subject: "s", expectedRevision: 6, operations: [
    { table: "comment_threads", set: { state: "closed", closed_at: 12.5 }, expectChanges: { min: 2, max: 2 } },
    { table: "comment_reply_capabilities", set: { state: "revoked", revoked_reason: "thread_closed" } },
    { table: "comment_thread_closures", row: { thread_id: "a", reason: "ticket done", subject_ref: "T-7" } },
    { table: "comment_thread_closures", row: { thread_id: "b", cause: "subject" } },
  ] });
});

it("propagates a competing append and refuses an obsolete owner without a write", async () => {
  const store = fixture();
  const assertCurrent = vi.fn().mockRejectedValueOnce(new Error("ticket reopened")).mockResolvedValue(undefined);
  const close = await prepareTerminalClose(store, { ...owner, assertCurrent }, "done", intent);
  await expect(close()).rejects.toThrow("ticket reopened");
  expect(store.batch).not.toHaveBeenCalled();
  store.batch.mockRejectedValueOnce(new Error("stale_revision"));
  await expect(close()).rejects.toThrow("stale_revision");
  expect(store.batch).toHaveBeenCalledTimes(1);
});

it("never partially closes an oversized set", async () => {
  const store = fixture();
  store.read.mockResolvedValue({ rows: [], truncated: true, seq: 1, revision: 2, bootEpoch: "b", elapsedMs: 0 });
  await expect(prepareTerminalClose(store, owner, "done", intent)).rejects.toThrow();
  expect(store.batch).not.toHaveBeenCalled();
});

it.each([63, 256, 300, 2000])("closes %i discussions with one revision and no oversized filters", async size => {
  const store = fixture();
  const rows = Array.from({ length: size }, (_, i) => ({ id: "t" + i }));
  store.read.mockResolvedValue({ rows, truncated: false, seq: 1, revision: 2, bootEpoch: "b", elapsedMs: 0 });
  const close = await prepareTerminalClose(store, owner, "done", intent);
  expect(await close()).toEqual(rows.map(row => row.id));
  expect(store.batch).toHaveBeenCalledTimes(1);
  const { operations } = store.batch.mock.calls[0][0];
  expect(operations.length).toBe(2 * Math.ceil(size / 256) + 1);
  for (const table of ["comment_threads", "comment_reply_capabilities"]) {
    const matching = operations.filter((op: { table: string }) => op.table === table);
    const chunks = matching.map((op: { filter: { op: string; value: string[] }[] }) => op.filter.find(f => f.op === "in")!.value);
    expect(chunks.every((chunk: string[]) => chunk.length <= 256)).toBe(true);
    expect(chunks.flat()).toEqual(rows.map(row => row.id));
  }
  const bulk = operations[operations.length - 1];
  expect(bulk.expectChanges).toEqual({ min: size, max: size });
  expect(bulk.rows.map((row: { thread_id: string }) => row.thread_id)).toEqual(rows.map(row => row.id));
});
