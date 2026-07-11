import { describe, expect, it } from "vitest";
import { projectDashboardTabForScopeChange } from "./projectDashboardTabs";

describe("projectDashboardTabForScopeChange", () => {
  it("resets every project scope change to Overview", () => {
    expect(projectDashboardTabForScopeChange()).toBe("overview");
  });
});
