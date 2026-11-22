// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoundedLocalRecords } from "./boundedLocalRecords";

const KEY = "lens.test.bounded-records";

function store(maxRecords = 3) {
  return createBoundedLocalRecords<string>({
    storageKey: KEY,
    maxRecords,
    read: (value) => (typeof value === "string" ? value : null),
  });
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("bounded local records", () => {
  it("survives a new run (a fresh store reading the same storage)", () => {
    const first = store();
    first.set("a", "draft");
    expect(store().get("a")).toBe("draft");
  });

  it("keeps only the newest writes", () => {
    const records = store(2);
    records.set("a", "1");
    records.set("b", "2");
    records.set("c", "3");
    expect([records.get("a"), records.get("b"), records.get("c")]).toEqual([null, "2", "3"]);
    expect(store(2).get("a")).toBeNull();
  });

  it("drops malformed and foreign values on load", () => {
    localStorage.setItem(KEY, JSON.stringify({ a: { at: 1, value: 7 }, b: { at: "x", value: "ok" }, c: { at: 2, value: "ok" } }));
    const records = store();
    expect([records.get("a"), records.get("b"), records.get("c")]).toEqual([null, null, "ok"]);
    localStorage.setItem(KEY, "not json");
    expect(store().get("c")).toBeNull();
  });

  it("keeps the value in memory when storage refuses the write", () => {
    const records = store();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    records.set("a", "kept");
    expect(records.get("a")).toBe("kept");
  });

  it("notifies subscribers on write, delete and reload", () => {
    const records = store();
    const listener = vi.fn();
    const unsubscribe = records.subscribe(listener);
    records.set("a", "1");
    records.set("a", null);
    records.reload();
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    records.set("b", "2");
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
