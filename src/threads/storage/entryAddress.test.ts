import { expect, it, vi } from "vitest";
import { nextEntryAddress } from "./entryAddress";
import type { LensStoreTransport } from "./transport";

const current = { subject: "task:x", revision: 2, thread: { id: "t", ref: "TH-12" } };
function fixture(addresses: string[], revision = 2) {
  return { read: vi.fn<LensStoreTransport["read"]>(async ({ filter, orderBy, limit }) => {
    expect(filter?.[0]).toEqual({ col: "thread_id", op: "eq", value: "t" });
    expect(orderBy).toEqual([{ col: "address", dir: "desc" }]);
    const predicate = filter![1];
    const hits = addresses.filter(a => predicate.op === "eq" ? a === predicate.value
      : a.startsWith(String(predicate.value).slice(0, -1))).sort().reverse();
    return { rows: hits.slice(0, limit).map(address => ({ address })), truncated: hits.length > 1,
      seq: 1, revision, bootEpoch: "b", elapsedMs: 1 };
  }) };
}
it("allocates siblings within a branch, including planned entries and deeper descendants", async () => {
  const store = fixture(["TH-12:001", "TH-12:001:00a", "TH-12:002", "TH-12:002:003:fff"]);
  expect(await nextEntryAddress(store, current)).toBe("TH-12:003");
  expect(await nextEntryAddress(store, current, "TH-12:001")).toBe("TH-12:001:00b");
  expect(await nextEntryAddress(store, current, "TH-12:002", 1)).toBe("TH-12:002:005");
  expect(await nextEntryAddress(store, current, "TH-12:001:00a")).toBe("TH-12:001:00a:001");
});
it("rejects a stale read, absent or foreign parent, and overflow", async () => {
  await expect(nextEntryAddress(fixture([], 3), current)).rejects.toMatchObject({ kind: "stale_revision" });
  await expect(nextEntryAddress(fixture([]), current, "TH-12:001")).rejects.toMatchObject({ kind: "not_found" });
  await expect(nextEntryAddress(fixture([]), current, "TH-123:001")).rejects.toThrow("parent");
  await expect(nextEntryAddress(fixture(["TH-12:fff"]), current)).rejects.toThrow("full");
});
