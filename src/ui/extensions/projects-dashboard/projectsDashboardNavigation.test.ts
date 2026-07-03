import { describe, expect, it } from "vitest";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";

describe("projects dashboard navigation refs", () => {
  it("routes project tiles through the canonical projects-dashboard view ref", () => {
    expect(projectsDashboardViewRef("p1")).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    });
  });

  it("routes home through the same canonical surface with empty params", () => {
    expect(projectsDashboardViewRef("")).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: {},
    });
  });
});
