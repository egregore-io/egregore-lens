import { describe, expect, it } from "vitest";
import {
  PROJECT_DASHBOARD_TABS,
  projectDashboardStrip,
  projectDashboardTabForScopeChange,
  projectDashboardTabLabel,
  projectIntegrationTabId,
  projectIntegrationTabs,
} from "./projectDashboardTabs";
import type { OwnedProjectIntegration } from "./projectDependencyState";

describe("projectDashboardTabForScopeChange", () => {
  it("resets every project scope change to Overview", () => {
    expect(projectDashboardTabForScopeChange()).toBe("overview");
  });
});

describe("project dashboard tabs", () => {
  // Tab selection is view state: it is not persisted or restored (the
  // surface restores only projectId), so a project switch and a remount
  // always start at Overview, whatever tab was open.
  it("lists the v23 tabs; Metrics is a section of Overview, not a tab", () => {
    expect(PROJECT_DASHBOARD_TABS).toEqual(["overview", "action-board", "nerve-center", "decisions", "threads", "roles"]);
    expect(Object.isFrozen(PROJECT_DASHBOARD_TABS)).toBe(true);
    expect(PROJECT_DASHBOARD_TABS.map(projectDashboardTabLabel)).toEqual([
      "Overview",
      "Action Board",
      "Nerve Center",
      "Decisions",
      "Threads",
      "Roles",
    ]);
  });

  it("seats integration tabs (Nexus) after Nerve Center", () => {
    const owned = [{
      extension: { id: "lens.nexus" },
      integration: { id: "nexus", title: "Agents and channels", projectTab: { label: "Nexus" } },
    }] as unknown as OwnedProjectIntegration[];
    expect(projectDashboardStrip(projectIntegrationTabs(owned)).map((item) => item.label)).toEqual([
      "Overview", "Action Board", "Nerve Center", "Nexus", "Decisions", "Threads", "Roles",
    ]);
  });

  it("collects plugin project tabs only for integrations that declare projectTab", () => {
    const owned = [
      {
        extension: { id: "lens.action-board" },
        integration: { id: "action-board", title: "Action Board" },
      },
      {
        extension: { id: "lens.nexus" },
        integration: { id: "nexus", title: "Agents and channels", projectTab: { label: "Nexus" } },
      },
    ] as unknown as OwnedProjectIntegration[];
    expect(projectIntegrationTabs(owned)).toEqual([
      {
        id: projectIntegrationTabId("lens.nexus", "nexus"),
        label: "Nexus",
        owned: owned[1],
      },
    ]);
  });
});
