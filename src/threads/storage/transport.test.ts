import { describe, expect, it, vi } from "vitest";
import { ipcLensStore, pairedLensStore, type LensStoreTransport } from "./transport";

const subject = "fixture:v1/object?a=1&b=2";
const mutationId = "message/1?#";
const read = { subject, table: "entries", filter: [{ col: "subject", op: "eq", value: subject }],
  orderBy: [{ col: "position", dir: "asc" }], limit: 10 } as const;
const batch = { subject, mutationId, expectedRevision: 3, visibility: "caller", operation: "append",
  operations: [{ table: "entries", op: "insert", row: { subject, body: "note" }, expectChanges: { min: 1, max: 1 } }] } as const;
const changes = { subject, afterSeq: 12, waitMs: 0, limit: 5, expectedBootEpoch: "boot +1" };
const snapshot = { rows: [{ body: "note" }], truncated: false, revision: 3, seq: 12, elapsedMs: 2, bootEpoch: "boot" };
const committed = { subject, mutationId, revision: 4, seq: 14, committedAtMs: 1010 };
const result = { ...committed, operationChanges: [1], queueWaitMs: 0, elapsedMs: 1, bootEpoch: "boot" };
const receipt = { ...committed, intentDigest: "digest", result: { operationChanges: [1] } };
const found = { found: true, receipt, bootEpoch: "boot" };
const page = { gap: false, reason: null, events: [{ ...committed, operation: "append" }],
  nextSeq: 14, latestSeq: 15, currentRevision: 4, bootEpoch: "boot" };

async function exercise(store: LensStoreTransport) {
  expect(await store.read(read)).toEqual(snapshot);
  expect(await store.batch(batch)).toEqual(result);
  expect(await store.receipt(mutationId)).toEqual(found);
  expect(await store.changes(changes)).toEqual(page);
}

describe("Threads store transport", () => {
  it("uses the verified IPC caller and sends only store parameters", async () => {
    const invoke = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(result)
      .mockResolvedValueOnce(found).mockResolvedValueOnce(page);
    await exercise(ipcLensStore(invoke));
    expect(invoke.mock.calls).toEqual([
      ["lens.store.read", read], ["lens.store.batch", batch],
      ["lens.store.receipt", { mutationId }], ["lens.store.changes", changes],
    ]);
  });

  it("uses the same bodies on paired routes and encodes IDs and cursors exactly once", async () => {
    const bodies = [snapshot, result, found, page];
    const request = vi.fn(async () => ({ status: 200, body: bodies.shift() }));
    await exercise(pairedLensStore(request));
    expect(request.mock.calls).toEqual([
      [{ method: "POST", path: "/api/v1/lens/store/read", body: read }],
      [{ method: "POST", path: "/api/v1/lens/store/batch", body: batch }],
      [{ method: "GET", path: "/api/v1/lens/store/receipts/message%2F1%3F%23" }],
      [{ method: "GET", path: "/api/v1/lens/store/changes?subject=fixture%3Av1%2Fobject%3Fa%3D1%26b%3D2&afterSeq=12&waitMs=0&limit=5&expectedBootEpoch=boot+%2B1" }],
    ]);
  });

  it.each(["duplicate_mutation_id", "stale_revision", "mutation_id_conflict", "forbidden"])(
    "preserves %s details on both paths and never resubmits", async kind => {
      const data = kind === "duplicate_mutation_id" ? { kind, receipt } : { kind, actual: 8 };
      const invoke = vi.fn().mockRejectedValue({ code: -32012, message: "refused", data });
      const request = vi.fn().mockResolvedValue({ status: kind === "forbidden" ? 403 : 409,
        body: { error: { code: kind, message: "refused", ...data } } });
      for (const store of [ipcLensStore(invoke), pairedLensStore(request)]) {
        await expect(store.batch(batch)).rejects.toMatchObject({ kind, data });
      }
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);
    });

  it("returns missing receipts and epoch gaps without pretending to have current data", async () => {
    const missing = { found: false, receipt: null, bootEpoch: "boot" };
    const gap = { ...page, gap: true, events: [], reason: "boot_epoch_mismatch" };
    const store = ipcLensStore(vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce(gap));
    expect(await store.receipt(mutationId)).toEqual(missing);
    expect(await store.changes(changes)).toEqual(gap);
  });

  it("rejects malformed or mismatched confirmations and foreign events", async () => {
    const store = ipcLensStore(vi.fn().mockResolvedValueOnce({ ...snapshot, seq: Number.MAX_SAFE_INTEGER + 1 })
      .mockResolvedValueOnce({ ...result, subject: "elsewhere" })
      .mockResolvedValueOnce({ ...found, receipt: { ...receipt, mutationId: "elsewhere" } })
      .mockResolvedValueOnce({ ...page, events: [{ ...page.events[0], subject: "elsewhere" }] }));
    const invalid = { kind: "invalid_response" };
    await expect(store.read(read)).rejects.toMatchObject(invalid);
    await expect(store.batch(batch)).rejects.toMatchObject(invalid);
    await expect(store.receipt(mutationId)).rejects.toMatchObject(invalid);
    await expect(store.changes(changes)).rejects.toMatchObject(invalid);
  });

  it("refuses ambiguous scope, out-of-range cursors and invalid mutation paths before I/O", async () => {
    const request = vi.fn();
    const store = pairedLensStore(request);
    await expect(store.read({ ...read, subject: " " })).rejects.toMatchObject({ kind: "invalid_params" });
    await expect(store.changes({ ...changes, waitMs: 25001 })).rejects.toMatchObject({ kind: "invalid_params" });
    await expect(store.receipt("..")).rejects.toMatchObject({ kind: "invalid_params" });
    await expect(store.batch({ ...batch, expectedRevision: -1 })).rejects.toMatchObject({ kind: "invalid_params" });
    expect(request).not.toHaveBeenCalled();
  });
});

it("budgets grouped inserts and upserts together before either transport sends", async () => {
  const request = vi.fn();
  const invoke = vi.fn();
  for (const store of [ipcLensStore(invoke), pairedLensStore(request)]) {
    const upsert = { op: "upsert", table: "comment_thread_closures", conflictColumns: ["thread_id"] } as const;
    const rows = Array.from({ length: 2000 }, (_, i) => ({ thread_id: String(i) }));
    for (const operations of [
      [{ ...upsert, rows: [] }],
      [{ ...upsert, rows }, ...batch.operations],
      [{ ...upsert, rows: [{}] }],
    ]) {
      await expect(store.batch({ ...batch, operations })).rejects.toMatchObject({ kind: "invalid_params" });
    }
  }
  expect(request).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it("distinguishes a refused caller, duplicate name and a lost shared number race", async () => {
  const invoke = vi.fn()
    .mockRejectedValueOnce({ code: -32015, message: "denied" })
    .mockRejectedValueOnce({ code: -32002, message: "taken" })
    .mockRejectedValueOnce({ code: -32012, message: "changed", data: { kind: "ref_counter_conflict" } });
  const api = ipcLensStore(invoke);
  await expect(api.read(read)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(api.read(read)).rejects.toMatchObject({ kind: "duplicate_name" });
  await expect(api.batch(batch)).rejects.toMatchObject({ kind: "ref_counter_conflict" });
});

it("recognizes a generic 409 only for the submitted subject and revision", async () => {
  const message = `stale revision for subject '${subject}': expected 3, actual 4`;
  for (const [text, kind] of [[message, "stale_revision"], [message.replace(subject, "other"), "conflict"],
    [message.replace("expected 3", "expected 2"), "conflict"], ["different conflict", "conflict"]]) {
    const store = pairedLensStore(async () => ({ status: 409, body: { error: { code: "conflict", message: text } } }));
    await expect(store.batch(batch)).rejects.toMatchObject({ kind });
  }
});
