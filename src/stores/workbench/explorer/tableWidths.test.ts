// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { readTableWidths, writeTableWidths } from "./tableWidths";

describe("the widths of a table's columns", () => {
  beforeEach(() => window.localStorage.clear());

  it("are kept for one table of one file", () => {
    writeTableWidths("/a.md", "Part | State", [120.404, 80]);
    writeTableWidths("/a.md", "Other", [70]);
    writeTableWidths("/b.md", "Part | State", [60, 60]);
    expect(readTableWidths("/a.md", "Part | State")).toEqual([120.41, 80]);
    expect(readTableWidths("/b.md", "Part | State")).toEqual([60, 60]);
    expect(readTableWidths("/b.md", "Other")).toBeNull();
  });

  it("damaged ones are as good as none, and old files make room", () => {
    window.localStorage.setItem("lens.files.tableWidths", '[["/a.md",[["T",[0]],["U",["x"]]]],7]');
    expect(readTableWidths("/a.md", "T")).toBeNull();
    for (let i = 0; i < 205; i += 1) writeTableWidths(`/${i}.md`, "T", [100]);
    expect(readTableWidths("/0.md", "T")).toBeNull();
    expect(readTableWidths("/204.md", "T")).toEqual([100]);
  });
});
