import { describe, expect, it } from "vitest";
import { countChangedTextRuns, findSiblingVersions, parseMockupVersionStem } from "./mockupVersions";

describe("parseMockupVersionStem", () => {
  it("parses -vN and _vNa suffixes case-insensitively", () => {
    expect(parseMockupVersionStem("mockups-v1b.html")).toEqual({
      stem: "mockups",
      tag: "v1b",
      order: 1,
      suffix: "b",
    });
    expect(parseMockupVersionStem("Notify_Settings_V12A.HTM")).toEqual({
      stem: "notify_settings",
      tag: "v12a",
      order: 12,
      suffix: "a",
    });
    expect(parseMockupVersionStem("dash-v2.html")).toEqual({
      stem: "dash",
      tag: "v2",
      order: 2,
      suffix: "",
    });
  });

  it("returns null for unversioned or non-html names", () => {
    expect(parseMockupVersionStem("notify-settings.html")).toBeNull();
    expect(parseMockupVersionStem("v1.html")).toBeNull();
    expect(parseMockupVersionStem("dash-v2.md")).toBeNull();
    expect(parseMockupVersionStem("dash-v.html")).toBeNull();
  });
});

describe("findSiblingVersions", () => {
  it("filters to matching non-directory HTML siblings, sorts numerically then by suffix, and marks current", () => {
    const result = findSiblingVersions("/work/mockups/notify-v2.html", [
      { name: "notify-v10.html", path: "/work/mockups/notify-v10.html", is_dir: false },
      { name: "notify-v1b.html", path: "/work/mockups/notify-v1b.html", is_dir: false },
      { name: "notify-v1a.html", path: "/work/mockups/notify-v1a.html", is_dir: false },
      { name: "notify-v2.html", path: "/work/mockups/notify-v2.html", is_dir: false },
      { name: "other-v1.html", path: "/work/mockups/other-v1.html", is_dir: false },
      { name: "notify-v3.html", path: "/work/mockups/notify-v3.html", is_dir: true },
    ]);

    expect(result).toEqual([
      { path: "/work/mockups/notify-v1a.html", label: "notify-v1a", tag: "v1a", isCurrent: false },
      { path: "/work/mockups/notify-v1b.html", label: "notify-v1b", tag: "v1b", isCurrent: false },
      { path: "/work/mockups/notify-v2.html", label: "notify-v2", tag: "v2", isCurrent: true },
      { path: "/work/mockups/notify-v10.html", label: "notify-v10", tag: "v10", isCurrent: false },
    ]);
  });

  it("returns empty when fewer than 2 matching siblings exist or current is unversioned", () => {
    expect(
      findSiblingVersions("/work/mockups/notify-v1.html", [
        { name: "notify-v1.html", path: "/work/mockups/notify-v1.html", is_dir: false },
        { name: "other-v2.html", path: "/work/mockups/other-v2.html", is_dir: false },
      ]),
    ).toEqual([]);
    expect(
      findSiblingVersions("/work/mockups/notify.html", [
        { name: "notify-v1.html", path: "/work/mockups/notify-v1.html", is_dir: false },
        { name: "notify-v2.html", path: "/work/mockups/notify-v2.html", is_dir: false },
      ]),
    ).toEqual([]);
  });
});

describe("countChangedTextRuns", () => {
  it("counts changed, added, and removed keys across two maps", () => {
    expect(
      countChangedTextRuns(
        { "element:0": "Old", "element:1": "Same", "element:2": "Removed" },
        { "element:0": "New", "element:1": "Same", "element:3": "Added" },
      ),
    ).toBe(3);
  });

  it("returns 0 when maps match or either map is undefined", () => {
    expect(countChangedTextRuns({ a: "1" }, { a: "1" })).toBe(0);
    expect(countChangedTextRuns(undefined, { a: "1" })).toBe(0);
    expect(countChangedTextRuns({ a: "1" }, undefined)).toBe(0);
    expect(countChangedTextRuns(undefined, undefined)).toBe(0);
  });
});
