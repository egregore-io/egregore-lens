import { describe, expect, it } from "vitest";
import { childAddress, compareEntryAddresses, parseEntryAddress } from "./entryAddress";

describe("thread entry addresses", () => {
  it("keeps display provenance separate from canonical addresses and parents", () => {
    expect(parseEntryAddress("TH-12")).toEqual({
      address: "TH-12", threadRef: "TH-12", subjectRef: null, parts: [], parent: null,
    });
    expect(parseEntryAddress("T-63/TH-12:003:01a")).toEqual({
      address: "TH-12:003:01a", threadRef: "TH-12", subjectRef: "T-63", parts: [3, 26], parent: "TH-12:003",
    });
    expect(parseEntryAddress("D-2/TH-12:003")).toMatchObject({ subjectRef: "D-2", parent: "TH-12" });
    expect(childAddress("T-63/TH-12", 3)).toBe("TH-12:003");
    expect(childAddress("TH-12:003", 26)).toBe("TH-12:003:01a");
  });

  it("orders decimal threads and hex siblings numerically and keeps subtrees together", () => {
    const ordered = ["TH-9", "TH-9:001", "TH-9:009", "TH-9:009:009", "TH-9:009:00a", "TH-9:00a", "TH-9:00f", "TH-9:010", "TH-10:001"];
    expect([...ordered].reverse().sort(compareEntryAddresses)).toEqual(ordered);
    expect(compareEntryAddresses("T-3/TH-9:00a", "TH-9:00a")).toBe(0);
  });

  it.each([
    "", " T-1/TH-1", "TH-1\n", "TH-1 ", "th-1", "TH-01", "TH-0", "D-0/TH-2", "T-01/TH-2",
    "T-1/D-2/TH-3", "TH-1#2", "TH-1:", "TH-1::002", "TH-1:02", "TH-1:0", "TH-1:-01", "TH-1:+01",
    "TH-1:000", "TH-1:001:000", "TH-1:00A", "TH-1:fff:FFF", "TH-1:1000", "TH-1:a", "TH-1:00g",
    "TH-1:2.1", "TH-1:２", "TH-1:002/3", "TH-1:2foo", "T-63:009", "D-2:009",
    "notes.md:012:003", "C:\\docs\\TH-12:003", "direct-agent:lens.nexus", "file-owner:lens.nexus",
    "T-9007199254740992/TH-1", "TH-9007199254740992", "TH-1:9007199254740992",
  ])("rejects malformed or unrelated reference %j", value => {
    expect(() => parseEntryAddress(value)).toThrow();
  });

  it("bounds depth, decimal roots and child ordinals", () => {
    const deep = "TH-1" + ":001".repeat(32);
    expect(parseEntryAddress(deep).parts).toHaveLength(32);
    expect(() => childAddress(deep, 1)).toThrow("This discussion is full, start a new one.");
    expect(() => parseEntryAddress(deep + ":001")).toThrow();
    expect(parseEntryAddress("D-9007199254740991/TH-9007199254740991:fff").parts).toEqual([4095]);
    expect(childAddress("TH-1", 4095)).toBe("TH-1:fff");
    expect(() => childAddress("TH-1", 4096)).toThrow("This discussion is full, start a new one.");
    for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => childAddress("TH-1", bad)).toThrow();
    }
    expect(() => childAddress("TH-1:000", 1)).toThrow();
  });
});
