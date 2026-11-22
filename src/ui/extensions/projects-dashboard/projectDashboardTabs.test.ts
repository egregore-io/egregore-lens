import { describe, expect, it } from "vitest";
import {
  PROJECT_DASHBOARD_TABS,
  projectDashboardTabForScopeChange,
  projectDashboardTabLabel,
} from "./projectDashboardTabs";

describe("projectDashboardTabForScopeChange", () => {
  it("resets every project scope change to Overview", () => {
    expect(projectDashboardTabForScopeChange()).toBe("overview");
  });
});

describe("project dashboard tabs", () => {
  // Tab selection is view state: it is not persisted or restored (the
  // surface restores only projectId), so a project switch and a remount
  // always start at Overview, whatever tab was open.
  it("lists Threads after the existing project tabs", () => {
    expect(PROJECT_DASHBOARD_TABS).toEqual(["overview", "metrics", "decisions", "action-board", "threads"]);
    expect(Object.isFrozen(PROJECT_DASHBOARD_TABS)).toBe(true);
    expect(PROJECT_DASHBOARD_TABS.map(projectDashboardTabLabel)).toEqual([
      "Overview",
      "Metrics",
      "Decisions",
      "Action Board",
      "Threads",
    ]);
  });
});
