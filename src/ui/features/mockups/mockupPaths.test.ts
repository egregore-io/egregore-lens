import { describe, expect, it } from "vitest";
import { isMockupPath } from "./mockupPaths";

describe("isMockupPath (C47)", () => {
  it("accepts HTML under mockups/ or a <topic>-mockups folder", () => {
    expect(isMockupPath("/home/e/Downloads/temp/review-layer-mockups/index.html")).toBe(true);
    expect(isMockupPath("/work/proj/mockups/screens/a.htm")).toBe(true);
    expect(isMockupPath("C:\\work\\topic-mockups\\a.html")).toBe(true);
  });

  it("leaves other files to Files", () => {
    expect(isMockupPath("/work/proj/mockups/notes.md")).toBe(false);
    expect(isMockupPath("/work/proj/site/index.html")).toBe(false);
    expect(isMockupPath("/work/proj/-mockups/index.html")).toBe(false);
    expect(isMockupPath("/work/mockups.html")).toBe(false);
  });
});
