import { describe, expect, it } from "vitest";
import { NERVE_SECTIONS, isNerveSectionId, nerveSectionLabel } from "./sections";

describe("Nerve Center sections", () => {
  it("seeds the seven page sections in order", () => {
    expect(NERVE_SECTIONS.map((section) => section.label)).toEqual([
      "Plans", "Specs", "Briefs", "Reports", "Documents", "Decisions", "RCAs",
    ]);
    expect(nerveSectionLabel("specs")).toBe("Specs");
    expect(nerveSectionLabel("research")).toBe("research");
    expect(isNerveSectionId("specs")).toBe(true);
    expect(isNerveSectionId("designs")).toBe(false);
  });
});
