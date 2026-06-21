import { describe, it, expect } from "vitest";
import { shouldShowBaseRailNav } from "../ProjectsRail";

describe("shouldShowBaseRailNav", () => {
  it("shows the base nav (New chat) when neither slot nor scope is active", () => {
    expect(shouldShowBaseRailNav(null, null)).toBe(true);
  });
  it("hides the base nav when a rail slot is active", () => {
    expect(shouldShowBaseRailNav({ id: "slot" }, null)).toBe(false);
  });
  it("hides the base nav when a project scope is active", () => {
    expect(shouldShowBaseRailNav(null, { project: { id: "p1" } })).toBe(false);
  });
});
