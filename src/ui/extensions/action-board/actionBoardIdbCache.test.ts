import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionItem } from "./actionBoardModel";

// A minimal in-memory IndexedDB: enough for the cache's open/upgrade,
// readwrite transactions (put/delete/clear) and readonly getAll.
type Store = Map<string, unknown>;
function installFakeIndexedDb() {
  const stores = new Map<string, Store>();
  const keyPaths = new Map<string, string>();
  const transactions: Array<{ ops: string[] }> = [];
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore(name: string, options: { keyPath: string }) {
      stores.set(name, new Map());
      keyPaths.set(name, options.keyPath);
    },
    transaction(names: string | string[]) {
      const record = { ops: [] as string[] };
      transactions.push(record);
      const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: (n: string) => unknown } = {
        objectStore(name: string) {
          const store = stores.get(name)!;
          const keyPath = keyPaths.get(name)!;
          return {
            put(value: Record<string, unknown>) { record.ops.push(`put:${name}:${String(value[keyPath])}`); store.set(String(value[keyPath]), structuredClone(value)); },
            delete(key: string) { record.ops.push(`delete:${name}:${key}`); store.delete(key); },
            clear() { record.ops.push(`clear:${name}`); store.clear(); },
            getAll() {
              const req: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
              queueMicrotask(() => { req.result = [...store.values()]; req.onsuccess?.(); });
              return req;
            },
          };
        },
      };
      void names;
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  vi.stubGlobal("indexedDB", {
    open() {
      const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void } = {};
      queueMicrotask(() => { req.result = db; req.onupgradeneeded?.(); req.onsuccess?.(); });
      return req;
    },
  });
  return { stores, transactions };
}

function item(id: string, updatedAt: number): ActionItem {
  return { id, title: id, status: "todo", updatedAt, createdAt: updatedAt } as unknown as ActionItem;
}

describe("Action Board IndexedDB item cache", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("coalesces deltas into one transaction and writes only the changed items", async () => {
    const fake = installFakeIndexedDb();
    const cache = await import("./actionBoardIdbCache");
    cache.queueActionBoardIdbDelta({ fullReplace: [item("a", 1), item("b", 2)], headSeq: 5 });
    await vi.runAllTimersAsync();
    expect(fake.transactions).toHaveLength(1);

    cache.queueActionBoardIdbDelta({ upserts: [item("a", 3)], headSeq: 6 });
    cache.queueActionBoardIdbDelta({ deletes: ["b"], headSeq: 7 });
    await vi.runAllTimersAsync();
    expect(fake.transactions).toHaveLength(2);
    expect(fake.transactions[1].ops).toEqual(["delete:items:b", "put:items:a", "put:meta:head"]);
    expect([...fake.stores.get("items")!.keys()]).toEqual(["a"]);
    expect(fake.stores.get("meta")!.get("head")).toMatchObject({ headSeq: 7 });
    expect(await cache.readActionBoardIdbItems()).toEqual([item("a", 3)]);
  });

  it("never writes while a scroll is active and flushes once it settles", async () => {
    const fake = installFakeIndexedDb();
    const scroll = await import("@/lib/scrollActivity");
    const cache = await import("./actionBoardIdbCache");
    scroll.noteScrollActiveStart();
    cache.queueActionBoardIdbDelta({ upserts: [item("a", 1)], headSeq: 1 });
    await vi.runAllTimersAsync();
    expect(fake.transactions).toHaveLength(0);

    scroll.noteScrollActiveEnd();
    await vi.runAllTimersAsync();
    expect(fake.transactions).toHaveLength(1);
    expect(fake.transactions[0].ops).toContain("put:items:a");
  });

  it("clearing drops pending deltas and empties the store", async () => {
    const fake = installFakeIndexedDb();
    const cache = await import("./actionBoardIdbCache");
    cache.queueActionBoardIdbDelta({ upserts: [item("a", 1)], headSeq: 1 });
    await vi.runAllTimersAsync();
    cache.queueActionBoardIdbDelta({ upserts: [item("b", 2)] });
    cache.clearActionBoardIdbCache();
    await vi.runAllTimersAsync();
    expect(fake.transactions.at(-1)!.ops).toEqual(["clear:items", "delete:meta:head"]);
    expect(fake.stores.get("items")!.size).toBe(0);
  });
});
